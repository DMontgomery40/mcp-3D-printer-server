import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { designChecks } from "../dist/cad/design-checks.js";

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
  assert.deepEqual(await designChecks(declaredOnly, source), {});
  assert.deepEqual(await designChecks(undefined, source), {});
  const rows = [{ ...ok, says: "A\u0000\u2066\tB" }, { ...ok, says: "y".repeat(510) + "🧲 more", requirement: "x".repeat(118) + "🧲 more" }];
  const { design_checks: result } = await designChecks({ ...purpose, requirements: rows }, source);
  assert.equal(result.findings[0].detail, "A B");
  assert.equal(result.findings[1].name, "x".repeat(118) + "…");
  assert.equal(result.findings[1].detail, "y".repeat(510) + "…");
});
