"""Trusted CAD entry points. User code runs only in build, inside the OS sandbox.
Inspection is a fresh process: user stdout, globals and check claims are never receipts.
"""
import ast
import copy
import errno
import json
import math
import os
import resource
import sys
from pathlib import Path


def parameters(source, overrides):
    tree = ast.parse(source)
    declarations = [n for n in tree.body if isinstance(n, ast.Assign)
                    and any(isinstance(t, ast.Name) and t.id == 'P' for t in n.targets)]
    if len(declarations) != 1:
        raise ValueError('Declare exactly one top-level P = {...} dictionary of literal named parameters.')
    node = declarations[0]
    if len(node.targets) != 1:
        raise ValueError('Use one plain assignment P = {...}.')
    for mapping in (n for n in ast.walk(node.value) if isinstance(n, ast.Dict)):
        keys = [ast.literal_eval(k) for k in mapping.keys]
        if not all(isinstance(k, str) for k in keys) or len(keys) != len(set(keys)):
            raise ValueError('Use unique text keys in each P dictionary.')
    defaults = ast.literal_eval(node.value)
    if not isinstance(defaults, dict) or not all(isinstance(k, str) and k and len(k) <= 80 for k in defaults):
        raise ValueError('P must be a literal dictionary with named string keys.')
    if not isinstance(overrides, dict) or set(overrides) - set(defaults):
        raise ValueError('Unknown parameter override; only names declared in P may change.')
    merged = {**defaults, **overrides}
    if not isinstance(merged.get('print_in_place', True), bool):
        raise ValueError('P["print_in_place"] must be True or False.')
    clearance = merged.get('print_in_place_clearance_mm', 0)
    if type(clearance) not in (int, float) or not 0 <= clearance <= 10:
        raise ValueError('P["print_in_place_clearance_mm"] must be between 0 and 10 mm.')
    encoded = json.dumps(merged, allow_nan=False)
    if len(encoded) > 65536:
        raise ValueError('Parameter values exceed 64 KiB.')
    # Avoid surprising scalar/container type changes while allowing integer -> float dimensions.
    for key, value in overrides.items():
        original = defaults[key]
        numeric = lambda x: isinstance(x, (int, float)) and not isinstance(x, bool)
        if not (numeric(original) and numeric(value)) and type(original) is not type(value):
            raise ValueError('Parameter type changed: ' + key)
    return tree, node, merged


def check_declarations(namespace, declared, purpose):
    """Reject accidental drift from the parameters and purpose read by the inspector.

    Allow derived dimensions and temporary changes restored before returning.
    Compare nested values too. Python considers False equal to numeric zero.
    """
    def same(a, b):
        if isinstance(b, dict):
            return isinstance(a, dict) and a.keys() == b.keys() and all(same(a[k], v) for k, v in b.items())
        if isinstance(b, (list, tuple)):
            return type(a) is type(b) and len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
        return type(a) is type(b) and a == b

    current = namespace.get('P')
    if not isinstance(current, dict):
        raise ValueError('Keep the declared P dictionary available for edits.')
    for key, value in declared.items():
        if key not in current or not same(current[key], value):
            raise ValueError(f'P[{key!r}] changed during the build. Keep its declared value and use a separate derived dimension.')
    for key in ('print_in_place', 'print_in_place_clearance_mm'):
        if key in current and key not in declared:
            raise ValueError(f'Declare P[{key!r}] in the original dictionary so the inspector sees it.')
    if purpose is not None and not same(namespace.get('PURPOSE'), purpose):
        raise ValueError('PURPOSE changed during the build. Keep it literal and use $param for numeric references.')


