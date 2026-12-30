// cad_run's 3MF project output (scan-to-make #642): a design script returns project_3mf(), the sandbox meshes the
// parts and writes a manifest, and this process writes the 3MF. The offline tests drive the writer with a manifest
// as the sandbox writes it; the real test (CAD_E2E_DATA_DIR) runs the whole path through cad_run.
import { trackedMkdtempSync } from "./support/temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { writeCadProject3mf } from "../dist/counterpart/make-3mf.js";
import { listModelPlates } from "../dist/counterpart/model-plates.js";

const KIT = fileURLToPath(new URL("./fixtures/studio-02.08.02.61/two-plates-three-filaments-unsliced.3mf", import.meta.url));
const SLICED = fileURLToPath(new URL("./fixtures/studio-02.08.02.61/two-plates-three-filaments-sliced.3mf", import.meta.url));

function boxStl(min, max) {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const t = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const buffer = Buffer.alloc(84 + t.length * 50);
  buffer.writeUInt32LE(t.length, 80);
  t.forEach((triangle, index) => {
    let offset = 84 + index * 50 + 12;
    for (const vertex of triangle) for (const value of v[vertex]) { buffer.writeFloatLE(value, offset); offset += 4; }
  });
  return buffer;
}

/** A run folder as the sandbox leaves it: <name>.parts/<n>.stl. */
function job(t, boxes) {
  const directory = trackedMkdtempSync(path.join(os.tmpdir(), "cad-project-3mf-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const parts = path.join(directory, "design.parts");
  fs.mkdirSync(parts);
  boxes.forEach(([min, max], index) => fs.writeFileSync(path.join(parts, `${index}.stl`), boxStl(min, max)));
  return { directory, parts, out: path.join(directory, "design.3mf") };
}

const summary = plates => plates.map(plate => [plate.index, plate.build_items, plate.parts.map(part => [part.name, part.filament, part.object_id, part.path])]);

test("an edited designer 3MF keeps its plates, settings and other parts and changes only what the script changed", async (t) => {
  const run = job(t, [[[-4, -4, 5], [4, 4, 6.2]], [[-5, -5, -5], [5, 5, 10]]]);
  const result = await writeCadProject3mf({ version: 1, base: "kit", edits: [
    { op: "add_part", object_id: 2, name: "Badge & <logo>", filament: 2, stl: 0 },
    { op: "replace_part", object_id: 6, part_id: 5, path: "/3D/Objects/object_3.model", stl: 1 },
    { op: "set_part", object_id: 4, part_id: 3, name: "Trim (body colour)", filament: 1 },
  ] }, run.parts, { kit: KIT }, run.out);
  assert.equal(result.base, "kit");
  assert.equal(result.changed.length, 3);
  const plates = await listModelPlates(run.out);
  assert.deepEqual(summary(plates.plates), [
    [0, [0, 1], [["Body", 1, 1, "/3D/Objects/object_1.model"], ["Badge & <logo>", 2, 2, "/3D/Objects/object_1.model"], ["Trim (body colour)", 1, 3, "/3D/Objects/object_2.model"]]],
    [1, [2], [["Lid", 2, 5, "/3D/Objects/object_3.model"]]]]);
  assert.deepEqual(plates.plates.map(plate => plate.filaments.map(filament => filament.index)), [[1, 2], [2]]);
  assert.deepEqual(plates.project_filaments.map(filament => filament.colour), ["#000000", "#FEC600", "#5B6579"], "the designer's filaments stay");
  // Byte for byte, every file the edit did not touch, in the same order and with no added folder entries.
  const before = await JSZip.loadAsync(fs.readFileSync(KIT)), after = await JSZip.loadAsync(fs.readFileSync(run.out));
  assert.deepEqual(Object.keys(after.files), Object.keys(before.files));
  const changed = [];
  for (const name of Object.keys(before.files)) {
    if (!(await before.file(name).async("nodebuffer")).equals(await after.file(name).async("nodebuffer"))) changed.push(name);
  }
  assert.deepEqual(changed.sort(), ["3D/3dmodel.model", "3D/Objects/object_1.model", "3D/Objects/object_3.model", "Metadata/model_settings.config"]);
  const settings = await after.file("Metadata/model_settings.config").async("string");
  assert.match(settings, /<metadata key="name" value="Badge &amp; &lt;logo&gt;"\/>/, "names stay escaped for Bambu Studio");
  const root = await after.file("3D/3dmodel.model").async("string");
  assert.match(root, /<component p:path="\/3D\/Objects\/object_1\.model" objectid="2" p:UUID="[0-9a-f-]+" transform="1 0 0 0 1 0 0 0 1 0 0 0"\/>/);
  const lid = await after.file("3D/Objects/object_3.model").async("string");
  assert.match(lid, /<vertex x="-5" y="-5" z="10"\/>/, "the Lid's mesh is the replacement");
});

test("a single volume follows its object's filament on import and after an edit", async (t) => {
  const run = job(t, []);
  // A conflicting part assignment in the Studio fixture disappears on import.
  // Studio slices the lid with its object (2) and wall (3), never the part's 1.
  const zip = await JSZip.loadAsync(fs.readFileSync(KIT));
  const xml = await zip.file("Metadata/model_settings.config").async("string");
  zip.file("Metadata/model_settings.config", xml
    .replace('<object id="6">', '<object id="6"><metadata key="wall_filament" value="3"/>')
    .replace(/<part id="5"[^>]*>/, '$&<metadata key="extruder" value="1"/>'));
  const conflicting = path.join(run.directory, "lid.3mf");
  fs.writeFileSync(conflicting, await zip.generateAsync({ type: "nodebuffer" }));
  const lid = (await listModelPlates(conflicting)).plates[1];
  assert.deepEqual(lid.filaments.map(f => f.index), [2, 3]);
  assert.equal(lid.parts[0].filament, 2);

  await writeCadProject3mf({ version: 1, base: "kit", edits: [
    { op: "set_part", object_id: 6, part_id: 5, filament: 1 },
  ] }, run.parts, { kit: KIT }, run.out);
  const after = await JSZip.loadAsync(fs.readFileSync(run.out));
  const result = await after.file("Metadata/model_settings.config").async("string");
  const lidSettings = result.split('<object id="6">')[1].split('</object>')[0];
  assert.match(lidSettings.split("<part")[0], /<metadata key="extruder" value="1"/);
  const plates = (await listModelPlates(run.out)).plates;
  assert.deepEqual(plates.map(plate => plate.filaments.map(f => f.index)), [[1, 3], [1]]);
  assert.equal(plates[1].parts[0].filament, 1);
});

test("adding a part cannot reactivate an ignored single-volume assignment", async (t) => {
  const run = job(t, [[[0, 0, 0], [1, 1, 1]]]);
  const zip = await JSZip.loadAsync(fs.readFileSync(KIT));
  const xml = await zip.file("Metadata/model_settings.config").async("string");
  zip.file("Metadata/model_settings.config", xml.replace(/<part id="5"[^>]*>/, '$&<metadata key="extruder" value="1"/>'));
  const base = path.join(run.directory, "base.3mf");
  fs.writeFileSync(base, await zip.generateAsync({ type: "nodebuffer" }));
  await writeCadProject3mf({ version: 1, base: "kit", edits: [
    { op: "add_part", object_id: 6, stl: 0, name: "Badge", filament: 3 },
  ] }, run.parts, { kit: base }, run.out);
  const plates = (await listModelPlates(run.out)).plates;
  assert.deepEqual(plates[1].parts.map(p => [p.name, p.filament]), [["Lid", 2], ["Badge", 3]]);
  assert.deepEqual(plates.map(plate => plate.filaments.map(f => f.index)), [[1, 3], [2, 3]]);
});

test("editing a lone part inserts a missing object assignment without replacing a nested one", async (t) => {
  const run = job(t, []);
  const zip = await JSZip.loadAsync(fs.readFileSync(KIT));
  const original = await zip.file("Metadata/model_settings.config").async("string");
  const [others, lid] = original.split('<object id="6">');
  // Start with a part-only assignment, and a separate wall override.
  const settings = lid.replace('<metadata key="extruder" value="2"/>', '<metadata key="wall_filament" value="3"/>')
    .replace(/<part id="5"[^>]*>/, '$&<metadata key="extruder" value="2"/>');
  zip.file("Metadata/model_settings.config", others + '<object id="6">' + settings);
  const base = path.join(run.directory, "no-default.3mf");
  fs.writeFileSync(base, await zip.generateAsync({ type: "nodebuffer" }));
  const read = async file => (await listModelPlates(file)).plates[1].filaments.map(f => f.index);
  assert.deepEqual(await read(base), [1, 3], "Studio defaults the object to 1");
  await writeCadProject3mf({ version: 1, base: "kit", edits: [
    { op: "set_part", object_id: 6, part_id: 5, filament: 2, name: "Lid & trim" },
  ] }, run.parts, { kit: base }, run.out);
  const edited = await JSZip.loadAsync(fs.readFileSync(run.out));
  const [unchanged, updated] = (await edited.file("Metadata/model_settings.config").async("string")).split('<object id="6">');
  assert.equal(unchanged, others);
  const [parent, part] = updated.split("</object>")[0].split("<part ");
  assert.match(parent, /<metadata key="extruder" value="2"\/>/);
  assert.match(part, /<metadata key="extruder" value="2"\/>/);
  assert.match(part, /Lid &amp; trim/);
  assert.deepEqual(await read(run.out), [2, 3], "the separate wall choice still applies");
  assert.deepEqual(await read(base), [1, 3], "edits leave the original project alone");
});

test("a new project puts each object on its plate as Bambu Studio lays plates out, with each part's filament", async (t) => {
  const run = job(t, [[[-10, -10, 0], [10, 10, 3]], [[-4, -4, 3], [4, 4, 4]], [[25, -5, 0], [35, 5, 10]]]);
  await writeCadProject3mf({ version: 1, base: null, objects: [
    { name: "Coaster", plate: 1, parts: [{ stl: 0, name: "Tile", filament: 1 }, { stl: 1, name: "Dot", filament: 2 }] },
    { name: "Cube", plate: 2, parts: [{ stl: 2, name: "Cube", filament: 3 }] },
  ] }, run.parts, {}, run.out);
  const plates = await listModelPlates(run.out);
  assert.deepEqual(summary(plates.plates), [[0, [0], [["Tile", 1, 1, undefined], ["Dot", 2, 2, undefined]]], [1, [1], [["Cube", 3, 3, undefined]]]]);
  assert.deepEqual(plates.plates.map(plate => plate.objects), [["Coaster"], ["Cube"]]);
  const zip = await JSZip.loadAsync(fs.readFileSync(run.out));
  const items = [...(await zip.file("3D/3dmodel.model").async("string")).matchAll(/<item objectid="(\d+)" transform="([^"]+)"/g)].map(m => [m[1], m[2]]);
  // Two plates: two columns, 256 mm bed plus a fifth apart; each plate's objects centred on it, lowest point on the bed.
  assert.deepEqual(items, [["4", "1 0 0 0 1 0 0 0 1 128 128 0"], ["5", "1 0 0 0 1 0 0 0 1 405.2 128 0"]]);
});

test("named CAD plates retain the requested material on the original filament index, without print presets", async t => {
  const plates = ['Frame & "ball"', 'Grips <soft>'];
  for (const count of [1, 2]) {
    const run = job(t, Array.from({length:count}, () => [[0, 0, 0], [7, 8, 3]]));
    await writeCadProject3mf({version:1, plate_names:plates.slice(0,count), materials:["PC","TPU"].slice(0,count),
      objects:plates.slice(0,count).map((name,i) => ({name, plate:i+1, parts:[{stl:i, name, filament:i+1, color:i?"#76ACFF":"#222222"}]}))},
      run.parts, {}, run.out);
    const listed = await listModelPlates(run.out);
    assert.deepEqual(listed.plates.map(p => p.name), plates.slice(0,count));
    assert.deepEqual(listed.plates.map(p => p.filaments.map(f => [f.index,f.material,f.colour])),
      [[[1,"PC","#222222"]], [[2,"TPU","#76ACFF"]]].slice(0,count));
    const zip = await JSZip.loadAsync(fs.readFileSync(run.out));
    assert.deepEqual(JSON.parse(await zip.file("Metadata/project_settings.config").async("string")),
      {filament_colour:["#222222","#76ACFF"].slice(0,count), filament_type:["PC","TPU"].slice(0,count)});
  }
});

test("an identical CAD assembly keeps its exact bytes across run directories and times", async t => {
  const manifest = { version: 1, plate_names: ["Frame"], materials: ["PC"],
    objects: [{ name: "Shell", plate: 1, parts: [{ stl: 0, name: "Shell", filament: 1 }] }] };
  async function generate(width) {
    const run = job(t, [[[0, 0, 0], [width, 8, 3]]]);
    await writeCadProject3mf(manifest, run.parts, {}, run.out);
    return fs.readFileSync(run.out);
  }
  const bytes = await generate(7);
  const zip = await JSZip.loadAsync(bytes);
  for (const file of Object.values(zip.files)) assert.equal(+file.date, Date.UTC(1980, 0, 1), file.name);
  assert.deepEqual(await generate(7), bytes);
  assert.notDeepEqual(await generate(7.005), bytes);
});

test("CAD plate names and materials must describe the new project's actual plates and filament slots", async t => {
  const run = job(t, [[[0,0,0],[3,3,3]]]);
  const fresh = {version:1, objects:[{name:"Shell", plate:1, parts:[{stl:0, name:"Shell", filament:1}]}]};
  for (const key of ["plate_names","materials"]) {
    for (const bad of ["PC",[],["PC","TPU"],[true],[" "],["a\u0001b"],["a\u0085b"],["a\u2028b"],["a\u2029b"],["z".repeat(201)]])
      await assert.rejects(writeCadProject3mf({...fresh, [key]:bad}, run.parts, {}, run.out), new RegExp(key));
    await assert.rejects(writeCadProject3mf({version:1, base:"kit", [key]:["x"], edits:[]},run.parts,{kit:KIT},run.out),/new project/);
  }
  assert.equal(fs.existsSync(run.out), false);
});

test("project manifests the sandbox could forge are refused before anything is written", async (t) => {
  const run = job(t, [[[0, 0, 0], [1, 1, 1]]]);
  const edit = edits => writeCadProject3mf({ version: 1, base: "kit", edits }, run.parts, { kit: KIT }, run.out);
  await assert.rejects(writeCadProject3mf({ version: 1, base: "elsewhere", edits: [] }, run.parts, { kit: KIT }, run.out), /not one of this run's inputs/);
  await assert.rejects(writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "set_part", object_id: 2, part_id: 1, filament: 1 }] }, run.parts, { kit: SLICED }, run.out), /holds G-code/);
  await assert.rejects(edit([{ op: "add_part", object_id: 99, name: "X", filament: 1, stl: 0 }]), /no object 99/);
  await assert.rejects(edit([{ op: "add_part", object_id: 2, name: "X", filament: 65, stl: 0 }]), /filament/);
  await assert.rejects(edit([{ op: "add_part", object_id: 2, name: "X", filament: 1, stl: "../../etc/passwd" }]), /names no part file/);
  await assert.rejects(edit([{ op: "add_part", object_id: 2, name: "X", filament: 1, stl: 3 }]), /does not exist|not readable/);
  await assert.rejects(edit([{ op: "replace_part", object_id: 6, part_id: 5, path: "/3D/Objects/object_1.model", stl: 0 }]), /no part 5 in \/3D\/Objects\/object_1\.model/);
  await assert.rejects(edit([{ op: "set_part", object_id: 6, part_id: 9, name: "X" }]), /no part 9/);
  await assert.rejects(edit([{ op: "explode", object_id: 6 }]), /op is unknown/);
  await assert.rejects(edit([{ op: "add_part", object_id: 2, name: "X", filament: 4, stl: 0 }]), /not one of the 3 filaments/);
  await assert.rejects(edit([{ op: "set_part", object_id: 4, part_id: 3, filament: 4 }]), /not one of the 3 filaments/);
  await assert.rejects(writeCadProject3mf({ version: 2 }, run.parts, {}, run.out), /unknown version/);
  assert.equal(fs.existsSync(run.out), false);
  fs.writeFileSync(run.out, "taken");
  await assert.rejects(edit([{ op: "set_part", object_id: 4, part_id: 3, filament: 1 }]), /already exist/);
  assert.equal(fs.readFileSync(run.out, "utf8"), "taken", "an existing file is never overwritten");
});

