"""3MF designs held to their PURPOSE (src/cad/purpose.py), many in one process: each case is exported as the worker's
build does and inspected from the files. Run by cad-purpose.test.mjs with a JSON list of [fixture, parameters] or
[fixture, parameters, what to change in PURPOSE (null takes a key out)]; prints one JSON list of purpose blocks."""
import ast
import json
import sys
import tempfile
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True  # no __pycache__ beside the engine's sources
sys.path.insert(0, str(HERE.parent / 'src' / 'cad'))
import build123d as cad  # noqa: E402
from project3mf import export, export_parts, project_factory  # noqa: E402
from purpose import inspect_purpose, read  # noqa: E402
from worker import parameters  # noqa: E402


def purpose(fixture, overrides, folder, changes=None):
    script = HERE / 'fixtures' / 'cad-purpose' / fixture
    if changes:
        stated = {k: v for k, v in {**read(script)[0], **changes}.items() if v is not None}
        source = ast.parse(script.read_text())
        for node in source.body:
            if isinstance(node, ast.Assign) and ast.unparse(node.targets[0]) == 'PURPOSE':
                node.value = ast.parse(repr(stated), mode='eval').body
        script = Path(folder) / 'edited.py'
        script.write_text(ast.unparse(source))
    tree, declaration, merged = parameters(script.read_text(), overrides)
    declaration.value = ast.Name(id='__cad_parameters__', ctx=ast.Load())
    ast.fix_missing_locations(tree)
    design = {'__name__': 'cad_design', '__cad_parameters__': merged, 'project_3mf': project_factory({})}
    exec(compile(tree, str(script), 'exec'), design)
    out = Path(folder) / 'part'
    project = design['build']()
    export(project, out, 'solid')
    export_parts(project, out)
    cad.export_step(design['use'](), str(out) + '.use.step')
    return inspect_purpose({'output': folder, 'name': 'part', 'script': str(script)}, cad.import_step(str(out) + '.step'))


if __name__ == '__main__':
    results = []
    with redirect_stdout(StringIO()):
        for fixture, overrides, *changes in json.loads(sys.argv[1]):
            with tempfile.TemporaryDirectory() as tmp:
                results.append(purpose(fixture, overrides, tmp, *changes))
    print(json.dumps(results))
