import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

type Finding = { name: string; status: "checked" | "issue" | "unresolved"; detail: string };
type Purpose = {
  declared?: boolean;
  assembly?: boolean;
  payloads?: { body: string; mass_g: number }[];
  requirements?: { requirement: string; status: string; says: string; contact_body?: string; demand_nm?: number; capacity_nm?: number | null }[];
  bound_parameters?: Record<string, number>;
  motions?: {name: string; poses: number}[];
  structural?: {status: string;
    assumptions?: {material: {name: string; source: string; modulus_range_mpa: number[]}; print: {infill_percent: number}; temperature: {service_c: number}};
    loads?: {name: string; force_n: number[]}[];
  };
  not_checked?: string[];
  load_pose?: string;
  mount_types?: string[];
};
type Files = {
  lineage_id: string; parameters_sha256: string; input_hashes: Record<string, string>;
  stl: string; three_mf?: string;
  problems?: string[]; not_checked?: string[];
  manufacturability?: { checked?: boolean; issues?: string[] };
};

async function sha(file: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  for await (const block of createReadStream(file)) {
    signal?.throwIfAborted();
    hash.update(block);
  }
  return hash.digest("hex");
}

function text(value: string, limit = 512) {
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  return line.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "").trimEnd() + "…";
}

function finding(row: NonNullable<Purpose["requirements"]>[number]): Finding {
  let name = row.requirement, detail = row.says;
  if (row.contact_body) name = "Contact with " + row.contact_body;
  if (row.demand_nm !== undefined) {
    detail = "Calculated demand " + row.demand_nm + " N·m. " +
      (row.capacity_nm == null ? "No capacity was supplied." : "Assumed capacity " + row.capacity_nm + " N·m. Verify it on the joint.");
  }
  const status = row.status === "pass" ? "checked" : row.status === "fail" ? "issue" : "unresolved";
  return {name: text(name, 120), status, detail: text(detail)};
}

/** Compact findings come from the inspector. The build script's stdout is never evidence. */
export async function designChecks(p: Purpose | undefined, files: Files, signal?: AbortSignal) {
  const mfgIssues = new Set((files.manufacturability?.issues ?? []).map(s => text(s)).filter(Boolean));
  const hasPurpose = Boolean(p?.declared && Array.isArray(p.requirements));
  if (!hasPurpose && !mfgIssues.size) return {};
  const conditions: string[] = [], limitations: string[] = [];
  const rows = hasPurpose
    ? p!.requirements!.filter(x => x.requirement && x.says &&
        !(x.status === "pass" && x.says === "stated")).map(finding)
    : [];
  const scope = p?.assembly && rows.some(x => x.name !== "static displacement") ? "assembly" : "part";
  const seenProblem = new Set<string>();
  for (const problem of files.problems ?? []) {
    const detail = text(problem);
    if (!detail || seenProblem.has(detail)) continue;
    seenProblem.add(detail);
    rows.push({name: mfgIssues.has(detail) ? "Printability" : "Print layout", status: "issue", detail});
  }
  for (const issue of mfgIssues) {
    if (!seenProblem.has(issue)) rows.push({name: "Printability", status: "issue", detail: issue});
  }
  if (!rows.length) return {};
  const held = p?.payloads ?? [];
  if (held.length) {
    const masses = held.map(h => h.body + " " + h.mass_g + " g");
    conditions.push(text("Assumed payload · " + masses.join(", ")));
    limitations.push("Contact in the model does not establish physical grip or retention.");
  }
  if (p?.load_pose) {
    const angles = ["yaw", "pitch", "roll"].flatMap(key => {
      const value = p.bound_parameters?.[key];
      return typeof value === "number" ? [key + " " + value + "°"] : [];
    });
    conditions.push("Loads evaluated at the assembled position" + (angles.length ? " · " + angles.join(", ") : ""));
    if (p.motions?.length) limitations.push("Loads apply to the assembled position only. Other positions need separate load checks.");
  }
  if (p?.motions?.length) {
    const poses = p.motions.filter(m => m.poses > 0).map(m => m.name + " " + m.poses);
    if (poses.length) conditions.push(text("Sampled positions · " + poses.join(", ")));
  }
  if (p?.structural?.status === "ok") {
    const assumptions = p.structural.assumptions;
    if (assumptions) {
      const {material, print, temperature} = assumptions;
      conditions.push(text("Assumed stiffness · " + material.name + " · " + material.modulus_range_mpa.join("–") + " MPa at " +
        temperature.service_c + " °C · " + print.infill_percent + "% infill · " + material.source));
    }
    if (p.structural.loads?.length) {
      conditions.push(text("Forces (X, Y, Z) · " + p.structural.loads.map(f => f.name + " (" + f.force_n.join(", ") + ") N").join(" · ")));
    }
    limitations.push("The displacement estimate covers one component under the stated loads. It does not predict when it will break.");
  }
  limitations.push("Physical fit, print variation, wear and performance over time still need testing.");
  if (p?.mount_types?.includes("tape")) limitations.push("Check the bond on the actual surface at the service temperature. The calculation cannot verify adhesion.");
  if (p?.load_pose || held.length) limitations.push("Impact response and fatigue have not been tested.");
  // Keep specific uncertainties (including the gaps between sampled poses) ahead of general exclusions.
  const notes = new Set([...(p?.not_checked ?? []), ...(files.not_checked ?? [])].map(s => text(s)).filter(Boolean));
  limitations.push(...notes);
  const findings = (["issue", "unresolved", "checked"] as const).flatMap(status => rows.filter(r => r.status === status));
  if (findings.length > 48) {
    const hidden = findings.slice(48), issues = hidden.filter(r => r.status === "issue").length;
    const unresolved = hidden.filter(r => r.status === "unresolved").length;
    limitations.unshift("Showing 48 of " + findings.length + " checks. The full result includes " + issues +
      (issues === 1 ? " more issue and " : " more issues and ") + unresolved +
      (unresolved === 1 ? " more unresolved check." : " more unresolved checks."));
  }
  if (limitations.length > 16) limitations.splice(15, limitations.length, "Additional limitations are recorded in the full design result.");
  const report = {scope, conditions, findings: findings.slice(0, 48), limitations};
  const stl_sha256 = await sha(files.stl, signal);
  const three_mf_sha256 = files.three_mf ? await sha(files.three_mf, signal) : null;
  // Bind the display to the exact files and effective inputs, independent of paths, timestamps or JSON key order.
  const inputs = Object.keys(files.input_hashes).sort().map(key => [key, files.input_hashes[key]]);
  const id = createHash("sha256").update(JSON.stringify([
    "design-checks/1", files.lineage_id, files.parameters_sha256, inputs, stl_sha256, three_mf_sha256,
    scope, conditions, report.findings.map(row => [row.name, row.status, row.detail]), limitations,
  ])).digest("hex");
  return {stl_sha256, ...(three_mf_sha256 ? {three_mf_sha256} : {}), design_checks: {id, ...report}};
}