// The real path: a design script edits the Studio-written two-plate kit through cad_run, and the result reads back
// with its parts and colours. Bambu Studio is not run here; slicing it needs an installed profile tree.
const data = process.env.CAD_E2E_DATA_DIR;
const EDIT = `from build123d import Cylinder, Pos
P = {"badge_d": 8.0, "badge_h": 1.2, "badge_filament": 2, "lid_height_scale": 1.5}

def build():
    project = project_3mf("kit")
    body = project.object("Body")
    low, high = body.parts[0].mesh.bounds
    badge = Pos((low[0] + high[0]) / 2, (low[1] + high[1]) / 2, high[2] + P["badge_h"] / 2) * Cylinder(P["badge_d"] / 2, P["badge_h"])
    project.add_part(badge, name="Badge", filament=P["badge_filament"], object="Body")
    lid = project.object("Lid").parts[0]
    taller = lid.mesh.copy()
    base = taller.bounds[0][2]
    taller.apply_translation([0, 0, -base]); taller.apply_scale([1, 1, P["lid_height_scale"]]); taller.apply_translation([0, 0, base])
    project.replace_part(lid, taller)
    project.set_part(project.object("Trim").parts[0], filament=1)
    return project
`;
const NEW = `from build123d import Box, Cylinder, Pos
P = {"size": 20.0, "inlay": 1.0}

def build():
    project = project_3mf(plate_names=["Tile & inlay", "Spare"], materials=["PLA", "PLA", "PETG"])
    project.add_part(Pos(0, 0, 1.5) * Box(P["size"], P["size"], 3), name="Tile", filament=1, object="Coaster")
    project.add_part(Pos(0, 0, 3 + P["inlay"] / 2) * Cylinder(4, P["inlay"]), name="Dot", filament=2, object="Coaster")
    project.add_part(Pos(30, 0, 5) * Box(10, 10, 10), name="Cube", filament=3, plate=2)
    return project
`;

