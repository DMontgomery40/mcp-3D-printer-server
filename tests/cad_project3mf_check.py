"""project_3mf's inspection export (src/cad/project3mf.py) judged as the engine judges it. Run by cad-project-3mf.test.mjs
with one case name; prints one JSON line with "ok" and what the case measured."""
import json
import sys
import tempfile
import zipfile
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

import numpy as np
import trimesh

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True  # no __pycache__ beside the engine's sources
sys.path.insert(0, str(HERE.parent / "src" / "cad"))
from project3mf import Project3mf, export  # noqa: E402
from geometry import inspect, manifold, mesh as load_mesh  # noqa: E402

CORE = 'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"'
PROD = 'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"'


def box(lo, hi):
    return trimesh.creation.box(bounds=[lo, hi])


def mesh_xml(object_id, m):
    vertices = ''.join(f'<vertex x="{x:g}" y="{y:g}" z="{z:g}"/>' for x, y, z in m.vertices)
    triangles = ''.join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in m.faces)
    return f'<object id="{object_id}" type="model"><mesh><vertices>{vertices}</vertices><triangles>{triangles}</triangles></mesh></object>'


def write_3mf(folder, root, files, settings):
    path = Path(folder) / 'base.3mf'
    with zipfile.ZipFile(path, 'w') as archive:
        archive.writestr('3D/3dmodel.model', root)
        for name, text in files.items():
            archive.writestr(name, text)
        archive.writestr('Metadata/model_settings.config', settings)
        archive.writestr('Metadata/project_settings.config', json.dumps({'filament_colour': ['#111111', '#222222', '#333333']}))
    return path


def reused_ids(folder, count):
    """Object 10 made of `count` parts, each object id 1 in its own model file: part k is a 1 mm cube at x = 3k."""
    files = {f'3D/Objects/part_{k}.model': f'<?xml version="1.0"?><model {CORE}><resources>{mesh_xml(1, box([3 * k, 0, 0], [3 * k + 1, 1, 1]))}</resources><build/></model>'
             for k in range(count)}
    components = ''.join(f'<component p:path="/3D/Objects/part_{k}.model" objectid="1"/>' for k in range(count))
    root = (f'<?xml version="1.0"?><model {CORE} {PROD}><resources><object id="10" type="model"><components>{components}</components></object>'
            '</resources><build><item objectid="10"/></build></model>')
    settings = '<config><object id="10"><metadata key="name" value="Row"/><metadata key="extruder" value="1"/></object></config>'
    return write_3mf(folder, root, files, settings)


def run(project, folder, mode='mesh'):
    out = Path(folder) / 'design'
    with redirect_stdout(StringIO()):
        export(project, out, mode)
    return out


def judged(out, mode='mesh'):
    with redirect_stdout(StringIO()):
        result = inspect({'output': str(out.parent), 'name': out.name, 'mode': mode})
    return {'valid': result['valid'], 'solid_count': result['solid_count'], 'volume_mm3': result['volume_mm3'], 'checks': {k: v for k, v in result['checks'].items() if v is not None}}


def cubes_at(out):
    """The x position of each 1 mm-or-larger body in the combined inspection STL, by its min corner."""
    parts = load_mesh(str(out) + '.stl').split(only_watertight=False)
    return sorted([round(float(p.bounds[0][0]), 3), round(float(p.extents[0]), 3)] for p in parts)


def case_lone_colour(folder):
    # A volume assignment of 1 is ignored in Studio when this is the only volume.
    base = HERE / 'fixtures/studio-02.08.02.61/two-plates-three-filaments-unsliced.3mf'
    path = Path(folder) / 'lid.3mf'
    with zipfile.ZipFile(base) as src, zipfile.ZipFile(path, 'w') as dest:
        for name in src.namelist():
            data = src.read(name)
            if name == 'Metadata/model_settings.config':
                start = data.index(b'>', data.index(b'<part id="5"')) + 1
                data = data[:start] + b'<metadata key="extruder" value="1"/>' + data[start:]
            dest.writestr(name, data)
    project = Project3mf('kit', path)
    lid = project.object(6)
    project.add_part(box([0, 0, 10], [1, 1, 11]), name='Badge', object=6)
    colours = [lid.parts[0].filament, project._edits[-1]['filament']]
    return {'ok': colours == [2, 2], 'colours': colours}


