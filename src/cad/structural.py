"""screen(request): how far one connected solid moves under stated forces, as a bounded linear elastic static screen.

It answers one question, "does this part stay about where it was drawn when it is loaded?", and refuses when it
cannot answer it. It never reports a stress, a strength or a safety factor: peak stress at a sharp corner or a layer
line has no mesh-independent value here, so nothing this module returns says the part will not break.

Method. The solid is the exact triangle mesh; nothing is re-meshed. A regular grid of quadratic (27-node) cells is laid
over it and every stiffness integral is taken over exactly the part of each cell inside the solid (the divergence
theorem on the triangles clipped to the grid gives the cell's Legendre moments up to degree 4 per axis, which hold every
integral a quadratic cell needs). Supports are stiff linear springs over their patches, so reactions are integrated from
the solved displacement. Three nested grids (4h, 2h, h) are solved by conjugate gradients with a multigrid
preconditioner. Because each grid's functions contain the coarser grid's, the external work can only rise with
refinement: a fall means the analysis is wrong, and is refused. The largest displacement is the solved field's own, on
faces, edges and inside, not the largest at the mesh's corners. It and the pull on supports that cannot pull are
sampled over the stated Poisson range. Cell-average strain guards against gross violation of small-deformation theory.

Units are mm, N, MPa and N*mm throughout; every vector is in the mesh's own frame. Forces, points and lever arms are
used and returned unrounded.

request: body {id}; mesh {vertices, faces}; material {name, modulus_mpa, modulus_range_mpa, poisson_ratio, poisson_range,
modulus_basis: 'dense' | 'effective', source}; print {build_direction, infill_percent}; temperature {service_c,
modulus_valid_c}; supports [{name, patch, constrain: 'all' | 'normal', can_pull}]; loads [{name, patch, force_n,
point_mm}]; optionally max_displacement_mm, tolerance, budget {max_dof, max_seconds}. A patch is {'faces': [ids]} or
{'triangles': (k, 3, 3)} lying on the solid's surface and wound like it.

result: status 'ok' or 'refused' (then refusal {code, message, details}). Only 'ok' carries a displacement to use; what a
refusal had already measured (levels, reactions) is kept as diagnostics. body.geometry_sha256 is of the vertices as
little-endian float64 followed by the faces as little-endian int64, both as given: compare it with the printed body's.
"""
from concurrent.futures import ThreadPoolExecutor
import copy
import hashlib
import math
import time

import numpy as np
import scipy.sparse as sp
import scipy.sparse.linalg as sla
from scipy.linalg.lapack import dtrtri
from scipy.ndimage import maximum_filter
from scipy.optimize import nnls
from scipy.sparse.csgraph import connected_components
from scipy.special import roots_jacobi, roots_legendre
from threadpoolctl import threadpool_limits

SCHEMA = 'structural-screen/1'
MAX_FACES = 250_000          # as geometry.mesh
MAX_PIECES = 600_000         # triangles after clipping to the finest grid
MAX_PATCHES = 32
DOF = (3_000, 120_000, 300_000)      # smallest accepted, default and largest budget: unknowns on the finest grid
SECONDS = (1.0, 120.0, 200.0)        # the same for wall time: on THREADS threads this stays inside worker.py's 900 s of CPU
THREADS = 4                  # parallel row and cell batches
TOLERANCE = (0.10, 0.20)     # default and largest accepted estimated mesh error, relative
# The finest cells a feature must span. One quadratic cell bends as a wall does, but the two sides of a gap that share a
# cell move as if glued. Both are floors: whether the answer has settled is then judged on the three grids.
SPAN = {'wall': 0.75, 'gap': 1.5}
WALL_ANGLE = 30.0            # faces within this many degrees of parallel make a wall or a gap; wider is a wedge
SUPPORT_LAYER = 1e-3         # a support is as stiff as a layer of the material this fraction of its patch's width, or the part's depth on it, thick
SUPPORT_SHARE = 0.02         # more of the work than this going into those springs means they are not rigid supports
MECHANISM = 1e-7             # rigid-motion stiffness, relative to the stiffest motion, below which the part is loose
EMPTY = 1e-8                 # stiffness given to the empty part of a cut cell, relative to the material's
PULL_SHARE = 0.05            # a support that cannot pull may carry at most this share of its normal force as pull
IDLE = 2e-4                  # pull that push cancels within one support is only the grid's rounding under this fraction of the applied force
BALANCE = 1e-6               # reactions balance the applied forces and moments to this, relative; a support pulling on the whole by more is pulling
SMALL = 0.05                 # linear theory is kept to displacements under this fraction of the part's diagonal
FIRST_ORDER = 0.5            # the change is never expected to shrink faster than this: sharp inside corners allow no better
SLOW = 0.75                  # and it must shrink to at most this fraction of the last one
POISSON_STEP = (0.15, 0.04)  # the Poisson range is solved at least this closely, and looked at between the solutions this closely
SAFETY = 1.25                # on the extrapolated mesh error, as the grid convergence index does for three grids
FULL = 2 * math.sqrt(2)      # the zeroth moment of a whole cell
NEAR = 0.9                   # points moving at least this share of the largest displacement show how fast it settles
PEAK = 1e-6                  # the largest displacement is found to this, relative
PEAK_PIECES = 200_000        # triangles looked at in one round of finding it; what they may still hide is added to the range
NARROW = 'A slot or neck under about four of the finest cells is the usual cause: raise budget.max_dof, or simplify the part.'
LIMITATIONS = (
    'Displacement only. No stress, strength, fatigue or safety factor is computed, and none may be inferred.',
    'One static load case with every listed load acting together; no impact, vibration, buckling or self weight.',
    'Linear elastic, isotropic material. Layer direction, infill and temperature enter only through the stated modulus range.',
    'The 5% displacement and cell-average deformation cutoffs are numerical screening rules. Local peaks, small-strain material limits and nonlinear behaviour still require separate checks.',
    'Creep is not modelled: a plastic part under a sustained load keeps moving past this displacement.',
    'Supports are rigid ground held over their whole patch: no friction, lift-off, screw or adhesive compliance.',
    'A support that cannot pull may still pull on part of its patch by up to 5% of its own force, or 0.02% of the load, and what letting go there would add is not in the range.',
    'Small-displacement theory: a thin plate held on all sides that moves more than about half its thickness is stiffer than this.',
)


class Refusal(Exception):
    """The screen will not give a displacement. `code` is stable; `details` holds what was measured."""

    def __init__(self, code, message, **details):
        super().__init__(message)
        self.code, self.message, self.details = code, message, details


# ---------------------------------------------------------------- reference cell: ordered Legendre and quadratic bases

_NORMALIZATION = np.sqrt(np.arange(5) + 0.5)


def _legendre(x):
    """Degrees 0 through 4, with the same evaluation order as the Legendre recurrence."""
    x = np.asarray(x, dtype=float)
    p = np.empty((*x.shape, 5))
    p[..., 0] = 1
    p[..., 1] = x
    p[..., 2] = -0.5 + (1.5 * x) * x
    u = (5 / 3) * x
    p[..., 3] = -0.5 * u + (-2 / 3 + u * x * 1.5) * x
    v = 1.75 * x
    w = -0.75 + v * x * (5 / 3)
    p[..., 4] = -0.5 * w + (-v * (2 / 3) + w * x * 1.5) * x
    p *= _NORMALIZATION
    return p


def _legendre_integral(x):
    """Exact integrals from -1 to x of orthonormal Legendre polynomials P_0..P_4, closed-form vectorized."""
    x = np.asarray(x, dtype=np.float64)
    x2 = x * x
    out = np.empty((*x.shape, 5), dtype=np.float64)
    out[..., 0] = _NORMALIZATION[0] * (x + 1.0)
    out[..., 1] = _NORMALIZATION[1] * (0.5 * x2 - 0.5)
    out[..., 2] = _NORMALIZATION[2] * x * (0.5 * x2 - 0.5)
    out[..., 3] = _NORMALIZATION[3] * ((0.625 * x2 - 0.75) * x2 + 0.125)
    out[..., 4] = _NORMALIZATION[4] * x * ((0.875 * x2 - 1.25) * x2 + 0.375)
    return out


def _shape(x):
    return np.stack([x * (x - 1) / 2, 1 - x * x, x * (x + 1) / 2], -1)


def _shape_slope(x):
    return np.stack([x - 0.5, -2 * x, x + 0.5], -1)


def _tensor(a, b, c):
    """Three (..., n) one-axis factors as one (..., n^3) product, x slowest."""
    return (a[..., :, None, None] * b[..., None, :, None] * c[..., None, None, :]).reshape(*a.shape[:-1], -1)


def _tables():
    x, w = roots_legendre(8)
    basis, moments = (_shape(x), _shape_slope(x)), _legendre(x)
    axis = {(p, q): np.einsum('g,ga,gb,gm->abm', w, basis[p], basis[q], moments) for p in (0, 1) for q in (0, 1)}
    # products[i, j][a, b, m]: the product of node a's derivative along i and node b's along j, in Legendre moments
    products = {(i, j): np.einsum('adm,ben,cfo->abcdefmno', *(axis[int(i == d), int(j == d)] for d in range(3))).reshape(27, 27, 125)
                for i in range(3) for j in range(3)}
    mass = np.einsum('adm,ben,cfo->abcdefmno', *[axis[0, 0]] * 3).reshape(27, 27, 125)
    # A half cell's moments in terms of its parent's, for each side
    halves = np.stack([np.einsum('g,gm,gn->mn', w, _legendre((x + side) / 2), moments) for side in (-1, 1)])
    # A triangle rule exact to degree 13: the highest any clipped triangle's moments reach
    u, wu = roots_jacobi(7, 1, 0)
    v, wv = roots_legendre(7)
    s = np.repeat((1 + u) / 2, 7)
    t = np.tile((1 + v) / 2, 7) * (1 - s)
    return products, mass, halves, np.stack([1 - s - t, s, t], -1), np.outer(wu, wv).ravel() / 4