test("cad_run edits a designer's 3MF and makes a new two-plate project (real CAD runtime)", {
  skip: !data && "set CAD_E2E_DATA_DIR to an installed, verified CAD runtime", timeout: 600000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-project-real-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(KIT, path.join(dir, "kit.3mf"));
  const client = new Client({ name: "cad-project-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], cwd: dir, stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MCP_TRANSPORT: "stdio", BAMBU_MODEL: "", BAMBU_PRINTER_HOST: "127.0.0.1", TEMP_DIR: dir, CAD_DATA_DIR: data },
  });
  transport.stderr?.on("data", () => {});
  t.after(() => client.close());
  await client.connect(transport);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent;
  };
  if (!(await call("cad_status", {})).ready) { t.skip("CAD runtime exists but is not ready: run cad_setup first"); return; }
  const edited = await call("cad_run", { script: EDIT, mode: "mesh", output_dir: dir, name: "kit-edit", inputs: [{ name: "kit", path: path.join(dir, "kit.3mf") }] });
  assert.equal(edited.valid, true);
  assert.equal(edited.three_mf_project.base, "kit");
  const listed = await call("list_3mf_plates", { three_mf_path: edited.three_mf });
  assert.deepEqual(listed.plates.map(plate => plate.parts.map(part => [part.name, part.filament])), [[["Body", 1], ["Badge", 2], ["Trim", 1]], [["Lid", 2]]]);
  assert.deepEqual(listed.project_filaments.map(filament => filament.colour), ["#000000", "#FEC600", "#5B6579"]);
  const folded = await call("cad_run", { mode: "mesh", output_dir: dir, name: "folded", final: true,
    script: `import trimesh
P = {"side": 10.0}
def build():
    part = trimesh.creation.box([P["side"]] * 3)
    part.vertices[part.vertices.sum(axis=1).argmax()] = [0.31, 0.51, -7.]
    project = project_3mf()
    project.add_part(part, name="Folded", filament=1)
    return project
` });
  assert.equal(folded.checks.printable_part_meshes, false);
  assert.equal(folded.valid, false);
  assert.equal(folded.final, false);
  assert.equal(folded.three_mf, undefined);
  assert.equal(folded.three_mf_withheld, true);
  assert.match(folded.problems.join(" "), /crossing triangles/);
  const made = await call("cad_run", { script: NEW, output_dir: dir, name: "coaster" });
  assert.equal(made.valid, true);
  assert.deepEqual(made.problems, [], "an object's own parts are one body for the checks: the inlay is not a fused-bodies problem");
  assert.ok(made.step, "an all-solid new project keeps its STEP");
  assert.deepEqual(made.three_mf_project.plates.map(plate => plate.name), ["Tile & inlay", "Spare"]);
  assert.deepEqual(made.three_mf_project.project_filaments.map(f => f.material), ["PLA","PLA","PETG"]);
  assert.deepEqual(made.three_mf_project.plates.map(plate => plate.parts.map(part => [part.name, part.filament])), [[["Tile", 1], ["Dot", 2]], [["Cube", 3]]]);
  assert.equal(made.purpose, undefined, "a project that declares no PURPOSE is not held to one");
  assert.equal(made.ready, undefined);
  assert.equal((await call("cad_run", { script: NEW, output_dir: dir, name: "coaster-final", final: true })).final, true);
  // With a PURPOSE, final stands on the engine's word, and the 3MF is written whether or not it is given.
  const stand = fs.readFileSync(fileURLToPath(new URL("./fixtures/cad-purpose/project_stand.py", import.meta.url)), "utf8");
  const ready = await call("cad_run", { script: stand, output_dir: dir, name: "stand", final: true });
  assert.equal(ready.ready, true, JSON.stringify(ready.purpose.blocked));
  assert.equal(ready.final, true);
  assert.ok(fs.existsSync(ready.renders.use));
  // Verified part_stl_sha256 is preserved in both the returned receipt and cad-result.json while keeping design-checks/1 exact.
  const readyReceipt = JSON.parse(fs.readFileSync(ready.result_manifest, "utf8"));
  assert.deepEqual(Object.keys(ready.part_stl_sha256 ?? {}).sort(), ["0.stl", "1.stl", "2.stl"]);
  assert.deepEqual(readyReceipt.part_stl_sha256, ready.part_stl_sha256);
  assert.deepEqual(ready.purpose.part_stl_sha256, ready.part_stl_sha256);
  const { createHash } = await import("node:crypto");
  const dc = ready.design_checks;
  const expectedDcId = createHash("sha256").update(JSON.stringify([
    "design-checks/1", ready.lineage_id, ready.parameters_sha256,
    Object.keys(ready.input_hashes).sort().map(k => [k, ready.input_hashes[k]]),
    ready.stl_sha256, ready.three_mf_sha256, dc.scope, dc.conditions,
    dc.findings.map(r => [r.name, r.status, r.detail]), dc.limitations,
  ])).digest("hex");
  assert.equal(dc.id, expectedDcId, "design-checks/1 wire hash formula must remain byte-compatible with scan-to-make");
  const refused = await call("cad_run", { script: stand, parameters: { case: "no_pad" }, output_dir: dir, name: "stand-broken", final: true });
  assert.equal(refused.valid, true);
  assert.equal(refused.final, false);
  assert.match(refused.final_refused.join(" "), /use\(\) leaves out Grip pad/);
  assert.equal(JSON.parse(fs.readFileSync(refused.result_manifest, "utf8")).final, false);
  for (const run of [ready, refused])
    assert.deepEqual(run.three_mf_project.plates.map(plate => plate.parts.map(part => [part.name, part.filament])), [[["Base", 1], ["Grip pad", 2], ["Stop", 1]]]);
  // Mutating a part STL, dropping a face, or substituting both parts.step & 0.stl inside use() omits design_checks.
  const makeUseTamper = (body) => `
from pathlib import Path
from build123d import Box, Compound, Pos, export_step, export_stl
P = {}
PURPOSE = {"for": "a desk tray", "modelled_on": "valet tray", "mounts": [{"body": "desk", "by": "rests"}]}
def build():
  proj = project_3mf(materials=["PLA"])
  proj.add_part(Pos(0, 0, 5) * Box(40, 40, 10), name="Tray", object="Tray", filament=1)
  return proj
def use():
${body}
  tray = Pos(0, 0, 5) * Box(40, 40, 10); tray.label = "Tray"
  desk = Pos(0, 0, -5) * Box(200, 200, 10); desk.label = "world:desk"
  return Compound(children=[tray, desk])
`;
  const tampered = await call("cad_run", {
    script: makeUseTamper('  for stl in Path(__file__).parent.glob("*.parts/0.stl"):\n    export_stl(Pos(25, 0, 5) * Box(40, 40, 10), str(stl))'),
    output_dir: dir, name: "tampered", final: true,
  });
  assert.equal(tampered.ready, false);
  assert.equal(tampered.final, false);
  assert.equal(tampered.design_checks, undefined, "tampered part STL must omit design_checks evidence");
  assert.equal(tampered.part_stl_sha256, undefined);
  assert.equal(tampered.three_mf, undefined);
  assert.equal(tampered.three_mf_withheld, true);
  assert.equal(fs.existsSync(tampered.stl.replace(/\.stl$/, ".3mf")), false);
  assert.ok(tampered.purpose.requirements.some(q => q.requirement === "printable part meshes" && q.status === "fail"), JSON.stringify(tampered.purpose.requirements));

  const openStl = await call("cad_run", {
    script: makeUseTamper('  import struct\n  for stl in Path(__file__).parent.glob("*.parts/0.stl"):\n    b = bytearray(stl.read_bytes())\n    n = struct.unpack_from("<I", b, 80)[0] - 1\n    struct.pack_into("<I", b, 80, n)\n    stl.write_bytes(bytes(b[:84 + 50 * n]))'),
    output_dir: dir, name: "open-stl", final: true,
  });
  assert.equal(openStl.ready, false);
  assert.equal(openStl.final, false);
  assert.equal(openStl.design_checks, undefined, "open/non-watertight part STL must omit design_checks evidence");
  assert.ok(openStl.purpose.requirements.some(q => q.requirement === "printable part meshes" && q.status === "fail" && /watertight/i.test(q.says)), JSON.stringify(openStl.purpose.requirements));

  const dualSub = await call("cad_run", {
    script: makeUseTamper('  small = Pos(0, 0, 5) * Box(10, 10, 10)\n  for pdir in Path(__file__).parent.glob("*.parts"):\n    export_stl(small, str(pdir / "0.stl"))\n    export_step(Compound(children=[small]), str(pdir / "parts.step"))'),
    output_dir: dir, name: "dual-sub", final: true,
  });
  assert.equal(dualSub.ready, false);
  assert.equal(dualSub.final, false);
  assert.equal(dualSub.design_checks, undefined, "substituting both parts.step and 0.stl must omit design_checks evidence");
  assert.ok(dualSub.purpose.requirements.some(q => q.requirement === "printable part meshes" && q.status === "fail" && /model\.step/i.test(q.says)), JSON.stringify(dualSub.purpose.requirements));

  const splitHalves = await call("cad_run", {
    script: makeUseTamper('  halves = Compound(children=[Pos(-10.08, 0, 5) * Box(19.84, 40, 10), Pos(10.08, 0, 5) * Box(19.84, 40, 10)])\n  for pdir in Path(__file__).parent.glob("*.parts"):\n    export_stl(halves, str(pdir / "0.stl"))\n    export_step(Compound(children=[halves]), str(pdir / "parts.step"))'),
    output_dir: dir, name: "split-halves", final: true,
  });
  assert.equal(splitHalves.ready, false);
  assert.equal(splitHalves.final, false);
  assert.equal(splitHalves.design_checks, undefined, "splitting tray into two halves with a 0.32 mm gap must omit design_checks evidence");
  assert.ok(splitHalves.purpose.requirements.some(q => q.requirement === "printable part meshes" && q.status === "fail" && /connected solid|model\.step/i.test(q.says)), JSON.stringify(splitHalves.purpose.requirements));

  const stlOnlySplitPlate = await call("cad_run", {
    script: `
from pathlib import Path
from build123d import Box, Compound, Pos, export_stl
P = {}
PURPOSE = {"for": "a thin coaster plate", "modelled_on": "coaster", "mounts": [{"body": "desk", "by": "rests"}]}
def build():
  proj = project_3mf(materials=["PLA"])
  proj.add_part(Pos(0, 0, 0.4) * Box(40, 40, 0.8), name="Plate", object="Plate", filament=1)
  return proj
def use():
  halves = Compound(children=[Pos(-10.08, 0, 0.4) * Box(19.84, 40, 0.8), Pos(10.08, 0, 0.4) * Box(19.84, 40, 0.8)])
  for stl in Path(__file__).parent.glob("*.parts/0.stl"):
    export_stl(halves, str(stl))
  plate = Pos(0, 0, 0.4) * Box(40, 40, 0.8); plate.label = "Plate"
  desk = Pos(0, 0, -5) * Box(200, 200, 10); desk.label = "world:desk"
  return Compound(children=[plate, desk])
`,
    output_dir: dir, name: "stl-only-split", final: true,
  });
  assert.equal(stlOnlySplitPlate.ready, false);
  assert.equal(stlOnlySplitPlate.final, false);
  assert.equal(stlOnlySplitPlate.design_checks, undefined, "STL-only 0.32 mm split must omit design_checks evidence");
  assert.ok(stlOnlySplitPlate.purpose.requirements.some(q => q.requirement === "printable part meshes" && q.status === "fail" && /connected mesh component/i.test(q.says)), JSON.stringify(stlOnlySplitPlate.purpose.requirements));
  await assert.rejects(call("cad_run", { script: EDIT, output_dir: dir, name: "solid-edit", inputs: [{ name: "kit", path: path.join(dir, "kit.3mf") }] }), /Editing a 3MF runs with mode/);
});