def case_reused_ids_two(folder):
    """Replacing the part in part_1.model leaves part_0.model's part 1 as it was in the inspection STL."""
    project = Project3mf('kit', reused_ids(folder, 2))
    second = next(p for p in project.objects[0].parts if p.path == '/3D/Objects/part_1.model')
    project.replace_part(second, box([3, 0, 0], [5, 2, 2]))
    found = cubes_at(run(project, folder))
    return {'ok': found == [[0.0, 1.0], [3.0, 2.0]], 'bodies': found}


def case_reused_ids_three(folder):
    """Three files reuse object id 1; replacing the middle one's part changes only that part's inspection geometry."""
    project = Project3mf('kit', reused_ids(folder, 3))
    middle = next(p for p in project.objects[0].parts if p.path == '/3D/Objects/part_1.model')
    project.replace_part(middle, box([3, 0, 0], [5, 2, 2]))
    found = cubes_at(run(project, folder))
    return {'ok': found == [[0.0, 1.0], [3.0, 2.0], [6.0, 1.0]], 'bodies': found}


def case_placed_twice(folder):
    """An object that places one mesh twice (at x = 0 and x = 5) shows the replacement in both places, as the writer
    puts it under each component transform."""
    root = (f'<?xml version="1.0"?><model {CORE}><resources>{mesh_xml(1, box([0, 0, 0], [1, 1, 1]))}'
            '<object id="2" type="model"><components><component objectid="1"/><component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object>'
            '</resources><build><item objectid="2"/></build></model>')
    settings = '<config><object id="2"><metadata key="name" value="Pair"/><metadata key="extruder" value="1"/></object></config>'
    project = Project3mf('kit', write_3mf(folder, root, {}, settings))
    project.replace_part(project.objects[0].parts[0], box([0, 0, 0], [2, 2, 2]))
    found = cubes_at(run(project, folder))
    return {'ok': found == [[0.0, 2.0], [5.0, 2.0]], 'bodies': found}


def case_touching_new(folder):
    """A new mesh project whose object is two colour parts stacked on the same footprint is one valid body."""
    project = Project3mf(None, None)
    project.add_part(box([0, 0, 0], [10, 10, 3]), name='Base', filament=1, object='Tag')
    project.add_part(box([0, 0, 3], [10, 10, 4]), name='Top', filament=2, object='Tag')
    result = judged(run(project, folder))
    return {'ok': result['valid'], **result}


def case_touching_edit(folder):
    """An edit adding a colour part that sits on a base part's top face, across its whole footprint, stays valid; so
    does a three-part tower whose object the build places twice."""
    root = (f'<?xml version="1.0"?><model {CORE}><resources>{mesh_xml(1, box([0, 0, 0], [10, 10, 3]))}'
            '<object id="2" type="model"><components><component objectid="1"/></components></object></resources>'
            '<build><item objectid="2"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></build></model>')
    settings = '<config><object id="2"><metadata key="name" value="Tag"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="Base"/></part></object></config>'
    project = Project3mf('kit', write_3mf(folder, root, {}, settings))
    project.add_part(box([0, 0, 3], [10, 10, 4]), name='Top', filament=2, object='Tag')
    project.add_part(box([2, 2, 4], [8, 8, 6]), name='Cap', filament=3, object='Tag')
    result = judged(run(project, folder))
    return {'ok': result['valid'], **result}


