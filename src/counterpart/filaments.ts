import { matchesColourSlot } from "./stock-match.js";
import { catalog } from "../cad/grade-book.js";
import { key as normKey } from "../cad/grade-labels.js";
import { feedClasses } from "../cad/stock-identity.js";
/**
 * counterpart_propose_filaments (counterpart/1): which loaded spool prints each of a model's colours, proposed before
 * slicing. Nearest colour in OKLab with the asked-for material preferred; one print feeds from one source. Each spool
 * carries the words a person reads ("A2", "Sunflower Yellow PLA Basic") and every part an explicit verdict, so a client
 * renders the result instead of re-deriving it. Pure: the server supplies the live trays.
 */
import { proposalMaterial as materialKey } from "../cad/grade-labels.js";
import { NO_COLOUR_NAMES, type ColourNames } from "./spool-identity.js";
export { NO_COLOUR_NAMES, type ColourNames, loadColourNames, bambuTrayLabel, spoolName } from "./spool-identity.js";
import { FILAMENT_NOZZLE_SCHEMA, dockFits, dockOrder, matchDocks, nozzleWords, unloadedDock, type FilamentNozzle } from "../h3c-nozzles.js";
import { h3cDock, isH3cFeed } from "../ams-rack.js";
import { blockingTool, incompleteCanHost, missingProfilesMessage, proposeSingleSpool, SINGLE_INPUT, SINGLE_OUTPUT, type SingleDecision, type SingleSpoolContext } from "./single-spool.js";
import { COUNTERPART_CONTRACT } from "./contract.js";
import { normalizeFilamentColour } from "../slicer/filament-presets.js";
import { applySlicedPlate, serves, SLICED_PROJECT_INPUT, wrongDiameter, type SlicedPlate } from "./sliced-plate.js";
import { splitSpools, UNAVAILABLE_SPOOLS_OUTPUT, type IncompleteSpool, type UnavailableSpool } from "./unavailable-spools.js";

/** One loaded spool as a client shows it. `feed` groups the spools that can feed one print together. */
export type ProposalTray = {
  profileSource?: "rfid"; nameSource?: "manual"|"rfid";
  slot: number; label: string; name: string; colour: string; opacity?: "opaque" | "translucent" | "clear"; material: string; filamentId: string; feed: string;
  /** This server can slice with it (a filament profile is resolved for it). */
  sliceable: boolean;
  /** A reason supplied by a hardware or profile check. Never in the selectable menu: it is the spool's reason in `unavailable`. */
  nozzleIssue?: string;
  nozzleIssueCode?: string;
  nozzle?: FilamentNozzle;
  /** Only a person can load this spool, and its hotend is empty: what to tell them before they print with it. */
  manualFeedNote?: string;
  /** The resolved slicer filament profile (absolute path), the one slice_stl takes in load_filaments. */
  profile?: string;
};
export type ProposalFilament = { index: number; name?: string; colour?: string; material?: string };
/** Display-only library spool labels shaped like cad_materials.compatibility.sparesOnHand (no IDs, slots, or lab data). */
const labelLengths = {
  material:128, name:128, vendor:128, basePreset:200, filamentId:128,
  source:64, colour:64, finish:64, opacity:32,
} as const;
export type LibraryLabel = Partial<Record<keyof typeof labelLengths,string>> & {strandMm?:number};
/** A filament slot no part names (a painted region): it follows the chosen spools' feed. `prints` false: not on this plate. */
export type PaintedFilament = { index: number; colour?: string; material?: string; prints?: boolean };
export type ChosenSpool = { index: number; slot: number; colour?: string; material?: string; filamentId?: string };
export type Verdict = "same-colour" | "closest" | "no-colour" | "none";
export type ProposalRow = {
  index: number; slot?: number; verdict: Verdict; distance?: number; materialMismatch?: boolean;
  /** What the person should know about this suggestion, in their words. */
  note?: string;
};
export type ProposalProblem = { code: string; message: string; index?: number };
export type FilamentProposal = {
  /** Primary machine preset when all selected tools share one diameter. */
  sliceDiameter?: number;
  /** Effective nozzle used to resolve layer-dependent settings in a mixed-tool slice. */
  processDiameter?: number;
  single?: SingleDecision;
  contract: typeof COUNTERPART_CONTRACT;
  /** One print can use spools with different `feed`s. Absent when all of them must share one. */
  mixedFeeds?: true;
  /** The spools a person may choose from: every loaded one for a sliced file, the sliceable ones otherwise. */
  trays: ProposalTray[];
  unavailable?: UnavailableSpool[];
  proposal: ProposalRow[];
  /** Every filament slot (parts and painted) to its spool, when the proposal or the person's choice is printable. */
  mapping?: Array<{ index: number; slot: number }>;
  problems: ProposalProblem[];
};

/** A colour this close (OKLab) to the asked-for one is the same colour to a person. */
export const SAME_COLOUR = 0.08;
const MATERIAL_PENALTY = 0.15;
const REUSE_PENALTY = 0.1;
const DISTINCT = 0.05;

