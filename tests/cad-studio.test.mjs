import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const python =
  process.env.CAD_RENDER_PYTHON ||
  (process.env.CAD_E2E_DATA_DIR &&
    path.join(process.env.CAD_E2E_DATA_DIR, "runtime", "bin", "python"));
const skip = !python && "set CAD_RENDER_PYTHON or CAD_E2E_DATA_DIR to a CAD runtime";
const cadDir = fileURLToPath(new URL("../src/cad/", import.meta.url));

const run = (body) => {
  const result = spawnSync(
    python,
    ["-I", "-B", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(cadDir)})\n${body}`],
    { encoding: "utf8", timeout: 90000 },
  );
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result.stdout;
};

test("studio_perspective renders multi-color parts without float32 z-buffer striping", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh
from studio import studio_perspective

base = trimesh.creation.box((50, 50, 6))
top = trimesh.creation.cylinder(radius=12, height=14, sections=48)
top.apply_translation((0, 0, 10))
img, proj = studio_perspective([(base, (44, 73, 117)), (top, (224, 101, 59))], size=400, backdrop='dark')
assert img.size == (400, 400)
arr = np.asarray(img, dtype=float)
# Center of the studio image should show colorful lit plastic, not background or alternating stripes
center = arr[150:250, 150:250]
assert center.std() > 8.0, f"unexpected flat center: {center.std()}"
# Check row-to-row smoothness on the flat top of the base (float32 striping would produce huge alternating diffs)
row_diff = np.abs(np.diff(arr[240:275, 190:210], axis=0)).mean()
assert row_diff < 12.0, f"striping artifact detected: row_diff={row_diff}"
assert proj is not None
px, py = proj((0, 0, 10))
assert 50 < px < 350 and 50 < py < 350
`);
});

test("build_showcase generates hero, exploded Inside diagram, and structured metadata with SHOWCASE declaration", { skip }, () => {
  run(String.raw`
import json, tempfile
from pathlib import Path
import trimesh
from PIL import Image
from studio import build_showcase

with tempfile.TemporaryDirectory(prefix='cad-showcase-') as tmp:
    root = Path(tmp)
    script = root / 'toy.py'
    script.write_text('''
P = {"diameter": 40}
SHOWCASE = {
    "tagline": "A three-gear desktop spinner with a snap-in axle.",
    "how_it_works": [
        "Turn the crank to drive the sun gear.",
        "Three planet gears orbit inside the ring.",
    ],
    "hardware": ["2x M3x8 screws"],
    "highlight": {"value": "3x", "label": "gear ratio per turn"},
}
''')
    a = trimesh.creation.box((40, 40, 6)); a.apply_translation((0, 0, 3))
    b = trimesh.creation.cylinder(radius=10, height=10, sections=32); b.apply_translation((0, 0, 12))
    merged = trimesh.util.concatenate([a, b])
    base = root / 'toy'
    merged.export(str(base) + '.stl')
    sc = build_showcase(base, merged, root / 'renders', script_path=str(script), purpose={'material': 'PLA', 'motions': [{'kind': 'rotary'}], 'connections': [{'by': 'snap'}]})
    assert sc['part_count'] == 2, sc
    assert len(sc['parts']) == 2
    assert sc['tagline'].startswith('A three-gear')
    assert len(sc['how_it_works']) == 2
    assert sc['hardware'] == ['2x M3x8 screws']
    assert sc['highlight'] == {'value': '3x', 'label': 'gear ratio per turn'}
    assert sc['mechanisms'] == ['rotary', 'snap'], sc
    assert sc['estimated_grams'] > 0
    assert Path(sc['hero']).is_file()
    assert Path(sc['exploded']).is_file()
    assert Image.open(sc['hero']).size == (1024, 1024)
    assert Image.open(sc['exploded']).size == (1200, 1440)
`);
});