def self_touching():
    """Two blocks on one plate that meet along a single upright edge: one sound body, with four faces on that edge."""
    blocks = [manifold(box(*corners)) for corners in ([[0, 0, 0], [20, 20, 3]], [[0, 0, 3], [10, 10, 8]], [[10, 10, 3], [20, 20, 8]])]
    body = (blocks[0] + blocks[1] + blocks[2]).to_mesh()
    return trimesh.Trimesh(np.asarray(body.vert_properties, dtype=float)[:, :3], np.asarray(body.tri_verts), process=False)


def case_self_touching(folder):
    """A body that touches itself along an edge is valid alone, with a colour part on it, as a fused scan is, with a chip
    hanging on by an edge, and beside two specks that touch each other."""
    results = []
    chips = {'chip': [box([10, -.3, 3], [10.3, 0, 8])], 'specks': [box([30, 0, 0], [30.3, .3, .3]), box([30.3, .3, 0], [30.6, .6, .3])]}
    for shape in ('alone', 'two colours', 'chip', 'specks'):
        body = trimesh.util.concatenate([self_touching(), *chips.get(shape, [])])
        project = Project3mf(None, None)
        project.add_part(body, name='Body', filament=1, object='Tag')
        if shape == 'two colours':
            project.add_part(box([0, 0, 8], [10, 10, 9]), name='Top', filament=2, object='Tag')
        where = Path(folder) / shape
        where.mkdir()
        results.append(judged(run(project, where)))
    welded = load_mesh(str(Path(folder) / 'alone' / 'design') + '.stl')
    return {'ok': not welded.is_watertight and all(r['valid'] for r in results)
            and [r['solid_count'] for r in results] == [1, 1, 1, 2]
            and abs(results[0]['volume_mm3'] - 2200) < 1e-3 and abs(results[1]['volume_mm3'] - 2300) < 1e-3
            and abs(results[2]['volume_mm3'] - 2200.45) < 1e-3, 'results': results}


def case_self_touching_defects(folder):
    """The same body still fails with a face missing or turned over, and so do two separate objects that share an edge,
    however large an object stands beside them."""
    sound = self_touching()
    turned = sound.faces.copy()
    turned[0] = turned[0][::-1]
    shapes = {'missing': [trimesh.Trimesh(sound.vertices, sound.faces[1:], process=False)],
              'turned': [trimesh.Trimesh(sound.vertices, turned, process=False)],
              'two objects': [box([0, 0, 0], [10, 10, 3]), box([10, 10, 0], [20, 20, 3])]}
    shapes['beside a large one'] = shapes['two objects'] + [box([50, 0, 0], [250, 200, 100])]
    results = {}
    for name, bodies in shapes.items():
        project = Project3mf(None, None)
        for index, body in enumerate(bodies):
            project.add_part(body, name=f'Body {index}', filament=1, object=f'Tag {index}')
        where = Path(folder) / name
        where.mkdir()
        results[name] = judged(run(project, where))
    return {'ok': not any(r['valid'] or r['volume_mm3'] is not None for r in results.values())
            and results['turned']['checks']['winding_consistent'] is False and results['missing']['checks']['watertight'] is False, 'results': results}


def case_defect_still_fails(folder):
    """A colour part with a missing face, touching a sound one, still fails the checks: fusing never hides a hole."""
    open_box = box([0, 0, 3], [10, 10, 4])
    open_box = trimesh.Trimesh(open_box.vertices, open_box.faces[:-1], process=False)
    project = Project3mf(None, None)
    project.add_part(box([0, 0, 0], [10, 10, 3]), name='Base', filament=1, object='Tag')
    project.add_part(open_box, name='Top', filament=2, object='Tag')
    result = judged(run(project, folder))
    return {'ok': result['valid'] is False and result['checks']['watertight'] is False, **result}