PRODUCTS, MASS, HALVES, RULE, RULE_WEIGHTS = _tables()
OFFSETS = np.stack(np.meshgrid(*[np.arange(3)] * 3, indexing='ij'), -1).reshape(27, 3)
CHILDREN = np.stack([np.einsum('am,bn,co->abcmno', HALVES[i], HALVES[j], HALVES[k]).reshape(125, 125)
                     for i in (0, 1) for j in (0, 1) for k in (0, 1)])


def _controls():
    """A polynomial never leaves the hull of its Bernstein control points, so the longest of them bounds a displacement.
    For a triangle within a cell, where a quadratic cell's displacement has degree 6: the 28 points that fix it and the
    controls from its values there. For a cell: the controls from its 27 nodes."""
    power = np.array([(a, b, 6 - a - b) for a in range(7) for b in range(7 - a)])
    ways = [math.factorial(6) / math.prod(map(math.factorial, p)) for p in power.tolist()]
    axis = np.array([[1, 0, 0], [-0.5, 2, -0.5], [0, 0, 1]])
    return power / 6, np.linalg.inv(ways * np.prod((power[:, None] / 6) ** power, -1)), np.kron(np.kron(axis, axis), axis)


LATTICE, TRIANGLE_CONTROLS, CELL_CONTROLS = _controls()
QUARTERS = np.array([[[2, 0, 0], [1, 1, 0], [1, 0, 1]], [[1, 1, 0], [0, 2, 0], [0, 1, 1]], [[1, 0, 1], [0, 1, 1], [0, 0, 2]], [[1, 1, 0], [0, 1, 1], [1, 0, 1]]]) / 2
INSIDE = np.stack(np.meshgrid(*[np.linspace(-1, 1, 9)] * 3, indexing='ij'), -1).reshape(-1, 3)
INSIDE_BASIS = _tensor(*(_shape(INSIDE[:, i]) for i in range(3)))


def _gradient_table():
    """Legendre coefficients of the 27 shape-function derivatives in each reference direction."""
    x, w = roots_legendre(6)
    terms = [np.einsum('g,ga,gm->am', w, basis(x), _legendre(x)) for basis in (_shape, _shape_slope)]
    return np.stack([np.einsum('am,bn,co->abcmno', *(terms[int(d == i)] for d in range(3))).reshape(27, 125)
                     for i in range(3)]).reshape(81, 125)


GRADIENTS = _gradient_table()


def _mean_gradients(level):
    # Integrate only the physical part of each cut cell. Ignore empty numerical slivers where the
    # stabilising fictitious material is at least as important as the solid. dx/dxi = h/2.
    active = level.moments[:, 0] > FULL * EMPTY
    moments = level.moments[active]
    weights = (moments @ GRADIENTS.T) * (2 / (level.h * FULL * moments[:, :1]))
    return level.link[active], weights.reshape(-1, 3, 27)


def _linearity(means, displacement, scale):
    """A large mean is sufficient to refuse. Small cell means cannot certify small local peaks."""
    nodes, derivative = means
    gradient = (derivative @ displacement[nodes]) * scale
    transpose = gradient.transpose(0, 2, 1)
    strain = (gradient + transpose) / 2
    # The quadratic term discarded by linearisation can be large in nearly pure rotation.
    quadratic = (gradient @ transpose) / 2
    return np.array([np.abs(np.linalg.eigvalsh(strain)).max(), np.linalg.eigvalsh(quadratic).max()])


def _elastic(modulus, poisson):
    """The cell stiffness as a linear map from its moments, for unit cell size."""
    lam = modulus * poisson / ((1 + poisson) * (1 - 2 * poisson))
    mu = modulus / (2 * (1 + poisson))
    out = np.zeros((27, 3, 27, 3, 125))
    trace = PRODUCTS[0, 0] + PRODUCTS[1, 1] + PRODUCTS[2, 2]
    for i in range(3):
        for j in range(3):
            out[:, i, :, j] += lam * PRODUCTS[i, j] + mu * PRODUCTS[j, i]
        out[:, i, :, i] += mu * trace
    return out.reshape(6561, 125) / 2


# ---------------------------------------------------------------- request

def _number(value, name, low=-math.inf, high=math.inf, open_low=False):
    good = isinstance(value, (int, float, np.integer, np.floating)) and not isinstance(value, bool) and math.isfinite(value)
    if not good or value < low or value > high or (open_low and value == low):
        limits = f' {"above" if open_low else "from"} {low:g}' if low > -math.inf else ''
        raise Refusal('bad-request', f'{name} must be a finite number{limits}{f" up to {high:g}" if high < math.inf else ""}.')
    return float(value)


def _vector(value, name):
    if not isinstance(value, (list, tuple, np.ndarray)) or len(value) != 3:
        raise Refusal('bad-request', f'{name} must be three finite numbers.')
    return np.array([_number(v, name) for v in value])


def _range(value, name, inside, low, high, open_low=False):
    if not isinstance(value, (list, tuple, np.ndarray)) or len(value) != 2:
        raise Refusal('bad-request', f'{name} must be [low, high].')
    lo, hi = (_number(v, name, low, high, open_low) for v in value)
    if not lo <= inside <= hi:
        raise Refusal('bad-request', f'{name} must contain {inside:g}, in [low, high] order.')
    return [lo, hi]


def _section(parent, key, kind=dict):
    value = parent.get(key)
    if not isinstance(value, kind) or not value:
        raise Refusal('bad-request', f'"{key}" is missing or is not a {"list" if kind is list else "dictionary"}.')
    return value


def _text(value, name):
    if not isinstance(value, str) or not value.strip() or len(value) > 500:
        raise Refusal('bad-request', f'{name} must be a short text.')
    return value


def _assumptions(request):
    """Material, print and temperature, each stated by the caller: none has a default."""
    m, p, t = (_section(request, k) for k in ('material', 'print', 'temperature'))
    modulus = _number(m.get('modulus_mpa'), 'material.modulus_mpa', 0, 1e6, open_low=True)
    poisson = _number(m.get('poisson_ratio'), 'material.poisson_ratio', 0, 0.45)
    basis = m.get('modulus_basis')
    if basis not in ('dense', 'effective'):
        raise Refusal('bad-request', 'material.modulus_basis must be "dense" (solid printed material) or "effective" (the part as printed, infill included).')
    direction = _vector(p.get('build_direction'), 'print.build_direction')
    if np.linalg.norm(direction) == 0:
        raise Refusal('bad-request', 'print.build_direction must not be zero.')
    infill = _number(p.get('infill_percent'), 'print.infill_percent', 0, 100)
    if infill < 100 and basis == 'dense':
        raise Refusal('modulus-does-not-cover-print', f'At {infill:g}% infill the part is softer than solid material, and the solid is analysed as filled: give an effective modulus.')
    service = _number(t.get('service_c'), 'temperature.service_c', -273.15, 1000)
    valid = t.get('modulus_valid_c')
    if not isinstance(valid, (list, tuple, np.ndarray)) or len(valid) != 2:
        raise Refusal('bad-request', 'temperature.modulus_valid_c must be [low, high].')
    valid = [_number(v, 'temperature.modulus_valid_c') for v in valid]
    if not valid[0] <= service <= valid[1]:
        raise Refusal('modulus-does-not-cover-temperature', f'The modulus is stated for {valid[0]:g} to {valid[1]:g} C, and the part is used at {service:g} C.')
    return {
        'material': {'name': _text(m.get('name'), 'material.name'), 'modulus_mpa': modulus,
                     'modulus_range_mpa': _range(m.get('modulus_range_mpa'), 'material.modulus_range_mpa', modulus, 0, 1e6, True),
                     'poisson_ratio': poisson, 'poisson_range': _range(m.get('poisson_range'), 'material.poisson_range', poisson, 0, 0.45),
                     'modulus_basis': basis, 'source': _text(m.get('source'), 'material.source')},
        'print': {'build_direction': (direction / np.linalg.norm(direction)).tolist(), 'infill_percent': infill},
        'temperature': {'service_c': service, 'modulus_valid_c': valid},
    }


# ---------------------------------------------------------------- the solid

def _solid(mesh):
    """Vertices, faces and identity of exactly one closed, outward-wound, connected solid (it may have inner voids)."""
    try:
        given_v, given_f = np.asarray(mesh.get('vertices'), dtype='<f8'), np.asarray(mesh.get('faces'))
    except (TypeError, ValueError):
        raise Refusal('bad-request', 'mesh.vertices and mesh.faces must be numeric arrays.') from None
    if given_v.ndim != 2 or given_v.shape[1] != 3 or given_f.ndim != 2 or given_f.shape[1] != 3 or given_f.dtype.kind not in 'iu':
        raise Refusal('bad-request', 'mesh.vertices must be (n, 3) numbers and mesh.faces (m, 3) whole numbers.')
    if not 4 <= len(given_f) <= MAX_FACES or len(given_v) > 3 * MAX_FACES:
        raise Refusal('bad-request', f'The mesh must have 4 to {MAX_FACES} faces.', faces=len(given_f))
    given_f = given_f.astype('<i8')
    if not np.isfinite(given_v).all() or given_f.min() < 0 or given_f.max() >= len(given_v):
        raise Refusal('bad-request', 'The mesh has a non-finite vertex or a face naming a vertex that is not there.')
    digest = hashlib.sha256(given_v.tobytes() + given_f.tobytes()).hexdigest()
    # Only identical vertices are one vertex (an STL repeats them); nothing is moved to close a crack.
    v, same = np.unique(given_v + 0.0, axis=0, return_inverse=True)
    f = same.reshape(-1)[given_f]
    real = (f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 2] != f[:, 0])
    edges = np.concatenate([f[real][:, [0, 1]], f[real][:, [1, 2]], f[real][:, [2, 0]]])
    key, back = edges[:, 0] * len(v) + edges[:, 1], edges[:, 1] * len(v) + edges[:, 0]
    if len(np.unique(key)) != len(key) or not np.array_equal(np.sort(key), np.sort(back)):
        raise Refusal('not-a-solid', 'The surface is open, badly wound or has an edge shared by more than two faces.',
                      open_or_repeated_edges=int(len(key) - np.isin(key, back).sum() + len(key) - len(np.unique(key))))
    # Shells: faces joined through shared edges
    faces = np.flatnonzero(real)
    owner = np.tile(np.arange(len(faces)), 3)
    order, mate = np.argsort(key), np.argsort(back)
    links = sp.coo_array((np.ones(len(key), np.int8), (owner[order], owner[mate])), shape=(len(faces),) * 2)
    count, shell = connected_components(links, directed=False)
    tri = v[f[real]] - v.mean(0)
    volumes = np.bincount(shell, np.einsum('ij,ij->i', tri[:, 0], np.cross(tri[:, 1], tri[:, 2])) / 6, count)
    solids = int((volumes > 0).sum())
    if solids != 1:
        raise Refusal('not-one-solid', f'The mesh holds {solids} separate solids; the screen takes exactly one connected solid.' if solids
                      else 'The surface encloses no volume: it is wound inside out.', shells=count, shell_volumes_mm3=np.sort(volumes)[::-1][:8].tolist())
    area = float(np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1).sum() / 2)
    lo, hi = v[f[real]].reshape(-1, 3).min(0), v[f[real]].reshape(-1, 3).max(0)
    return {'triangles': given_v[given_f], 'lo': lo, 'hi': hi, 'diagonal': float(np.linalg.norm(hi - lo)),
            'volume': float(volumes.sum()), 'area': area, 'voids': count - 1, 'sha256': digest}


