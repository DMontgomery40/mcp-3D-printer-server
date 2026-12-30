"""Display installed geometry. The STEP is always the surface, never the bed.

Material identification may fail independently. No design script executes
during recovery. Model, fixture and payload solids are never sliced here.
"""
import hashlib
import itertools
import math
from pathlib import Path

import numpy as np
import trimesh

MAX_TRIANGLES = 1_250_000
MAX_GROUPS = 256


def _clean(value):
    return ''.join(ch for ch in value.casefold() if ch.isalnum())


def _union(meshes):
    """A 3MF can put a material inside another, including through its skin."""
    if len(meshes) == 1:
        return meshes[0]
    from purpose import _manifold
    solids = []
    for part in meshes:
        shell = trimesh.Trimesh(part.vertices, part.faces, process=False)
        shell.merge_vertices()
        solid = _manifold(shell)
        if solid is None:
            raise ValueError('A material surface is open.')
        solids.append(solid)
    whole = sum(solids[1:], solids[0])
    if whole.is_empty():
        raise ValueError('No solid assembly to display.')
    mesh = whole.to_mesh64()
    return trimesh.Trimesh(mesh.vert_properties[:, :3], mesh.tri_verts, process=False)


def _surface_samples(mesh):
    # Include surface interiors and edges. In particular all corners of one
    # perforated panel can be on another that has different holes.
    parts = (mesh.vertices, mesh.triangles_center, mesh.vertices[mesh.edges_unique].mean(axis=1))
    return np.concatenate([p[::max(1, math.ceil(len(p)/12000))] for p in parts])


def _apply(points, matrix):
    return points @ matrix[:3, :3].T + matrix[:3, 3]


def _internal_seams(bad, parts, goal, transform):
    """Tessellated material boundaries can leave microscopic internal slits.
    Accept only points shared by two material surfaces, proven to be inside
    the assembly in two independent ray directions. A missing opening fails."""
    if len(parts) < 2 or len(parts) > 32 or len(bad) > 1024:
        return False
    from purpose import _manifold
    from geometry import _Proximity
    touching = np.zeros(len(bad), dtype=int)
    for mesh, _, _ in parts:
        touching += ~_Proximity(mesh).outside(bad,.04)
    if (touching < 2).any():
        return False
    body = _manifold(goal)
    if body is None:
        return False
    reach = 2*np.linalg.norm(goal.extents) + 1
    return all(len(body.ray_cast(tuple(q),tuple(q+direction*reach)))%2 == 1
               for q in _apply(bad,transform)
               for direction in (np.array([.142,1.,.073]),np.array([1.,.315,-.296])))


