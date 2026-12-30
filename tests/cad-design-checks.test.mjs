import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { designChecks, interlockAdvice } from "../dist/cad/design-checks.js";

const sha = value => createHash("sha256").update(value).digest("hex");
const ok = { requirement: "mount", status: "pass", says: "measured contact" };
const purpose = { declared: true, assembly: true, requirements: [ok] };
async function files(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "design-checks-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const stl = path.join(folder, "part.stl"), three_mf = path.join(folder, "plates.3mf");
  await Promise.all([writeFile(stl, "mesh"), writeFile(three_mf, "plates")]);
  return { stl, three_mf, lineage_id: sha("editable script"), parameters_sha256: sha("params"),
    input_hashes: { back: sha("stock"), inset: sha("scan") } };
}

test("design evidence covers exact output files, effective settings, input labels and the displayed findings", async t => {
  const source = await files(t);
  const report = await designChecks(purpose, source);
  const { stl_sha256, three_mf_sha256, design_checks: first } = report;
  assert.equal(stl_sha256, sha("mesh"));
  assert.equal(three_mf_sha256, sha("plates"));
  assert.equal(first.scope, "assembly");
  assert.match(first.id, /^[0-9a-f]{64}$/);
  const identity = async (changes, p = purpose) => (await designChecks(p, { ...source, ...changes })).design_checks.id;
  assert.equal(await identity({ input_hashes: { inset: sha("scan"), back: sha("stock") } }), first.id);
  for (const changes of [{ lineage_id: sha("other") }, { parameters_sha256: sha("hot") },
    { input_hashes: { front: sha("stock"), inset: sha("scan") } }, { input_hashes: {} }, { three_mf: undefined },
    { problems: ["Part starts above the plate"] }, { not_checked: ["Flatness"] }])
    assert.notEqual(await identity(changes), first.id);
  assert.notEqual(await identity({}, { ...purpose, requirements: [{ ...ok, status: "fail" }] }), first.id);
  await writeFile(source.stl, "different mesh");
  assert.notEqual(await identity({}), first.id);
  await writeFile(source.stl, "mesh");
  await writeFile(source.three_mf, "different plates");
  assert.notEqual(await identity({}), first.id);
});

test("failures precede unresolved items and passes, with explicit counts for omitted results", async t => {
  const source = await files(t);
  const enough = Array.from({ length: 49 }, (_, i) => ({ ...ok, says: String(i) }));
  const pending = { ...ok, status: "not_modelled", says: "Clearance missing" };
  const bad = { ...ok, requirement: "joint", status: "fail", says: "Overload" };
  const report = await designChecks({ ...purpose, requirements: [...enough, pending, bad], not_checked: ["Motion"] },
    { ...source, problems: ["A and B overlap"], not_checked: ["Motion", "Deflection"] });
  const { findings, limitations } = report.design_checks;
  assert.equal(findings.length, 48);
  assert.deepEqual(findings.slice(0, 3).map(x => x.status), ["issue", "issue", "unresolved"]);
  assert.deepEqual(findings[1], { name: "Print layout", status: "issue", detail: "A and B overlap" });
  assert.match(limitations[0], /48 of 52/);
  assert.equal(limitations.filter(x => x === "Motion").length, 1);
  assert.ok(limitations.includes("Deflection"));
  const dense = await designChecks({ ...purpose, requirements: [...enough.map(x => ({ ...x, status: "fail" })), pending],
    not_checked: enough.map(row => row.says) }, source);
  assert.match(dense.design_checks.limitations[0], /1 more issue and 1 more unresolved/);
  assert.equal(dense.design_checks.limitations.length, 16);
  assert.match(dense.design_checks.limitations.at(-1), /Additional limitations/);
});

test("declarations are not measurements, controls are removed and bounded strings preserve Unicode", async t => {
  const source = await files(t);
  const declaredOnly = { ...purpose, requirements: [{ ...ok, says: "stated" }] };
  const artifacts={stl_sha256:sha("mesh"),three_mf_sha256:sha("plates")};
  assert.deepEqual(await designChecks(declaredOnly, source), artifacts);
  assert.deepEqual(await designChecks(undefined, source), artifacts);
  const rows = [{ ...ok, says: "A\u0000\u2066\tB" }, { ...ok, says: "y".repeat(510) + "🧲 more", requirement: "x".repeat(118) + "🧲 more" }];
  const { design_checks: result } = await designChecks({ ...purpose, requirements: rows }, source);
  assert.equal(result.findings[0].detail, "A B");
  assert.equal(result.findings[1].name, "x".repeat(118) + "…");
  assert.equal(result.findings[1].detail, "y".repeat(510) + "…");
});