test("cad_view supports style='studio' and exploded=True", { skip }, () => {
  run(String.raw`
import tempfile
from pathlib import Path
import trimesh
from PIL import Image
from view import view

with tempfile.TemporaryDirectory(prefix='cad-view-studio-') as tmp:
    root = Path(tmp)
    a = trimesh.creation.box((30, 30, 5)); a.apply_translation((0, 0, 2.5))
    b = trimesh.creation.cylinder(radius=8, height=12, sections=32); b.apply_translation((0, 0, 11))
    model = root / 'pair.stl'
    trimesh.util.concatenate([a, b]).export(model)

    out_studio = root / 'out-studio'; out_studio.mkdir()
    res_studio = view({'model': str(model), 'model_name': 'pair.stl', 'output': str(out_studio), 'style': 'studio', 'backdrop': 'dark'})
    assert (out_studio / 'view.png').is_file() and (out_studio / 'view.jpg').is_file()
    assert any('(studio)' in p for p in res_studio['pictures'])

    out_exp = root / 'out-exploded'; out_exp.mkdir()
    res_exp = view({'model': str(model), 'model_name': 'pair.stl', 'output': str(out_exp), 'exploded': True, 'backdrop': 'light'})
    assert res_exp['part_count'] == 2
    assert Image.open(out_exp / 'view.png').size == (1200, 1440)
`);
});

test("studio loader honors project_3mf per-part color and palette fields", { skip }, () => {
  run(String.raw`
import json, tempfile
from pathlib import Path
import trimesh
from studio import load_parts_for_studio

with tempfile.TemporaryDirectory(prefix='cad-colors-') as tmp:
    root = Path(tmp)
    parts_dir = root / 'model.parts'
    parts_dir.mkdir()
    trimesh.creation.box((20, 20, 4)).export(parts_dir / '0.stl')
    trimesh.creation.box((10, 10, 8)).export(parts_dir / '1.stl')
    manifest = root / 'model.project.json'
    manifest.write_text(json.dumps({
        'version': 1,
        'base': None,
        'materials': ['PLA', 'PETG'],
        'objects': [
            {'name': 'Base', 'plate': 1, 'parts': [{'stl': 0, 'name': 'Base', 'filament': 1, 'color': '#112233'}]},
            {'name': 'Knob', 'plate': 1, 'parts': [{'stl': 1, 'name': 'Knob', 'filament': 2, 'color': '#AABBCC'}]},
        ],
    }))
    loaded = load_parts_for_studio(root / 'model.stl', project_manifest=str(manifest))
    assert [p['rgb'] for p in loaded] == [(0x11, 0x22, 0x33), (0xAA, 0xBB, 0xCC)], loaded

    # Also test palette dict (optical mix components + preview)
    manifest2 = root / 'mix.project.json'
    mix_dir = root / 'mix.parts'
    mix_dir.mkdir()
    trimesh.creation.box((20, 20, 4)).export(mix_dir / '0.stl')
    trimesh.creation.box((10, 10, 8)).export(mix_dir / '1.stl')
    manifest2.write_text(json.dumps({
        'version': 1,
        'base': None,
        'palette': {'components': ['#FF0000', '#0000FF'], 'preview': '#800080', 'ratios_pct': [50, 50]},
        'objects': [
            {'name': 'A', 'plate': 1, 'parts': [{'stl': 0, 'name': 'A', 'filament': 1}]},
            {'name': 'Mix', 'plate': 1, 'parts': [{'stl': 1, 'name': 'Mix', 'filament': 3}]},
        ],
    }))
    loaded2 = load_parts_for_studio(root / 'mix.stl', project_manifest=str(manifest2))
    assert [p['rgb'] for p in loaded2] == [(0xFF, 0x00, 0x00), (0x80, 0x00, 0x80)], loaded2
`);
});

test("studio_perspective with focus frames the focus ball tightly and clips near-plane geometry", { skip }, () => {
  run(String.raw`
import numpy as np, trimesh
from studio import studio_perspective

# Wide plate (200mm) with a tiny bright red 6mm pin at (60, 0, 5)
plate = trimesh.creation.box((200, 80, 4))
pin = trimesh.creation.cylinder(radius=3, height=8, sections=32)
pin.apply_translation((60, 0, 6))
img, proj = studio_perspective(
    [(plate, (40, 50, 60)), (pin, (235, 50, 40))],
    size=300,
    focus=(np.array([60.0, 0.0, 6.0]), 5.0),
    backdrop='dark',
)
px, py = proj((60.0, 0.0, 6.0))
assert abs(px - 150) < 5 and abs(py - 150) < 5, (px, py)
arr = np.asarray(img, dtype=float)
# Red pin should fill the center region of the focused view (R strongly > B)
center = arr[110:190, 110:190]
red_pixels = ((center[:, :, 0] - center[:, :, 2]) > 60).sum()
assert red_pixels > 1500, f"expected focused red pin to fill center, got {red_pixels} pixels"
`);
});