def _fits(source, goal, all_turns=False, parts=()):
    """Proper rigid placements. The checks transfer colours or reject an
    unrelated file. They never transform the geometry that will be shown."""
    from geometry import _Proximity
    if abs(source.volume - goal.volume) > .012*abs(goal.volume)+.3 or \
       abs(source.area - goal.area) > .015*goal.area+.5:
        return []
    a, b = source.center_mass, goal.center_mass
    if not (np.isfinite(a).all() and np.isfinite(b).all()):
        return []
    ia, ib = source.principal_inertia_components, goal.principal_inertia_components
    if np.any(abs(ia-ib) > .035*np.abs(ib)+1):
        return []
    sa, sb = source.principal_inertia_vectors, goal.principal_inertia_vectors

    def _pair_frames(pts):
        """Distinct orthonormal frames built from vertices farthest from the CoM (handles symmetric-inertia parts)."""
        if len(pts) < 3:
            return []
        d = np.linalg.norm(pts, axis=1)
        top = pts[np.argsort(-d)[:24]]
        # Deduplicate near-coincident vertices
        uniq = []
        for v in top:
            if not any(np.linalg.norm(v - q) < 1e-2 for q in uniq):
                uniq.append(v)
            if len(uniq) >= 8:
                break
        frames = []
        for i in range(len(uniq)):
            u1 = uniq[i]
            n1 = np.linalg.norm(u1)
            if n1 < 1e-6:
                continue
            e1 = u1 / n1
            for j in range(len(uniq)):
                if i == j:
                    continue
                u2 = uniq[j] - float(uniq[j] @ e1) * e1
                n2 = np.linalg.norm(u2)
                if n2 < 1e-3 * n1:
                    continue
                e2 = u2 / n2
                frames.append(np.column_stack([e1, e2, np.cross(e1, e2)]))
                if len(frames) >= 24:
                    return frames
        return frames

    def candidates():
        for perm in itertools.permutations(np.eye(3)):
            for signs in itertools.product((1, -1), repeat=3):
                yield np.asarray(perm) * np.array(signs)
        for perm in itertools.permutations((0, 1, 2)):
            if all(abs(ia[k] - ib[perm[k]]) <= .035 * max(abs(ia[k]), abs(ib[perm[k]])) + 1 for k in range(3)):
                sb_p = sb[list(perm)]
                for signs in itertools.product((1, -1), repeat=3):
                    yield (sb_p.T * np.array(signs)) @ sa
        # Symmetric-inertia fallback: pair extremal vertex frames when two eigenvalues are close.
        if (abs(ia[0] - ia[1]) <= .05 * max(abs(ia[0]), abs(ia[1]), 1.0) or
                abs(ia[1] - ia[2]) <= .05 * max(abs(ia[1]), abs(ia[2]), 1.0)):
            fa = _pair_frames(source.vertices - a)
            fb = _pair_frames(goal.vertices - b)
            for ra in fa[:12]:
                for rb in fb[:12]:
                    yield rb @ ra.T

    result, tested = [], []
    src, dst = source.vertices-a, goal.bounds-b
    check_a = check_b = on_a = on_b = None
    for rot in candidates():
        if np.linalg.det(rot) < .99999 or any(np.max(abs(turn-rot))<1e-5 for turn in tested):
            continue
        tested.append(rot)
        p = src @ rot.T
        if np.max(abs(np.array([p.min(axis=0),p.max(axis=0)]) - dst)) > .18:
            continue
        mat = np.eye(4)
        mat[:3,:3], mat[:3,3] = rot, b-rot@a
        if check_a is None:
            check_a, check_b = _surface_samples(source), _surface_samples(goal)
            on_a, on_b = _Proximity(source), _Proximity(goal)
        if on_a.outside(_apply(check_b,np.linalg.inv(mat)),.17).any():
            continue
        bad = check_a[on_b.outside(_apply(check_a,mat),.17)]
        if len(bad) and not _internal_seams(bad,parts,goal,mat):
            continue
        # Numerically equivalent principal-axis and exact quarter-turn
        # results represent the same placement. Distinct solutions do not.
        if any(np.max(np.linalg.norm(_apply(check_a,prev)-_apply(check_a,mat),axis=1))<.1 for prev in result):
            continue
        result.append(mat)
        if not all_turns or len(result)>1:
            break
    return result


def _paint(surface, parts, moves):
    """Keep every STEP triangle. Only reorder them by the material touching
    the face. A symmetric placement cannot locate an unseen coloured insert."""
    from geometry import fast_closest_distance
    slots = sorted(set(slot for _,slot,_ in parts))
    if len(slots)==1:
        return [(surface,slots[0])]
    if len(moves)!=1 or len(parts)>32 or len(surface.faces)*len(parts)>2_000_000:
        return [(surface,0)]
    points = _apply(surface.triangles_center, np.linalg.inv(moves[0]))
    best, chosen = np.full(len(points),np.inf), np.zeros(len(points),dtype=int)
    for part, slot, _ in parts:
        distance = fast_closest_distance(part,points)
        better = distance+1e-6<best
        chosen[better] = slot
        best[better] = distance[better]
    chosen[best>.2] = 0
    return [(trimesh.Trimesh(surface.vertices,surface.faces[chosen==k],process=False),int(k))
            for k in np.unique(chosen)]


def _associate(targets, objects):
    """Match by geometry, using unique labels to distinguish identical
    objects. Never let list order alone choose between two different spools.
    An object entry is its name, assembled solid, and its material surfaces.
    """
    if len(targets)!=len(objects) or len(objects)>64:
        return None
    options=[]
    for label, target in targets:
        candidates=[]
        for index,(name,physical,parts) in enumerate(objects):
            turns=_fits(physical,target,len(set(slot for _,slot,_ in parts))>1,parts)
            if turns:
                same=bool(label) and _clean(label) in {_clean(n) for n in [name]+[p[2] for p in parts]}
                candidates.append((index,same,turns))
        if not candidates:
            return None
        named=[q for q in candidates if q[1]]
        options.append(named if len(named)==1 else candidates)
    # A unique match removes that object from the other possibilities. If
    # still ambiguous, verify a complete bijection before using any colours.
    taken={}
    def pair(i,seen):
        for k,_,_ in options[i]:
            if k in seen:
                continue
            seen.add(k)
            if k not in taken or pair(taken[k],seen):
                taken[k]=i
                return True
        return False
    if not all(pair(i,set()) for i in range(len(options))):
        return None
    assigned={i:k for k,i in taken.items()}
    output=[]
    for i,(_,surface) in enumerate(targets):
        index=assigned[i]
        slots={slot for k,_,_ in options[i] for _,slot,_ in objects[k][2]}
        if len(options[i])>1 and len(slots)>1:
            output.append((surface,0))
        else:
            moves=next(q[2] for q in options[i] if q[0]==index)
            output.extend(_paint(surface,objects[index][2],moves))
    return output