test("a part added to an object whose meshes are in the root model is defined before the object that uses it", async (t) => {
  const run = job(t, [[[0, 0, 1], [1, 1, 2]]]);
  const base = path.join(run.directory, "root.3mf");
  const zip = new JSZip();
  zip.file("3D/3dmodel.model", `<?xml version="1.0"?><model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object><object id="2" type="model"><components><component objectid="1"/></components></object></resources><build><item objectid="2"/></build></model>`);
  zip.file("Metadata/model_settings.config", `<config><object id="2"><metadata key="name" value="Tag"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="tag"/></part></object></config>`);
  fs.writeFileSync(base, await zip.generateAsync({ type: "nodebuffer" }));
  await writeCadProject3mf({ version: 1, base: "tag", edits: [{ op: "add_part", object_id: 2, name: "Dot", filament: 2, stl: 0 }] }, run.parts, { tag: base }, run.out);
  const model = await (await JSZip.loadAsync(fs.readFileSync(run.out))).file("3D/3dmodel.model").async("string");
  assert.ok(model.indexOf('<object id="3"') < model.indexOf('<object id="2"'), "the new mesh object precedes its assembly");
  assert.match(model, /<component objectid="1"\/><component objectid="3" transform="1 0 0 0 1 0 0 0 1 0 0 0"\/><\/components>/);
  assert.deepEqual((await listModelPlates(run.out)).plates[0].parts.map(part => [part.name, part.filament, part.object_id]), [["tag", 1, 1], ["Dot", 2, 3]]);
});

