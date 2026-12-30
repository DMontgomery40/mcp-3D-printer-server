import { matchesDesign } from "./stock-match.js";
import { catalog } from "../cad/grade-book.js";
import { strandDiameter } from "../cad/stock-identity.js";
import {proposalMaterial as materialKey} from "../cad/grade-labels.js";
import { amsTraySlot, reportedAt, trayIdNumber } from "./tray-presence.js";
/** One unsliced model with one material. The full identity of a choice travels back in
 * chosen[0]. A slot by itself is useful for a new request, never proof of a prior spool. */
import { isDualNozzleModel, normalizeModel } from "../safety/limits.js";
import { normalizeFilamentColour } from "../slicer/filament-presets.js";
import type { FilamentSlot } from "./contract.js";
import { splitSpools, type IncompleteSpool } from "./unavailable-spools.js";
import type { ChosenSpool, FilamentProposal, PaintedFilament, ProposalFilament, ProposalTray } from "./filaments.js";

type Request = { preferredMaterial?: string; material?: string; feed?: "ams" | "external"; slot?: number };
const reasons = ["current", "preferred-material", "first-loaded", "requested-material", "chosen", "external", "configured", "slicer-default", "choose"] as const;
export type SingleDecision = {
  proposedSlot?: number; selectedSlot?: number; reason: typeof reasons[number]; note: string; needsChoice: boolean;
  selection?: { material: string; useAms?: boolean; amsSlots?: number[]; autoMatchAms?: false };
  /** The fixed feed has no reported or requested material. Keep the person's normal slicer preset. */
  useSlicerDefault?: true;
  spoolId?: number;
  profile?: string; colour?: string; opacity?: "opaque" | "translucent" | "clear";
};

export const SINGLE_INPUT = {
  type: "object", additionalProperties: false,
  description: "One unsliced model. Send filaments: []. preferredMaterial is a preference, material is required when given. Use slot for a new selection. Re-check an earlier choice by returning its complete identity in chosen, index 1.",
  properties: {
    preferredMaterial: { type: "string", minLength: 1, maxLength: 128 },
    material: { type: "string", minLength: 1, maxLength: 128 },
    feed: { type: "string", enum: ["ams", "external"] },
    slot: { type: "integer", minimum: 0, maximum: 4095 },
  },
} as const;

export const SINGLE_OUTPUT = {
  type: "object", properties: {
    proposedSlot: { type: "integer" }, selectedSlot: { type: "integer" }, reason: { type: "string", enum: reasons },
    useSlicerDefault: { type: "boolean", const: true }, spoolId: { type: "integer", minimum: 1 },
    note: { type: "string" }, needsChoice: { type: "boolean" }, profile: { type: "string" }, colour: { type: "string" },
    opacity: { type: "string", enum: ["opaque", "translucent", "clear"] },
    selection: { type: "object", properties: {
      material: { type: "string" }, useAms: { type: "boolean" }, autoMatchAms: {type:"boolean", const:false},
      amsSlots: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 1 },
    }, required: ["material"] },
  }, required: ["reason", "note", "needsChoice"],
} as const;

/** The printer reports spools, but the selected slicer has no matching filament preset for any of them. */
export function missingProfilesMessage(model?: string): string {
  const printer = model?.trim().toUpperCase() || "this printer";
  return `The printer reports loaded spools, but the slicer has no matching filament profiles. Select a slicer with profiles for ${printer} and its nozzle, then read the spools again.`;
}

/** The tool to fix when none of these spools can be used, or undefined when what's missing is a slicing profile. */
export function blockingTool(spools: ProposalTray[]): string | undefined {
  // With a profile in place the tool is all that's wrong. A tool with its own `nozzle` was verified, so its issue is a missing profile.
  return (spools.find(tray => tray.nozzleIssue && tray.profile)
    ?? (spools.every(tray => tray.nozzleIssue && !tray.nozzle) ? spools[0] : undefined))?.nozzleIssue;
}