def _separate_parts(targets, objects):
    # A STEP may explicitly show an inlay or have it fused to its parent.
    # When the individual STEP pieces are present, colour them in place.
    individuals=[(name,m,[(m,slot,name)]) for _,parts in objects for m,slot,name in parts]
    if len(individuals)==len(targets):
        result=_associate(targets,individuals)
        if result is not None:
            return result
    if len(objects)==len(targets):
        fused=[(name,_union([m for m,_,_ in parts]),parts) for name,parts in objects]
        return _associate(targets,fused)
    return None


def from_inspection(run):
    """These bodies have already passed purpose's build-to-use checks."""
    from purpose import _mesh
    labels, pieces, printed = run.use_bodies
    if not pieces or len(pieces)>64 or not printed:
        return None
    objects=[(p['object'],[(_mesh(shape),int(slot),name)
             for (name,shape),slot in zip(p['parts'],p['filaments'])]) for p in pieces]
    targets=[(name,_mesh(solid)) for name,solid in labels]
    groups=_separate_parts(targets,objects)
    if groups is None:
        # Keep the exact indices from the purpose check when it fused only
        # some of an object's components.
        targets=[(labels[ids[0]][0] if len(ids)==1 else '',_mesh(shape)) for _,shape,_,ids in printed]
        groups=_separate_parts(targets,objects)
    if not groups or len(groups)>MAX_GROUPS or sum(len(m.faces) for m,_ in groups)>MAX_TRIANGLES:
        return None
    return groups


def installed(step_path, source, dest):
    """Read only named solids from the checked use STEP. Verify the supplied
    printed bodies match individually, including their shape, before export."""
    from build123d import import_step
    from purpose import _mesh
    targets,regions=[],[]
    for c in import_step(str(step_path)).children:
        role,_,name=(c.label or '').partition(':')
        if role=='held':
            box=c.bounding_box()
            regions.append(dict(name=name[:80],bounds_mm=[list(box.min),list(box.max)]))
        elif role not in ('hardware','world','screen'):
            targets.append((c.label or '',_mesh(c)))
    if not targets or not regions or len(regions)>128 or sum(len(m.faces) for _,m in targets)>MAX_TRIANGLES:
        raise ValueError('This STEP has no supported printed and held bodies.')
    if Path(source).suffix.lower()=='.3mf':
        from project3mf import _read
        model,_=_read(source,sliced=True)
        objects=[(o.name,[(part.mesh.copy().apply_transform(pl),int(part.filament),part.name) for part in o.parts])
                 for o in model for pl in o.placements]
    else:
        physical=trimesh.load_mesh(source,process=True)
        meshes=physical.split(only_watertight=False) if len(targets)>1 else [physical]
        objects=[('',[(m,0,'')]) for m in meshes]
    if not objects or sum(len(m.faces) for _,parts in objects for m,_,_ in parts)>MAX_TRIANGLES:
        raise ValueError('The saved model exceeds the assembly size limit.')
    groups=_separate_parts(targets,objects)
    if not groups or len(groups)>MAX_GROUPS:
        raise ValueError('The printable surfaces do not match the saved assembly.')
    view=trimesh.util.concatenate([mesh for mesh,_ in groups])
    if not 0<len(view.faces)<=MAX_TRIANGLES or not np.isfinite(view.vertices).all():
        raise ValueError('Invalid installed mesh.')
    data=view.export(file_type='stl')
    with Path(dest).open('xb') as out:
        out.write(data)
    known=all(slot>0 for _,slot in groups)
    return {'use_stl_sha256':hashlib.sha256(data).hexdigest(),'use_subjects':regions,
            'use_groups':[{'filament':slot,'triangles':len(mesh.faces)} for mesh,slot in groups] if known else [],
            **({} if known else {'use_colour_unavailable':'Unknown or ambiguous material placement.'})}