function oklab(hex: string): [number, number, number] | undefined {
  const match = /^#?([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(hex.trim());
  if (!match) return undefined;
  const value = Number.parseInt(match[1]!, 16);
  const linear = (channel: number) => { const s = channel / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const r = linear(value >> 16 & 255), g = linear(value >> 8 & 255), b = linear(value & 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
}

function isClearHex(hex: string): boolean {
  const m = /^#?[0-9a-fA-F]{6}([0-9a-fA-F]{2})$/.exec(hex.trim());
  return m !== null && m[1]!.toUpperCase() === "00";
}

/** Perceptual distance between two `#RRGGBB` / `#RRGGBBAA` colours (0 identical, about 1 black to white).
 * Clear (`alpha == 00`) matches clear closely and is never mistaken for jet black `#000000`. */
export function colourDistance(a: string, b: string): number {
  const clearA = isClearHex(a), clearB = isClearHex(b);
  if (clearA || clearB) return clearA && clearB ? 0 : 0.75;
  const left = oklab(a), right = oklab(b);
  if (!left || !right) return Number.POSITIVE_INFINITY;
  return Math.hypot(left[0] - right[0], left[1] - right[1], left[2] - right[2]);
}

type Match = { slot: number; distance?: number; materialMismatch?: boolean; guessed?: boolean };
const materialOf = (value: string | undefined) => value?.trim().toUpperCase() || undefined;
const suitsExternal = (filament: { material?: string }, tray: ProposalTray) =>
  tray.feed !== "external" || matchesColourSlot(filament.material, tray);

/** An equal match goes to a spool the printer can load itself, as in Bambu Studio (DevMapping.cpp _run_hotend_rack_color_mapping). */
const byHand = (a: ProposalTray, b: ProposalTray) => Number(!!a.manualFeedNote) - Number(!!b.manualFeedNote);

function pick(filament: { colour?: string; material?: string }, loaded: ProposalTray[], assigned: Map<number, string[]>, requireMaterial: boolean): Match | undefined {
  if (!loaded.length) return undefined;
  const wanted = materialKey(filament.material);
  const mismatch = (tray: ProposalTray) => wanted !== undefined && (requireMaterial ? materialKey(tray.material) !== wanted : !matchesColourSlot(filament.material, tray));
  const eligible = requireMaterial && wanted ? loaded.filter(tray => !mismatch(tray)) : loaded;
  if (!eligible.length) return undefined;
  const target = filament.colour ? oklab(filament.colour) : undefined;
  if (!target) {
    const free = eligible.filter(tray => !assigned.has(tray.slot));
    const pool = free.length ? free : eligible;
    const chosen = pool.find(tray => !mismatch(tray)) ?? pool[0]!;
    assigned.set(chosen.slot, [...(assigned.get(chosen.slot) ?? [])]);
    return { slot: chosen.slot, guessed: true, ...(mismatch(chosen) ? { materialMismatch: true } : {}) };
  }
  let best: { tray: ProposalTray; distance: number; score: number } | undefined;
  for (const tray of eligible) {
    const distance = colourDistance(filament.colour!, tray.colour);
    const shared = (assigned.get(tray.slot) ?? []).some(colour => colourDistance(colour, filament.colour!) > DISTINCT);
    const score = distance + (mismatch(tray) ? MATERIAL_PENALTY : 0) + (shared ? REUSE_PENALTY : 0);
    if (!best || score < best.score || (score === best.score && (byHand(tray, best.tray) || tray.slot - best.tray.slot) < 0)) best = { tray, distance, score };
  }
  assigned.set(best!.tray.slot, [...(assigned.get(best!.tray.slot) ?? []), filament.colour!]);
  return { slot: best!.tray.slot, distance: best!.distance, ...(mismatch(best!.tray) ? { materialMismatch: true } : {}) };
}

/**
 * One match per filament, in order; undefined where nothing can serve it. Several filaments of one colour may share a
 * spool. With `requireMaterial` (an already-sliced file) only spools of the asked-for material qualify. Automatic matches
 * never mix feeds: the first feed listed (the AMS) is preferred, another feed only when it alone serves every colour.
 * `mixedFeeds` (an H3C, whose docks each have their own feed) lifts that, but an external spool there is 2.85 mm TPU, so it
 * is matched only to a part that asks for its material, never by colour alone.
 */
export function matchColours(model: Array<{ index?: number; colour?: string; material?: string }>, trays: ProposalTray[],
    options: { requireMaterial?: boolean; distinct?: boolean; externalByIndex?: Map<number, number>; mixedFeeds?: boolean } = {}): (Match | undefined)[] {
  const loaded = trays.filter(tray => oklab(tray.colour)).sort(byHand);
  const suits = (filament: { material?: string }, tray: ProposalTray) => !options.mixedFeeds || suitsExternal(filament, tray);
  const run = (pool: ProposalTray[]) => {
    const assigned = new Map<number, string[]>();
    if (!options.distinct) return model.map(filament => {
      const eligible = options.externalByIndex
        ? pool.filter(tray => tray.feed !== "external" || options.externalByIndex!.get(filament.index!) === tray.slot)
        : pool.filter(tray => suits(filament, tray));
      return pick(filament, eligible, assigned, !!options.requireMaterial);
    });
    // Independent STL projects arrive with no colour constraints. Prefer
    // one material across the bed if it can cover every spool group.
    if (model.length > 1 && model.every(f => !f.colour && !f.material)) {
      const families = new Map<string, ProposalTray[]>();
      for (const tray of pool) {
        const material = materialKey(tray.material);
        if (!material || !suits({}, tray)) continue;
        if (!families.has(material)) families.set(material, []);
        families.get(material)!.push(tray);
      }
      const largest = [...families.values()].sort((a, b) => b.length - a.length)[0];
      if (largest && largest.length >= model.length) pool = largest;
    }
    // Assign named materials before unconstrained bodies. Two parts can
    // have the same colour and entirely different mechanical purposes.
    const order = model.map((f, i) => ({ f, i })).sort((a, b) =>
      Number(!!b.f.material) - Number(!!a.f.material) || Number(!!b.f.colour) - Number(!!a.f.colour));
    const matches: (Match | undefined)[] = [];
    const isExternal = (tray: ProposalTray) => tray.feed === "external";
    for (const [at, { f, i }] of order.entries()) {
      const free = pool.filter(t => !assigned.has(t.slot) && suits(f, t));
      const compatible = f.material ? free.filter(t => matchesColourSlot(f.material, t)) : [];
      const choices = compatible.length ? compatible : free, external = choices.filter(isExternal);
      // An AMS spool suits every part, an external one only some. A part that can use either leaves the last AMS spools to those that can't.
      const amsLeft = free.filter(t => !isExternal(t)).length;
      const amsNeeded = order.slice(at + 1).filter(later => !pool.some(t => isExternal(t) && suits(later.f, t))).length;
      matches[i] = pick(f, external.length && amsLeft <= amsNeeded ? external : choices, assigned, !!options.requireMaterial);
    }
    return matches;
  };
  const matches = run(loaded);
  if (options.mixedFeeds) return matches;
  const feedOf = new Map(loaded.map(tray => [tray.slot, tray.feed]));
  const feeds = [...new Set(loaded.map(tray => tray.feed))];
  if (new Set(matches.flatMap(match => match ? [feedOf.get(match.slot)] : [])).size <= 1) return matches;
  const perFeed = feeds.map(feed => run(loaded.filter(tray => tray.feed === feed)));
  return perFeed.find(result => result.every(match => match)) ?? perFeed[0]!;
}

/**
 * A sliced H3C plate: each hotend group prints from one dock of its own, whose spool and tool suit every filament in the
 * group. The closest colours are placed first, unless that would leave fewer groups with a dock. `chosen` holds a
 * filament's group to that slot. A group that is only `painted` has no row to show a manualFeedNote on, so it never gets
 * a spool that needs one. The matches are for `named`, then `painted`.
 */
function assignDocks(named: Array<{ index: number; colour?: string }>, painted: Array<{ index: number; colour?: string }>, trays: ProposalTray[], plate: SlicedPlate, chosen = new Map<number, number>()): (Match | undefined)[] {
  const filaments = [...named, ...painted];
  const part = (index: number) => plate.parts.find(item => item.index === index)!;
  const distance = (filament: { colour?: string }, tray: ProposalTray) => filament.colour && oklab(filament.colour) ? colourDistance(filament.colour, tray.colour) : undefined;
  const groups = new Map<number, typeof filaments>();
  const docks = new Map<number, ProposalTray>();
  for (const filament of filaments) {
    const group = part(filament.index).group!, held = trays.find(tray => tray.slot === chosen.get(filament.index));
    groups.set(group, [...(groups.get(group) ?? []), filament]);
    if (held) docks.set(group, held);
  }
  const pairs = [...groups].flatMap(([group, members]) => trays.filter(tray => members.every(({ index }) => serves(plate, part(index), tray))
    && (!tray.manualFeedNote || members.some(filament => named.includes(filament)))).map(tray => {
    const away = members.flatMap(filament => distance(filament, tray) ?? []);
    // A group whose colour isn't known takes what the others leave.
    return { group, tray, cost: away.length ? away.reduce((sum, value) => sum + value) : Number.MAX_VALUE };
  }));
  const order = dockOrder(plate.parts.map(item => item.nozzle)), tool = (tray: ProposalTray) => plate.tools?.get(tray.slot);
  matchDocks(pairs.sort((a, b) => a.cost - b.cost || byHand(a.tray, b.tray) || order(tool(a.tray), tool(b.tray)) || a.tray.slot - b.tray.slot), docks);
  return filaments.map(filament => {
    const tray = docks.get(part(filament.index).group!);
    // A chosen dock is held for its whole group, but serves only the members its spool and tool suit.
    if (!tray || !serves(plate, part(filament.index), tray)) return undefined;
    const away = distance(filament, tray);
    return { slot: tray.slot, ...(away === undefined ? { guessed: true } : { distance: away }) };
  });
}

const partName = (filament: ProposalFilament) => filament.name?.trim() || `Part ${filament.index}`;

const MAX_LIBRARY_LABELS = 256;

function sanitizeLibraryLabels(raw: unknown): LibraryLabel[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_LIBRARY_LABELS) return [];
  const out: LibraryLabel[] = [];
  for (const item of raw) {
    // Refuse the hints as a group. Truncating or dropping an ambiguous entry
    // could turn a duplicated name or grade into a seemingly unique match.
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const entry: LibraryLabel = {};
    for (const k of Object.keys(labelLengths) as (keyof typeof labelLengths)[]) {
      const field = item[k];
      if (field === undefined) continue;
      if (typeof field !== "string" || field.length > labelLengths[k] || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(field)) return [];
      entry[k] = field.trim();
    }
    if (item.strandMm !== undefined) {
      if (!Number.isFinite(item.strandMm) || item.strandMm < 1.5 || item.strandMm > 3) return [];
      entry.strandMm = item.strandMm;
    }
    out.push(entry);
  }
  return out;
}

function hasKnownTrayName(tray: ProposalTray): boolean {
  if (tray.profileSource === "rfid" || tray.nameSource === "rfid" || tray.nameSource === "manual") return true;
  const n = tray.name?.trim();
  if (!n) return false;
  return normKey(n) !== normKey(tray.material);
}

/**
 * Apply unambiguous display-only library labels to unsliced live trays using feedClasses().
 * Never trusts client slot assignments, never overwrites known RFID/manual names, never sets
 * nameSource/profileSource, and never alters material, filamentId, colour, feed, or slicer/nozzle limits.
 */
export function applyLibraryDisplayAliases(trays: ProposalTray[], incomplete: IncompleteSpool[] | undefined, rawLabels: unknown): ProposalTray[] {
  const labels = sanitizeLibraryLabels(rawLabels);
  if (!labels.length || !trays.length) return trays;
  const loaded = [
    ...trays.map(tray => ({
      material: tray.material,
      colour: tray.colour,
      ...(tray.opacity ? { opacity: tray.opacity } : {}),
      ...(tray.filamentId ? { filamentId: tray.filamentId } : {}),
      ...(hasKnownTrayName(tray) ? { name: tray.name } : {}),
      ...(tray.nameSource ? { nameSource: tray.nameSource } : {}),
      ...(tray.profileSource ? { profileSource: tray.profileSource } : {}),
      ...(tray.nozzle?.flow ? { toolFlow: tray.nozzle.flow } : {}),
    })),
    ...(incomplete ?? []).filter(sp => sp.material || sp.colour).map(sp => ({
      ...(sp.material ? { material: sp.material } : {}),
      ...(sp.colour ? { colour: sp.colour } : {}),
      ...(sp.opacity ? { opacity: sp.opacity } : {}),
      ...(sp.filamentId ? { filamentId: sp.filamentId } : {}),
      ...(sp.name?.trim() && (!sp.material || normKey(sp.name) !== normKey(sp.material)) ? { name: sp.name } : {}),
    })),
  ];
  let matches: Array<number | null> | undefined;
  try {
    matches = feedClasses({ loaded, sparesOnHand: labels }, catalog()).matches;
  } catch {
    return trays;
  }
  if (!Array.isArray(matches) || matches.length !== loaded.length) return trays;
  const seen = new Set<number>();
  return trays.map((tray, i) => {
    const idx = matches![i];
    if (idx == null || idx < 0 || idx >= labels.length || seen.has(idx)) return tray;
    if (trays.some((other,j) => i !== j && other.slot === tray.slot) || incomplete?.some(t=>t.slot===tray.slot)) return tray;
    seen.add(idx);
    if (hasKnownTrayName(tray)) return tray;
    const alias = labels[idx]!;
    const aliasName = alias.name?.trim();
    const aliasOpacity = alias.opacity === "translucent" || alias.opacity === "clear" ? alias.opacity : undefined;
    if (!aliasName && (!aliasOpacity || tray.opacity)) return tray;
    return {
      ...tray,
      ...(aliasName ? { name: aliasName } : {}),
      ...(!tray.opacity && aliasOpacity ? { opacity: aliasOpacity } : {}),
    };
  });
}

export function proposeFilaments(input: SingleSpoolContext & {
  trays: ProposalTray[]; filaments: ProposalFilament[]; painted?: PaintedFilament[]; chosen?: ChosenSpool[]; sliced?: boolean; names?: ColourNames;
  /** Loaded spools the printer hasn't fully described: only ever listed in `unavailable`. */
  incomplete?: IncompleteSpool[];
  /** What the sliced file itself says, when the request names it. */
  slicedPlate?: SlicedPlate;
  /** Optional display-only library labels matched via feedClasses() for unsliced proposals. */
  libraryLabels?: LibraryLabel[];
}): FilamentProposal {
  // Studio's N10.json has support_ams_ext_mix_print: each H3C dock has its own feed, so AMS-3H and external spools can share a plate.
  const mixedFeeds = input.printerModel === "h3c";
  const compatible = mixedFeeds ? { mixedFeeds } as const : {};
  const plate = input.slicedPlate;
  const sliced = !!input.sliced || !!plate;
  if (!sliced && input.libraryLabels?.length) {
    input = { ...input, trays: applyLibraryDisplayAliases(input.trays, input.incomplete, input.libraryLabels) };
  }
  if (input.single !== undefined) return { ...proposeSingleSpool(input, COUNTERPART_CONTRACT), ...compatible };
  if (plate) input = applySlicedPlate(input, plate);
  /** An H3C plate: its docks have fixed tools and its filaments fixed hotend groups. */
  const rack = plate?.tools && plate;
  const partOf = (index: number) => plate!.parts.find(part => part.index === index)!;
  const names = input.names ?? NO_COLOUR_NAMES;
  const live = input.trays;
  const { trays: menu, unavailable } = splitSpools(live, tray => sliced || tray.sliceable, input.incomplete);
  // Both named parts and painted regions can depend on a spool whose identity or feed is incomplete.
  function unavailableMaterial({ material, index }: ProposalFilament, feed?: string): ProposalProblem | undefined {
    const compatible = (tray: { feed: string; material?: string }) => (!feed || tray.feed === feed) &&
      (!material || materialKey(tray.material) === materialKey(material));
    if (menu.some(compatible)) return;
    const blocked = live.find(tray => tray.nozzleIssue && compatible(tray));
    if (blocked) return { code: blocked.nozzleIssueCode ?? "nozzle-mismatch", index, message: blocked.nozzleIssue! };
    const partial = material && input.incomplete?.find(compatible);
    const row = partial && unavailable.find(t => t.slot === partial.slot);
    if (row) return { code: "spool-unidentified", index, message: `${row.label} · ${row.reason}` };
  }
  const problems: ProposalProblem[] = [];
  const result = (proposal: ProposalRow[], mapping?: Array<{ index: number; slot: number }>): FilamentProposal =>
    ({ contract: COUNTERPART_CONTRACT, ...compatible, trays: menu, ...(unavailable.length ? { unavailable } : {}), proposal, ...(mapping && !problems.length ? { mapping } : {}), problems });
  const describe = (tray: ProposalTray) => `${tray.label} ${tray.name}`;
  const colourWords = (colour: string) => names.colour(colour) ?? colour.toUpperCase();

  if (plate && input.filaments.length) {
    const asked = input.filaments.map(filament => filament.index), listed = new Set([...asked, ...(input.painted ?? []).map(slot => slot.index)]);
    const printed = plate.parts.map(part => part.index);
    const issue = plate.issue ? { code: "sliced-file", message: plate.issue }
      : new Set(asked).size === asked.length && asked.every(index => printed.includes(index)) && printed.every(index => listed.has(index)) ? undefined
      : { code: "sliced-filaments", message: `This sliced plate prints filament ${printed.join(", ")}, but spools were asked for filament ${[...listed].join(", ")}. Reopen the file, then choose its spools again.` };
    if (issue) {
      problems.push(issue);
      return result(input.filaments.map(filament => ({ index: filament.index, verdict: "none" })));
    }
  }

  // A sliced file's painted slots need their material on the same feed: they take part in choosing the feed,
  // so the proposal never picks a feed that can't print them when another one can.
  const required = sliced ? (input.painted ?? []).filter(slot => slot.material && slot.prints !== false
    && !input.filaments.some(filament => filament.index === slot.index)) : [];
  // Studio allocates one hotend group per new H3C filament, even if both
  // profiles and colours match. A pre-sliced file carries its own groups.
  const distinct = !sliced && input.printerModel === "h3c";
  const matches = (rack ? assignDocks(input.filaments, required, menu, rack)
    : matchColours([...input.filaments, ...required], menu, { requireMaterial: sliced, distinct, externalByIndex: plate?.externalByIndex, mixedFeeds })).slice(0, input.filaments.length);
  const proposal: ProposalRow[] = input.filaments.map((filament, i) => {
    const match = matches[i];
    if (!match) return { index: filament.index, verdict: "none" as const };
    const tray = menu.find(item => item.slot === match.slot)!;
    const row: ProposalRow = { index: filament.index, slot: match.slot,
      verdict: match.guessed ? "no-colour" : (match.distance ?? 0) <= SAME_COLOUR ? "same-colour" : "closest",
      ...(match.distance !== undefined ? { distance: match.distance } : {}), ...(match.materialMismatch ? { materialMismatch: true } : {}) };
    if (row.verdict === "no-colour") row.note = "The model doesn’t say this part’s colour — pick its spool.";
    else if (row.verdict === "closest") {
      // The colour may be loaded but not chosen: on another feed (one print feeds from one source), in another
      // material, unavailable, or on a spool another colour of this model already prints from. Say which, never "isn't loaded".
      const loaded = menu.find(item => item.slot !== tray.slot && colourDistance(item.colour, filament.colour!) <= SAME_COLOUR);
      const blocked = unavailable.find(item => item.colour && colourDistance(item.colour, filament.colour!) <= SAME_COLOUR);
      const wanted = materialKey(filament.material);
      // A colour near the requested one may be on a different product. Describe the spool itself.
      const alternate = loaded ?? blocked;
      const words = alternate ? alternate.name || alternate.material || alternate.colour : colourWords(filament.colour!);
      row.note = !loaded && blocked ? `${words} is loaded on ${blocked.label}, but that spool can’t be used now. Closest available: ${describe(tray)}.`
        : !loaded ? `${words} isn’t loaded. Closest loaded: ${describe(tray)}.`
        : rack ? `${words} is loaded on ${loaded.label}, but this sliced plate can’t print this part from there. Closest that fits: ${describe(tray)}.`
        : mixedFeeds && !suitsExternal(filament, loaded) ? `${words} is loaded on ${loaded.label}${loaded.nozzle?.flow === "tpu285" ? ` in 2.85 mm ${loaded.material}` : ` as an external ${loaded.material} spool`}. Closest here: ${describe(tray)}.`
        : !mixedFeeds && loaded.feed !== tray.feed ? `${words} is loaded on ${loaded.label}, but one print feeds from one source. Closest here: ${describe(tray)}.`
        : wanted && (sliced ? materialKey(loaded.material) !== wanted : !matchesColourSlot(filament.material, loaded)) ? `${loaded.label} holds ${words}. This part needs ${filament.material}. The closest match is ${describe(tray)}.`
        : `${words} is on ${loaded.label}, which another colour of this model already prints from. Closest other spool: ${describe(tray)}.`;
    }
    if (match.materialMismatch) row.note = `${row.note ? row.note + " " : ""}Prints in ${tray.material}, not ${filament.material}.`;
    return row;
  });

  if (!input.filaments.length) return result(proposal);
  // Too few docks for this plate: name a loaded one that is blocked before asking for more spools.
  const tooFewSpools = (): ProposalProblem => {
    const issue = (live.find(tray => tray.nozzleIssue && tray.profile) ?? live.find(tray => tray.nozzleIssue))?.nozzleIssue;
    return issue ? { code: "nozzle-mismatch", message: issue }
      : { code: "insufficient-spools", message: "Each colour on this H3C plate needs its own spool with a matching profile. Load more spools or group projects that share a colour in Print Together." };
  };
  /**
   * No spool is suggested for a part of an unsliced H3C plate. An external spool may still be free: it's never suggested to
   * a part that doesn't ask for its material, but a person can choose it, so that isn't a shortage.
   */
  const noneSuggested = (filament: ProposalFilament, used: Set<number>): ProposalProblem => {
    const left = menu.filter(tray => tray.feed === "external" && !used.has(tray.slot));
    if (!left.length) return tooFewSpools();
    used.add(left[0]!.slot);
    const only285 = left.every(tray => tray.nozzle?.flow === "tpu285");
    return { code: "choices-incomplete", index: filament.index,
      message: `Only ${only285 ? "2.85 mm " : "external "}${left[0]!.material} on ${left.map(tray => tray.label).join(", ")} is left for “${partName(filament)}”, and the model doesn’t ask for it there. Choose the spools yourself to print this plate.` };
  };
  /** A painted part has no row to show a manualFeedNote on, so a person has to choose such a spool for it. */
  const paintedByHand = (painted: PaintedFilament, tray: ProposalTray): ProposalProblem => ({ code: "manual-feed", index: painted.index,
    message: `A painted part of this model needs ${describe(tray)}. ${tray.manualFeedNote} Load it first, or choose it for filament ${painted.index} to print anyway.` });
  /** No dock is left for a part of a sliced H3C plate, though its material is loaded. */
  const noDock = (filament: ProposalFilament): ProposalProblem | undefined => {
    const part = partOf(filament.index), held = live.filter(tray => materialKey(tray.material) === materialKey(part.material));
    if (!held.length) return undefined;
    // An unverified dock may be the one that fits.
    const unverified = held.find(tray => tray.nozzleIssue && (!rack!.tools!.has(tray.slot) || unloadedDock(tray.label, rack!.tools!.get(tray.slot), part.nozzle)))?.nozzleIssue;
    const busy = menu.some(tray => serves(rack!, part, tray)), nozzle = nozzleWords(part.nozzle!.diameter, part.nozzle!.flow, part.nozzle!.type);
    return { code: busy && !unverified ? "insufficient-spools" : "nozzle-mismatch", index: filament.index,
      message: `“${partName(filament)}” was sliced for ${part.material} on a ${nozzle} nozzle, and ${busy ? "every dock that fits prints another part" : "no verified dock has both"}. `
        + (unverified ?? `Load ${part.material} on ${busy ? "another" : "a"} ${nozzle} dock, then try again.`) };
  };
  if (distinct && menu.length && menu.length < input.filaments.length && !input.chosen) {
    problems.push(tooFewSpools());
    return result(proposal);
  }
  // The spools that will print, in filament order: the person's choices, validated, or the proposal.
  let chosen: ProposalTray[];
  if (input.chosen) {
    if (input.chosen.length !== input.filaments.length || input.filaments.some((filament, i) => input.chosen![i]!.index !== filament.index)) {
      problems.push({ code: "choices-incomplete", message: "Choose a spool for every colour in this model, then try again." });
      return result(proposal);
    }
    chosen = [];
    for (const [i, choice] of input.chosen.entries()) {
      const tray = live.find(item => item.slot === choice.slot);
      const filament = input.filaments[i]!;
      if (!tray || (choice.colour !== undefined && (normalizeFilamentColour(choice.colour) ?? choice.colour.toUpperCase()) !== (normalizeFilamentColour(tray.colour) ?? tray.colour.toUpperCase()))
          || (choice.material !== undefined && materialOf(choice.material) !== materialOf(tray.material)) || (choice.filamentId !== undefined && choice.filamentId !== tray.filamentId)) {
        problems.push({ code: "spool-changed", index: filament.index, message: "A chosen filament changed. Choose the current spools and try again." });
        continue;
      }
      if (sliced && filament.material && materialKey(tray.material) !== materialKey(filament.material))
        problems.push({ code: "sliced-material", index: filament.index, message: `“${partName(filament)}” was sliced for ${filament.material}, so it can only print from a ${filament.material} spool. Choose one, or share the designer’s editable 3MF to change material.` });
      if (tray.nozzleIssue)
        problems.push({ code: tray.nozzleIssueCode ?? "nozzle-mismatch", index: filament.index, message: tray.nozzleIssue });
      else if (plate?.externalByIndex && tray.feed === "external" && plate.externalByIndex.get(filament.index) !== tray.slot)
        problems.push({ code: "nozzle-mismatch", index: filament.index, message: `${tray.label} does not feed the nozzle selected for “${partName(filament)}”. Choose the matching external spool or use the AMS.` });
      else if (rack && !dockFits(rack.tools!.get(tray.slot), partOf(filament.index).nozzle)) {
        const tool = rack.tools!.get(tray.slot)!, nozzle = partOf(filament.index).nozzle!, { diameter, flow, type } = nozzle;
        problems.push({ code: "nozzle-mismatch", index: filament.index, message: unloadedDock(tray.label, tool, nozzle)
          ?? `${tray.label} has a ${nozzleWords(tool.diameterMm, tool.flow, type && tool.type)} nozzle, but “${partName(filament)}” was sliced for ${nozzleWords(diameter, flow, type)}. Choose a dock that fits.` });
      } else if (rack && wrongDiameter(rack, partOf(filament.index), tray))
        problems.push({ code: "nozzle-mismatch", index: filament.index, message: wrongDiameter(rack, partOf(filament.index), tray)! });
      else if (!sliced && !tray.sliceable)
        problems.push({ code: "no-profile", index: filament.index, message: `The ${tray.material} spool you chose has no slicing profile on this computer. Choose another spool.` });
      chosen.push(tray);
    }
    if (problems.length) return result(proposal);
    const dockOf = (slot: number) => input.printerModel === "h3c" && isH3cFeed(slot) ? h3cDock(slot) : slot;
    if (rack) for (const [i, filament] of input.filaments.entries()) {
      const conflict = input.filaments.slice(0, i).find((other, j) =>
        partOf(other.index).group === partOf(filament.index).group
          ? chosen[j]!.slot !== chosen[i]!.slot
          : chosen[j]!.slot === chosen[i]!.slot || dockOf(chosen[j]!.slot) === dockOf(chosen[i]!.slot));
      if (!conflict) continue;
      const both = `“${partName(conflict)}” and “${partName(filament)}”`;
      problems.push(partOf(conflict.index).group === partOf(filament.index).group
        ? { code: "shared-nozzle", index: filament.index, message: `${both} share one nozzle in this sliced plate, so they print from the same dock. Choose one spool for both.` }
        : { code: "reused-spool", index: filament.index, message: `${both} print from separate nozzles in this sliced plate, so each needs its own dock. Choose a different spool for one of them.` });
      return result(proposal);
    }
    if (distinct && new Set(chosen.map(t => dockOf(t.slot))).size !== chosen.length) {
      problems.push({ code: "reused-spool", message: "Choose a different spool for each H3C colour. To share a spool, give those projects the same colour number in Print Together." });
      return result(proposal);
    }
    if (!mixedFeeds && new Set(chosen.map(tray => tray.feed)).size > 1) {
      problems.push({ code: "mixed-feeds", message: "One print feeds from one source: put every colour on AMS spools, or every colour on the external spool." });
      return result(proposal);
    }
  } else {
    const missing = matches.findIndex(match => !match);
    if (sliced && missing >= 0) {
      const issue = (rack && noDock(input.filaments[missing]!)) ?? unavailableMaterial(input.filaments[missing]!);
      if (issue) {
        problems.push(issue);
        return result(proposal);
      }
    }
    // A pre-sliced file needs no local profile: with every tool blocked, what is missing is its material (below).
    if (!menu.length && !(sliced && live.length)) {
      const issue = blockingTool(live);
      problems.push(issue ? { code: "nozzle-mismatch", message: issue }
        : live.length ? { code: "no-profile", message: missingProfilesMessage(input.printerModel) }
        : input.incomplete?.length ? { code: "spool-unidentified", message: "A spool is loaded, but the printer hasn’t reported all its details. Let it finish reading the spool or set the filament in Bambu Studio, then try again." }
        : { code: "nothing-loaded", message: "No filament is loaded. Load a spool in the AMS, then try again." });
      return result(proposal);
    }
    if (missing >= 0 && distinct) {
      // Painted parts need spools of their own, so with too few for all of them no choice can help.
      const extra = (input.painted ?? []).filter(painted => painted.prints !== false && !input.filaments.some(filament => filament.index === painted.index)).length;
      problems.push(menu.length < input.filaments.length + extra ? tooFewSpools() : noneSuggested(input.filaments[missing]!, new Set(matches.flatMap(match => match?.slot ?? []))));
      return result(proposal);
    }
    if (missing >= 0) {
      const filament = input.filaments[missing]!;
      const elsewhere = sliced && filament.material && live.some(tray => materialKey(tray.material) === materialKey(filament.material));
      problems.push({ code: elsewhere ? "material-on-another-feed" : "material-not-loaded", index: filament.index, message: elsewhere
        ? `“${partName(filament)}” needs ${filament.material}, but one print feeds from one source and no single source holds every colour’s material. Load the spools on one source, then try again.`
        : sliced && filament.material && input.incomplete?.some(spool => !spool.material && incompleteCanHost(spool, filament.material))
          ? `The printer doesn’t report a ${filament.material} spool for “${partName(filament)}”, and this file was sliced for ${filament.material}. Load one, or set the filament of a loaded spool that has no material, then try again.`
        : sliced && filament.material
          ? `No ${filament.material} spool is loaded for “${partName(filament)}”, and this file was sliced for ${filament.material}. Load one, then try again.`
          : "No filament is loaded. Load a spool in the AMS, then try again." });
      return result(proposal);
    }
    chosen = matches.map(match => menu.find(tray => tray.slot === match!.slot)!);
  }

  const mapping = new Map(input.filaments.map((filament, i) => [filament.index, chosen[i]!.slot]));
  const feed = mixedFeeds ? undefined : chosen[0]!.feed;
  const chosenSlots = new Set(chosen.map(tray => tray.slot));
  const primary = live[0]?.feed;
  // A painted slot follows the chosen feed: on the external spool(s) exactly those chosen; on the AMS any AMS spool.
  // On an unsliced H3C plate every logical filament needs its own dock tray.
  const fillerPool = mixedFeeds ? menu : menu.filter(tray => feed === primary || plate?.externalByIndex ? tray.feed === feed : chosenSlots.has(tray.slot));
  const docks = rack ? assignDocks(input.filaments, required, menu, rack, new Map(mapping)) : [];
  const taken = new Set(docks.flatMap(match => match?.slot ?? []));
  docks.slice(input.filaments.length).forEach((match, i) => {
    const slot = required[i]!;
    const manual = match ? undefined : menu.find(tray => tray.manualFeedNote && !taken.has(tray.slot) && serves(rack!, partOf(slot.index), tray));
    if (match) mapping.set(slot.index, match.slot);
    else if (manual) {
      problems.push(paintedByHand(slot, manual));
      taken.add(manual.slot);
    } else problems.push(noDock(slot) ?? unavailableMaterial(slot, feed) ?? { code: "painted-material", index: slot.index, message: `A painted part of this file was sliced for ${slot.material}, and no ${slot.material} spool is loaded. Load one, then try again.` });
  });
  const usedSlots = new Set(mapping.values());
  const paintedSlots = [
    ...(input.painted ?? []).filter(painted => painted.prints !== false),
    ...(input.painted ?? []).filter(painted => painted.prints === false),
  ];
  for (const painted of paintedSlots) {
    if (mapping.has(painted.index) || (rack && painted.prints)) continue;
    const distinctPainted = distinct && painted.prints !== false;
    const pool = distinctPainted ? fillerPool.filter(tray => !usedSlots.has(tray.slot)) : fillerPool;
    const matchIn = (trays: ProposalTray[]) => matchColours([painted], trays, { requireMaterial: sliced, externalByIndex: plate?.externalByIndex, mixedFeeds })[0];
    // A spool that a person must load needs their choice, unless one the printer can load itself has the same material.
    const byItself = (tray: ProposalTray) => !tray.manualFeedNote || chosenSlots.has(tray.slot);
    const best = matchIn(pool), manual = pool.find(tray => tray.slot === best?.slot && !byItself(tray));
    const match = manual ? matchIn(pool.filter(byItself)) : best;
    if (manual && painted.prints !== false && (!match || match.materialMismatch)) {
      problems.push(paintedByHand(painted, manual));
      usedSlots.add(manual.slot);
    } else if (match) {
      mapping.set(painted.index, match.slot);
      if (distinctPainted) usedSlots.add(match.slot);
    } else if (distinctPainted) {
      problems.push({ ...noneSuggested(painted, usedSlots), index: painted.index });
    } else if (sliced && painted.material && painted.prints !== false)
      problems.push(unavailableMaterial(painted, feed) ?? { code: "painted-material", index: painted.index, message: `A painted part of this file was sliced for ${painted.material}, and no ${painted.material} spool on the chosen feed source can print it. Load one, then try again.` });
    else mapping.set(painted.index, chosen[0]!.slot);
  }
  const answer = result(proposal, [...mapping.entries()].sort((a, b) => a[0] - b[0]).map(([index, slot]) => ({ index, slot })));
  const sizes = answer.mapping?.map(row => menu.find(t => t.slot === row.slot)?.nozzle?.diameter);
  if (sizes?.length && sizes.every((size): size is number => typeof size === "number" && size > 0)) {
    // A mixed-tool job has no single sliceDiameter. Its layer settings use
    // the limiting nozzle, exactly as slice_stl does for filament_nozzles.
    if (sizes.every(size => size === sizes[0])) answer.sliceDiameter = sizes[0];
    else answer.processDiameter = Math.min(...sizes);
  }
  return answer;
}

const colour = { type: "string", pattern: "^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$" };
export const PROPOSE_FILAMENTS_INPUT_PROPERTIES = {
  per_filament_nozzles: { type: "boolean", description: "For a new slice, accept nozzle choices with the profile of each dock. Pass them in project order to slice_stl as filament_nozzles. For a single spool set nozzle_diameter from its nozzle. For a plate use sliceDiameter when supplied." },
  single: SINGLE_INPUT,
  filaments: {
    type: "array", maxItems: 64,
    description: "The model's filaments a person sees, in project order: 1-based index, part name, the colour it belongs in and its material when known.",
    items: { type: "object", properties: { index: { type: "integer", minimum: 1, maximum: 64 }, name: { type: "string", maxLength: 256 }, colour, material: { type: "string", maxLength: 64 } }, required: ["index"], additionalProperties: false },
  },
  painted: {
    type: "array", maxItems: 64,
    description: "Filament slots no part names (painted regions). Each follows the chosen spools' feed; prints false when the selected plate never uses it. One that needs a spool only a person can load is a manual-feed problem: list it in filaments instead to choose that spool.",
    items: { type: "object", properties: { index: { type: "integer", minimum: 1, maximum: 64 }, colour, material: { type: "string", maxLength: 64 }, prints: { type: "boolean" } }, required: ["index"], additionalProperties: false },
  },
  chosen: {
    type: "array", maxItems: 64,
    description: "The person's spool for each filament, in the same order: checked against what is loaded now. Omit for the proposal alone.",
    items: { type: "object", properties: { index: { type: "integer", minimum: 1, maximum: 64 }, slot: { type: "integer", minimum: 0, maximum: 4095 }, colour, material: { type: "string", maxLength: 128 }, filamentId: { type: "string", maxLength: 128 } }, required: ["index", "slot"], additionalProperties: false },
  },
  sliced_project: SLICED_PROJECT_INPUT,
  sliced: { type: "boolean", description: "The file is already sliced: its materials are fixed, so only spools of the same material qualify." },
  library_labels: {
    type: "array", maxItems: MAX_LIBRARY_LABELS,
    description: "Optional Filament Library labels for unsliced projects. Only unique live matches supply display names. They grant no calibration or dispatch identity.",
    items: {
      type: "object",
      properties: {
        ...Object.fromEntries(Object.entries(labelLengths).map(([field, maxLength])=>[field, {type:"string", maxLength}])),
        strandMm: {type:"number", minimum:1.5, maximum:3},
      },
      additionalProperties: false,
    },
  },
} as const;

export const PROPOSE_FILAMENTS_OUTPUT_SCHEMA = {
  type: "object" as const,
  properties: {
    contract: { type: "string", const: COUNTERPART_CONTRACT },
    single: SINGLE_OUTPUT,
    sliceDiameter: { type: "number" },
    processDiameter: { type: "number", description: "Diameter for matching the design settings. Keep the mapped nozzles unchanged." },
    mixedFeeds: { type: "boolean", const: true, description: "One print can use trays with different feeds together. When absent, every chosen tray must have the same feed." },
    trays: { type: "array", items: { type: "object", properties: {
      nozzle: FILAMENT_NOZZLE_SCHEMA,
      slot: { type: "integer" }, label: { type: "string" }, name: { type: "string" }, colour: { type: "string" },
      opacity: { type: "string", enum: ["opaque", "translucent", "clear"] },
      material: { type: "string" },
      profileSource: { type: "string", enum: ["rfid"] }, nameSource: { type: "string", enum: ["manual", "rfid"] },
      filamentId: { type: "string" }, feed: { type: "string" }, sliceable: { type: "boolean" }, profile: { type: "string" },
      manualFeedNote: { type: "string", minLength: 1, description: "Only a person can load this spool, and its hotend is empty. Show this whenever the tray is suggested or chosen, before printing." },
    }, required: ["slot", "label", "name", "colour", "material", "filamentId", "feed", "sliceable"] } },
    unavailable: UNAVAILABLE_SPOOLS_OUTPUT,
    proposal: { type: "array", items: { type: "object", properties: {
      index: { type: "integer" }, slot: { type: "integer" }, verdict: { type: "string", enum: ["same-colour", "closest", "no-colour", "none"] },
      distance: { type: "number" }, materialMismatch: { type: "boolean" }, note: { type: "string" },
    }, required: ["index", "verdict"] } },
    mapping: { type: "array", items: { type: "object", properties: { index: { type: "integer" }, slot: { type: "integer" } }, required: ["index", "slot"] } },
    problems: { type: "array", description: "Why nothing is mapped. choices-incomplete and manual-feed don't rule out printing: the person's own spools, sent in chosen, can settle them.", items: { type: "object", properties: { code: { type: "string" }, message: { type: "string" }, index: { type: "integer" } }, required: ["code", "message"] } },
  },
  required: ["contract", "trays", "proposal", "problems"],
};