export type SingleSpoolContext = {
  /** Resolved printer model for actionable profile errors. */
  printerModel?: string;
  single?: unknown;
  currentSlot?: number;
  incomplete?: IncompleteSpool[];
  /** Fixed feeds have no selectable tray. They can still report a profile and colour. */
  fixedFeeds?: Partial<Pick<FilamentSlot, "source" | "spoolId" | "material" | "profile" | "color">>[];
  /** A match for preferredMaterial, never a default profile of unknown material. */
  preferredProfile?: string;
};

type SingleInput = SingleSpoolContext & {
  trays: ProposalTray[]; filaments: ProposalFilament[];
  painted?: PaintedFilament[]; chosen?: ChosenSpool[]; sliced?: boolean;
};

/** The low-level MCP transport does not enforce JSON Schema. Check the raw fields
 * before normalizing legacy arguments or looking up a printer. */
export function readSingleSpoolRequest(input: {
  single?: unknown; filaments?: unknown; painted?: unknown; sliced?: unknown; chosen?: unknown;
}): Request {
  const single = input.single as Request;
  if (!single || typeof single !== "object" || Array.isArray(single)
    || Object.keys(single).some(key => !Object.prototype.hasOwnProperty.call(SINGLE_INPUT.properties, key))
    || [single.material, single.preferredMaterial].some(m => m !== undefined && (typeof m !== "string" || !m.trim() || m.length > 128))
    || (single.feed !== undefined && single.feed !== "ams" && single.feed !== "external")
    || (single.slot !== undefined && (!Number.isSafeInteger(single.slot) || single.slot < 0 || single.slot > 4095))
    || !Array.isArray(input.filaments) || input.filaments.length
    || (input.sliced !== undefined && input.sliced !== false)
    || (input.painted !== undefined && (!Array.isArray(input.painted) || input.painted.length))
    || (input.chosen !== undefined && (!Array.isArray(input.chosen) || input.chosen.length !== 1 || input.chosen[0]?.index !== 1))) {
    throw new Error("Invalid single spool request. Send an unsliced model, filaments: [] and at most one chosen spool at index 1.");
  }
  return single;
}

const material = (value?: string) => value?.trim().toUpperCase();
const normColour = (value: string) => normalizeFilamentColour(value) ?? value.trim().toUpperCase();

/** Whether an incomplete spool's known hardware gauge/flow can actually host the requested material. */
export function incompleteCanHost(spool: IncompleteSpool, required?: string): boolean {
  if (!required) return true;
  const all = catalog();
  const dockMm = strandDiameter({ toolFlow: spool.toolFlow, strandMm: spool.strandMm }, all);
  const wantedMm = strandDiameter({ material: required, name: required }, all) ?? 1.75;
  if (dockMm !== undefined && (dockMm > 2.5) !== (wantedMm > 2.5)) return false;
  return true;
}