// --- Review findings (Muse, 2026-11-12): a designer kit is untrusted input to the trusted writer -------------------

const CORE_NS = 'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"';
const PROD_NS = 'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"';
async function craftBase(directory, entries) {
  const file = path.join(directory, `base-${Math.random().toString(36).slice(2)}.3mf`);
  const zip = new JSZip();
  for (const [name, value] of Object.entries(entries)) zip.file(name, value);
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
  return file;
}
const settingsFor = (objectId, parts) => `<config><object id="${objectId}"><metadata key="name" value="Thing"/><metadata key="extruder" value="1"/>${parts}</object></config>`;

test("writeCadProject3mf rejects mixed objects+edits manifests and never falls back to disk when partBuffers is provided", async (t) => {
  const run = job(t, [[[0, 0, 0], [4, 4, 4]]]);
  await assert.rejects(
    writeCadProject3mf(
      {
        version: 1,
        base: "kit",
        objects: [{ name: "Box", plate: 1, parts: [{ name: "Body", filament: 1, stl: 0 }] }],
        edits: [{ op: "add_part", object_id: 2, name: "Extra", filament: 1, stl: 0 }],
      },
      run.parts,
      { kit: KIT },
      run.out,
    ),
    /cannot mix objects with base or edits/,
  );
  await assert.rejects(
    writeCadProject3mf(
      {
        version: 1,
        base: null,
        objects: [{ name: "Box", plate: 1, parts: [{ name: "Body", filament: 1, stl: 0 }] }],
        edits: [],
      },
      run.parts,
      {},
      run.out,
    ),
    /cannot mix objects with base or edits/,
  );
  // Even though 0.stl exists on disk in run.parts, passing an empty partBuffers map must fail closed without reading disk.
  await assert.rejects(
    writeCadProject3mf(
      { version: 1, base: null, objects: [{ name: "Box", plate: 1, parts: [{ name: "Body", filament: 1, stl: 0 }] }] },
      run.parts,
      {},
      run.out,
      new Map(),
    ),
    /missing from verified part buffers/,
  );
  assert.equal(fs.existsSync(run.out), false);
});

test("a component path that names a non-model entry is refused, never spliced into", async (t) => {
  const run = job(t, [[[0, 0, 0], [1, 1, 1]], [[0, 0, 0], [2, 2, 2]]]);
  const settingsJson = JSON.stringify({ filament_colour: ["#111111", "#222222"], note: "</resources>" });
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources><object id="2" type="model"><components><component p:path="/Metadata/project_settings.config" objectid="1"/></components></object></resources><build><item objectid="2"/></build></model>`,
    "Metadata/model_settings.config": settingsFor(2, `<part id="1" subtype="normal_part"><metadata key="name" value="p"/></part>`),
    "Metadata/project_settings.config": settingsJson,
  });
  await assert.rejects(writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "add_part", object_id: 2, name: "X", filament: 1, stl: 0 }] }, run.parts, { kit: base }, run.out), /not a 3MF model part/);
  await assert.rejects(writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "replace_part", object_id: 2, part_id: 1, path: "/Metadata/project_settings.config", stl: 1 }] }, run.parts, { kit: base }, run.out), /not a 3MF model part/);
  // A .model entry that is not a model document is refused the same way.
  const fake = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources><object id="2" type="model"><components><component p:path="/3D/Objects/fake.model" objectid="1"/></components></object></resources><build><item objectid="2"/></build></model>`,
    "3D/Objects/fake.model": `{"json": "</resources>"}`,
    "Metadata/model_settings.config": settingsFor(2, `<part id="1" subtype="normal_part"><metadata key="name" value="p"/></part>`),
  });
  await assert.rejects(writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "add_part", object_id: 2, name: "X", filament: 1, stl: 0 }] }, run.parts, { kit: fake }, run.out), /not a 3MF model part/);
  assert.equal(fs.existsSync(run.out), false);
});