def _patch(entry, solid, where):
    """A support's or load's triangles with its area, centroid, mean normal and second moments, all exact."""
    patch = _section(entry, 'patch')
    if set(patch) == {'faces'}:
        try:
            ids = np.asarray(patch['faces'])
            good = ids.ndim == 1 and ids.dtype.kind in 'iu' and len(ids) and ids.min() >= 0 and ids.max() < len(solid['triangles'])
        except (TypeError, ValueError):
            good = False
        if not good or len(np.unique(ids)) != len(ids):
            raise Refusal('bad-patch', f'{where}: patch.faces must list existing mesh faces, each once.')
        tri = solid['triangles'][ids]
    elif set(patch) == {'triangles'}:
        try:
            tri = np.asarray(patch['triangles'], float)
        except (TypeError, ValueError):
            tri = np.empty(0)
        if tri.ndim != 3 or tri.shape[1:] != (3, 3) or not 0 < len(tri) <= MAX_FACES or not np.isfinite(tri).all():
            raise Refusal('bad-patch', f'{where}: patch.triangles must be (k, 3, 3) finite coordinates.')
    else:
        raise Refusal('bad-patch', f'{where}: a patch is either {{"faces": [...]}} or {{"triangles": [...]}}.')
    cross = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]) / 2
    a = np.linalg.norm(cross, axis=1)
    area = float(a.sum())
    if area <= 1e-12 * solid['area']:
        raise Refusal('degenerate-patch', f'{where}: the patch has no area.')
    centroid = (tri.mean(1) * a[:, None]).sum(0) / area
    r = tri - centroid
    total = r.sum(1)
    second = (np.einsum('t,tki,tkj->ij', a, r, r) + np.einsum('t,ti,tj->ij', a, total, total)) / 12
    spread = np.sqrt(np.maximum(np.linalg.eigvalsh(second), 0) * 12 / area)      # a rectangle's own sides, smallest first
    if spread[1] < 1e-6 * solid['diagonal']:
        raise Refusal('degenerate-patch', f'{where}: the patch is a line, so it cannot carry a moment.')
    normal = cross.sum(0) / area
    return {'tri': tri, 'area': area, 'centroid': centroid, 'second': second, 'width': float(spread[1]),
            'normal': normal, 'flat': float(np.linalg.norm(normal))}


def _entries(request, solid):
    names, supports, loads = set(), [], []
    for key, out in (('supports', supports), ('loads', loads)):
        listed = _section(request, key, list)
        if len(listed) > MAX_PATCHES:
            raise Refusal('bad-request', f'At most {MAX_PATCHES} {key}.')
        for i, entry in enumerate(listed):
            if not isinstance(entry, dict):
                raise Refusal('bad-request', f'{key}[{i}] must be a dictionary.')
            name = _text(entry.get('name'), f'{key}[{i}].name')
            if name in names:
                raise Refusal('bad-request', f'"{name}" names two patches.')
            names.add(name)
            out.append({'name': name, **_patch(entry, solid, name)})
            if key == 'loads':
                force, point = _vector(entry.get('force_n'), f'{name}: force_n'), _vector(entry.get('point_mm'), f'{name}: point_mm')
                arm = point - out[-1]['centroid']
                out[-1].update(force=force, point=point, arm=arm, moment=np.cross(arm, force))
                # Minimum-norm linear traction with the prescribed resultant and moment.
                second = out[-1]['second']
                out[-1]['twist'] = np.linalg.solve(np.trace(second) * np.eye(3) - second, out[-1]['moment'])
                if entry.get('compression_only'):
                    # Linear pressure reaches its extremes at triangle vertices.
                    patch = out[-1]
                    traction = force / patch['area'] + np.cross(patch['twist'], patch['tri'] - patch['centroid'])
                    if np.max(traction @ patch['normal']) > 1e-9 * np.linalg.norm(force) / patch['area']:
                        raise Refusal('load-would-lift', f'{name}: the linear pressure would pull on part of the seat. '
                                      'Partial contact needs separate reactions or a different bearing footprint.')
                continue
            if entry.get('constrain') not in ('all', 'normal'):
                raise Refusal('bad-request', f'{name}: constrain must be "all" (bonded) or "normal" (held only square to its face).')
            if not isinstance(entry.get('can_pull'), bool):
                raise Refusal('bad-request', f'{name}: can_pull must say whether this support can hold the part against being pulled off (true or false).')
            if out[-1]['flat'] < 0.999 and entry['constrain'] == 'normal':
                raise Refusal('ambiguous-constraint', f'{name}: a "normal" support needs one flat patch; over a curved one the facets would hold the part in directions the real surface does not.')
            n = out[-1]['normal'] / max(out[-1]['flat'], 1e-30)
            out[-1].update(constrain=entry['constrain'], can_pull=entry['can_pull'], hold=np.eye(3) if entry['constrain'] == 'all' else np.outer(n, n))
    if not any(np.linalg.norm(l['force']) > 0 for l in loads):
        raise Refusal('bad-request', 'Every load is zero.')
    return supports, loads


def _skew(r):
    return np.array([[0, -r[2], r[1]], [r[2], 0, -r[0]], [-r[1], r[0], 0]])


def _held(supports, solid):
    """Whether the supports stop every rigid motion; the loosest motion's stiffness relative to the stiffest."""
    centre, size = (solid['lo'] + solid['hi']) / 2, solid['diagonal'] / 2
    gram = np.zeros((6, 6))
    for s in supports:
        # u = t + w x r over the patch, exactly: r = (centroid - centre) + q, with q's second moment known
        move = np.hstack([np.eye(3), -_skew((s['centroid'] - centre) / size)])
        gram += move.T @ s['hold'] @ move * s['area'] / math.sqrt(s['area'])
        # eigh returns each principal direction in a column. Pairing rows with the
        # eigenvalues made the same three restraints lose a rotation after a quarter turn.
        moments, axes = np.linalg.eigh(s['second'])
        for value, axis in zip(moments, axes.T):
            turn = np.hstack([np.zeros((3, 3)), -_skew(axis / size)])
            gram += turn.T @ s['hold'] @ turn * max(value, 0) / math.sqrt(s['area'])
    values, vectors = np.linalg.eigh(gram)
    ratio = float(values[0] / values[-1])
    if ratio < MECHANISM:
        loose = [v for value, v in zip(values, vectors.T) if value < MECHANISM * values[-1]]
        raise Refusal('underconstrained', f'The supports leave the part free to move as a rigid body in {len(loose)} way{"s" if len(loose) > 1 else ""}.',
                      loose_motions=[{'translation': v[:3].tolist(), 'rotation_about_centre': v[3:].tolist()} for v in loose], stiffness_ratio=ratio)
    return ratio


# ---------------------------------------------------------------- triangles on the grid

def _clip(tri, parent):
    """Triangles in cell units cut at every whole-number plane, so each piece lies in one cell. Winding is kept."""
    for axis in range(3):
        done, owners = [], []
        while len(tri):
            x = tri[:, :, axis]
            lo, hi = np.floor(x.min(1)), np.ceil(x.max(1))
            whole = hi - lo <= 1
            done.append(tri[whole])
            owners.append(parent[whole])
            tri, parent, lo, hi = tri[~whole], parent[~whole], lo[~whole], hi[~whole]
            if len(tri) + sum(map(len, done)) > MAX_PIECES:
                raise Refusal('over-budget', f'The surface is too detailed: over {MAX_PIECES} pieces on the analysis grid.')
            if not len(tri):
                break
            plane = np.floor((lo + hi) / 2)
            side = np.sign(tri[:, :, axis] - plane[:, None])
            on = (side == 0).any(1)                                    # one corner on the plane, the others either side
            alone = np.where(on, np.argmax(side == 0, 1), np.argmax(side == -np.sign(side.sum(1))[:, None], 1))
            tri = np.take_along_axis(tri, ((alone[:, None] + np.arange(3)) % 3)[:, :, None], 1)
            off = tri[:, :, axis] - plane[:, None]

            def cross(pick, a, b):
                share = (off[pick, a] / (off[pick, a] - off[pick, b]))[:, None]
                point = tri[pick, a] + share * (tri[pick, b] - tri[pick, a])
                point[:, axis] = plane[pick]
                return point
            t, p = tri[on], cross(on, 1, 2)
            q, m, n = tri[~on], cross(~on, 0, 1), cross(~on, 0, 2)
            tri = np.concatenate([np.stack(c, 1) for c in ((t[:, 0], t[:, 1], p), (t[:, 0], p, t[:, 2]), (q[:, 0], m, n), (m, q[:, 1], q[:, 2]), (m, q[:, 2], n))])
            parent = np.concatenate([parent[on]] * 2 + [parent[~on]] * 3)
        tri, parent = np.concatenate(done), np.concatenate(owners)
    return tri, parent


