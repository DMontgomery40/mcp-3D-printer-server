import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { shippedExample, cadExamples, cadExampleLines, cadExamplesTool, CAD_EXAMPLE_ORDER } from "../dist/cad/examples.js";
import { CAD_DESIGN_PROMPT } from "../dist/cad/contracts.js";
import { designGuidance, FDM_FIT_GUIDANCE, FDM_FLEXURES, FDM_CORE } from "../dist/design-guidance.js";

// Its own switch, not CAD_E2E_DATA_DIR: the cookbook builds need the engine’s exclusive execution slot,
// which would starve cad-real.test.mjs's deadline checks if both ran against the same runtime at once.
const data = process.env.CAD_COOKBOOK_DATA_DIR;
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

test("every cookbook example carries its whole record and a script the engine accepts in form", () => {
  const all = cadExamples();
  assert.deepEqual(all.map((e) => e.name), CAD_EXAMPLE_ORDER);
  for (const e of all) {
    for (const field of ["title", "use_for", "pattern", "modelled_on", "published_sizes", "concept", "what_makes_this_good"])
      assert.ok(e[field] && !/TODO/.test(e[field]), `${e.name}: ${field}`);
    // a concept names what it is for, how it prints, and the bought product has a source to read
    assert.match(e.concept, /print/i, e.name);
    // the purpose line is one line a worker can choose by, not the mechanism again
    assert.ok(e.use_for.length >= 40 && e.use_for.length <= 220, `${e.name}: use_for is ${e.use_for.length} characters`);
    assert.match(e.modelled_on + e.published_sizes, /https?:\/\//, `${e.name}: cites a page`);
    assert.equal((e.script.match(/^P = \{/gm) ?? []).length, 1, `${e.name}: one literal P`);
    assert.match(e.script, /^def build\(\):/m, e.name);
    if (["bag_clip","hinged_box","threaded_jar","trigger_capo"].includes(e.name)) {
      assert.match(e.script, /return Compound\(children=/, e.name);
    }
    assert.doesNotMatch(e.script, /__main__|export_st/, e.name);
    // The assembly includes the motion declarations. A caller can run it directly by name.
    const limit = e.name === "spring_grip_mount" ? 18000 : 12000;
    assert.ok(Buffer.byteLength(e.script) < limit, `${e.name}: example is too large (${Buffer.byteLength(e.script)} bytes)`);
  }
});

test("named examples come only from the executable list, with one fixed purpose per variant", () => {
  for (const name of ["../cable_clip", "./cable_clip.py", "/tmp/part", "toString", true, null, ["phone_stand"]])
    assert.throws(() => shippedExample(name), /exact name/);
  const mount = shippedExample("spring_grip_mount");
  const gauge = shippedExample("spring_grip_gauge");
  for (const script of [mount, gauge]) {
    assert.equal(script.match(/^PURPOSE = /gm)?.length, 1);
    assert.doesNotMatch(script, /^# variant /m);
    assert.doesNotMatch(script.match(/^P = \{[\s\S]+?^\}/m)[0], /"gauge"/);
  }
  assert.match(mount, /^gauge=False$/m);
  assert.match(mount, /"motions":/);
  assert.match(gauge, /^gauge=True$/m);
  assert.doesNotMatch(gauge, /"motions":/);
  assert.equal(gauge.match(/^P = \{[\s\S]+?^\}/m)[0], mount.match(/^P = \{[\s\S]+?^\}/m)[0]);
});

test("the engine prompt names every example by purpose in one line each, and the tool returns the list or one script", () => {
  const lines = cadExampleLines().split("\n");
  assert.equal(lines.length, CAD_EXAMPLE_ORDER.length);
  for (const e of cadExamples()) assert.ok(CAD_DESIGN_PROMPT.text.includes(`\n${e.name}: ${e.use_for}\n`), e.name);
  // the order the Sonnet test asked for: the bought product, then the cookbook by purpose, then the mechanism
  const text = CAD_DESIGN_PROMPT.text;
  const at = (s) => { const i = text.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at("A new design starts from the product") < at("name two or three products a person would buy"));
  assert.ok(at("name two or three products a person would buy") < at("choose from the cookbook by purpose"));
  assert.ok(at("choose from the cookbook by purpose") < at("only then, choose the mechanism"));
  assert.ok(at("only then, choose the mechanism") < at("Form first:"));
  // the product is named where a reviewer can see it: in the script's header, as the cookbook's are
  assert.match(text, /Write the concept in a few lines as the first build's opening docstring, the way every cookbook example does: what it is, then "Modelled on:" the bought product you named/);
  assert.match(text, /After every cad_run, Read its perspective view \(renders\.perspective/);
  assert.match(text, /Before the final run, list what the views show is wrong against the bought product you named \(for a scan, the object in its photos\)/);
  assert.match(text, /print\(\) it in the script: the result returns it as printed/);
  assert.match(CAD_DESIGN_PROMPT.text, /Form first: build the product's shape, not a profile pushed up\./);
  assert.match(CAD_DESIGN_PROMPT.text, /perspective view/);
  // the purpose as data and the design as used, before geometry; final only when ready (scan-to-make #608)
  assert.ok(at("only then, choose the mechanism") < at("State the purpose as data in the first build, as a short first version, and complete it as the design grows: a literal PURPOSE = {...}"));
  // scan-to-make #859: build early, in pieces; the steps before the first run are sentences, not a plan held in one thought
  assert.ok(at("Build early, in pieces.") < at("A new design starts from the product"));
  assert.match(text, /The first cad_run is a rough but complete model within your first few turns/);
  assert.match(text, /Then add one body, mechanism or detail per run/);
  assert.match(text, /Never write a whole multi-part script in your head/);
  assert.match(text, /build, look, then add/);
  assert.match(text, /Every check below still applies; each runs as soon as the geometry it checks exists/);
  assert.match(text, /each step before the first run is a sentence, not a study/);
  // colours from the same run as the model (#859 fix 5)
  assert.match(text, /A design in several colours gets them from the same run as the model/);
  assert.match(text, /A design gets several colours only when the printer can feed them \(fdm_multicolor: one colour by default on a printer without an AMS/);
  assert.match(text, /Never re-run the whole script once per colour/);
  // measure a scan once (#859 fix 4), with the helper rather than hand-written measuring scripts
  assert.match(text, /Measure a scan once, before designing from it: one check run[^\n]*measure_scan\(load_scan\(/);
  assert.match(text, /instead of writing measuring scripts of your own/);
  assert.match(text, /Add use\(\) beside build\(\) once the main bodies exist/);
  assert.match(text, /"held:<body>"/);
  assert.match(text, /"world:<body>"/);
  assert.match(text, /final: true is recorded only when ready is true/);
  // check parts and reference exports say so, so a client never keeps one as the person's model (scan-to-make #790)
  assert.match(text, /pass role: "check" to every cad_run that is not the design itself/);
  // the examples that teach it carry both, one per kind of interface the engine models
  for (const name of ["desk_edge_cable_holder", "desk_clamp_hook", "phone_stand"]) {
    const { script } = cadExamples().find((e) => e.name === name);
    assert.match(script, /^PURPOSE = \{/m, name);
    assert.match(script, /^def use\(\):/m, name);
  }
  // the cost of the cookbook in the prompt stays a line per example
  assert.ok(cadExampleLines().length < 3200, `purpose lines are ${cadExampleLines().length} bytes`);
  const list = cadExamplesTool({});
  assert.deepEqual(list.examples.map((e) => e.name), CAD_EXAMPLE_ORDER);
  assert.ok(!("script" in list.examples[0]));
  for (const e of list.examples) assert.ok(e.use_for, `${e.name}: the list reads by purpose`);
  assert.match(list.examples.find((e) => e.name === "desk_clamp_hook").use_for, /headphones/);
  assert.match(list.usage, /^Choose by use_for/);
  const capo = cadExamplesTool({ name: "trigger_capo" });
  assert.match(capo.script, /def build\(\):/);
  assert.match(capo.concept, /pivot/);
  assert.throws(() => cadExamplesTool({ name: "nope" }), /No example named "nope"\. Examples: cable_clip/);
  assert.throws(() => cadExamplesTool({ path: "/etc/passwd" }), /accepts only name/);
});

test("fit and flexure guidance reach a worker that has only tools", () => {
  assert.equal(designGuidance({ name: "fdm_fit" }).text, FDM_FIT_GUIDANCE);
  assert.equal(designGuidance({ name: "fdm_flexures" }).text, FDM_FLEXURES);
  assert.throws(() => designGuidance({ name: "fdm_design" }), /design_guidance takes one name/);
  assert.throws(() => designGuidance({}), /design_guidance takes one name/);
  // both prompts the app sends say how to get them
  assert.match(FDM_CORE, /read them with this MCP's design_guidance tool/);
  assert.match(CAD_DESIGN_PROMPT.text, /read them with the design_guidance tool/);
  assert.match(FDM_CORE, /Give it the product's form as well as its function\./);
});

test("stdio lists cad_examples and design_guidance as read-only tools and serves them without a CAD runtime", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cad-examples-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const c = new Client({ name: "cad-examples-test", version: "1" });
  const tr = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: dir, stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: dir, MCP_TRANSPORT: "stdio", BAMBU_MODEL: "", TEMP_DIR: dir, CAD_DATA_DIR: path.join(dir, "no-cad") } });
  tr.stderr?.on("data", () => {});
  t.after(() => c.close());
  await c.connect(tr);
  const { tools } = await c.listTools();
  for (const name of ["cad_examples", "design_guidance"]) {
    const tool = tools.find((x) => x.name === name);
    assert.ok(tool, name);
    assert.equal(tool.annotations.readOnlyHint, true, name);
    assert.equal(tool._meta["counterpart/remote"].scope, "read", name);
  }
  const list = (await c.callTool({ name: "cad_examples", arguments: {} })).structuredContent;
  assert.equal(list.examples.length, CAD_EXAMPLE_ORDER.length);
  const one = (await c.callTool({ name: "cad_examples", arguments: { name: "wall_hook" } })).structuredContent;
  assert.match(one.script, /from build123d import/);
  const missing = await c.callTool({ name: "cad_examples", arguments: { name: "nope" } });
  assert.equal(missing.isError, true);
  const fit = await c.callTool({ name: "design_guidance", arguments: { name: "fdm_fit" } });
  assert.match(JSON.stringify(fit), /Choosing a fit by function/);
});

test("every cookbook example builds valid through cad_run, with the bodies its concept names",
  { skip: !data && "set CAD_COOKBOOK_DATA_DIR to an installed, verified CAD runtime (run it on its own)", timeout: 900000 },
  async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cad-cookbook-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const c = new Client({ name: "cad-cookbook-test", version: "1" });
    const tr = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: dir, stderr: "pipe",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, MCP_TRANSPORT: "stdio", BAMBU_MODEL: "", TEMP_DIR: dir, CAD_DATA_DIR: data } });
    tr.stderr?.on("data", () => {});
    t.after(() => c.close());
    await c.connect(tr);
    const status = (await c.callTool({ name: "cad_status", arguments: {} })).structuredContent;
    if (!status.ready) { t.skip("CAD runtime exists but is not ready: run cad_setup first"); return; }
    for (const e of cadExamples()) {
      const r = await c.callTool({ name: "cad_run", arguments: { example: e.name, output_dir: dir, name: e.name, timeout_ms: 240000 } }, undefined, { timeout: 300000 });
      assert.notEqual(r.isError, true, `${e.name}: ${JSON.stringify(r).slice(0, 600)}`);
      const s = r.structuredContent;
      assert.equal(s.valid, true, `${e.name}: ${JSON.stringify(s.checks)}`);
      assert.ok(
        s.solid_count >= 1 && s.solid_count === s.mesh_solids,
        `${e.name}: ${s.solid_count} solids, ${s.mesh_solids} mesh solids (${s.mesh_components} surface shells, ${s.internal_cavities} cavities)`
      );
      assert.equal(
        s.mesh_components,
        s.mesh_solids + (s.internal_cavities ?? 0),
        `${e.name}: ${s.mesh_components} surface shells !== ${s.mesh_solids} mesh solids + ${s.internal_cavities} cavities`
      );
      assert.equal(s.example, e.name);
      assert.equal(await fs.readFile(s.script, "utf8"), e.script);
      if (e.name === "phone_stand") {
        const row = s.purpose.requirements.find(x => x.requirement.startsWith("rests on desk"));
        assert.equal(s.purpose.payloads[0].mass_g, 249);
        // Bambu Studio's stock 0.20 mm profile slices this stand at 48.4 g. It
        // has to stand at that weight, so it may not depend on a solid print.
        assert.equal(s.ready, true, JSON.stringify(s.purpose.blocked));
        assert.equal(row.status, "pass");
        assert.ok(!(row.tip_or_lift_threshold_g > 40), JSON.stringify(row));
      }
      // The clamp's own thread must match itself after export.
      if (e.name === "desk_clamp_hook") assert.equal(s.ready, true, JSON.stringify(s.purpose.blocked));
      if (e.name === "axial_bar") {
        assert.equal(s.ready, true, JSON.stringify(s.purpose.blocked));
        assert.equal(s.design_checks.scope, "part");
        assert.equal(s.purpose.structural.limit.verdict, "within");
      }
      if (e.name === "spring_grip_mount") {
        assert.match(s.printed, /Stop tube 13.5 mm.*7.92 N docked, 12.62 N at stop.*3.59 mm above solid/);
        const [insert, open] = s.purpose.motions;
        const [spring] = open.springs;
        assert.equal(spring.status, "pass");
        assert.equal(spring.above_solid_mm, 3.59);
        assert.equal(spring.stroke_used_percent, 85.7);
        assert.deepEqual([spring.least_n, spring.most_n], [7.92, 12.62]);
        assert.deepEqual(insert.springs[0].shortest_at.jaw, [7.6, 0, 0]);
        assert.ok(s.design_checks.limitations.some(s => /spring rate.*coil bind/i.test(s)));
      }
      if (e.name.startsWith("spring_grip_")) {
        assert.equal(s.ready, true, JSON.stringify(s.purpose.blocked));
        assert.equal(s.three_mf_project.plate_count, 2);
      }
      assert.ok(s.seconds < (e.name === "spring_grip_mount" ? 120 : 60), `${e.name}: ${s.seconds} s`);
      await fs.access(s.renders.perspective);
      assert.match(s.next, /^Read renders\.perspective/, e.name);
      // a design reports a number it computed through print(), without failing the run to read it
      if (e.name === "cable_clip") assert.match(s.printed, /0\.15 mm per side, about 2\.1 % peak strain.*Recovery and grip unverified/);
      if (e.name === "bistable_clicker") assert.match(s.printed, /1\.80 %\. Snap, stop preload and recovery unverified/);
      if (["wall_hook", "swept_hook"].includes(e.name)) {
        assert.deepEqual(s.bodies.above_bed, [], e.name);
        assert.deepEqual(s.bodies.below_bed, [], e.name);
      }
      if (e.name === "broom_grip") assert.match(s.printed, /Estimated arm strain while the handle passes the mouth: 2\.03 % .*unverified/);
      if (e.name === "desk_edge_cable_holder") {
        assert.match(s.printed, /Estimated peak arm strain for the thickest cable: 1\.30 % .*linear tapered strip/);
        assert.equal(s.ready, true, JSON.stringify(s.purpose?.blocked));
      }
      if (["trigger_capo", "bag_clip", "threaded_jar", "hinged_box", "plant_pot"].includes(e.name)) {
        assert.equal(s.solid_count, 2, e.name);
        assert.equal(s.bodies.declared_bodies?.length, 2, e.name);
        assert.deepEqual(s.bodies.above_bed, [], e.name);
        assert.deepEqual(s.bodies.below_bed, [], e.name);
      }
    }
    // A printed screw in its nut is 0.28 mm clear at every opening. The exact B-rep distance called it "inside" the
    // frame at opening 31 and reported a touch (scan-to-make #734, Sonnet re-run); the surfaces are measured instead.
    const hook = cadExamples().find((e) => e.name === "desk_clamp_hook");
    const clamped = (await c.callTool({ name: "cad_run", arguments: { script: hook.script, parameters: { pose: "assembled", opening: 31 },
      output_dir: dir, name: "hook_clamped", timeout_ms: 240000 } }, undefined, { timeout: 300000 })).structuredContent;
    assert.equal(clamped.valid, true);
    assert.ok(clamped.bodies.closest.gap_mm > 0.2 && clamped.bodies.closest.gap_mm < 0.4, JSON.stringify(clamped.bodies.closest));
    assert.ok(!clamped.problems.some((p) => /touch or overlap/.test(p)), clamped.problems.join("; "));
  });

test("clip estimates follow the section and free arc, and the capo crown follows the full chord",
  {skip:!process.env.CAD_PYTHON&&"set CAD_PYTHON to the pinned CAD runtime",timeout:120000},async()=>{
    const {spawnSync}=await import("node:child_process");
    const r=spawnSync(process.env.CAD_PYTHON,["-I","-B","-c",`
import json, runpy
from pathlib import Path
root=Path("src/cad/examples")
capo=runpy.run_path(str(root/"trigger_capo.py"))
rail=runpy.run_path(str(root/"desk_edge_cable_holder.py"))
grip=runpy.run_path(str(root/"broom_grip.py"))
def has_arc(width, radius):
    capo["P"].update(neck_width=width, board_radius=radius)
    return any(e.geom_type.name=="CIRCLE" and abs(e.radius-radius)<1e-6 for e in capo["build"]().edges())
taper=rail["opening_strain"]
cases=[taper(10,base,tip,1) for base,tip in [(2,2),(5,1),(1,2)]]
def refuses(patch):
    defaults=rail["P"].copy()
    rail["P"].update(patch)
    try:
        rail["build"]()
        return False
    except ValueError:
        return True
    finally:
        rail["P"].update(defaults)
print(json.dumps(dict(taper=cases,arc=grip["opening_strain"](12,1.2,.8,2.5,2),
    crown=[has_arc(48,406.4),has_arc(45,300)],
    refused=[refuses({"pitch":8}),refuses({"relief":.05}),refuses({"cable_d":5.5})])))
`],{encoding:"utf8",timeout:110000});
    assert.equal(r.status,0,r.stderr);
    const result=JSON.parse(r.stdout.trim().split("\n").at(-1));
    assert.deepEqual(result.crown,[true,true]);
    assert.deepEqual(result.refused,[true,true,true]);
    // Independent midpoint integration of M²/I and maximum M t/(2I) for
    // a unit force. The ratio cancels E and the constant width.
    const strain=(length,travel,sample)=>{
      let compliance=0, peak=0;
      const n=65536;
      for(let i=0;i<n;i++){
        const [moment,t]=sample((i+.5)/n);
        compliance+=moment**2/t**3*length/n;
        peak=Math.max(peak,moment/(2*t*t));
      }
      return travel*peak/compliance;
    };
    const close=(x,y)=>assert.ok(Math.abs(x/y-1)<5e-5,`${x} vs ${y}`);
    close(result.taper[0],1.5*2/100);
    close(result.taper[1],strain(10,1,u=>[10*u,1+4*u]));
    close(result.taper[2],strain(10,1,u=>[10*u,2-u]));
    close(result.arc,strain(12*1.7,2,u=>[12*(Math.cos(.8)-Math.cos(.8+1.7*u)),1.2]));
  });

test("finished openings match their gauges and the ideal clicker estimate includes axial strain",
  { skip: !process.env.CAD_PYTHON && "set CAD_PYTHON to the pinned CAD runtime", timeout: 120000 }, async () => {
    const { spawnSync } = await import("node:child_process");
    const check = spawnSync(process.env.CAD_PYTHON, ["-I", "-B", "-c", `
import math, runpy
import build123d as b

def load(name):
    return runpy.run_path(f"src/cad/examples/{name}.py")

def rejects(name, **changes):
    example = load(name)
    example["P"].update(changes)
    try:
        example["build"]()
    except ValueError:
        return
    raise AssertionError((name, changes))

clip = load("cable_clip")
p = clip["P"]
for gap, thickness, radius in ((3.6, 1.68, .7), (4.6, 1.26, .54), (4.4, 1.26, .5), (3.6, 1.68, .2)):
    p.update(squeeze=p["cable_d"] - gap, lip_t=thickness, tip_r=radius)
    solid = clip["build"]()
    assert solid.is_valid and len(solid.solids()) == 1
    # Split above the channel equator. Measure the nearest points on the two finished solids.
    z = p["seat_h"] + (p["cable_d"] + p["channel_clear"]) / 2
    left, right = (solid & (b.Pos(0, 0, z + 5) * b.Box(20, 20, 10))).solids()
    assert abs(left.distance_to(right) - gap) < 1e-5, (gap, radius)
rejects("cable_clip", squeeze=0)
rejects("cable_clip", tip_r=.7)

estimate = load("bistable_clicker")["ideal_beam"]
for t, h, length in ((1.26, 3.78, 80), (2, 5, 120), (1, 3, 140)):
    bending = 2 * math.pi**2 * t * h / length**2
    axial = 4 * math.pi**2 * t**2 / (3 * length**2)
    assert math.isclose(estimate(t, h, length), bending + axial, rel_tol=1e-12)
rejects("bistable_clicker", rise_ratio=2.30)
rejects("bistable_clicker", beam_lines=2.5)
rejects("bistable_clicker", travel_ratio=0)
rejects("chainmail", link=11.6)
rejects("chainmail", lift=0)
rejects("drawer_divider", pose="typo")
rejects("drawer_divider", drawer_l=20)
rejects("organizer_tray", divider_at=.999)
rejects("organizer_tray", divider_at=-.1)
rejects("organizer_tray", floor=54)
rejects("organizer_tray", corner_r=1)
tray = load("organizer_tray")
for position in (.3, 0):
    tray["P"].update(divider_at=position)
    tray_shape = tray["build"]()
    # Insert the second bin just 1 mm. A divider already hits its floor.
    other = b.Pos(0, 0, tray["P"]["height"]-1) * tray_shape
    common = tray_shape & other
    assert (bool(common) and sum(s.volume for s in common.solids()) > 100) == bool(position)

rejects("hinged_box", box_h=30)
rejects("desk_clamp_hook", desk_t=15)
rejects("desk_clamp_hook", pitch=3.1)
rejects("desk_clamp_hook", fit=1.3)

grid = load("drawer_divider")
grid["P"].update(pose="assembled", long_strips=1, cross_strips=1)
a, b = grid["build"]().solids()
assert abs(a.distance_to(b) - grid["P"]["fit"] / 2) < 1e-6
`], { encoding: "utf8", timeout: 100000 });
    assert.equal(check.status, 0, check.stderr || String(check.error));
  });