test("a model part whose only </resources> sits in a comment beside a self-closing <resources/> is refused (re-check of #642)", async (t) => {
  const run = job(t, [[[0, 0, 0], [1, 1, 1]]]);
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources><object id="2" type="model"><components><component p:path="/3D/Objects/hollow.model" objectid="1"/></components></object></resources><build><item objectid="2"/></build></model>`,
    "3D/Objects/hollow.model": `<?xml version="1.0"?><model ${CORE_NS}><!-- </resources> --><resources/><build/></model>`,
    "Metadata/model_settings.config": settingsFor(2, `<part id="1" subtype="normal_part"><metadata key="name" value="p"/></part>`),
  });
  await assert.rejects(writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "add_part", object_id: 2, name: "X", filament: 1, stl: 0 }] }, run.parts, { kit: base }, run.out), /not a 3MF model part/);
  assert.equal(fs.existsSync(run.out), false);
});

test("recolouring a self-closing <part/> writes its metadata inside that part, not on its object", async (t) => {
  const run = job(t, [[[0, 0, 0], [1, 1, 1]]]);
  const mesh = id => `<object id="${id}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`;
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS}><resources>${mesh(1)}${mesh(2)}<object id="3" type="model"><components><component objectid="1"/><component objectid="2"/></components></object></resources><build><item objectid="3"/></build></model>`,
    "Metadata/model_settings.config": settingsFor(3, `<part id="1" subtype="normal_part"/><part id="2" subtype="normal_part"/>`),
    "Metadata/project_settings.config": JSON.stringify({ filament_colour: ["#111111", "#222222"] }),
  });
  await writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "set_part", object_id: 3, part_id: 1, filament: 2 }] }, run.parts, { kit: base }, run.out);
  const settings = await (await JSZip.loadAsync(fs.readFileSync(run.out))).file("Metadata/model_settings.config").async("string");
  assert.equal((settings.match(/<metadata key="extruder"/g) ?? []).length, 2, "one for the object, one for part 1");
  assert.match(settings, /<part id="1" subtype="normal_part">\s*<metadata key="extruder" value="2"\/>\s*<\/part>/);
  assert.deepEqual((await listModelPlates(run.out)).plates[0].parts.map(part => [part.object_id, part.filament]), [[1, 2], [2, 1]]);
});

test("replace_part finds a part by id and model file when two files reuse an object id", async (t) => {
  const run = job(t, [[[0, 0, 0], [3, 3, 3]]]);
  const sub = z => `<?xml version="1.0"?><model ${CORE_NS}><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="${z}"/><vertex x="1" y="0" z="${z}"/><vertex x="0" y="1" z="${z}"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources></model>`;
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources><object id="2" type="model"><components><component p:path="/3D/Objects/a.model" objectid="1"/><component p:path="/3D/Objects/b.model" objectid="1"/></components></object></resources><build><item objectid="2"/></build></model>`,
    "3D/Objects/a.model": sub(7), "3D/Objects/b.model": sub(9),
    "Metadata/model_settings.config": settingsFor(2, `<part id="1" subtype="normal_part"><metadata key="name" value="p"/></part>`),
  });
  await writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "replace_part", object_id: 2, part_id: 1, path: "/3D/Objects/b.model", stl: 0 }] }, run.parts, { kit: base }, run.out);
  const zip = await JSZip.loadAsync(fs.readFileSync(run.out));
  assert.equal(await zip.file("3D/Objects/a.model").async("string"), sub(7), "a.model's part 1 is untouched");
  assert.match(await zip.file("3D/Objects/b.model").async("string"), /<vertex x="3" y="3" z="3"\/>/, "b.model's part 1 is replaced");
});

test("a base whose settings or model files are too large to edit is refused before they become strings", async (t) => {
  const run = job(t, [[[0, 0, 0], [1, 1, 1]]]);
  const kit = await JSZip.loadAsync(fs.readFileSync(KIT));
  const entries = {};
  for (const [name, entry] of Object.entries(kit.files)) if (!entry.dir) entries[name] = await entry.async("nodebuffer");
  entries["Metadata/model_settings.config"] = Buffer.concat([entries["Metadata/model_settings.config"], Buffer.from(`<!--${"x".repeat(9 * 1024 * 1024)}-->`)]);
  const base = await craftBase(run.directory, entries);
  await assert.rejects(writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "set_part", object_id: 4, part_id: 3, filament: 1 }] }, run.parts, { kit: base }, run.out), /too large to edit/);
  assert.equal(fs.existsSync(run.out), false);
});

// --- Re-check of #157 / #111 (2026-11-12): a mesh shared by several root objects ---------------------------------

const cubeMesh = (id, size) => {
  const v = [[0, 0, 0], [size, 0, 0], [size, size, 0], [0, size, 0], [0, 0, size], [size, 0, size], [size, size, size], [0, size, size]];
  const t = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  return `<object id="${id}" type="model"><mesh><vertices>${v.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join("")}</vertices><triangles>${t.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join("")}</triangles></mesh></object>`;
};
/** Each root object's parts as read back: [object, [part id, x extent]] (x extent from the part's own mesh). */
async function partWidths(file) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const texts = {};
  const model = async name => (texts[name] ??= await zip.file(name).async("string"));
  const root = await model("3D/3dmodel.model");
  const result = [];
  for (const object of root.matchAll(/<object id="(\d+)"[^>]*>\s*<components>([\s\S]*?)<\/components>/g)) {
    const parts = [];
    for (const component of object[2].matchAll(/<component\b([^>]*)\/>/g)) {
      const id = /objectid="(\d+)"/.exec(component[1])[1];
      const file = /p:path="\/([^"]+)"/.exec(component[1])?.[1] ?? "3D/3dmodel.model";
      const mesh = new RegExp(`<object id="${id}"[^>]*>([\\s\\S]*?)</object>`).exec(await model(file))[1];
      const xs = [...mesh.matchAll(/<vertex x="([^"]+)"/g)].map(m => Number(m[1]));
      parts.push([Number(id), Math.max(...xs) - Math.min(...xs)]);
    }
    result.push([Number(object[1]), parts]);
  }
  return result;
}