test("a partial check cannot label omitted material interfaces as verified", async t => {
  const source = await files(t);
  const check = async (row, interlocks) => (await designChecks({ ...purpose,
    requirements: [{requirement: "interlocks", says: "The two declared joints locked.", ...row}], interlocks
  }, source)).design_checks.findings[0];
  const omitted = {status: "not_checked", reason: "interlocks_not_declared", unverified_components: 3};
  const partial = {status: "pass", coverage: {total_verified: 2, total_unverified: 1}};
  const done = {status: "pass", coverage: {total_verified: 2, total_unverified: 0}};
  const absent = await check({status: "not_checked"}, omitted);
  assert.equal(absent.status, "unresolved");
  assert.match(absent.detail, /3 components/);
  assert.doesNotMatch(absent.detail, /PURPOSE|not_checked|component\(s\)/);
  const some = await check({status: "pass"}, partial);
  assert.equal(some.status, "unresolved");
  assert.match(some.detail, /1 piece remains/);
  const alongOne = {status: "pass", partial_directions:true, coverage:{total_unverified:3,
    partial_directions:1, partial_direction_interfaces:[{name:"Grip",tested:["+X"],untested_axes:["-X","+Z","-Z"]}]}};
  const gap = await check({status:"pass"}, alongOne);
  assert.equal(gap.status, "unresolved");
  assert.match(gap.detail, /Grip/);
  assert.match(gap.detail, /[+]X/);
  assert.match(gap.detail, /[+]Z/);
  assert.match(gap.detail, /3 pieces remain/);
  assert.match(interlockAdvice({interlocks:alongOne}), /withdrawal/);
  const limited = await check({status:"not_checked"}, {...alongOne,coverage:{partial_directions:2}});
  assert.equal(limited.status,"unresolved");
  assert.match(limited.detail,/2 joints/);
  const inconclusive={status:"not_checked",coverage:{total_unverified:1}};
  const mixed=await check({status:"not_checked",says:"The undercut is shallow."},inconclusive);
  assert.equal(mixed.status,"unresolved");
  assert.match(mixed.detail,/undercut is shallow/);
  assert.match(mixed.detail,/1 piece remains/);
  assert.match(interlockAdvice({interlocks:inconclusive}),/1 piece remains/);
  assert.equal((await check({status:"fail",says:"Open withdrawal at the tab."},inconclusive)).detail,"Open withdrawal at the tab.");
  assert.equal((await check({status:"fail"},alongOne)).status,"issue");
  assert.equal((await check({status: "pass"}, done)).status, "checked");
  assert.equal((await check({status: "fail"}, partial)).status, "issue");
  assert.match(interlockAdvice({interlocks: partial}), /purpose\.interlocks/i);
  assert.match(interlockAdvice({interlocks: omitted}), /withdrawal/);
  for (const p of [undefined, {}, {interlocks: done}, {interlocks: {...partial, status: "fail"}}])
    assert.equal(interlockAdvice(p), "");
});

test("a physical force remains unresolved while the app and MCP show the actual soft-part geometry findings", async t => {
  const source = await files(t);
  const inspect = async (screen, total) => {
    const interlocks = { status: "not_checked", reason: "interlocks_not_declared", unverified_components: total,
      inferred_screen: { advisory_only: true, ...screen } };
    const p = { ...purpose, requirements: [{requirement: "interlocks", status: "not_checked",
      says: "Detailed engine report for the agent."}], interlocks };
    const finding = (await designChecks(p, source)).design_checks.findings[0];
    assert.equal(finding.name, "Mechanical retention");
    assert.equal(finding.status, "unresolved");
    assert.ok(finding.detail.length <= 512);
    assert.ok(interlockAdvice(p).includes(finding.detail));
    assert.doesNotMatch(finding.detail, /PURPOSE|not_checked|not been checked|can safely|safe to|guaranteed/i);
    return finding.detail;
  };
  const closed = await inspect({screened_components: 8, total_soft_components: 8, locked_all_axes: 8}, 8);
  assert.match(closed, /8 .*six directions/);
  assert.match(closed, /force/i);
  const mixed = await inspect({screened_components: 7, total_soft_components: 9, not_screened: 2,
    open_path: 1, initial_overlap: 1, excessive_play: 1, locked_all_axes: 2, inconclusive: 1, contact_slop: 1,
    assumed_free_play_mm: 0.35,
    objects: [{parts: [{open_axes: ["+Y", "+Y", "junk"], excessive_play_axes: ["-Z"]}]}]}, 10);
  for (const pattern of [/7 of 9/, /1 .*open.*\+Y/, /1 .*0.35 mm.*-Z/, /2 .*six directions/,
    /1 .*overlap/, /1 .*shallow/, /1 .*inconclusive/, /2 .*not screened/, /force/i])
    assert.match(mixed, pattern);
  assert.doesNotMatch(mixed, /junk|\+Y, \+Y/);
  const unknown = await inspect({screened_components: 1, total_soft_components: 1, inconclusive: 1}, 1);
  assert.match(unknown, /inconclusive/);
  assert.doesNotMatch(unknown, /blocked|captured/);
});