class _Pieces:
    """Triangles laid over the grid: each clipped piece, its cell, unit normal, area (cell units) and parent."""

    def __init__(self, triangles, origin, h):
        x = (triangles - origin) / h
        near = np.round(x)
        x = np.where(np.abs(x - near) < 1e-6, near, x)                  # no slivers a millionth of a cell thick
        self.tri, self.parent = _clip(x, np.arange(len(x)))
        # A triangle this narrow is export rounding along an edge: its normal says nothing about the surface
        edge = np.linalg.norm(x - np.roll(x, 1, axis=1), axis=2).max(1)
        self.broad = (np.linalg.norm(np.cross(x[:, 1] - x[:, 0], x[:, 2] - x[:, 0]), axis=1) > 1e-3 * edge * edge)[self.parent]
        self.vector = np.cross(self.tri[:, 1] - self.tri[:, 0], self.tri[:, 2] - self.tri[:, 0]) / 2
        self.area = np.linalg.norm(self.vector, axis=1)
        self.keep(self.area > 1e-14)
        self.normal = self.vector / self.area[:, None]
        self.centre = self.tri.mean(1)
        low = self.tri.min(1)
        flat = (low == self.tri.max(1)) & (low == np.floor(low))         # lying in a grid plane: the solid's side of it
        self.cell = np.floor(low).astype(np.int64) - (flat & (self.normal > 0))

    def keep(self, which):
        for name, value in vars(self).items():
            setattr(self, name, value[which])

    def chunks(self, size=2000):
        """Slices with their quadrature points in the cell's own -1..1 coordinates."""
        for start in range(0, len(self.tri), size):
            part = slice(start, start + size)
            yield part, 2 * (np.einsum('qk,pki->pqi', RULE, self.tri[part]) - self.cell[part][:, None]) - 1