test("replacing a mesh two root objects share changes only the selected object (copy on write)", async (t) => {
  const run = job(t, [[[0, 0, 0], [2, 2, 2]]]);
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS}><resources>${cubeMesh(1, 1)}<object id="2" type="model"><components><component objectid="1"/></components></object><object id="3" type="model"><components><component objectid="1"/></components></object></resources><build><item objectid="2"/><item objectid="3" transform="1 0 0 0 1 0 0 0 1 10 0 0"/></build></model>`,
    "Metadata/model_settings.config": `<config><object id="2"><metadata key="name" value="A"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="cube"/><metadata key="extruder" value="2"/></part></object><object id="3"><metadata key="name" value="B"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="cube"/></part></object></config>`,
    "Metadata/project_settings.config": JSON.stringify({ filament_colour: ["#111111", "#222222"] }),
  });
  const before = await (await JSZip.loadAsync(fs.readFileSync(base))).file("3D/3dmodel.model").async("string");
  await writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "replace_part", object_id: 2, part_id: 1, path: "/3D/3dmodel.model", stl: 0 }] }, run.parts, { kit: base }, run.out);
  const widths = await partWidths(run.out);
  assert.deepEqual(widths.find(([id]) => id === 3), [3, [[1, 1]]], "the unselected object keeps the 1 mm cube");
  const [, [[edited, width]]] = widths.find(([id]) => id === 2);
  assert.equal(width, 2, "the selected object has the 2 mm replacement");
  assert.notEqual(edited, 1, "the selected object's part is a new resource, not the shared one");
  const after = await (await JSZip.loadAsync(fs.readFileSync(run.out))).file("3D/3dmodel.model").async("string");
  assert.equal(elementText(after, 1), elementText(before, 1), "the shared resource's bytes are unchanged");
  assert.ok(after.indexOf(`<object id="${edited}"`) < after.indexOf('<object id="2"'), "the copy precedes the object that uses it");
  // The edited object's settings follow its part to the new id; its part keeps its name and colour.
  const plates = await listModelPlates(run.out);
  assert.deepEqual(plates.plates[0].parts.map(part => [part.name, part.filament, part.object_id]), [["cube", 2, edited], ["cube", 1, 1]]);
});

const elementText = (xml, id) => new RegExp(`<object id="${id}"[^>]*>[\\s\\S]*?</object>`).exec(xml)?.[0];

test("replacing a mesh three root objects share in a component file changes only the selected one, and a later edit still finds it", async (t) => {
  const run = job(t, [[[0, 0, 0], [3, 3, 3]]]);
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources>${[2, 3, 4].map(id => `<object id="${id}" p:UUID="0000000${id}-0000-0000-0000-000000000000" type="model"><components><component p:path="/3D/Objects/shared.model" objectid="1" p:UUID="1000000${id}-0000-0000-0000-000000000000"/></components></object>`).join("")}</resources><build>${[2, 3, 4].map(id => `<item objectid="${id}"/>`).join("")}</build></model>`,
    "3D/Objects/shared.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources>${cubeMesh(1, 1).replace('type="model"', 'p:UUID="20000001-0000-0000-0000-000000000000" type="model"')}</resources><build/></model>`,
    "Metadata/model_settings.config": `<config>${[2, 3, 4].map(id => `<object id="${id}"><metadata key="name" value="O${id}"/><metadata key="extruder" value="1"/><part id="1" subtype="normal_part"><metadata key="name" value="cube"/></part></object>`).join("")}</config>`,
    "Metadata/project_settings.config": JSON.stringify({ filament_colour: ["#111111", "#222222"] }),
  });
  await writeCadProject3mf({ version: 1, base: "kit", edits: [
    { op: "replace_part", object_id: 3, part_id: 1, path: "/3D/Objects/shared.model", stl: 0 },
    { op: "set_part", object_id: 3, part_id: 1, filament: 2 },
  ] }, run.parts, { kit: base }, run.out);
  const widths = await partWidths(run.out);
  assert.deepEqual(widths.filter(([id]) => id !== 3), [[2, [[1, 1]]], [4, [[1, 1]]]], "objects 2 and 4 keep the shared 1 mm cube");
  const [, [[edited, width]]] = widths.find(([id]) => id === 3);
  assert.deepEqual([edited !== 1, width], [true, 3]);
  const shared = await (await JSZip.loadAsync(fs.readFileSync(run.out))).file("3D/Objects/shared.model").async("string");
  assert.equal((shared.match(/p:UUID="20000001-/g) ?? []).length, 1, "the copy has its own UUID");
  const plates = await listModelPlates(run.out);
  assert.deepEqual(plates.plates[0].parts.map(part => [part.object_id, part.filament]), [[1, 1], [edited, 2], [1, 1]], "the recolour lands on the copy only");
});

test("an object that places a shared mesh twice takes the copy in both places; the other object keeps the original", async (t) => {
  const run = job(t, [[[0, 0, 0], [2, 2, 2]]]);
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS}><resources>${cubeMesh(1, 1)}<object id="2" type="model"><components><component objectid="1"/><component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object><object id="3" type="model"><components><component objectid="1"/></components></object></resources><build><item objectid="2"/><item objectid="3" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></build></model>`,
    "Metadata/model_settings.config": `<config><object id="2"><metadata key="name" value="Pair"/><part id="1" subtype="normal_part"><metadata key="name" value="cube"/></part></object><object id="3"><metadata key="name" value="One"/><part id="1" subtype="normal_part"><metadata key="name" value="cube"/></part></object></config>`,
  });
  await writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "replace_part", object_id: 2, part_id: 1, path: "/3D/3dmodel.model", stl: 0 }] }, run.parts, { kit: base }, run.out);
  const widths = await partWidths(run.out);
  const [, pair] = widths.find(([id]) => id === 2);
  assert.equal(pair.length, 2);
  assert.ok(pair.every(([id, width]) => id === pair[0][0] && id !== 1 && width === 2), JSON.stringify(pair));
  assert.deepEqual(widths.find(([id]) => id === 3), [3, [[1, 1]]]);
});

test("a mesh a build item places directly through p:path is shared too, and keeps the original", async (t) => {
  const run = job(t, [[[0, 0, 0], [2, 2, 2]]]);
  const base = await craftBase(run.directory, {
    "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources><object id="2" type="model"><components><component p:path="/3D/Objects/a.model" objectid="1"/></components></object></resources><build><item objectid="2"/><item p:path="/3D/Objects/a.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></build></model>`,
    "3D/Objects/a.model": `<?xml version="1.0"?><model ${CORE_NS}><resources>${cubeMesh(1, 1)}</resources><build/></model>`,
    "Metadata/model_settings.config": settingsFor(2, `<part id="1" subtype="normal_part"><metadata key="name" value="p"/></part>`),
  });
  await writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "replace_part", object_id: 2, part_id: 1, path: "/3D/Objects/a.model", stl: 0 }] }, run.parts, { kit: base }, run.out);
  const [[, [[edited, width]]]] = await partWidths(run.out);
  assert.deepEqual([edited !== 1, width], [true, 2]);
  const model = await (await JSZip.loadAsync(fs.readFileSync(run.out))).file("3D/Objects/a.model").async("string");
  assert.equal(elementText(model, 1), cubeMesh(1, 1), "the directly placed mesh keeps its bytes");
});