def _material_components(vertices, joined, labels):
    """A closed inward surface bounds a pocket in its containing solid.

    Retain every face and its original winding. Use closed volumes only as
    containment witnesses. A bounding box alone would also absorb a loose
    part in a through-hole. A separate body inside the void stays movable.
    """
    shells, counts = np.unique(labels, return_counts=True)
    if len(shells) == 1:
        return labels
    if len(shells) > MAX_GROUPS:
        raise ValueError('Too many disconnected surfaces for a bounded assembly check.')
    from purpose import _manifold
    import manifold3d as mf
    order = np.argsort(labels, kind='stable')
    faces = np.split(order, np.cumsum(counts)[:-1])
    boxes = []
    for indices in faces:
        p = vertices[joined[indices].ravel()]
        boxes.append((p.min(axis=0), p.max(axis=0)))
    # Strict nesting orders the boxes, so a parent has been classified
    # before it is used. Test the smallest possible container first.
    by_size = sorted(range(len(shells)), key=lambda i: -np.prod(boxes[i][1] - boxes[i][0]))
    closed = {}
    def volume(i):
        if i not in closed:
            idx, remap = np.unique(joined[faces[i]], return_inverse=True)
            mesh = trimesh.Trimesh(vertices[idx], remap.reshape(-1, 3), process=False)
            inverted = mesh.volume < 0
            if inverted:
                mesh.invert()
            closed[i] = inverted, _manifold(mesh)
        return closed[i]

    cavity, visited = set(), []
    owners = shells.copy()
    for child in by_size:
        lo, hi = boxes[child]
        for parent in reversed(visited):
            bottom, top = boxes[parent]
            if not (np.all(bottom < lo) and np.all(hi < top)):
                continue
            flip, inner = volume(child)
            other, outer = volume(parent)
            if inner is None or outer is None or inner.is_empty() or outer.is_empty():
                continue
            outside = inner - outer
            if outside.status() != mf.Error.NoError or not outside.is_empty():
                continue
            if parent not in cavity and flip != other:
                owners[child] = shells[parent]
                cavity.add(child)
            break
        visited.append(child)
    return owners[np.searchsorted(shells, labels)]


def place_components(model, transforms, dest):
    """Legacy STL layout. Index by the first original face in each piece.

    Connectivity uses the source data, without retriangulation or repair.
    Output contains precisely the same triangles, rigidly moved, in source
    order. No scaling, mirroring, dropping pieces or external mesh input.
    """
    from scan_measure import _components
    mesh = trimesh.load_mesh(model, process=False)
    vertices, faces = np.asarray(mesh.vertices), np.asarray(mesh.faces)
    if not 0 < len(faces) <= MAX_TRIANGLES or not np.isfinite(vertices).all():
        raise ValueError('Expected a bounded finite STL.')
    unique, inverse = np.unique(vertices.round(5), axis=0, return_inverse=True)
    joined = inverse.ravel()[faces]
    labels = _components(unique, joined)[joined[:, 0]]
    labels = _material_components(unique, joined, labels)
    _, first = np.unique(labels, return_index=True)
    if len(first) > 32 and not transforms:
        # A completed inspection, distinct from a transient reader failure.
        # Never truncate to the first pieces or export a partial placement.
        return dict(components=[], component_count=len(first), component_limit=32,
                    source_sha256=hashlib.sha256(Path(model).read_bytes()).hexdigest())
    if not 1 <= len(first) <= 32:
        raise ValueError('This layout needs 1 to 32 connected pieces.')
    if transforms and len(first) != len(transforms):
        raise ValueError('Supply a rigid placement for every piece exactly once.')
    pieces = []
    out = vertices.copy()
    for i, position in enumerate(np.sort(first)):
        select = labels == labels[position]
        idx = np.unique(faces[select].ravel())
        points = vertices[idx]
        lo, hi = points.min(0), points.max(0)
        if (hi-lo).max() < 1e-5:
            raise ValueError('Cannot identify a degenerate component.')
        record = dict(index=i, faces=int(select.sum()), bounds_mm=[lo.tolist(),hi.tolist()])
        if transforms:
            move=transforms[i]
            angles, shift = np.asarray(move['rotationDeg'],float), np.asarray(move['translationMm'],float)
            if angles.shape != (3,) or shift.shape != (3,) or not np.isfinite([angles,shift]).all() or                     abs(angles).max() > 3600 or abs(shift).max() > 100000:
                raise ValueError('Invalid rigid placement.')
            rotation = trimesh.transformations.euler_matrix(*np.radians(angles), axes='sxyz')[:3,:3]
            placed = points @ rotation.T + shift
            out[idx] = placed
            record['placed_bounds_mm'] = [placed.min(0).tolist(),placed.max(0).tolist()]
        pieces.append(record)
    result = dict(components=pieces, source_sha256=hashlib.sha256(Path(model).read_bytes()).hexdigest())
    if transforms:
        placed = trimesh.Trimesh(out, faces, process=False)
        data = placed.export(file_type='stl')
        if len(data) != 84 + 50*len(faces):
            raise ValueError('The number of faces changed.')
        with Path(dest).open('xb') as stream:
            stream.write(data)
        result.update(use_stl_sha256=hashlib.sha256(data).hexdigest(), use_subjects=[], use_groups=[])
    return result
