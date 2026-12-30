import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

type Finding = { name: string; status: "checked" | "issue" | "unresolved"; detail: string };
type Purpose = {
  declared?: boolean;
  interlocks?: {
    status: string;
    reason?: string;
    unverified_components?: number;
    partial_directions?: boolean;
    inferred_screen?: {
      advisory_only?: boolean;
      assumed_free_play_mm?: number;
      total_soft_components?: number;
      screened_components?: number;
      not_screened?: number;
      locked_all_axes?: number;
      initial_overlap?: number;
      contact_slop?: number;
      inconclusive?: number;
      open_path?: number;
      excessive_play?: number;
      objects?: { parts?: { open_axes?: string[]; excessive_play_axes?: string[] }[] }[];
    };
    coverage?: {
      total_unverified?: number;
      partial_directions?: number;
      partial_direction_interfaces?: {name:string; tested:string[]; untested_axes:string[]}[];
    };
  };
  assembly?: boolean;
  payloads?: { body: string; mass_g: number }[];
  requirements?: { requirement: string; status: string; says: string; unverified_capacity?:boolean; unverified_mass?:boolean; unverified_contact?:boolean; sampled_only?:boolean; contact_body?: string; demand_nm?: number; capacity_nm?: number | null }[];
  bound_parameters?: Record<string, number>;
  motions?: {name: string; poses: number}[];
  structural?: {status: string;
    assumptions?: {material: {name: string; source: string; modulus_range_mpa: number[]}; print: {infill_percent: number}; temperature: {service_c: number}};
    loads?: {name: string; force_n: number[]; weight_of?: string; area_mm2?: number}[];
  };
  not_checked?: string[];
  load_pose?: string;
  press_n?: number;
  jolt_g?: number;
  mass_basis?: {name:string; basis:string; g_cm3?:number; scenario_g_cm3?:number; source?:string}[];
  rest_friction?: {body:string; static_mu:number; source:string}[];
  mount_types?: string[];
};
type Files = {
  lineage_id: string; parameters_sha256: string; input_hashes: Record<string, string>;
  stl: string; three_mf?: string;
  problems?: string[]; not_checked?: string[];
  manufacturability?: { checked?: boolean; complete?: boolean; reason?: string; incomplete_reason?: string; issues?: string[] };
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

/** Partial coverage is advisory. A decorative accent may need no positive capture. */
function missingCapture(p?: Purpose) {
  const joint = p?.interlocks;
  if (joint?.status === "not_checked" && joint.reason === "interlocks_not_declared") {
    const count = joint.unverified_components;
    const base = count && count > 0
      ? "The design has " + count + (count === 1 ? " component" : " components") +
        " in another material. Their mechanical retention has not been checked."
      : "Mechanical retention between the printed materials has not been checked.";
    const screen = joint.inferred_screen;
    if (!screen || !(screen.screened_components || screen.not_screened)) return base;
    const sc = screen?.screened_components ?? 0;
    const ns = screen?.not_screened ?? 0;
    if (!screen || !(sc || ns)) return base;
    const tot = screen.total_soft_components ?? sc + ns;
    const bits = ["Checked the shape of " + sc + " of " + tot + (tot === 1 ? " soft piece." : " soft pieces.")];
    const axes = (kind: "open_axes" | "excessive_play_axes") => {
      const labels = new Set((screen.objects ?? []).flatMap(o => (o.parts ?? []).flatMap(s => s[kind] ?? []))
        .filter(s => /^[+-][XYZ]$/.test(s)));
      return labels.size ? " along " + [...labels].join(", ") : "";
    };
    const op = screen.open_path ?? 0, ep = screen.excessive_play ?? 0;
    const overlap = screen.initial_overlap ?? 0, shallow = screen.contact_slop ?? 0;
    const uncertain = screen.inconclusive ?? 0, held = screen.locked_all_axes ?? 0;
    if (op) bits.push(op + (op === 1 ? " has" : " have") + " an open withdrawal path" + axes("open_axes") + ".");
    if (ep) bits.push(ep + " exceeded the assumed " + (screen.assumed_free_play_mm ?? 0.5) +
      " mm play limit" + axes("excessive_play_axes") + ".");
    if (overlap) bits.push(overlap + " showed overlap before movement.");
    if (shallow) bits.push(shallow + " showed only shallow contact.");
    if (uncertain) bits.push(uncertain + (uncertain === 1 ? " result was" : " results were") + " inconclusive.");
    if (held) bits.push(held + " met a stop in all six directions when moved as rigid bodies.");
    if (ns) bits.push(ns + (ns === 1 ? " was" : " were") + " not screened.");
    if (count && count > tot) bits.push((count - tot) + (count - tot === 1 ? " other piece remains" : " other pieces remain") + " unverified.");
    bits.push("Holding force and pull-through remain unverified.");
    return text(bits.join(" "));
  }
  if (joint?.status !== "pass" && joint?.status !== "not_checked") return "";
  const pieces = joint.coverage?.total_unverified ?? 0;
  const count = joint.coverage?.partial_directions ?? (joint.partial_directions ? 1 : 0);
  const parts: string[] = [];
  if (pieces > 0) parts.push(pieces + (pieces === 1 ? " piece remains" : " pieces remain") + " unverified.");
  if (count > 0) {
    parts.push(count + (count === 1 ? " joint was" : " joints were") + " checked in limited directions.");
    const first = joint.coverage?.partial_direction_interfaces?.[0];
    if (first) {
      if (first.tested.length) parts.push(first.name + " held along " + first.tested.join(", ") + ".");
      if (first.untested_axes.length) parts.push("Unchecked directions include " + first.untested_axes.join(", ") + ".");
    }
  }
  return text(parts.join(" "));
}

export function interlockAdvice(p?: Purpose) {
  const missing = missingCapture(p);
  return missing ? " " + missing +
    " If a piece must stay attached, check purpose.interlocks and declare its anchor and withdrawal directions in PURPOSE.interlocks. Decorative accents can be left out." : "";
}

function finding(row: NonNullable<Purpose["requirements"]>[number], p?: Purpose): Finding {
  let name = row.requirement, detail = row.says;
  if (name === "interlocks") {
    name = "Mechanical retention";
    const gap = missingCapture(p);
    if (gap && row.status !== "fail") {
      // Keep an inconclusive geometry result as well as the pieces that were never tested.
      const explain = p?.interlocks?.status === "not_checked" && p.interlocks.reason !== "interlocks_not_declared";
      return { name, status: "unresolved", detail: explain ? text(gap + " " + row.says) : gap };
    }
  }
  if (row.contact_body) name = (row.unverified_contact ? "Proximity to " : "Contact with ") + row.contact_body;
  if (row.demand_nm !== undefined) {
    detail = "Calculated demand " + row.demand_nm + " N·m. " +
      (row.capacity_nm == null ? "No capacity was supplied." : "Assumed capacity " + row.capacity_nm + " N·m. Verify it on the joint.");
  }
  const incomplete = row.demand_nm !== undefined || row.unverified_capacity || row.unverified_mass || row.unverified_contact || row.sampled_only
    || ("sliding_status" in row && row.sliding_status === "not_modelled");
  const status = row.status === "fail" ? "issue" : row.status === "pass" && !incomplete ? "checked" : "unresolved";
  return {name: text(name, 120), status, detail: text(detail)};
}

/** Compact findings come from the inspector. The build script's stdout is never evidence. */
export async function designChecks(p: Purpose | undefined, files: Files, signal?: AbortSignal) {
  // Even an export with no report must be the geometry the engine inspected.
  const stl_sha256 = await sha(files.stl, signal);
  const three_mf_sha256 = files.three_mf ? await sha(files.three_mf, signal) : null;
  const artifacts = {stl_sha256, ...(three_mf_sha256 ? {three_mf_sha256} : {})};
  const mfgIssues = new Set((files.manufacturability?.issues ?? []).map(s => text(s)).filter(Boolean));
  const hasPurpose = Boolean(p?.declared && Array.isArray(p.requirements));
  const screen = files.manufacturability;
  const incomplete = screen?.checked === false || screen?.complete === false;
  if (!hasPurpose && !mfgIssues.size && !files.problems?.length && !incomplete) return artifacts;
  const conditions: string[] = [], limitations: string[] = [];
  const rows = hasPurpose
    ? p!.requirements!.filter(x => x.requirement && x.says &&
        !(x.status === "pass" && x.says === "stated")).map(row => finding(row, p))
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
  if (incomplete) {
    const why = screen.incomplete_reason || screen.reason || "Review the unsupported areas in the slice.";
    rows.push({name:"Printability", status:"unresolved", detail:text("The pre-slice screen was incomplete. " + why)});
  }
  if (!rows.length) return artifacts;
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
    const cases = ["gravity"];
    if (p.press_n) cases.push(p.press_n + " N press");
    if (p.jolt_g) cases.push(p.jolt_g + " g jolt");
    conditions.push("Load cases · " + cases.join(" · ") + (cases.length > 2 ? " (press and jolt separately)" : ""));
    if (p.mass_basis?.length) {
      const basis = p.mass_basis.map(b => {
        const value = b.g_cm3 ?? b.scenario_g_cm3;
        const kind = b.basis === "declared_effective" ? "effective, " + b.source
          : b.basis === "sheet_solid" ? "solid material" : b.basis === "family_estimate" ? "family estimate" : "illustrative";
        return (b.name || "Unspecified stock") + " " + (value == null ? "unknown" : value + " g/cm³") + " (" + kind + ")";
      });
      conditions.push(text("Density used · " + [...new Set(basis)].join(" · ")));
    }
    if (p.rest_friction?.length) conditions.push(text("Static friction · " +
      p.rest_friction.map(r => r.body + " " + r.static_mu + " (" + r.source + ")").join(" · ")));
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
      const weights = p.structural.loads.filter(f => f.weight_of && f.area_mm2 !== undefined);
      if (weights.length) {
        conditions.push(text("Full weight on shared contact area · " +
          weights.map(f => f.weight_of + " " + Number(f.area_mm2!.toPrecision(5)) + " mm²").join(" · ")));
        limitations.push("Weight uses a uniform-density payload and linear pressure over its flat seat. Partial contact and load sharing need separate reactions.");
      }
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
  // Bind the display to the exact files and effective inputs, independent of paths, timestamps or JSON key order.
  const inputs = Object.keys(files.input_hashes).sort().map(key => [key, files.input_hashes[key]]);
  const id = createHash("sha256").update(JSON.stringify([
    "design-checks/1", files.lineage_id, files.parameters_sha256, inputs, stl_sha256, three_mf_sha256,
    scope, conditions, report.findings.map(row => [row.name, row.status, row.detail]), limitations,
  ])).digest("hex");
  return {...artifacts, design_checks: {id, ...report}};
}