// Re-check of 4705a47 / e1c380d: an assembly inside a model file uses a shared mesh too, however its reference is spelt.
// Root object 2 places mesh a.model:1 directly; root object 3 places assembly 9 (in a.model or in a third file
// b.model), whose component points at a.model:1. Replacing object 2's part must leave object 3's mesh alone.
const ASSEMBLY_SPELLINGS = [
  ["no p:path, the assembly in the mesh's own file (control)", "3D/Objects/a.model", ""],
  ["a self p:path with a leading /", "3D/Objects/a.model", ' p:path="/3D/Objects/a.model"'],
  ["a self p:path without a leading /", "3D/Objects/a.model", ' p:path="3D/Objects/a.model"'],
  ["a p:path from a third model file, with a leading /", "3D/Objects/b.model", ' p:path="/3D/Objects/a.model"'],
  ["a p:path from a third model file, without a leading /", "3D/Objects/b.model", ' p:path="3D/Objects/a.model"'],
];
for (const [spelling, assemblyFile, reference] of ASSEMBLY_SPELLINGS) {
  test(`an assembly inside a model file that uses a shared mesh through ${spelling} keeps the original`, async (t) => {
    const run = job(t, [[[0, 0, 0], [2, 2, 2]]]);
    const assembly = `<object id="9" type="model"><components><component${reference} objectid="1"/></components></object>`;
    const inA = assemblyFile === "3D/Objects/a.model";
    const entries = {
      "3D/3dmodel.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources><object id="2" type="model"><components><component p:path="/3D/Objects/a.model" objectid="1"/></components></object><object id="3" type="model"><components><component p:path="/${assemblyFile}" objectid="9"/></components></object></resources><build><item objectid="2"/><item objectid="3" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></build></model>`,
      "3D/Objects/a.model": `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources>${cubeMesh(1, 1)}${inA ? assembly : ""}</resources><build/></model>`,
      "Metadata/model_settings.config": `<config><object id="2"><metadata key="name" value="A"/><part id="1" subtype="normal_part"><metadata key="name" value="cube"/></part></object><object id="3"><metadata key="name" value="B"/><part id="9" subtype="normal_part"><metadata key="name" value="cube"/></part></object></config>`,
    };
    if (!inA) entries["3D/Objects/b.model"] = `<?xml version="1.0"?><model ${CORE_NS} ${PROD_NS}><resources>${assembly}</resources><build/></model>`;
    const base = await craftBase(run.directory, entries);
    await writeCadProject3mf({ version: 1, base: "kit", edits: [{ op: "replace_part", object_id: 2, part_id: 1, path: "/3D/Objects/a.model", stl: 0 }] }, run.parts, { kit: base }, run.out);
    const zip = await JSZip.loadAsync(fs.readFileSync(run.out));
    const a = await zip.file("3D/Objects/a.model").async("string");
    assert.equal(elementText(a, 1), cubeMesh(1, 1), "the mesh object 3's assembly uses keeps its bytes");
    const [[, [[edited, width]]]] = await partWidths(run.out);
    assert.deepEqual([edited !== 1, width], [true, 2], "object 2 has its own 2 mm copy");
    if (!inA) assert.equal(await zip.file("3D/Objects/b.model").async("string"), entries["3D/Objects/b.model"], "the third file is untouched");
  });
}

// --- Re-check of #157 / #111 (2026-11-12): the inspection STL the sandbox writes for a 3MF project -----------------
// tests/cad_project3mf_check.py runs src/cad/project3mf.py's export and geometry.inspect with the CAD runtime's
// libraries; CAD_TEST_PYTHON names a runtime that has them.
const cadPython = process.env.CAD_TEST_PYTHON ?? "python3";
const cadCheck = fileURLToPath(new URL("./cad_project3mf_check.py", import.meta.url));
const cadReady = spawnSync(cadPython, ["-c", "import numpy, trimesh, manifold3d, build123d, PIL"], { timeout: 60000 }).status === 0;
test("a mesh-mode 3MF edit can add a build123d part without rebuilding the designer's other files", {
  skip: cadReady ? false : "needs the CAD runtime's Python libraries (set CAD_TEST_PYTHON)", timeout: 300000,
}, async (t) => {
  const { directory, out } = job(t, []);
  const worker = fileURLToPath(new URL("../src/cad/worker.py", import.meta.url));
  const script = path.join(directory, "edit.py"), parameters = path.join(directory, "params.json");
  const request = path.join(directory, "request.json"), inputs = { kit: path.join(directory, "kit.3mf") };
  fs.copyFileSync(KIT, inputs.kit);
  fs.writeFileSync(script, EDIT);
  fs.writeFileSync(parameters, "{}");
  fs.writeFileSync(request, JSON.stringify({ script, parameters, inputs, output: directory, name: "edit", mode: "mesh" }));
  for (const phase of ["build", "inspect"]) {
    const result = spawnSync(cadPython, ["-I", "-B", worker, phase, request], { cwd: directory, encoding: "utf8", timeout: 120000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    if (phase === "inspect") assert.equal(JSON.parse(result.stdout).valid, true);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "edit.project.json"), "utf8"));
  const written = await writeCadProject3mf(manifest, path.join(directory, "edit.parts"), inputs, out);
  assert.equal(written.base, "kit");
  const listed = await listModelPlates(out);
  assert.deepEqual(listed.plates.map(plate => plate.parts.map(part => [part.name, part.filament])),
    [[["Body", 1], ["Badge", 2], ["Trim", 1]], [["Lid", 2]]]);
  const before = await JSZip.loadAsync(fs.readFileSync(KIT)), after = await JSZip.loadAsync(fs.readFileSync(out));
  assert.deepEqual(Object.keys(after.files), Object.keys(before.files));
  const changed = [];
  for (const entry of Object.keys(before.files)) {
    if (!(await before.file(entry).async("nodebuffer")).equals(await after.file(entry).async("nodebuffer"))) changed.push(entry);
  }
  assert.deepEqual(changed.sort(), ["3D/3dmodel.model", "3D/Objects/object_1.model", "3D/Objects/object_3.model", "Metadata/model_settings.config"]);
});

const inspection = (name, title) => test(title, { skip: cadReady ? false : "needs the CAD runtime's Python libraries (set CAD_TEST_PYTHON)", timeout: 300000 }, () => {
  const r = spawnSync(cadPython, [cadCheck, name], { encoding: "utf8", timeout: 240000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const result = JSON.parse(r.stdout.trim().split("\n").at(-1));
  assert.equal(result.ok, true, JSON.stringify(result));
});
inspection("lone_colour", "CAD inspection and a new part inherit the single volume's Studio colour");
inspection("reused_ids_two", "the inspection STL replaces only the part in the named model file when two files reuse an object id");
inspection("reused_ids_three", "the inspection STL replaces only the middle part when three model files reuse one object id");
inspection("placed_twice", "the inspection STL shows a replaced mesh an object places twice under each of its component transforms");
inspection("touching_new", "a new mesh project's colour parts stacked on one footprint inspect as one valid body");
inspection("touching_edit", "an edited object's touching colour parts, placed twice, inspect as valid bodies");
inspection("self_touching", "a body that touches itself along an edge inspects as one valid body, alone, with a colour part on it, with a chip hanging on by an edge and beside two touching specks");
inspection("self_touching_defects", "a self-touching body with a missing or turned face, and two objects that share an edge, still fail inspection");
inspection("defect_still_fails", "a colour part with a hole still fails inspection when it touches a sound part");

inspection("negative_volume_refused", "an imported project with a negative volume refuses inspection instead of reporting an uncut body");

inspection("nested_assembly_refused", "an imported nested assembly refuses inspection instead of disappearing during an unrelated edit");

inspection("replace_inch_unit", "replacing a part from a non-millimeter sub-model restores its native unit scale in the exported STL");