export function proposeSingleSpool(input: SingleInput, contract: FilamentProposal["contract"]): FilamentProposal {
  const {preferredMaterial, material: required, slot, feed} = readSingleSpoolRequest(input);
  const {trays, unavailable} = splitSpools(input.fixedFeeds ? [] : input.trays, t => t.sliceable && !!t.profile, input.fixedFeeds ? [] : input.incomplete);
  const chosen = input.chosen?.[0];
  const eligible = (tray: ProposalTray) => (!feed || feed === tray.feed) && (!required || matchesDesign(required,tray));
  const available = trays.filter(eligible);
  const preferred = preferredMaterial ? available.filter(t => matchesDesign(preferredMaterial,t)) : [];
  const pool = preferred.length ? preferred : available;
  const current = pool.find(t => t.slot === input.currentSlot);
  const proposed = current ?? pool[0];
  const base = {contract, trays, ...(unavailable.length ? {unavailable} : {}), proposal: []};
  const stop = (code: string, message: string): FilamentProposal => ({
    ...base, single: {reason:"choose", note:message, needsChoice:true}, problems:[{code, message}],
  });

  if (input.fixedFeeds) {
    if (input.fixedFeeds.length > 1) return stop("ambiguous-feed", "More than one spool is reported for this feed. Check the active spool.");
    const fixed = input.fixedFeeds[0];
    if (chosen || slot !== undefined || feed !== undefined) return stop("spool-changed", "This printer has a single fixed feed. Check the loaded material.");
    const actual = fixed?.material?.trim();
    // A fixed extruder with no sensor has no selectable spool. Only an unqualified
    // request can keep the existing preset. Never assume which material it contains.
    if (fixed?.source === "unknown" && !actual && !required && !preferredMaterial)
      return {...base, problems:[], single:{reason:"slicer-default", useSlicerDefault:true, needsChoice:false,
        note:"Using the slicer’s preset. Check the loaded spool against that preset before printing."}};
    if (required && !actual)
      return stop("material-unverified", "The printer cannot verify the requested material. Check the loaded spool.");
    if (required && actual && materialKey(required) !== materialKey(actual))
      return stop("material-not-loaded", `The printer reports ${actual}. Check the loaded spool before choosing ${required}.`);
    if (actual && fixed?.profile) return {...base, problems:[], single: {
      reason:"current", note:`The printer reports ${actual}.`, needsChoice:false, selection:{material:actual}, profile:fixed.profile,
      ...(fixed.spoolId !== undefined ? {spoolId:fixed.spoolId} : {}),
      ...(fixed.color ? {colour:fixed.color} : {}),
    }};
    if (!actual && preferredMaterial && input.preferredProfile)
      return {...base, problems:[], single:{reason:"configured", note:"Using the preferred material’s profile. The loaded spool could not be verified.",
        needsChoice:false, selection:{material:preferredMaterial.trim()}, profile:input.preferredProfile}};
    return stop("no-profile", "No matching slicing profile is available for this material. Check the configured material.");
  }

  if (new Set(input.trays.map(t => t.slot)).size !== input.trays.length)
    return stop("ambiguous-slot", "The printer reported a slot more than once. Refresh the loaded spools.");
  if (chosen && (typeof chosen.colour !== "string" || !/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(chosen.colour)
    || typeof chosen.material !== "string" || !chosen.material.trim() || chosen.material.length > 128
    || typeof chosen.filamentId !== "string" || chosen.filamentId.length > 128
    || !Number.isSafeInteger(chosen.slot) || chosen.slot < 0 || chosen.slot > 4095))
    return stop("spool-identity-required", "Return the slot, colour, material and filament ID from the spool you chose.");
  if (chosen && slot !== undefined && slot !== chosen.slot)
    return stop("conflicting-choices", "The requested slot differs from the spool you chose. Choose a current spool.");
  const requested = chosen?.slot ?? slot;
  const selected = requested === undefined ? proposed : input.trays.find(t => t.slot === requested);
  if (requested !== undefined && (!selected || !eligible(selected) || (chosen &&
    (normColour(chosen.colour!) !== normColour(selected.colour) || material(chosen.material) !== material(selected.material) || chosen.filamentId !== selected.filamentId))))
    return stop("spool-changed", "The chosen spool changed or is unavailable. Check the loaded spools and choose again.");
  if (!selected && !input.trays.some(eligible)) {
    const sameFeed = input.incomplete?.filter(t => (!feed || feed === t.feed) && incompleteCanHost(t, required));
    const partial = sameFeed?.find(t => !required || matchesDesign(required,t))
      ?? sameFeed?.find(t => !t.material && (feed === t.feed || !t.nozzleIssue || !input.trays.length));
    const row = partial && unavailable.find(t => t.slot === partial.slot);
    if (row) return stop("spool-unidentified", `${row.label} · ${row.reason}`);
    if (required)
      return stop("material-not-loaded", `The printer does not report a ${required.trim()} spool on this feed. Load one or choose another material.`);
  }
  if ((!selected && input.trays.some(eligible)) || (selected && !trays.includes(selected))) {
    const issue = selected ? selected.nozzleIssue : input.trays.find(t => eligible(t) && t.nozzleIssue)?.nozzleIssue;
    if (issue) return stop("nozzle-mismatch", issue);
    if (!trays.length) return stop("no-profile", missingProfilesMessage(input.printerModel));
    return stop("no-profile", "No slicing profile is available for the requested spool. Choose another spool or install its profile.");
  }
  if (!selected) return stop("no-spools", "No loaded spool is available on this feed.");
  if (requested === undefined && selected.feed === "external" && available.filter(t => t.feed === "external").length > 1)
    return stop("choose-external", "More than one external spool is available. Choose the one that feeds this nozzle.");
  const reason = requested !== undefined ? "chosen" : required ? "requested-material" : current ? "current"
    : preferred.length ? "preferred-material" : feed === "external" ? "external" : "first-loaded";
  const label = `${selected.label} · ${selected.name}`;
  const note = {
    chosen: `You chose ${label}.`,
    current: `${label} is feeding the printer now.`,
    "requested-material": `${label} matches the material you requested.`,
    "preferred-material": `${label} matches the configured material.`,
    external: `${label} is the external spool.`,
    "first-loaded": `${label} is the first loaded spool with a slicing profile.`,
  };
  return {...base, problems:[], mapping:[{index:1, slot:selected.slot}], single:{
    ...(proposed ? {proposedSlot:proposed.slot} : {}), selectedSlot:selected.slot, reason, note:note[reason], needsChoice:false,
    profile:selected.profile, colour:selected.colour, ...(selected.opacity ? {opacity:selected.opacity} : {}),
    selection:{material:selected.material, useAms:selected.feed === "ams", amsSlots:[selected.slot], autoMatchAms:false},
  }};
}