def scan_loader(inputs):
    """Explicit coordinate preparation only; never infer units or scale to a requested fit."""
    declared = dict(inputs)
    def load_scan(name, *, source_units, up_axis, ground=True, reference_mm=None):
        import numpy as np
        import trimesh
        if name not in declared: raise ValueError('load_scan requires a declared input name.')
        if source_units not in ('m', 'mm'): raise ValueError('source_units must explicitly be m or mm.')
        axes = {'x': [1,0,0], '-x': [-1,0,0], 'y': [0,1,0], '-y': [0,-1,0], 'z': [0,0,1], '-z': [0,0,-1]}
        if up_axis not in axes: raise ValueError('up_axis must be x, -x, y, -y, z or -z: the object usage-up direction in the source frame.')
        if not isinstance(ground, bool): raise ValueError('ground must be a boolean.')
        m = trimesh.load(declared[name], force='mesh', process=False)
        if not isinstance(m, trimesh.Trimesh) or not len(m.vertices) or not np.isfinite(m.vertices).all():
            raise ValueError('Scan must contain a finite triangle mesh.')
        factor = 1000.0 if source_units == 'm' else 1.0
        # Smallest rotation; aligning an axis must not add an arbitrary yaw.
        direction = np.asarray(axes[up_axis], dtype=float)
        rotation_axis = np.cross(direction, [0,0,1])
        angle = float(np.arccos(np.clip(direction[2], -1, 1)))
        matrix = (np.eye(4) if angle == 0 else
                  trimesh.transformations.rotation_matrix(angle, rotation_axis if np.linalg.norm(rotation_axis) else [1,0,0]))
        # Optional calibration of the capture, independent of any destination
        # part. Apply about the scan origin before grounding or pose changes.
        ratio = 1.0
        if reference_mm is not None:
            if (not isinstance(reference_mm, (list, tuple)) or len(reference_mm) != 2 or
                    not all(type(v) in (int, float) and 0 < v <= 10000 for v in reference_mm)):
                raise ValueError('reference_mm requires two positive lengths in mm: observed on the scan, then measured on the same object.')
            scanned, physical = reference_mm
            if not 0.5 * scanned <= physical <= 2 * scanned:
                raise ValueError('Check the scan units and the measured reference, dimensions differ by more than a factor of two.')
            ratio = physical / scanned
        m.apply_scale(factor * ratio)
        m.apply_transform(matrix)
        lift = -float(m.bounds[0,2]) if ground else 0.0
        m.apply_translation([0,0,lift])
        m.merge_vertices()
        m.units = 'mm'
        m.metadata['cad_scan_frame'] = {'source_units':source_units,'units':'mm','source_up':up_axis,'up_axis':'z',
          'unit_factor':factor,'rotation':matrix.tolist(),'translation_z_mm':lift,'scale_to_fit':False}
        if reference_mm is not None:
            m.metadata['cad_scan_frame'].update(reference_mm=list(reference_mm), measured_factor=ratio)
        return m
    return load_scan


def limits():
    caps = [(resource.RLIMIT_FSIZE, 128 * 1024**2), (resource.RLIMIT_CPU, 900),
            (resource.RLIMIT_NOFILE, 128)]
    if sys.platform != 'darwin': caps.append((resource.RLIMIT_AS, 8 * 1024**3))
    for kind, requested in caps:
        _, hard = resource.getrlimit(kind)
        limit = requested if hard == resource.RLIM_INFINITY else min(requested, hard)
        resource.setrlimit(kind, (limit, limit))