test("a failed requirement stays an issue even with missing grip data, and layout-only findings survive", async t=>{
  const source=await files(t);
  const mixed=await designChecks({...purpose,requirements:[
    {...ok,status:"fail",sliding_status:"not_modelled",says:"Already tips"},
    {...ok,unverified_capacity:true,says:"Stress only"},
    {...ok,unverified_mass:true,says:"Balance depends on the printed mass"},
    {...ok,sampled_only:true,says:"Between poses unknown"}
  ]},source);
  assert.deepEqual(mixed.design_checks.findings.map(x=>x.status),["issue","unresolved","unresolved","unresolved"]);
  const bare=await designChecks(undefined,{...source,problems:["No supporting surface"]});
  assert.equal(bare.design_checks.findings[0].status,"issue");
});

test("partial or failed printability inspection survives without a purpose or any detected defects",async t=>{
  const source=await files(t);
  for(const m of [{checked:true,complete:false,incomplete_reason:"only 24 of 50"},
    {checked:false,reason:"mesh cannot be sliced"}]){
    const {design_checks:d}=await designChecks(undefined,{...source,manufacturability:m});
    assert.equal(d.findings[0].status,"unresolved");
    assert.match(d.findings[0].name,/printability/i);
    assert.ok(d.findings[0].detail.includes(m.incomplete_reason??m.reason));
  }
  assert.equal((await designChecks(undefined,{...source,manufacturability:{checked:true,complete:true,issues:[]}})).design_checks,undefined);
});

test("stored load conditions distinguish measured density, assumed slip and separate press and shock cases", async t => {
  const source = await files(t);
  const p = { ...purpose, load_pose: "use", press_n: 1.5, jolt_g: 0.2,
    rest_friction: [{ body:"desk", static_mu:0.4, source:"assumed" }],
    mass_basis: [{ name:"PLA", g_cm3:0.68, basis:"declared_effective", source:"weighed part" },
      { name:"TPU", g_cm3:1.2, basis:"family_estimate" }] };
  const {design_checks} = await designChecks(p,source);
  const summary=design_checks.conditions.join(" ");
  assert.match(summary,/PLA 0.68 g\/cm³ \(effective, weighed part\)/);
  assert.match(summary,/TPU 1.2 g\/cm³ \(family estimate\)/);
  assert.match(summary,/desk 0.4 \(assumed\)/);
  assert.match(summary,/1.5 N press.*0.2 g jolt.*separately/);
});

test("saved displacement evidence includes the loaded footprint and the pressure assumption", async t => {
  const source = await files(t);
  const p = {...purpose, structural:{status:"ok",loads:[
    {name:"gravity",force_n:[0,0,-.0981],weight_of:"counterweight",area_mm2:144}
  ]}};
  const {design_checks} = await designChecks(p,source);
  assert.match(design_checks.conditions.join(" "), /counterweight 144 mm²/);
  assert.match(design_checks.limitations.join(" "), /linear pressure/);
});

test("a positioning tolerance keeps a nominal gap visible as unresolved",async t=>{
  const p={...purpose,requirements:[{requirement:"holds weight",contact_body:"weight",status:"pass",
    unverified_contact:true,says:"The gap is 0.2 mm."}]};
  const {design_checks}=await designChecks(p,await files(t));
  assert.deepEqual(design_checks.findings,[{name:"Proximity to weight",detail:"The gap is 0.2 mm.",status:"unresolved"}]);
});