def case_negative_volume_refused(folder):
    """A negative volume must not disappear from the inspection of an imported project."""
    root = (f'<?xml version="1.0"?><model {CORE}><resources>{mesh_xml(1, box([0, 0, 0], [10, 10, 10]))}'
            f'{mesh_xml(2, box([3, 3, -1], [7, 7, 11]))}'
            '<object id="3" type="model"><components><component objectid="1"/><component objectid="2"/></components></object>'
            '</resources><build><item objectid="3"/></build></model>')
    settings = ('<config><object id="3"><metadata key="name" value="Body with a hole"/>'
                '<part id="1" subtype="normal_part"/><part id="2" subtype="negative_part"/>'
                '</object></config>')
    try:
        project = Project3mf('kit', write_3mf(folder, root, {}, settings))
    except ValueError as error:
        return {'ok': 'negative' in str(error).lower() and not (Path(folder) / 'design.stl').exists(), 'refused': str(error),
                'output_written': (Path(folder) / 'design.stl').exists()}
    project.set_part(project.objects[0].parts[0], name='Edited body')
    out = run(project, folder)
    return {'ok': False, 'refused': False, 'uncut_volume': float(load_mesh(str(out) + '.stl').volume)}


def case_nested_assembly_refused(folder):
    """An unselected assembly in another file must not disappear from inspection during a separate edit."""
    root = (f'<model {CORE} {PROD}><resources>{mesh_xml(1, box([0, 0, 0], [1, 1, 1]))}'
            '<object id="2" type="model"><components><component objectid="1"/></components></object>'
            '<object id="3" type="model"><components><component p:path="/3D/Objects/b.model" objectid="9"/></components></object>'
            '</resources><build><item objectid="2"/><item objectid="3" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></build></model>')
    files = {'3D/Objects/b.model': f'<model {CORE} {PROD}><resources>{mesh_xml(1, box([0, 0, 0], [1, 1, 1]))}'
             '<object id="9" type="model"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/></components></object>'
             '</resources><build/></model>'}
    settings = '<config><object id="2"><part id="1" subtype="normal_part"/></object></config>'
    try:
        project = Project3mf('kit', write_3mf(folder, root, files, settings))
    except ValueError as error:
        return {'ok': 'nested' in str(error).lower() and not (Path(folder) / 'design.stl').exists(),
                'refused': str(error), 'output_written': (Path(folder) / 'design.stl').exists()}
    project.set_part(project.objects[0].parts[0], name='Edited body')
    found = cubes_at(run(project, folder))
    return {'ok': False, 'refused': False, 'inspection_bodies': found}


def case_replace_inch_unit(folder):
    """Replacing a part from a non-millimeter sub-model restores its native unit scale in the exported part STL while
    keeping millimeter dimensions in the combined inspection STL."""
    root = (f'<?xml version="1.0"?><model unit="millimeter" {CORE} {PROD}><resources>'
            '<object id="2" type="model"><components>'
            '<component p:path="/3D/Objects/inch_part.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 10 0 0"/>'
            '</components></object></resources><build><item objectid="2"/></build></model>')
    files = {
        '3D/Objects/inch_part.model': f'<?xml version="1.0"?><model unit="inch" {CORE}><resources>{mesh_xml(1, box([0, 0, 0], [1, 1, 1]))}</resources><build/></model>',
    }
    settings = '<config><object id="2"><metadata key="name" value="InchBox"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"/></object></config>'
    project = Project3mf('kit', write_3mf(folder, root, files, settings))
    part = project.objects[0].parts[0]
    project.replace_part(part, part.mesh.copy())
    out = run(project, folder)
    part_stl = load_mesh(str(Path(str(out) + '.parts') / '0.stl'))
    combined_stl = load_mesh(str(out) + '.stl')
    part_extents = [round(float(v), 4) for v in part_stl.extents]
    combined_bounds = [[round(float(v), 3) for v in combined_stl.bounds[0]], [round(float(v), 3) for v in combined_stl.bounds[1]]]
    ok = part_extents == [1.0, 1.0, 1.0] and combined_bounds == [[10.0, 0.0, 0.0], [35.4, 25.4, 25.4]]
    return {'ok': ok, 'part_extents': part_extents, 'combined_bounds': combined_bounds}


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        print(json.dumps(globals()['case_' + sys.argv[1]](tmp)))