def main():
    mode = sys.argv[1]
    if mode == 'imports':
        import build123d
        import trimesh
        import manifold3d
        import numpy, scipy, skimage, shapely
        from PIL import Image
        print(json.dumps({'build123d': build123d.__version__}))
        return
    request = json.loads(Path(sys.argv[2]).read_text())
    if mode == 'parameters':
        _, _, merged = parameters(Path(request['script']).read_text(), json.loads(Path(request['parameters']).read_text()))
        print(json.dumps(merged, allow_nan=False))
        return
    limits()
    # -I omits both cwd and script directory; import only our package-owned helper.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    if mode == 'build':
        # Mesh-only runs do not need to start the B-rep kernel. Scripts can still import it explicitly.
        if request.get('mode', 'solid') != 'mesh':
            import build123d as cad
        source = Path(request['script']).read_text()
        tree, declaration, merged = parameters(source, json.loads(Path(request['parameters']).read_text()))
        declaration.value = ast.Name(id='__cad_parameters__', ctx=ast.Load())
        ast.fix_missing_locations(tree)
        from scan_touchup import scan_touchup_factory
        from scan_measure import measure_scan
        from project3mf import Project3mf, export as export_project, export_parts, export_solid_stl, project_factory
        from purpose import applies, read
        declared_purpose, _ = read(request['script'])
        namespace = {'project_3mf': project_factory(request.get('inputs', {})), '__name__': 'cad_design', '__file__': request['script'], '__cad_parameters__': copy.deepcopy(merged), 'INPUTS': request.get('inputs', {}), 'load_scan': scan_loader(request.get('inputs', {})),
                     'scan_touchup': scan_touchup_factory(request.get('inputs', {})), 'measure_scan': measure_scan}
        exec(compile(tree, request['script'], 'exec'), namespace)
        check_declarations(namespace, merged, declared_purpose)
        shape = namespace['build']()
        check_declarations(namespace, merged, declared_purpose)
        out = Path(request['output']) / request['name']
        project = isinstance(shape, Project3mf)
        if project:
            # A 3MF project: parts and a manifest for the MCP to write the 3MF from, plus the usual combined exports.
            export_project(shape, out, request.get('mode', 'solid'))
            if request.get('mode', 'solid') == 'solid' and not shape.base:
                export_parts(shape, out)
        elif request.get('mode', 'solid') == 'mesh':
            import trimesh
            if not isinstance(shape, trimesh.Trimesh):
                raise ValueError('Mesh-mode build() must return a trimesh.Trimesh.')
            shape.export(str(out) + '.stl')
        else:
            if not isinstance(shape, cad.Shape) or not shape.is_valid or not shape.solids():
                raise ValueError('build() must return a valid build123d Shape containing solids.')
            export_solid_stl(shape, str(out) + '.stl')
            cad.export_step(shape, str(out) + '.step')
        # The design as it is used: the part with what it holds (held:<name>) and what it meets (world:<name>),
        # Z up. Exported for the inspection process, which computes its loads; the script never reports them.
        # A use() that fails costs the run its readiness, never the export build() already made. A 3MF project's use()
        # is called only when the script declares a PURPOSE to evaluate on it.
        if request.get('mode', 'solid') == 'solid' and callable(namespace.get('use')) and (not project or applies(request, project)):
            try:
                used = namespace['use']()
                check_declarations(namespace, merged, declared_purpose)
                if not isinstance(used, cad.Shape) or not used.solids():
                    raise ValueError('use() must return a build123d Shape: a Compound of the part with labelled held:<name> and world:<name> solids.')
                # STEP keeps one name for all copies of a shape: each body goes out as a shape of its own, so that two
                # pins made from one keep theirs.
                kids = list(used.children)
                if kids:
                    # The parent's pose is relative to the world. A child's location alone is relative to that parent.
                    kids = [copy.deepcopy(c).move(used.location) for c in kids]
                    used = cad.Compound(label=used.label, children=kids)
                cad.export_step(used, str(out) + '.use.step')
            except Exception as e:
                Path(str(out) + '.use.error').write_text(f'{type(e).__name__}: {e}'[:300])
    elif mode == 'inspect':
        from geometry import inspect
        if os.environ.get('CAD_WAIT_FOR_EXPORTS') == '1':
            if request.get('mode', 'solid') == 'solid':
                import build123d
            # Only the parent can write this pipe. Never take a signal from a file
            # in the job directory, which the design script can also write.
            if sys.stdin.readline() != 'inspect\n':
                raise RuntimeError('Inspection was not released by the host.')
        print(json.dumps(inspect(request), allow_nan=False))
    elif mode == 'fit':
        from geometry import fit
        print(json.dumps(fit(request), allow_nan=False))
    elif mode == 'view':
        from view import view
        print(json.dumps(view(request), allow_nan=False))
    elif mode == 'smoke':
        import socket
        import build123d as cad
        from geometry import inspect
        request['name'] = 'smoke'
        out = Path(request['output'])
        shape = cad.Box(10, 20, 30)
        cad.export_stl(shape, str(out / 'smoke.stl'))
        cad.export_step(shape, str(out / 'smoke.step'))
        result = inspect(request)
        # Prove this confinement actually rejects out-of-workspace writes and personal reads.
        for target, operation in [(out.parent / 'cad-forbidden-write', 'write'),
                                  (Path(request['home']) / '.ssh', 'read')]:
            try:
                if operation == 'write': target.write_text('forbidden')
                else: os.listdir(target)
            except (PermissionError, FileNotFoundError):
                pass
            except OSError as e:
                # A read-only sandbox root refuses the write with EROFS: that is a rejection too.
                if e.errno != errno.EROFS: raise
            else:
                raise RuntimeError('CAD confinement did not reject ' + operation)
        sock = socket.socket()
        sock.settimeout(1)
        try:
            sock.connect(('192.0.2.1', 443))
        except OSError:
            pass
        else:
            raise RuntimeError('CAD confinement did not reject network access')
        finally:
            sock.close()
        print(json.dumps({'build123d': cad.__version__, **result['checks'], 'solid_count': result['solid_count']}))
    else:
        raise ValueError('Unknown CAD operation')


if __name__ == '__main__':
    main()