/** Only a new identity-checked report can choose a filament profile. Do not turn
 * a missing tray address into an array index when preparing a physical mapping. */
export function checkedSpoolModel(status: {model?: string; raw?: any; ams?: any}, requested?: string): string {
  const reported = normalizeModel(status.model);
  if (!reported || (requested && normalizeModel(requested) !== reported))
    throw new Error("The reported printer model does not match the profile. Check the printer selected for this job.");
  const external = status.raw?.vir_slot;
  if (reported !== "h3c" && !isDualNozzleModel(reported) && Array.isArray(external) && external.length > 1)
    throw new Error("The printer reported more than one external slot for a single nozzle. Check the loaded spool.");
  // Check before filtering empty trays. A second, empty entry at the same
  // address also makes the subsequent fresh print-time lookup ambiguous.
  if (reported !== "h3c" && Array.isArray(external)) {
    const ids = external.map(slot => trayIdNumber(slot?.id)).filter(id => id === 254 || id === 255);
    if (new Set(ids).size !== ids.length)
      throw new Error("The printer reported an ambiguous external spool. Check the loaded spools before choosing.");
  }
  const units = (status.raw?.ams ?? status.ams)?.ams;
  if (Array.isArray(units)) for (const unit of units) {
    if (!Array.isArray(unit?.tray)) continue;
    for (const tray of unit.tray) {
      // A presence sensor can promote a tray even when its state is zero. Validate the raw address first.
      if (!tray?.tray_info_idx && !tray?.tray_type) continue;
      const unitId = trayIdNumber(unit.id), trayId = trayIdNumber(tray.id);
      if (unitId === undefined || trayId === undefined || amsTraySlot(unitId, trayId, reported === "h3c") === undefined ||
          !reportedAt(units, unitId) || !reportedAt(unit.tray, trayId)) {
        throw new Error("The printer reported an ambiguous AMS slot. Check the loaded spools before choosing.");
      }
    }
  }
  return reported;
}