def _columns(pieces, dims):
    """The cells the surface passes through and the whole cells inside it, along lines in x through each column of
    cells: beyond a cut cell, the pieces still to come in its column say whether the line is inside the solid."""
    cell = pieces.cell
    if cell.min() < 0 or (cell >= dims).any():
        raise Refusal('not-a-solid', 'The surface leaves its own bounds.')
    cut, which = np.unique((cell[:, 1] * dims[2] + cell[:, 2]) * dims[0] + cell[:, 0], return_inverse=True)
    column = cut // dims[0]
    first = np.flatnonzero(np.r_[True, column[1:] != column[:-1]])
    size = np.diff(np.r_[first, len(cut)])

    def beyond(amount):
        """For each cut cell, the sum of `amount` over the cut cells after it in its column."""
        running = np.cumsum(amount, 0)
        ends = running[first + size - 1]
        return np.repeat(ends, size, 0) - running
    crossing = np.bincount(which, pieces.vector[:, 0])
    inside = beyond(crossing)
    gap = np.r_[(column[1:] == column[:-1]) & (np.diff(cut) > 1), False]
    turns = np.round(inside[gap])
    if np.abs(np.add.reduceat(crossing, first)).max() > 1e-6 or (np.abs(inside[gap] - turns) > 1e-6).any() or not np.isin(turns, (0, 1)).all():
        raise Refusal('not-a-solid', 'The surface passes through itself: some of the volume is counted twice or not at all.')
    run = np.flatnonzero(gap & (inside > 0.5))
    length = cut[run + 1] - cut[run] - 1
    whole = np.repeat(cut[run] + 1 - (np.cumsum(length) - length), length) + np.arange(length.sum())
    key = np.r_[cut, whole]
    return np.stack([key % dims[0], key // dims[0] // dims[2], key // dims[0] % dims[2]], -1), which, beyond


def _measure(pieces, cells, which, beyond):
    """Every cell's moments: a cut cell's integral is taken over its own pieces and all of those after it in its column."""
    count = int(which.max()) + 1
    own, wall = np.zeros((count, 125)), np.zeros((count, 25))
    for part, at in pieces.chunks():
        flux = 4 * pieces.vector[part][:, 0, None] * RULE_WEIGHTS
        yz = flux[:, :, None] * (_legendre(at[:, :, 1])[..., :, None] * _legendre(at[:, :, 2])[..., None, :]).reshape(*flux.shape, 25)
        add = sp.csr_array((np.ones(len(at)), which[part], np.arange(len(at) + 1)), shape=(len(at), count)).T
        own += add @ (_legendre_integral(at[:, :, 0]).transpose(0, 2, 1) @ yz).reshape(-1, 125)
        wall += add @ yz.sum(1)
    own[:, :25] += math.sqrt(2) * beyond(wall)
    share = own[:, 0] / FULL
    if share.min() < -1e-6 or share.max() > 1 + 1e-6:
        raise Refusal('not-a-solid', 'The surface passes through itself: some of the volume is counted twice or not at all.')
    own[share <= 0] = 0
    moments = np.zeros((len(cells), 125))
    moments[:, 0] = FULL
    moments[:count] = own                                              # kept however little of the cell is solid: patches reach there too
    return moments


def _key(at, dims):
    return (at[..., 0] * dims[1] + at[..., 1]) * dims[2] + at[..., 2]


def _find(keys, order, wanted):
    """Positions of `wanted` in `keys` (sorted by `order`), and which are really there."""
    at = np.minimum(np.searchsorted(keys[order], wanted), len(keys) - 1)
    found = order[at]
    return found, keys[found] == wanted


def _grid(solid, h):
    # Whole numbers of the coarsest cell, 4h, so the three grids nest
    dims = 4 * np.maximum(np.ceil((solid['hi'] - solid['lo']) / (4 * h) - 1e-9), 1).astype(np.int64)
    pieces = _Pieces(solid['triangles'], solid['lo'], h)
    cells, *column = _columns(pieces, dims)
    nodes = len(np.unique(_key(2 * cells[:, None] + OFFSETS, 2 * dims + 1)))
    return {'h': h, 'dims': dims, 'pieces': pieces, 'cells': cells, 'column': column, 'dof': 3 * nodes}


def _finest(solid, max_dof, clock):
    """The finest grid that fits the budget."""
    h = max((24 * solid['volume'] / max_dof) ** (1 / 3), (24 * solid['area'] / max_dof) ** 0.5, solid['diagonal'] / 2000)
    best = None
    for _ in range(8):
        clock('choosing the grid')
        grid = _grid(solid, h)
        if grid['dof'] <= max_dof and (best is None or h < best['h']):
            best = grid
        if best is grid and grid['dof'] > 0.75 * max_dof:
            break
        smaller = h * (grid['dof'] / (0.9 * max_dof)) ** (1 / 2.5)
        if best is not None and smaller >= best['h']:
            break
        h = smaller
    if best is None:
        raise Refusal('over-budget', 'No analysis grid fits the budget for this part.', max_dof=max_dof)
    best['on'], beyond = best.pop('column')                             # each piece's cell, by its place in cells
    best['moments'] = _measure(best['pieces'], best['cells'], best['on'], beyond)
    return best


def _nearest(origin, direction, normal, target, reach, facing, most=200_000_000):
    """Distance along each short ray (cell units) to the nearest target piece whose normal is near parallel to the
    ray's own `normal` (facing 1) or near opposite to it (facing -1), infinity where there is none within reach; and
    how many there are."""
    near, found = np.full(len(origin), np.inf), np.zeros(len(origin), np.int64)
    base = target.cell.min(0)
    dims = target.cell.max(0) - base + 1
    key = _key(target.cell - base, dims)
    order = np.argsort(key, kind='stable')
    key = key[order]
    end = origin + reach * direction
    lo, hi = np.floor(np.minimum(origin, end) - 1e-3).astype(np.int64), np.floor(np.maximum(origin, end) + 1e-3).astype(np.int64)
    parallel, done = math.cos(math.radians(WALL_ANGLE)), 0
    corner, e1, e2 = target.tri[:, 0], target.tri[:, 1] - target.tri[:, 0], target.tri[:, 2] - target.tri[:, 0]
    for step in np.ndindex(*(hi - lo).max(0) + 1):
        at = lo + step
        rays = np.flatnonzero(((at <= hi) & (at >= base) & (at - base < dims)).all(1))
        wanted = _key(at[rays] - base, dims)
        first = np.searchsorted(key, wanted)
        count = np.searchsorted(key, wanted, side='right') - first
        done += int(count.sum())
        if done > most:
            raise Refusal('over-budget', 'The surface is too detailed to check for thin walls within the budget.')
        block = np.cumsum(count) // 1_000_000                       # about a million ray and piece pairs at once
        for b in np.unique(block[count > 0]):
            pick = np.flatnonzero((block == b) & (count > 0))
            n = count[pick]
            ray = np.repeat(rays[pick], n)
            hit = order[np.repeat(first[pick] - (np.cumsum(n) - n), n) + np.arange(n.sum())]
            keep = facing * np.einsum('ij,ij->i', normal[ray], target.normal[hit]) > parallel
            ray, hit = ray[keep], hit[keep]
            d = direction[ray]
            p = np.cross(d, e2[hit])
            det = np.einsum('ij,ij->i', e1[hit], p)
            with np.errstate(divide='ignore', invalid='ignore'):
                s = origin[ray] - corner[hit]
                u = np.einsum('ij,ij->i', s, p) / det
                q = np.cross(s, e1[hit])
                v = np.einsum('ij,ij->i', d, q) / det
                t = np.einsum('ij,ij->i', e2[hit], q) / det
                ok = (u >= -1e-7) & (v >= -1e-7) & (u + v <= 1 + 1e-7) & (t >= -1e-6) & (t <= reach)
            np.minimum.at(near, ray[ok], t[ok])
            found += np.bincount(ray[ok], minlength=len(origin))
    return near, found


def _thin(grid, solid):
    """Refuse when any wall or gap is under the cells it must span, naming the thinnest."""
    pieces, out = copy.copy(grid['pieces']), {}
    pieces.keep(pieces.broad)
    for kind, sign in (('wall', -1), ('gap', 1)):
        near, _ = _nearest(pieces.centre, sign * pieces.normal, pieces.normal, pieces, SPAN[kind], -1)
        i = int(np.argmin(near))
        out[kind] = None if np.isinf(near[i]) else {'mm': float(max(near[i], 0) * grid['h']), 'at_mm': (solid['lo'] + grid['h'] * pieces.centre[i]).tolist()}
    found = {k: v for k, v in out.items() if v}
    if found:
        kind = min(found, key=lambda k: found[k]['mm'] / SPAN[k])
        raise Refusal('unresolved-thin-feature', f'A {kind} {found[kind]["mm"]:.3g} mm across needs cells of {found[kind]["mm"] / SPAN[kind]:.3g} mm or less, and the finest grid the budget allows '
                      f'is {grid["h"]:.3g} mm. Raise budget.max_dof, or remove the feature if it carries no load.', cell_mm=grid['h'], needed_cell_mm=found[kind]['mm'] / SPAN[kind], **found)


def _covers(over, pieces, reach):
    """How many of `over`'s pieces lie on each piece's centre, facing the same way, within `reach` either side of it."""
    return _nearest(pieces.centre + reach * pieces.normal, -pieces.normal, pieces.normal, over, 2 * reach, 1)[1]


def _lay(patches, grid, solid):
    """Each patch on the finest grid, checked to lie on the solid, to face out of it and to share no area."""
    keys = _key(grid['cells'], grid['dims'])
    order = np.argsort(keys)
    reach = max(1e-5 * solid['diagonal'] / grid['h'], 1e-4)
    for p in patches:
        p['pieces'] = pieces = _Pieces(p['tri'], solid['lo'], grid['h'])
        on = _covers(grid['pieces'], pieces, reach) > 0
        inside = ((pieces.cell >= 0) & (pieces.cell < grid['dims'])).all(1)
        p['at'], there = _find(keys, order, _key(np.where(inside[:, None], pieces.cell, 0), grid['dims']))
        off = ~(on & inside & there)
        if pieces.area[off].sum() > 1e-6 * pieces.area.sum():
            raise Refusal('patch-off-surface', f'{p["name"]}: {100 * pieces.area[off].sum() / pieces.area.sum():.3g}% of the patch is not on the solid\'s surface, facing out of it.',
                          at_mm=(solid['lo'] + grid['h'] * pieces.centre[np.argmax(off)]).tolist())
        if p['width'] < grid['h']:
            raise Refusal('unresolved-patch', f'{p["name"]}: the patch is {p["width"]:.3g} mm wide, under one cell of the finest grid the budget allows ({grid["h"]:.3g} mm).',
                          width_mm=p['width'], cell_mm=grid['h'])
        # A sliver rounded into a cell the solid does not reach would hold or push the part somewhere it is not
        p['at'] = p['at'][inside & there]
        pieces.keep(inside & there)
        moments = np.zeros((len(pieces.tri), 125))
        for part, at in pieces.chunks():
            weight = pieces.area[part][:, None] * RULE_WEIGHTS * grid['h'] ** 2
            moments[part] = np.einsum('pq,pqa,pqb,pqc->pabc', weight, *(_legendre(at[:, :, i]) for i in range(3)), optimize=True).reshape(-1, 125)
        p['cells'], which = np.unique(p['at'], return_inverse=True)
        p['moments'] = sp.csr_array((np.ones(len(which)), which, np.arange(len(which) + 1)), shape=(len(which), len(p['cells']))).T @ moments
    for i, p in enumerate(patches):
        if p['pieces'].area[_covers(p['pieces'], p['pieces'], reach) > 1].sum() > 0.01 * p['pieces'].area.sum():
            raise Refusal('patches-overlap', f'{p["name"]} covers the same surface twice.')
        for q in patches[i + 1:]:
            a, b = (s['pieces'] for s in sorted((p, q), key=lambda s: s['area']))
            if a.area[_covers(b, a, reach) > 0].sum() > 0.01 * a.area.sum():
                raise Refusal('patches-overlap', f'{p["name"]} and {q["name"]} cover the same surface, so what each carries is ambiguous.')


# ---------------------------------------------------------------- the three nested grids

def _up(cells):
    """Each cell's parent on the next coarser grid, and which of its eight children it is."""
    return cells // 2, (cells % 2) @ np.array([4, 2, 1])


class _Level:
    """One grid: its cells, nodes and moments, the stiffness built from them, and one multigrid smoothing step."""

    def __init__(self, h, dims, cells, moments, patches, pool=None):
        self.h, self.dims, self.cells, self.moments, self.patches = h, dims, cells, moments, patches
        nodes, first, link = np.unique(_key(2 * cells[:, None] + OFFSETS, 2 * dims + 1), return_index=True, return_inverse=True)
        self.link, self.size = link.reshape(-1, 27), len(nodes)
        self.home, self.corner = np.divmod(first, 27)                   # a cell each node belongs to, and its place in it

        self.pool = pool
        # Material changes alter the block values, but never their positions or the node gather.
        self.pairs, self.slot = np.unique((self.link[:, :, None] * self.size + self.link[:, None, :]).ravel(), return_inverse=True)
        self.rows = np.searchsorted(self.pairs, np.arange(self.size + 1) * self.size).astype(np.int32)
        self.cols = (self.pairs % self.size).astype(np.int32)
        self.gather = sp.csr_array((np.ones(self.link.size), (self.link.ravel(), np.arange(self.link.size))), shape=(self.size, self.link.size))

    def coarser(self):
        """The same solid and patches on cells twice the size, exactly: moments are summed, nothing is re-measured."""
        parent, child = _up(self.cells)
        dims = self.dims // 2
        _, first, into = np.unique(_key(parent, dims), return_index=True, return_inverse=True)
        moments = np.zeros((len(first), 125))
        for c in range(8):
            moments[into[child == c]] += self.moments[child == c] @ CHILDREN[c].T / 8
        patches = []
        for at, amount in self.patches:
            cells, where = np.unique(into[at], return_inverse=True)
            total = np.zeros((len(cells), 125))
            for c in range(8):
                total[where[child[at] == c]] += amount[child[at] == c] @ CHILDREN[c].T
            patches.append((cells, total))
        level = _Level(2 * self.h, dims, parent[first], moments, patches, self.pool)
        # Interpolation: a coarse displacement as it stands at this grid's nodes, which it reaches without error
        at = (2 * (child[self.home][:, None] // np.array([4, 2, 1]) % 2) + OFFSETS[self.corner]) / 2 - 1
        weight = _tensor(*(_shape(at[:, i]) for i in range(3)))
        self.interpolate = sp.csr_array((weight.ravel(), level.link[into[self.home]].ravel(), np.arange(0, 27 * self.size + 1, 27)), shape=(self.size, level.size))
        self.interpolate.eliminate_zeros()
        return level

    def stiffen(self, elastic, springs, direct=False):
        """Assemble for one material, and prepare the solve: a factorization on the coarsest grid, else a smoother."""
        moments = self.moments * (1.0 - EMPTY)
        moments[:, 0] += EMPTY * FULL
        local = (moments @ elastic.T * self.h).reshape(-1, 27, 3, 27, 3)
        for (cells, amount), (stiffness, hold) in zip(self.patches, springs):
            local[cells] += np.einsum('cab,ij->caibj', (amount @ MASS.reshape(729, 125).T).reshape(-1, 27, 27), stiffness * hold)
        local = local.transpose(0, 1, 3, 2, 4).reshape(-1, 9)
        pairs, slot = self.pairs, self.slot
        blocks = np.stack([np.bincount(slot, local[:, i], len(pairs)) for i in range(9)], -1).reshape(-1, 3, 3)
        del local
        self.matrix = sp.bsr_array((blocks, self.cols, self.rows), shape=(3 * self.size,) * 2)
        self.stripes = []
        if direct:
            self.factor = sla.splu(self.matrix.tocsc(), permc_spec='MMD_AT_PLUS_A', diag_pivot_thresh=0.0, options={'SymmetricMode': True})
            return
        # Each stripe computes whole rows in the original summation order.
        if self.pool and self.size >= 2000:
            cuts = np.searchsorted(self.rows, np.linspace(0, self.rows[-1], THREADS + 1))
            for first, end in zip(cuts, cuts[1:]):
                lo, hi = self.rows[first], self.rows[end]
                stripe = sp.bsr_array((blocks[lo:hi], self.cols[lo:hi], self.rows[first:end + 1] - lo),
                                      shape=(3 * (end - first), 3 * self.size))
                self.stripes.append(stripe)

        # Overlapping solves, one per cell: they alone smooth cells the solid only just enters. Kept as triangular
        # factors in single precision, whose product stays symmetric and positive however it is rounded.
        scale = 1 / np.sqrt(np.einsum('nii->ni', blocks[np.searchsorted(pairs, np.arange(self.size) * (self.size + 1))]))
        slot, self.solves = slot.reshape(-1, 27, 27), np.empty((len(self.cells), 81, 81), np.float32)

        def invert(part):
            s = scale[self.link[part]].reshape(-1, 81)
            block = blocks[slot[part]].transpose(0, 1, 3, 2, 4).reshape(-1, 81, 81) * s[:, :, None] * s[:, None, :]
            block[:, np.arange(81), np.arange(81)] += 1e-9
            # The transpose is a Fortran-contiguous upper triangle. Invert in place before rescaling.
            inverse = np.linalg.cholesky(block)
            for factor in inverse:
                upper, info = dtrtri(factor.T, overwrite_c=1)
                if info:
                    raise np.linalg.LinAlgError('Singular cell factor')
                factor[:] = upper.T
            self.solves[part] = inverse * s[:, None, :]

        count = len(self.cells)
        self.parts = [slice(k, min(k + 128, count)) for k in range(0, count, 128)]
        if self.pool and count >= 256:
            list(self.pool.map(invert, self.parts))
        else:
            invert(slice(None))
        x = np.random.default_rng(0).standard_normal(3 * self.size)
        for _ in range(12):                                             # the smoother's largest eigenvalue
            x = self.relax(self.matvec(x / np.linalg.norm(x)), 1.0)
        self.damping = 1 / (1.1 * np.linalg.norm(x))

    def matvec(self, v):
        if not self.stripes:
            return self.matrix @ v
        return np.concatenate(list(self.pool.map(lambda stripe: stripe @ v, self.stripes)))

    def relax(self, r, damping=None):
        local = r.reshape(-1, 3)[self.link].reshape(-1, 81, 1).astype(np.float32)

        def solve(part):
            factors = self.solves[part]
            local[part] = factors.transpose(0, 2, 1) @ (factors @ local[part])

        if self.pool and len(self.cells) >= 256:
            list(self.pool.map(solve, self.parts))
        else:
            solve(slice(None))
        return (self.damping if damping is None else damping) * (self.gather @ local.reshape(-1, 3).astype(float)).ravel()


def _cycle(levels, i, r):
    """One symmetric multigrid V-cycle on levels[i] (coarsest first)."""
    level = levels[i]
    if i == 0:
        return level.factor.solve(r)
    x = level.relax(r)
    down = level.interpolate.T @ (r - level.matvec(x)).reshape(-1, 3)
    x += (level.interpolate @ _cycle(levels, i - 1, down.ravel()).reshape(-1, 3)).ravel()
    return x + level.relax(r - level.matvec(x))


def _solve(levels, i, load, clock, start=None):
    level, steps = levels[i], [0]

    def step(_):
        steps[0] += 1
        clock('solving')
    if i == 0:
        x, failed = level.factor.solve(load), 0
    else:
        n = len(load)
        matrix = sla.LinearOperator((n, n), lambda v: level.matvec(np.ravel(v)), dtype=float)
        smooth = sla.LinearOperator((n, n), lambda r: _cycle(levels, i, np.ravel(r)), dtype=float)
        x, failed = sla.cg(matrix, load, start, rtol=1e-9, maxiter=400, callback=step, M=smooth)
        # The running residual drifts from the true one on slender parts. Solve for what is left instead of refusing.
        for _ in range(3):
            rest = load - level.matvec(x)
            if failed or not np.isfinite(x).all() or np.linalg.norm(rest) <= 1e-9 * np.linalg.norm(load):
                break
            more, failed = sla.cg(matrix, rest, rtol=1e-3, maxiter=400, callback=step, M=smooth)
            x = x + more
    left = float(np.linalg.norm(level.matvec(x) - load) / np.linalg.norm(load))
    # Far below the mesh error (about 10%) the answer is reported with.
    if failed or not np.isfinite(x).all() or left > 1e-7:
        raise Refusal('solver-failed', 'The equations were not solved to the required accuracy. ' + NARROW, cell_mm=level.h, residual=left, iterations=steps[0])
    return x, steps[0]


# ---------------------------------------------------------------- what is read off a solution

def _loads(loads, level, solid):
    """The nodal forces of every load, integrated over its patch."""
    out = np.zeros((level.size, 3))
    for p in loads:
        pieces = p['pieces']
        for part, at in pieces.chunks():
            weight = pieces.area[part][:, None] * RULE_WEIGHTS * level.h ** 2
            where = solid['lo'] + level.h * (pieces.cell[part][:, None] + (at + 1) / 2) - p['centroid']
            traction = p['force'] / p['area'] + np.cross(p['twist'], where)
            nodal = np.einsum('pq,pqa,pqi->pai', weight, _tensor(*(_shape(at[:, :, i]) for i in range(3))), traction, optimize=True)
            for i in range(3):
                out[:, i] += np.bincount(level.link[p['at'][part]].ravel(), nodal[:, :, i].ravel(), level.size)
    return out


def _over(p, level, solid, u):
    """A patch's normals, points, the area each point stands for and the displacement there, one chunk at a time."""
    pieces = p['pieces']
    for part, at in pieces.chunks():
        moved = np.einsum('pqa,pa...->pq...', _tensor(*(_shape(at[:, :, i]) for i in range(3))), u[level.link[p['at'][part]]], optimize=True)
        where = solid['lo'] + level.h * (pieces.cell[part][:, None] + (at + 1) / 2)
        yield pieces.normal[part], where, pieces.area[part][:, None] * RULE_WEIGHTS * level.h ** 2, moved


def _reactions(supports, springs, level, solid, u):
    """What each support gives back for each solution in u (nodes, 3, solutions), integrated from its springs' own
    stretch and not read back from the solver: one dictionary per support, each value with the solutions first."""
    out = []
    for s, (stiffness, hold) in zip(supports, springs):
        force, moment, lean = np.zeros((3, u.shape[2], 3))
        pull, squeeze, work = np.zeros((3, u.shape[2]))
        for normals, where, area, moved in _over(s, level, solid, u):
            traction = -stiffness * np.einsum('pqis,ij->pqsj', moved, hold)
            arm = (where - s['centroid'])[:, :, None]
            outward = np.einsum('pqsi,pi->pqs', traction, normals)
            force += np.einsum('pq,pqsi->si', area, traction)
            moment += np.einsum('pq,pqsi->si', area, np.cross(arm, traction))
            lean += np.einsum('pq,pqs,pqsi->si', area, outward, np.broadcast_to(arm, traction.shape))
            pull += np.einsum('pq,pqs->s', area, np.maximum(outward, 0))
            squeeze += np.einsum('pq,pqs->s', area, np.maximum(-outward, 0))
            work += np.einsum('pq,pqsi->s', area, traction ** 2) / stiffness
        # The pull that this much normal force, centred where it is, cannot do without however it is spread over the
        # patch. Any weight from 0 to 1 over the patch gives a floor: 1 all over, or rising straight across it any way.
        turn = np.linspace(0, 2 * np.pi, 72, endpoint=False)
        across = np.stack([np.cos(turn), np.sin(turn)], -1) @ np.linalg.eigh(s['second'])[1][:, 1:].T
        reach = (s['tri'].reshape(-1, 3) - s['centroid']) @ across.T
        net, low = (pull - squeeze)[:, None], reach.min(0)
        needed = np.maximum(((lean @ across.T - low * net) / (reach.max(0) - low)).max(1), net[:, 0])
        out.append({'force': force, 'moment': moment, 'pull': pull, 'squeeze': squeeze, 'needed': needed, 'work': work})
    return out


def _pull_shares(given, push):
    """The share of its normal force one support pulls with in each solution, 0 where that is only rounding."""
    pull, squeeze = given['pull'], given['squeeze']
    real = (pull - squeeze > BALANCE * push) | (pull > IDLE * push)
    return np.where(real, pull / np.maximum(pull + squeeze, 1e-300), 0)


def _stand(supports, carried, push, poisson=None):
    """Refuse when a support that cannot pull would let go in any solution; poisson holds each solution's ratio."""
    for s, given in zip(supports, carried):
        share, pull = _pull_shares(given, push), given['pull']
        lifts = (share > PULL_SHARE) | (given['needed'] > IDLE * push)
        if s['can_pull'] or not lifts.any():
            continue
        i = int(np.argmax(np.where(lifts, pull, -1)))
        at, where = ('', {}) if poisson is None else (f' at a Poisson ratio of {poisson[i]:.3g}, in the stated range', {'poisson_ratio': float(poisson[i])})
        raise Refusal('support-would-lift', f'{s["name"]} cannot pull, but {100 * share[i]:.3g}% of its force would be pulling ({pull[i]:.3g} N){at}: the part would lift off there, which this linear screen cannot follow.',
                      support=s['name'], pull_n=float(pull[i]), pull_share=float(share[i]), **where)


def _pressed(supports, loads, solid):
    """Refuse a load that no push from the supports that cannot pull, with whatever the others give, could balance: the
    part would leave them however stiff it is, and however small the force that is missing."""
    if all(s['can_pull'] for s in supports):
        return
    centre, size, pushes, free = (solid['lo'] + solid['hi']) / 2, solid['diagonal'], [], []

    def wrench(at, force):
        force = np.broadcast_to(force, at.shape)
        return np.hstack([force, np.cross((at - centre) / size, force)])
    for s in supports:
        # Any traction over a triangle has the resultant of forces at its corners
        at, normal = s['tri'].reshape(-1, 3), s['normal'] / max(s['flat'], 1e-30)
        if s['constrain'] == 'all':
            normal = np.cross(s['tri'][:, 1] - s['tri'][:, 0], s['tri'][:, 2] - s['tri'][:, 0])
            normal = np.repeat(normal / np.maximum(np.linalg.norm(normal, axis=1), 1e-300)[:, None], 3, 0)
            free += [wrench(at, np.cross(normal, axis)) for axis in np.eye(3)]
        (free if s['can_pull'] else pushes).append(wrench(at, -normal))
    ways = np.concatenate(pushes)
    if free:                                                            # these act either way, so only their span matters
        values, vectors = np.linalg.eigh(sum(f.T @ f / len(f) for f in free))
        span = vectors[:, values > 1e-10 * values[-1]].T
        ways = np.concatenate([ways, span, -span])
    asked = np.r_[sum(p['force'] for p in loads), sum(np.cross((p['point'] - centre) / size, p['force']) for p in loads)]
    scale = sum(float(np.linalg.norm(p['force'])) * (1 + float(np.linalg.norm(p['arm'])) / size) for p in loads)
    # The last row charges for the pushes, or faces parallel but for rounding would wedge the part at a vast one
    missing = nnls(np.c_[ways, np.full(len(ways), 1e-9)].T, np.r_[-asked / scale, 0])[1]
    if missing > BALANCE:
        raise Refusal('support-would-lift', 'The supports that cannot pull cannot hold this load by pushing: the part would lift off or tip, which this linear screen cannot follow.', unbalanced_share=float(missing))


def _length(moved):
    """The summed lengths of the displacements (..., 3, terms)."""
    return np.sqrt((moved ** 2).sum(-2)).sum(-1)


def _there(level, u, spot):
    """The displacements u (nodes, 3, ...) at one point of one cell."""
    cell, x = spot
    return np.einsum('a,a...->...', _tensor(*_shape(x)), u[level.link[cell]])


def _place(level, solid, spot):
    return solid['lo'] + level.h * (level.cells[spot[0]] + (spot[1] + 1) / 2)


def _holds(solid, point):
    """Whether a point is inside the solid: how far the surface wraps around it."""
    a, b, c = np.moveaxis(solid['triangles'] - point, 1, 0)
    x, y, z = (np.linalg.norm(k, axis=1) for k in (a, b, c))
    ab, bc, ca = (np.einsum('ij,ij->i', *k) for k in ((a, b), (b, c), (c, a)))
    return np.arctan2(np.einsum('ij,ij->i', a, np.cross(b, c)), x * y * z + ab * z + bc * x + ca * y).sum() > np.pi


def _farthest(grid, level, solid, terms, clock):
    """The largest summed length of the displacements in terms (nodes, 3, terms) anywhere in the solid: the most found,
    the most there may be (the same unless the search was cut short), and where, as a cell and a point in it."""
    pieces, nodal = grid['pieces'], terms[level.link]
    bound = _length(np.einsum('cn,enit->ecit', CELL_CONTROLS, nodal, optimize=True)).max(1)
    best = [0.0, (0, np.zeros(3))]

    def look(cells, x):
        """The displacements at points x (elements, points, 3) of these cells, and their lengths."""
        moved = np.einsum('pqa,pait->pqit', _tensor(*(_shape(x[:, :, i]) for i in range(3))), nodal[cells], optimize=True)
        return moved, _length(moved)

    def note(cells, x, size):
        e, q = np.unravel_index(size.argmax(), size.shape)
        if size[e, q] > best[0]:
            best[:] = float(size[e, q]), (int(cells[e]), x[e, q])

    # The surface: pieces are cut in four until none could hold more than the most found
    cells, top = grid['on'], bound[grid['on']]
    order = np.argsort(-top, kind='stable')
    tri, cells, top, hidden = None, cells[order], top[order], 0.0
    while len(cells):
        kept = []
        for start in range(0, len(cells), 2000):
            if top[start] <= best[0] * (1 + PEAK):
                break
            clock('finding the largest displacement')
            some = slice(start, start + 2000)
            corners = tri[some] if tri is not None else 2 * (pieces.tri[order[some]] - pieces.cell[order[some]][:, None]) - 1
            x = LATTICE @ corners
            moved, size = look(cells[some], x)
            note(cells[some], x, size)
            kept.append((corners, cells[some], _length(np.einsum('cq,pqit->pcit', TRIANGLE_CONTROLS, moved, optimize=True)).max(1)))
        if not kept:
            break
        tri, cells, top = (np.concatenate(k) for k in zip(*kept))
        live = np.flatnonzero(top > best[0] * (1 + PEAK))
        if 4 * len(live) > PEAK_PIECES:
            hidden = float(top[live].max())
            break
        live = np.repeat(live[np.argsort(-top[live], kind='stable')], 4)
        tri, cells, top = QUARTERS[np.arange(len(live)) % 4] @ tri[live], cells[live], top[live]

    # Beneath it: a peak there is level all round, so a close look finds it. A cut cell's displacement runs on outside
    # the solid, so a peak counts only if it is inside.
    hot, peaks = np.flatnonzero(bound > best[0] * (1 + PEAK)), []
    for start in range(0, len(hot), 500):
        clock('finding the largest displacement')
        some = hot[start:start + 500]
        size = _length(np.einsum('qa,pait->pqit', INSIDE_BASIS, nodal[some], optimize=True)).reshape(-1, 9, 9, 9)
        peak = np.argwhere((size > best[0] * (1 + PEAK)) & (size == maximum_filter(size, size=(1, 3, 3, 3), mode='nearest')))
        if not len(peak):
            continue
        x = INSIDE[peak[:, 1:] @ np.array([81, 9, 1])][:, None]
        for step in (1 / 4, 1 / 16, 1 / 64, 1 / 256):
            near = np.clip(x + step * INSIDE, -1, 1)
            x = near[np.arange(len(near)), look(some[peak[:, 0]], near)[1].argmax(1)][:, None]
        peaks.append((some[peak[:, 0]], x))
    if peaks:
        cells, x = (np.concatenate(k) for k in zip(*peaks))
        size = look(cells, x)[1]
        for e in np.argsort(-size[:, 0]):
            clock('finding the largest displacement')
            if size[e, 0] <= best[0]:
                break
            if _holds(solid, _place(level, solid, (cells[e], x[e, 0]))):
                note(cells[[e]], x[[e]], size[[e]])
                break
    return best[0], max(best[0], hidden), best[1]


def _pace(first, last, size):
    """From the last two changes of a value this size on halved grids: how much the refinement shrank the change (None
    when there was nothing left to shrink), and the error still left, as a multiple of the last change."""
    if last <= 1e-6 * size:
        return None, 1.0
    shrink = last / first if first else math.inf
    rate = min(max(shrink, FIRST_ORDER), SLOW)                          # the changes left form a geometric series
    return shrink, SAFETY * rate / (1 - rate)


def _settled(values):
    """The mesh error left in the last of three values from halved grids, and the shrinking of the change. Values may be vectors."""
    first, last = (float(np.linalg.norm(np.subtract(b, a))) for a, b in zip(values, values[1:]))
    shrink, left = _pace(first, last, float(np.linalg.norm(values[-1])))
    return left * last, shrink


def _changes(grid, level, u, least, spot=None):
    """The largest change from each grid to the next at the surface's points (including triangle centroids and the peak
    spot) that move at least this far. One point, or the largest displacement alone, can happen to change little once or
    twice; all of these together do not."""
    pieces, out = grid['pieces'], np.zeros(u.shape[2] - 1)
    for start in range(0, len(pieces.tri), 5000):
        some = slice(start, start + 5000)
        pts = np.concatenate([pieces.tri[some], pieces.centre[some][:, None, :]], axis=1)
        x = 2 * (pts - pieces.cell[some][:, None]) - 1
        moved = np.einsum('pqa,pais->pqis', _tensor(*(_shape(x[:, :, i]) for i in range(3))), u[level.link[grid['on'][some]]], optimize=True)
        far = np.linalg.norm(moved[..., -1], axis=-1) >= least
        out = np.maximum(out, np.linalg.norm(np.diff(moved[far], axis=-1), axis=1).max(0, initial=0))
    if spot is not None:
        at_spot = np.stack([_there(level, u[:, :, k], spot) for k in range(u.shape[2])], axis=-1)
        if float(np.linalg.norm(at_spot[:, -1])) >= least:
            out = np.maximum(out, np.linalg.norm(np.diff(at_spot, axis=-1), axis=0))
    return out.tolist()


def _budget(request):
    given = request.get('budget') or {}
    if not isinstance(given, dict):
        raise Refusal('bad-request', 'budget must be a dictionary.')
    dof = int(_number(given.get('max_dof', DOF[1]), 'budget.max_dof', DOF[0], DOF[2]))
    seconds = _number(given.get('max_seconds', SECONDS[1]), 'budget.max_seconds', SECONDS[0], SECONDS[2])
    started = time.monotonic()

    def clock(doing):
        if time.monotonic() - started > seconds:
            raise Refusal('over-budget', f'The {seconds:g} s budget ran out while {doing}.', max_seconds=seconds)
    return dof, clock


def _analyse(request, out, pool):
    if not isinstance(request, dict):
        raise Refusal('bad-request', 'The request must be a dictionary.')
    max_dof, clock = _budget(request)
    tolerance, limit = request.get('tolerance'), request.get('max_displacement_mm')
    tolerance = TOLERANCE[0] if tolerance is None else _number(tolerance, 'tolerance', 0, TOLERANCE[1], open_low=True)
    if limit is not None:
        limit = _number(limit, 'max_displacement_mm', 0, open_low=True)
    name = _text(_section(request, 'body').get('id'), 'body.id')
    out['assumptions'] = assumed = _assumptions(request)
    solid = _solid(_section(request, 'mesh'))
    out['body'] = {'id': name, 'geometry_sha256': solid['sha256'], 'volume_mm3': solid['volume'], 'area_mm2': solid['area'],
                   'bounds_mm': [solid['lo'].tolist(), solid['hi'].tolist()], 'inner_voids': solid['voids']}
    supports, loads = _entries(request, solid)
    out['supports'] = [{'name': s['name'], 'constrain': s['constrain'], 'can_pull': s['can_pull'], 'area_mm2': s['area'], 'centroid_mm': s['centroid'].tolist()} for s in supports]
    out['loads'] = [{'name': p['name'], 'area_mm2': p['area'], 'centroid_mm': p['centroid'].tolist(), 'force_n': p['force'].tolist(), 'point_mm': p['point'].tolist(),
                     'lever_arm_mm': p['arm'].tolist(), 'moment_about_centroid_nmm': p['moment'].tolist()} for p in loads]
    out['constraint_ratio'] = _held(supports, solid)

    grid = _finest(solid, max_dof, clock)
    out['resolution'] = {'cell_mm': grid['h'], 'smallest_wall_mm': SPAN['wall'] * grid['h'], 'smallest_gap_mm': SPAN['gap'] * grid['h'], 'surface_pieces': len(grid['pieces'].tri)}
    _thin(grid, solid)
    clock('checking for thin walls')
    _lay(supports + loads, grid, solid)
    clock('laying the patches on the grid')

    fine = _Level(grid['h'], grid['dims'], grid['cells'], grid['moments'], [(s['cells'], s['moments']) for s in supports], pool)
    levels = [fine.coarser()]
    levels = [levels[0].coarser(), levels[0], fine]
    forces = [None, None, _loads(loads, fine, solid)]
    for i in (1, 0):
        forces[i] = levels[i + 1].interpolate.T @ forces[i + 1]
    modulus, poisson = assumed['material']['modulus_mpa'], assumed['material']['poisson_ratio']
    springs = [(modulus / (SUPPORT_LAYER * min(math.sqrt(s['area']), solid['volume'] / s['area'])), s['hold']) for s in supports]

    def finest(x, i):
        x = x.reshape(-1, 3)
        for level in levels[i + 1:]:
            x = level.interpolate @ x
        return x
    solutions, out['levels'] = [], []
    # The unit cell material law is identical on every grid. Geometry, supports
    # and scale still enter separately in each level's assembly.
    elastic = _elastic(modulus, poisson)
    for i, level in enumerate(levels):
        level.stiffen(elastic, springs, direct=i == 0)
        clock('assembling')
        x, steps = _solve(levels, i, forces[i].ravel(), clock,
                          (levels[i].interpolate @ solutions[-1].reshape(-1, 3)).ravel() if i else None)
        solutions.append(x)
        out['levels'].append({'cell_mm': level.h, 'cells': len(level.cells), 'dof': 3 * level.size, 'iterations': steps,
                              'external_work_nmm': float(forces[i].ravel() @ x)})
    u = np.stack([finest(x, i) for i, x in enumerate(solutions)], -1)
    most = []
    for i, level in enumerate(out['levels']):
        value, _, spot = _farthest(grid, fine, solid, u[:, :, [i]], clock)
        most.append(value)
        level['max_displacement_mm'] = value
    work = [level['external_work_nmm'] for level in out['levels']]

    # Reactions, integrated from the springs' own stretch, against what was asked for: not read back from the solver
    centre = (solid['lo'] + solid['hi']) / 2
    asked = np.r_[sum(p['force'] for p in loads), sum(np.cross(p['point'] - centre, p['force']) for p in loads)]
    push = sum(float(np.linalg.norm(p['force'])) for p in loads)
    reaction, spring_work = np.zeros(6), 0.0
    carried = _reactions(supports, springs, fine, solid, u[:, :, -1:])
    for s, given, told in zip(supports, carried, out['supports']):
        force, moment = given['force'][0], given['moment'][0]
        spring_work += float(given['work'][0])
        reaction += np.r_[force, moment + np.cross(s['centroid'] - centre, force)]
        told.update(reaction_force_n=force.tolist(), reaction_moment_about_centroid_nmm=moment.tolist(), pull_share=float(_pull_shares(given, push)[0]))

    # What the grid was actually given, from its own nodal forces, and what the supports gave back
    at = solid['lo'] + fine.h / 2 * (2 * fine.cells[fine.home] + OFFSETS[fine.corner]) - centre
    given = np.r_[forces[-1].sum(0), np.cross(at, forces[-1]).sum(0)]
    turn = push * solid['diagonal'] + sum(float(np.linalg.norm(p['moment'])) for p in loads)
    residual = [float(np.linalg.norm(v[k])) / scale for v in (given - asked, reaction + asked) for k, scale in ((slice(3), push), (slice(3, 6), turn))]
    out['equilibrium'] = {'about_mm': centre.tolist(), 'applied_force_n': asked[:3].tolist(), 'applied_moment_nmm': asked[3:].tolist(),
                          'reaction_force_n': reaction[:3].tolist(), 'reaction_moment_nmm': reaction[3:].tolist(),
                          'load_error': residual[:2], 'reaction_error': residual[2:], 'support_work_share': spring_work / work[-1]}
    if max(residual) > BALANCE:
        raise Refusal('not-in-equilibrium', 'The reactions do not balance the applied loads.', relative_errors=residual)
    if spring_work > SUPPORT_SHARE * work[-1]:
        raise Refusal('support-not-rigid', 'Too much of the movement is in the supports themselves for them to be read as rigid.', support_work_share=spring_work / work[-1])
    _stand(supports, carried, push)
    _pressed(supports, loads, solid)

    # Mesh error
    if any(b < a * (1 - 1e-6) for a, b in zip(work, work[1:])):
        raise Refusal('not-converged', 'The work fell as the grid was refined, which an exact analysis cannot do.', external_work_nmm=work)
    errors = {'external_work': (*_settled(work), work[-1])}
    # The largest displacement: each point is allowed the error left at that point, so one that moves nearly as far and
    # is less settled counts
    shrink, left = _pace(*_changes(grid, fine, u, NEAR * most[-1], spot), most[-1])
    unsure = left * (u[:, :, 2] - u[:, :, 1])
    errors['max_displacement'] = (_farthest(grid, fine, solid, np.stack([u[:, :, 2], unsure], -1), clock)[1] - most[-1], shrink, most[-1])
    for p, told in zip(loads, out['loads']):
        mean = sum(np.einsum('pq,pqis->si', area, moved) for _, _, area, moved in _over(p, fine, solid, u)) / p['area']
        told['mean_displacement_mm'] = mean[-1].tolist()
        told['mesh_error_mm'], shrink = _settled(mean)
        size = float(np.linalg.norm(p['force']))
        told['displacement_along_force_mm'] = float(mean[-1] @ p['force']) / size if size else None
        errors['load ' + p['name']] = (told['mesh_error_mm'], shrink, most[-1])         # judged against the part's own movement
    mesh = {k: {'relative_error': float(e / size), 'change_ratio': shrink} for k, (e, shrink, size) in errors.items()}
    out['uncertainty'] = {'mesh': mesh, 'tolerance': tolerance}
    for what, m in mesh.items():
        stalled = m['change_ratio'] is not None and m['change_ratio'] > SLOW and m['relative_error'] > tolerance / 5
        if stalled or m['relative_error'] > tolerance:
            raise Refusal('not-converged', f'{what} is still changing as the grid is refined (estimated error {100 * m["relative_error"]:.2g}%, allowed {100 * tolerance:g}%). ' + NARROW,
                          quantity=what, **m)

    # Material: displacement goes exactly as 1 / modulus, which changes no reaction. Poisson's ratio is solved across its
    # range on the two coarser grids, whose change from the stated ratio is added to the finest answer and followed
    # between the ratios solved: what moves furthest, or pulls hardest, may do so inside the range.
    error = errors['max_displacement'][0] / most[-1]
    low, high = [most[-1] * (1 - error)], [most[-1] * (1 + error)]
    ends = assumed['material']['poisson_range']
    soft, stiff = assumed['material']['modulus_range_mpa']
    means = _mean_gradients(fine)
    deformation = _linearity(means, u[:, :, 2], modulus / soft)

    def between(ends, step):
        ends = sorted({poisson, *ends})
        return np.unique([poisson, *(v for a, b in zip(ends, ends[1:]) for v in np.linspace(a, b, math.ceil((b - a) / step - 1e-9) + 1))])
    # An end all but at the stated ratio is read off the others: two solutions that close give only noise to follow
    solved, changes = between([v for v in ends if abs(v - poisson) > 0.02 * (ends[1] - ends[0])], POISSON_STEP[0]), []
    for value in solved:
        if value == poisson:
            changes.append(np.zeros((fine.size, 3, 2)))
            continue
        elastic = _elastic(modulus, value)
        for i in (0, 1):
            levels[i].stiffen(elastic, springs, direct=i == 0)
            clock('trying the Poisson range')
        coarse, middle = (finest(_solve(levels, i, forces[i].ravel(), clock, solutions[i])[0], i) - u[:, :, i] for i in (0, 1))
        changes.append(np.stack([middle, left * (middle - coarse)], -1))
    tried = [v for v in between(ends, POISSON_STEP[1]) if v != poisson]
    if tried:
        weights = [[math.prod((v - b) / (a - b) for b in solved if b != a) for a in solved] for v in tried]
        changes = np.einsum('vs,s...->v...', weights, changes)
        _stand(supports, _reactions(supports, springs, fine, solid, np.moveaxis(u[:, :, 2] + changes[..., 0], 0, -1)), push, tried)
        for value, change in zip(tried, changes):
            terms = np.stack([u[:, :, 2] + change[..., 0], unsure, change[..., 1]], -1)
            deformation = np.maximum(deformation, _linearity(means, terms[..., 0], modulus / soft))
            _, top, where = _farthest(grid, fine, solid, terms, clock)
            reached = max(float(np.linalg.norm(_there(fine, terms[..., 0], at))) for at in (spot, where))
            if top > reached * (1 + tolerance):
                raise Refusal('not-converged', f'max_displacement is still changing as the grid is refined at a Poisson ratio of {value:.3g}, in the stated range (estimated error {100 * (top / reached - 1):.2g}%, allowed {100 * tolerance:g}%). ' + NARROW,
                              quantity='max_displacement', poisson_ratio=float(value), relative_error=top / reached - 1)
            low.append(2 * reached - top)
            high.append(top)
    factor = [min(low) / low[0], max(high) / high[0]]
    out['linearity'] = {'largest_cell_mean_principal_strain': float(deformation[0]),
                        'largest_quadratic_term_of_mean_gradient': float(deformation[1]),
                        'screen_limit': SMALL, 'modulus_mpa': soft, 'poisson_ratios_sampled': len(tried) + 1}
    span = [min(low) * modulus / stiff, max(high) * modulus / soft]
    out['uncertainty'].update(modulus_factor=[modulus / stiff, modulus / soft], poisson_factor=factor,
                              not_included=['how well the stated modulus range covers this print', 'real supports and load patches differing from the stated ones', 'creep'])
    if span[1] > SMALL * solid['diagonal']:
        raise Refusal('displacement-too-large', f'The part could move {span[1]:.3g} mm, past {100 * SMALL:g}% of its size: linear theory does not hold.', range_mm=span)
    if not np.isfinite(deformation).all() or deformation.max() > SMALL:
        raise Refusal('local-deformation-too-large', f'The mean deformation of a grid cell exceeds the {100 * SMALL:g}% small-deformation screen. A small displacement compared with the overall diagonal is insufficient for linear theory.', **out['linearity'])
    out['displacement'] = {'max_mm': most[-1], 'at_mm': _place(fine, solid, spot).tolist(), 'range_mm': span}
    if limit is not None:
        out['limit'] = {'max_displacement_mm': limit, 'verdict': 'within' if span[1] <= limit else 'exceeds' if span[0] > limit else 'uncertain'}


def screen(request):
    """See the module's own description. Never raises for an analysis it will not stand behind: it returns why."""
    started = time.monotonic()
    out = {'schema': SCHEMA, 'status': 'refused', 'refusal': None, 'displacement': None, 'limit': None, 'limitations': list(LIMITATIONS)}
    try:
        with threadpool_limits(1, user_api="blas"), ThreadPoolExecutor(max_workers=THREADS) as pool:
            _analyse(request, out, pool)
        out['status'] = 'ok'
    except Refusal as e:
        out['refusal'] = {'code': e.code, 'message': e.message, 'details': e.details}
    except MemoryError:
        out['refusal'] = {'code': 'over-budget', 'message': 'The analysis ran out of memory. Lower budget.max_dof.', 'details': {}}
    except (np.linalg.LinAlgError, RuntimeError) as e:             # a singular block or factorization
        out['refusal'] = {'code': 'solver-failed', 'message': f'The equations could not be solved ({type(e).__name__}).', 'details': {}}
    out['seconds'] = time.monotonic() - started
    return out
