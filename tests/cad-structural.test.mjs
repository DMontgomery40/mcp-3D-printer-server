import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// The CAD runtime's libraries; CAD_TEST_PYTHON names a runtime that has them.
const python = process.env.CAD_TEST_PYTHON ?? "python3";
const check = fileURLToPath(new URL("./structural_check.py", import.meta.url));
const has = (modules) => spawnSync(python, ["-B", "-c", `import ${modules}`], { timeout: 60000 }).status === 0;
const ready = has("numpy, scipy, threadpoolctl, trimesh, manifold3d");
const missing = "needs the CAD runtime's Python libraries (set CAD_TEST_PYTHON)";

// Lift-off, the Poisson range and the true maximum. Built on structural_check.py's helpers, run by name like its groups.
const probes = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
from structural_check import *


def refused(q, says):
    out = screen(q)
    why = out['refusal']
    assert out['status'] == 'refused' and why['code'] == 'support-would-lift' and says in why['message'], why
    assert out['displacement'] is None and out['limit'] is None
    return out


def material(q, poisson, among):
    q['material'].update(poisson_ratio=poisson, poisson_range=list(among))
    return q


def coupon(force, turn=STRAIGHT, poisson=0.32, among=(0.32, 0.32), opposed=False, nudge=None):
    """The purpose tests' 40 mm bar, pulled along Y from an end that can pull, beside a guide and on a bed that cannot."""
    m = mesh(box([-10, 0, 0], [0, 40, 8]))
    supports = [('End', face(m, [0, 0, 0], -Y), 'normal', True), ('Guide', face(m, [0, 0, 0], X), 'normal', False), ('Bed', face(m, [0, 0, 0], -Z), 'normal', False)]
    supports += [('Opposite', face(m, [-10, 0, 0], -X), 'normal', False)] if opposed else []
    loads = [('Pull', face(m, [0, 40, 0], Y), force, [-5, 40, 4])]
    loads += [('Nudge', face(m, [0, 0, 8], Z), *nudge)] if nudge else []
    return material(request(m, supports, loads, turn, dof=8_000, max_displacement_mm=0.04), poisson, among)


def lifting():
    """However small the pull a support cannot give, beside a much larger load, the part lifts off. Nothing else does."""
    for turn in (STRAIGHT, TURNED):
        for force in ([0, 60, 0], [0.04, 60, 0]):                       # idle, and pressed into the guide
            assert ok(coupon(force, turn))['limit']['verdict'] == 'within'
        out = refused(coupon([-0.04, 60, 0], turn), 'Guide cannot pull')
        assert np.allclose(out['supports'][1]['reaction_force_n'], turn @ [0.04, 0, 0], atol=1e-6) and out['supports'][1]['pull_share'] > 0.8
        refused(coupon([-2e-4, 60, 0], turn), 'Guide cannot pull')
        # Pressed into the guide, but above its top edge: only a pull could stop it tipping over that edge
        ok(coupon([0, 60, 0], turn, nudge=(0.02 * X, [-5, 20, 7])))
        refused(coupon([0, 60, 0], turn, nudge=(0.02 * X, [-5, 20, 9])), 'by pushing')
    return {}


def poisson():
    """Two guides that cannot pull hold a bar only while it does not thin, and what moves furthest may do so inside the range."""
    ok(coupon([0, 60, 0], poisson=0, among=(0, 0), opposed=True))
    for turn in (STRAIGHT, TURNED):
        why = refused(coupon([0, 60, 0], turn, poisson=0, among=(0, 0.32), opposed=True), 'at a Poisson ratio of 0.32')['refusal']['details']
        assert why['support'] == 'Guide' and why['poisson_ratio'] == 0.32
        close(why['pull_n'], 76.65, 1e-3)
    # A plate held all round bends less and shears more as the ratio rises: it moves most at a ratio of about 0.07
    m = mesh(box([0, 0, 0], [20, 20, 6]))
    held = [(str(n), face(m, p, n), 'all', True) for p, n in (([0, 0, 0], -X), ([20, 0, 0], X), ([0, 0, 0], -Y), ([0, 20, 0], Y))]

    def plate(nu, among):
        return ok(material(request(m, held, [('pad', pad([6, 6], [14, 14], 6), -100 * Z, [10, 10, 6])], dof=9_000, tolerance=0.2), nu, among))
    low, inside, high = (plate(nu, (nu, nu)) for nu in (0, 0.07, 0.45))
    assert inside['displacement']['max_mm'] > 1.003 * max(low['displacement']['max_mm'], high['displacement']['max_mm'])
    whole = plate(0.2, (0, 0.45))['displacement']['range_mm']
    assert whole[0] <= high['displacement']['max_mm'] and inside['displacement']['max_mm'] <= whole[1], whole
    return {'range': whole}


def local_linearity():
    """Uniform compression of a short axis can exceed 5% while total movement stays below 5% of the diagonal."""
    m = mesh(BAR)
    supports = [('wall', face(m, [0,0,0], -X), 'normal', True), ('guide', face(m, [0,0,0], -Y), 'normal', True),
                ('bed', face(m, [0,0,0], -Z), 'normal', True)]
    for turn in (STRAIGHT, TURNED):
        for strain, factor in ((0.1, 1), (0.03, 2), (0.005, 1)):
            loads = [('compress', face(m, [0,0,8], Z), -Z * (strain * E * 400), [20,5,8])]
            case = request(m, supports, loads, turn, dof=8000, max_displacement_mm=2.0)
            case['material'].update(poisson_ratio=.20, poisson_range=[.20,.20], modulus_range_mpa=[E/factor,E])
            out = screen(case)
            if strain*factor > .05:
                assert out['status'] == 'refused' and out['refusal']['code'] == 'local-deformation-too-large', out['refusal']
                assert out['limit'] is None and out['displacement'] is None
            else:
                assert out['status']=='ok' and out['limit']['verdict']=='within', out['refusal']
            close(out['linearity']['largest_cell_mean_principal_strain'], strain * factor, .001)
    return {}


def peaks():
    """The largest displacement is found on edges, on faces and inside, and its range holds a finer grid's answer."""
    m = mesh(box([0, 0, 0], [10, 10, 8]))
    held = [('left', face(m, [0, 0, 0], -X), 'all', True), ('right', face(m, [10, 0, 0], X), 'all', True)]

    def block(dof):
        return ok(request(m, held, [('top', face(m, [0, 0, 8], Z), -600 * Z, [5, 5, 8])], dof=dof, max_displacement_mm=0.0219))
    coarse, fine = block(4_500), block(35_000)
    x, y, z = coarse['displacement']['at_mm']
    assert coarse['displacement']['max_mm'] >= 0.0219354 and 4.5 < x < 5.5 and min(y, 10 - y) < 1e-6 and abs(z - 8) < 1e-6, coarse['displacement']
    assert coarse['limit']['verdict'] == 'uncertain' and fine['limit']['verdict'] == 'exceeds'
    lo, hi = coarse['displacement']['range_mm']
    assert lo <= fine['displacement']['max_mm'] <= hi, (lo, fine['displacement']['max_mm'], hi)

    # Made-up displacements on a bracket with a hole and an inner void, against every point of a dense sample
    shape = box([0, 0, 0], [30, 24, 8]) + box([0, 0, 0], [6, 24, 20]) - mf.Manifold.cylinder(20, 4, 4, 48).translate([20, 12, -5]) - box([9, 5, 2], [14, 19, 6])
    m, random, found = mesh(shape), np.random.default_rng(3), {}
    weights = np.array([(i, j, 12 - i - j) for i in range(13) for j in range(13 - i)]) / 12
    for name, turn in (('straight', STRAIGHT), ('turned', TURNED)):
        solid = structural._solid({'vertices': m.vertices @ turn.T, 'faces': np.asarray(m.faces)})
        grid = structural._finest(solid, 9_000, lambda doing: None)
        level = structural._Level(grid['h'], grid['dims'], grid['cells'], grid['moments'], [])
        nodes = solid['lo'] + level.h / 2 * (2 * level.cells[level.home] + structural.OFFSETS[level.corner])
        pieces = grid['pieces']
        at = 2 * (weights @ pieces.tri - pieces.cell[:, None]) - 1
        shapes = structural._tensor(*(structural._shape(at[:, :, i]) for i in range(3)))

        def farthest(u):
            most, top, spot = structural._farthest(grid, level, solid, u, lambda doing: None)
            close(structural._length(structural._there(level, u, spot)), most, 1e-12)
            assert top == most
            return most, structural._place(level, solid, spot)
        for terms in (1, 2):
            u = random.standard_normal((level.size, 3, terms))
            sampled = structural._length(np.einsum('pqa,pait->pqit', shapes, u[level.link[grid['on']]], optimize=True)).max()
            found[f'{name}, {terms}'] = round(farthest(u)[0] / sampled, 4)
            assert farthest(u)[0] >= sampled * (1 - 1e-9), found
        # A peak inside is the answer; one in the hole or in the void, where there is no part, is not
        for middle, solid_there in (([3, 12, 10], True), ([25, 4, 4], True), ([20, 12, 4], False), ([11.5, 12, 4], False)):
            u = np.exp(-((nodes - turn @ middle) ** 2).sum(1) / 18)[:, None, None] * np.array([1, -0.5, 2])[:, None]
            most, place = farthest(u)
            assert (np.linalg.norm(place - turn @ middle) < 0.5) == solid_there and (most > 0.9 * 5.25 ** 0.5) == solid_there, (name, middle, most, place)
    return found


print(json.dumps({'ok': True, 'measured': {f.__name__: f for f in (lifting, poisson, peaks, local_linearity)}[sys.argv[2]]()}))
`;

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ["-B", ...args], { timeout: 240000 });
    let out = "",
      err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out.trim().split("\n").at(-1))) : reject(new Error(err || `exit ${code}`))));
  });
}

// Each group is its own Python process, holding at most four threads and about 1 GB.
test("structural screen", { skip: ready ? false : missing, concurrency: 2 }, async (t) => {
  const groups = {
    tension: "a pulled bar stretches by exactly the known amount in any attitude",
    cantilever: "a cantilever matches beam theory, including the bend and twist of a load's lever arm",
    bracket: "an irregular bracket keeps its exact volume, obeys reciprocity and stays inside its own stated range",
    assumptions: "the stated modulus and Poisson ranges reach the answer, the limit is judged on the whole range, and no stress is reported",
    engine: "an engine-exported part is screened on the contact patches purpose.py finds",
    refusals: "anything ill-posed, unresolved, unconverged or outside linear theory is refused by code, with no displacement",
  };
  const probed = {
    lifting: "a support that cannot pull is never relied on to, however small the pull",
    poisson: "lift-off and the largest movement are followed across the whole Poisson range",
    local_linearity: "large local deformation cannot pass on a long diagonal, including at the soft modulus",
    peaks: "the largest movement is found on edges, faces and inside, with a range that holds a finer answer",
  };
  await Promise.all([
    ...Object.entries(groups).map(([group, name]) =>
      t.test(name, { skip: group === "engine" && !has("build123d") ? missing : false }, async () => {
        assert.equal((await run([check, group])).ok, true);
      }),
    ),
    ...Object.entries(probed).map(([probe, name]) =>
      t.test(name, async () => {
        assert.equal((await run(["-c", probes, dirname(check), probe])).ok, true);
      }),
    ),
  ]);
});
