import { spoolTag } from "../counterpart/tray-presence.js";
/**
 * Bambu AMS and external-spool inventory, ported from bambu-printer-mcp's
 * get_printer_filaments (normalizePrinterFilamentInventory). `trays` and the
 * fields beside it are bambu-printer-mcp's result, field for field, so a
 * client reads either server alike; `slots` is the counterpart/1 contract,
 * which also lists the external spool(s) the printer reports (vt_tray, and
 * vir_slot on recent firmware).
 *
 * Profiles resolve by the tray's tray_info_idx (Bambu filament_id) against
 * the slicer's BBL/filament profiles, preferring the model-and-nozzle preset.
 */
import fs from "node:fs";
import { h3cTrayLabel, isH3cExternal } from "../ams-rack.js";
import { activeFeed, usesAms3h } from "../counterpart/active-filament.js";
import { amsTrayRows, reportedAt, trayIdNumber, trayPresent } from "../counterpart/tray-presence.js";
import { normalizeFilamentColour } from "../slicer/filament-presets.js";
import { isDualNozzleModel, normalizeModel } from "../safety/limits.js";
import path from "node:path";
import { assertH3cFilamentPath, detectProfilesRoot, flattenByName } from "../slicer/profile-flatten.js";
import type { StudioFlow } from "../h3c-nozzles.js";
import type { FilamentSlot } from "../counterpart/contract.js";
import { bambuTrayLabel, loadColourNames, type ColourNames } from "../counterpart/filaments.js";
import { inventorySpool, spoolIdentity, taggedProfile } from "../counterpart/spool-identity.js";

export const FILAMENT_MODEL_CODES: Record<string, string> = {
  p1s: "P1S",
  p1p: "P1P",
  p2s: "P2S",
  x1c: "X1C",
  x1e: "X1E",
  a1: "A1",
  a1mini: "A1M",
  h2d: "H2D",
  h2dpro: "H2DP",
  h2s: "H2S",
  h2c: "H2C",
  h3c: "H3C",
  x2d: "X2D",
};

const BAMBU_FILAMENT_PRINTER_NAMES: Record<string, string> = {
  p1s: "Bambu Lab P1S",
  p1p: "Bambu Lab P1P",
  p2s: "Bambu Lab P2S",
  x1c: "Bambu Lab X1 Carbon",
  x1e: "Bambu Lab X1E",
  a1: "Bambu Lab A1",
  a1mini: "Bambu Lab A1 mini",
  h2d: "Bambu Lab H2D",
  h2dpro: "Bambu Lab H2D Pro",
  h2s: "Bambu Lab H2S",
  h2c: "Bambu Lab H2C",
  h3c: "Bambu Lab H3C",
  x2d: "Bambu Lab X2D",
};

type FilamentProfileEntry = {
  name: string;
  filePath: string;
  inherits: string | null;
  directFilamentId: string | null;
  instantiable: boolean;
  directCompatiblePrinters: string[];
  compatiblePrinters: string[];
  data: Record<string, unknown>;
};

type FilamentProfileIndex = {
  byName: Map<string, FilamentProfileEntry>;
  baseNameByFilamentId: Map<string, string>;
  entriesByFilamentId: Map<string, FilamentProfileEntry[]>;
};

type ProfileResolution = "exact-model-nozzle" | "model" | "generic" | "unresolved";

export type PrinterFilamentTray = {
  ams_id: number | null;
  tray_id: number | null;
  slot: number | null;
  state: number;
  loaded: boolean;
  tray_info_idx: string | null;
  tray_type: string | null;
  tray_sub_brands: string | null;
  tray_color: string | null;
  remain_percent: number | null;
  nozzle_temp_min: number | null;
  nozzle_temp_max: number | null;
  resolved_base_profile_name: string | null;
  resolved_profile_path: string | null;
  profile_resolution: ProfileResolution;
  match_confidence: "high" | "medium" | "low" | "none";
  display_name: string;
  /** Where the tray sits, as Bambu Studio labels it ("A2", "AMS HT A", "External"). */
  label: string | null;
  /** The spool as a person names it: Bambu's colour name and product ("Sunflower Yellow PLA Basic"). */
  spool_name: string | null;
  nameSource?: "rfid" | "manual";
  profileSource?: "rfid";
  spoolTag?: string;
  profile_candidates: string[];
};

export type PrinterFilamentInventory = {
  current_slot: number | null;
  current_source: "ams" | "external" | null;
  summary: {
    loaded_slots: number;
    resolved_profile_slots: number;
    unresolved_loaded_slots: number;
    empty_slots: number;
    current_slot: number | null;
    current_source: "ams" | "external" | null;
    recommended_slot: number | null;
    recommended_reason: string | null;
  };
  trays: PrinterFilamentTray[];
  recommended: {
    slot: number | null;
    tray_info_idx: string | null;
    tray_type: string | null;
    resolved_profile_path: string | null;
    load_filaments: string | null;
    reason: string;
  } | null;
  load_filaments_all: string | null;
};

export interface FilamentProfileSource {
  slicerPath?: string;
  slicerType?: string;
}

/** One read of the selected slicer's BBL filament profiles and colour table, for one inventory. */
export interface BambuFilamentProfiles {
  index: FilamentProfileIndex;
  names: ColourNames;
}
type ProfileStamps = Map<string, string | undefined>;
const profileCache = new Map<string, { directory: string; stamps: ProfileStamps; profiles: BambuFilamentProfiles }>();

function profileStamp(file: string): string | undefined {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch { return undefined; }
}

function filamentProfileDirectory(source: FilamentProfileSource): string | undefined {
  try {
    const slicerType = source.slicerType === "bambustudio" ? "bambustudio" : "orcaslicer";
    return path.join(detectProfilesRoot(source.slicerPath, slicerType), "BBL", "filament");
  } catch {
    // Profile suggestions are optional; invalid slicer configuration must not hide AMS inventory.
    return undefined;
  }
}

/**
 * The selected slicer's filament profiles and colour names. Checked once per inventory, never per tray: a changed
 * directory covers added, removed or replaced presets (a Studio bundle replacement), and a changed file covers an
 * in-place edit to a profile or the colour table. A slicer installed at a previously missing path is found on the next
 * read, because only a tree that held profiles is cached.
 */
export function bambuFilamentProfiles(source: FilamentProfileSource): BambuFilamentProfiles {
  const key = `${process.env.BAMBU_PROFILES_ROOT ?? ""}\n${source.slicerType ?? ""}\n${source.slicerPath ?? ""}`;
  const directory = filamentProfileDirectory(source);
  const cached = profileCache.get(key);
  if (cached && cached.directory === directory &&
      [...cached.stamps].every(([file, stamp]) => stamp !== undefined && profileStamp(file) === stamp)) return cached.profiles;
  const stamps: ProfileStamps = new Map();
  const files = directory ? listFilamentProfileJsonFiles(directory, stamps) : [];
  for (const file of files) stamps.set(file, profileStamp(file));
  const profiles = { index: buildFilamentProfileIndex(files), names: loadColourNames(directory) };
  if (directory && files.length) profileCache.set(key, { directory, stamps, profiles });
  else profileCache.delete(key);
  return profiles;
}

/** Bambu Studio's own colour names for its filaments, from the selected slicer's BBL profiles. */
export function bambuColourNames(source: FilamentProfileSource): ColourNames {
  return loadColourNames(filamentProfileDirectory(source));
}

function resolvedProfiles(source: FilamentProfileSource | BambuFilamentProfiles): BambuFilamentProfiles {
  return "index" in source && "names" in source ? source : bambuFilamentProfiles(source);
}

function listFilamentProfileJsonFiles(dir: string, stamps: ProfileStamps, visited = new Set<string>()): string[] {
  stamps.set(dir, profileStamp(dir));
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return [];
  }
  if (visited.has(realDir)) return [];
  visited.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilamentProfileJsonFiles(fullPath, stamps, visited));
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".json")) files.push(fullPath);
    } else if (entry.isSymbolicLink()) {
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          files.push(...listFilamentProfileJsonFiles(fullPath, stamps, visited));
        } else if (stat.isFile() && entry.name.endsWith(".json")) {
          files.push(fullPath);
        }
      } catch {
        // Ignore broken symlinks.
      }
    }
  }
  return files;
}

function isProfileInstantiable(parsed: any, name: string): boolean {
  const raw = parsed?.instantiation;
  if (raw === false) return false;
  if (typeof raw === "string" && raw.trim().toLowerCase() === "false") return false;
  if (/@base$/i.test(name)) return false;
  return true;
}

function parseCompatiblePrinters(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function normalizeFilamentNozzleDiameter(nozzleDiameter?: string): string | undefined {
  if (typeof nozzleDiameter !== "string") return undefined;
  const trimmed = nozzleDiameter.trim();
  if (!trimmed) return undefined;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(?:\s*(?:mm|nozzle))?$/i);
  if (!match) return trimmed;
  const numeric = Number(match[1]);
  return Number.isFinite(numeric) ? String(numeric) : trimmed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compatibleProfileTier(
  name: string,
  bareName: string,
  modelCode?: string,
  nozzle?: string
): number {
  const hasModel = Boolean(modelCode && new RegExp(`@BBL\\s+${escapeRegExp(modelCode)}(?:\\s|$)`, "i").test(name));
  const hasNozzle = Boolean(nozzle && new RegExp(`(?:^|\\s|@)${escapeRegExp(nozzle)}\\s+nozzle(?:\\s|$)`, "i").test(name));
  if (modelCode && nozzle && name === `${bareName} @BBL ${modelCode} ${nozzle} nozzle`) return 0;
  if (hasModel && hasNozzle) return 1;
  if (modelCode && name === `${bareName} @BBL ${modelCode}`) return 2;
  if (hasModel) return 3;
  if (hasNozzle) return 4;
  if (name === bareName) return 5;
  return 6;
}

function compareCompatibleProfiles(
  a: FilamentProfileEntry,
  b: FilamentProfileEntry,
  bareName: string,
  modelCode?: string,
  nozzle?: string
): number {
  const tierDiff = compatibleProfileTier(a.name, bareName, modelCode, nozzle) - compatibleProfileTier(b.name, bareName, modelCode, nozzle);
  if (tierDiff !== 0) return tierDiff;
  const lenDiff = a.name.length - b.name.length;
  if (lenDiff !== 0) return lenDiff;
  return a.name.localeCompare(b.name);
}

function buildFilamentProfileIndex(profileFiles: string[]): FilamentProfileIndex {
  const byName = new Map<string, FilamentProfileEntry>();
  const baseNameByFilamentId = new Map<string, string>();
  const entriesByFilamentId = new Map<string, FilamentProfileEntry[]>();

  for (const filePath of profileFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const name = typeof parsed?.name === "string" ? parsed.name.trim() : "";
      const directFilamentId = typeof parsed?.filament_id === "string" ? parsed.filament_id.trim() : "";
      const inherits = typeof parsed?.inherits === "string" ? parsed.inherits.trim() : "";
      if (!name) continue;
      const entry: FilamentProfileEntry = {
        name,
        filePath,
        inherits: inherits || null,
        directFilamentId: directFilamentId || null,
        instantiable: isProfileInstantiable(parsed, name),
        directCompatiblePrinters: parseCompatiblePrinters(parsed?.compatible_printers),
        compatiblePrinters: [],
        data: parsed,
      };
      byName.set(name, entry);
      if (directFilamentId) {
        const existing = baseNameByFilamentId.get(directFilamentId);
        if (!existing || (/@base$/i.test(name) && !/@base$/i.test(existing))) {
          baseNameByFilamentId.set(directFilamentId, name);
        }
      }
    } catch {
      // Ignore malformed or non-profile JSON files.
    }
  }

  const resolveEffectiveFilamentId = (entry: FilamentProfileEntry): string | null => {
    const seen = new Set<string>();
    let current: FilamentProfileEntry | undefined = entry;
    while (current && !seen.has(current.name)) {
      seen.add(current.name);
      if (current.directFilamentId) return current.directFilamentId;
      current = current.inherits ? byName.get(current.inherits) : undefined;
    }
    return null;
  };

  const resolveEffectiveCompatiblePrinters = (entry: FilamentProfileEntry): string[] => {
    const seen = new Set<string>();
    let current: FilamentProfileEntry | undefined = entry;
    while (current && !seen.has(current.name)) {
      seen.add(current.name);
      if (current.directCompatiblePrinters.length > 0) return current.directCompatiblePrinters;
      current = current.inherits ? byName.get(current.inherits) : undefined;
    }
    return [];
  };

  for (const entry of byName.values()) {
    entry.compatiblePrinters = resolveEffectiveCompatiblePrinters(entry);
    const filamentId = resolveEffectiveFilamentId(entry);
    if (!filamentId) continue;
    const list = entriesByFilamentId.get(filamentId);
    if (list) list.push(entry);
    else entriesByFilamentId.set(filamentId, [entry]);
  }

  return { byName, baseNameByFilamentId, entriesByFilamentId };
}

export function clearBambuFilamentProfileCache(): void {
  profileCache.clear();
}

export function resolveFilamentProfileCandidates(
  trayInfoIdx: string,
  index: FilamentProfileIndex,
  bambuModel?: string,
  nozzleDiameter?: string,
  h3c?: { flow: StudioFlow; perFilament: boolean }
): { baseName: string | null; paths: string[]; resolution: ProfileResolution } {
  const normalizedId = trayInfoIdx.trim();
  const baseName = index.baseNameByFilamentId.get(normalizedId) || null;
  if (!baseName) return { baseName: null, paths: [], resolution: "unresolved" };

  const bareName = baseName.replace(/\s*@base$/i, "");
  const normalizedModel = bambuModel?.trim().toLowerCase();
  // Direct inventory and slice_stl use one uniform path unless a proposal specifies a hotend per filament.
  if (!h3c && normalizedModel === "h3c") h3c = { flow: "Standard", perFilament: false };
  const normalizedNozzle = normalizeFilamentNozzleDiameter(nozzleDiameter);
  const modelCode = normalizedModel ? FILAMENT_MODEL_CODES[normalizedModel] : undefined;
  const printerName = normalizedModel ? BAMBU_FILAMENT_PRINTER_NAMES[normalizedModel] : undefined;
  const targetPreset = printerName && normalizedNozzle ? `${printerName} ${normalizedNozzle} nozzle` : undefined;
  const modelPresetPattern = printerName
    ? new RegExp(`^${escapeRegExp(printerName)}\\s+\\d+(?:\\.\\d+)?\\s+nozzle$`)
    : undefined;

  const resolvedPaths: string[] = [];
  let resolution: ProfileResolution = "unresolved";
  const printable = (entry: FilamentProfileEntry) => {
    if (!h3c) return true;
    try {
      const flat = flattenByName(entry.name, index.byName as unknown as Map<string, { filePath: string; data: Record<string, unknown> }>);
      assertH3cFilamentPath([flat], [h3c.flow]);
      return !h3c.perFilament || (Boolean(targetPreset) && Array.isArray(flat.compatible_printers) && flat.compatible_printers.includes(targetPreset) &&
        Array.isArray(flat.filament_extruder_variant) && flat.filament_extruder_variant.includes("Direct Drive " + h3c.flow));
    } catch { return false; }
  };

  // Prefer instantiable profiles with the same effective filament_id whose
  // compatible_printers explicitly includes the requested Bambu printer (+ nozzle).
  if (printerName) {
    const matchingEntries = (index.entriesByFilamentId.get(normalizedId) ?? []).filter((entry) => {
      if (!entry.instantiable) return false;
      if (targetPreset) return entry.compatiblePrinters.includes(targetPreset) && printable(entry);
      return Boolean(modelPresetPattern && entry.compatiblePrinters.some((cp) => modelPresetPattern.test(cp)) && printable(entry));
    });

    if (matchingEntries.length > 0) {
      matchingEntries.sort((a, b) => compareCompatibleProfiles(a, b, bareName, modelCode, normalizedNozzle));
      for (const entry of matchingEntries) {
        if (!resolvedPaths.includes(entry.filePath)) resolvedPaths.push(entry.filePath);
      }
      resolution = targetPreset ? "exact-model-nozzle" : "model";
      return { baseName, paths: resolvedPaths, resolution };
    }
  }

  // A filename alone cannot establish flow compatibility.
  if (h3c?.perFilament) return { baseName, paths: [], resolution: "unresolved" };

  const candidateNames: string[] = [];
  if (modelCode && normalizedNozzle) candidateNames.push(`${bareName} @BBL ${modelCode} ${normalizedNozzle} nozzle`);
  if (modelCode) candidateNames.push(`${bareName} @BBL ${modelCode}`);
  candidateNames.push(bareName, baseName);

  // A filename may fill missing compatibility metadata. It cannot override an
  // explicit model/nozzle list, an unrelated filament ID or an abstract base.
  const byId = index.entriesByFilamentId.get(normalizedId) ?? [];
  for (const [candidateIndex, candidateName] of candidateNames.entries()) {
    const candidateEntry = index.byName.get(candidateName);
    if (!candidateEntry || resolvedPaths.includes(candidateEntry.filePath)) continue;
    if (!candidateEntry.instantiable || !byId.includes(candidateEntry)) continue;
    if (normalizedModel && candidateEntry.compatiblePrinters.length) continue;
    resolvedPaths.push(candidateEntry.filePath);
    if (resolution === "unresolved") {
      if (candidateIndex === 0 && modelCode && normalizedNozzle) {
        resolution = "exact-model-nozzle";
      } else if (
        (candidateIndex === 0 && modelCode && !normalizedNozzle) ||
        (candidateIndex === 1 && modelCode && normalizedNozzle)
      ) {
        resolution = "model";
      } else {
        resolution = "generic";
      }
    }
  }
  return { baseName, paths: resolvedPaths, resolution };
}

function parseIntegerOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Lowercase 6-character RGB, dropping a leading "#" and any alpha. Bambu mixes
 * #RRGGBB (3MF project settings) and RRGGBBAA (AMS reports); RGB is the key.
 */
export function normalizeRgbColor(color: string | null | undefined): string | null {
  if (!color) return null;
  const hex = color.replace(/^#/, "").toLowerCase();
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/.test(hex)) return null;
  return hex.slice(0, 6);
}

function trayEntry(
  tray: any,
  ids: { amsId: number; trayId: number; slot: number; state: number; present?: boolean; label?: string; serial?: string; ams?: any; external?: boolean },
  profiles: BambuFilamentProfiles,
  bambuModel?: string,
  nozzleDiameter?: string
): PrinterFilamentTray {
  const observation = {serial:ids.serial, ams:ids.ams, unit:ids.amsId, local:ids.trayId, slot:ids.slot, external:ids.external};
  const identity = spoolIdentity(tray, observation, profiles.names);
  tray = inventorySpool(tray, observation);
  const trayInfoIdx = typeof tray?.tray_info_idx === "string" ? tray.tray_info_idx : null;
  const profileResolution = trayInfoIdx
    ? resolveFilamentProfileCandidates(trayInfoIdx, profiles.index, bambuModel, nozzleDiameter)
    : { baseName: null, paths: [], resolution: "unresolved" as const };
  const matchConfidence =
    profileResolution.resolution === "exact-model-nozzle" ? "high" :
    profileResolution.resolution === "model" ? "medium" :
    profileResolution.resolution === "generic" ? "low" :
    "none";
  const trayType = typeof tray?.tray_type === "string" ? tray.tray_type : null;
  const traySubBrands = typeof tray?.tray_sub_brands === "string" ? tray.tray_sub_brands : null;
  const trayColor = typeof tray?.tray_color === "string" ? tray.tray_color : null;
  const displayParts = [
    traySubBrands && traySubBrands !== trayType ? traySubBrands : null,
    trayType,
    trayColor ? `#${normalizeRgbColor(trayColor) ?? trayColor.replace(/^#/, "").slice(0, 6)}` : null,
  ].filter(Boolean);
  return {
    ams_id: ids.amsId,
    tray_id: ids.trayId,
    slot: ids.slot,
    state: ids.state,
    loaded: ids.present !== false && Boolean(trayInfoIdx) && (ids.state !== 0 || Boolean(ids.present && trayType && normalizeRgbColor(trayColor))),
    tray_info_idx: trayInfoIdx,
    tray_type: trayType,
    tray_sub_brands: traySubBrands,
    tray_color: trayColor,
    remain_percent: typeof tray?.remain === "number" && tray.remain >= 0 ? tray.remain : null,
    nozzle_temp_min: parseIntegerOrNull(tray?.nozzle_temp_min),
    nozzle_temp_max: parseIntegerOrNull(tray?.nozzle_temp_max),
    resolved_base_profile_name: profileResolution.baseName,
    resolved_profile_path: profileResolution.paths[0] || null,
    profile_resolution: profileResolution.resolution,
    match_confidence: matchConfidence,
    display_name: displayParts.length > 0 ? displayParts.join(" ") : "empty/unknown",
    label: ids.label ?? (ids.amsId !== null && ids.trayId !== null ? bambuTrayLabel(ids.amsId, ids.trayId) : null),
    spool_name: ids.present === false ? null : identity?.name ?? (trayType ? traySubBrands || trayType : null),
    ...(identity && ids.present !== false ? {nameSource:identity.nameSource} : {}),
    ...(ids.present !== false && taggedProfile(tray, observation) ? {profileSource:"rfid" as const} : {}),
    ...(ids.present !== false && spoolTag(tray) ? {spoolTag:spoolTag(tray)} : {}),
    profile_candidates: profileResolution.paths,
  };
}

/** bambu-printer-mcp's inventory: AMS trays with their absolute print slots, summary and recommendation. */
export function normalizePrinterFilamentInventory(
  status: any,
  source: FilamentProfileSource | BambuFilamentProfiles,
  bambuModel?: string,
  nozzleDiameter?: string,
  serial?: string,
): PrinterFilamentInventory {
  const rawAms = status?.raw?.ams || status?.ams || {};
  const raw = status?.raw ?? status ?? {};
  const rack = usesAms3h(raw, status?.model ?? bambuModel);
  const active = activeFeed({ ...(raw), ams: rawAms }, status?.model ?? bambuModel);
  const trayNow = active?.slot ?? null;
  const trays: PrinterFilamentTray[] = [];
  const profiles = resolvedProfiles(source);

  for (const { amsId, trayId, slot, tray, present } of amsTrayRows(rawAms, rack)) {
    const state = present === false ? 0 : parseIntegerOrNull(tray?.state) ?? 0;
    trays.push(trayEntry(tray, { amsId, trayId, slot, state, serial, present, ams:rawAms }, profiles, bambuModel, nozzleDiameter));
  }

  const loadedTrays = trays.filter((tray) => tray.loaded);
  const recommendedTray =
    loadedTrays.find((tray) => tray.slot === trayNow && tray.resolved_profile_path) ||
    loadedTrays.find((tray) => tray.resolved_profile_path) ||
    null;
  const recommendedReason =
    recommendedTray?.slot === trayNow
      ? "current AMS slot with resolved slicer profile"
      : recommendedTray
        ? "first loaded AMS slot with resolved slicer profile"
        : null;
  const allProfilePaths = Array.from(new Set(
    loadedTrays.map((tray) => tray.resolved_profile_path).filter((candidate): candidate is string => Boolean(candidate))
  ));
  const emptySlots = trays.filter((tray) => !tray.loaded).length;
  const resolvedProfileSlots = loadedTrays.filter((tray) => tray.resolved_profile_path).length;
  const currentSlot = active?.external && !active.dual && !active.rack ? null : trayNow;
  const currentSource = !active ? null : active.external ? "external" : "ams";

  return {
    current_slot: currentSlot,
    current_source: currentSource,
    summary: {
      loaded_slots: loadedTrays.length,
      resolved_profile_slots: resolvedProfileSlots,
      unresolved_loaded_slots: loadedTrays.length - resolvedProfileSlots,
      empty_slots: emptySlots,
      current_slot: currentSlot,
      current_source: currentSource,
      recommended_slot: recommendedTray?.slot ?? null,
      recommended_reason: recommendedReason,
    },
    trays,
    recommended: recommendedTray
      ? {
          slot: recommendedTray.slot,
          tray_info_idx: recommendedTray.tray_info_idx,
          tray_type: recommendedTray.tray_type,
          resolved_profile_path: recommendedTray.resolved_profile_path,
          load_filaments: recommendedTray.resolved_profile_path,
          reason: recommendedReason ?? "resolved slicer profile",
        }
      : null,
    load_filaments_all: allProfilePaths.length > 0 ? allProfilePaths.join(";") : null,
  };
}

/**
 * Dual nozzles have distinct external slots 254 and 255. A single nozzle uses
 * mapping 254 for either report format. A spool is loaded once the printer
 * knows its type (tray_type), as Bambu Studio shows it.
 */
export function externalSpools(status: any, source: FilamentProfileSource | BambuFilamentProfiles, bambuModel?: string, nozzleDiameter?: string, serial?: string): PrinterFilamentTray[] {
  const raw = status?.raw ?? status ?? {};
  const virtual: any[] = Array.isArray(raw?.vir_slot) ? raw.vir_slot : [];
  if (usesAms3h(raw, status?.model ?? bambuModel)) {
    const profiles = resolvedProfiles(source);
    return virtual.flatMap(tray => {
      const slot = trayIdNumber(tray?.id);
      if (slot === undefined || !isH3cExternal(slot) || !tray?.tray_type || !tray.tray_info_idx ||
          virtual.filter(item => trayIdNumber(item?.id) === slot).length !== 1) return [];
      return [trayEntry(tray, {amsId:slot, trayId:0, slot, state:1, label:h3cTrayLabel(slot), external:true, serial}, profiles, bambuModel, nozzleDiameter)];
    });
  }
  const dual = isDualNozzleModel(normalizeModel(status?.model) ?? bambuModel);
  // X1C 01.12 can label its only virtual spool 255 even though tray_now and
  // print_3mf both use 254. Never borrow a legacy tray for a missing nozzle.
  if (!dual && virtual.length > 1) return [];
  const spools = virtual.flatMap(tray => {
    const id = trayIdNumber(tray?.id);
    if ((id !== 254 && id !== 255) || !reportedAt(virtual, id)) return [];
    return [{ slot: dual ? id : 254, tray }];
  });
  if (!dual && !virtual.length && raw?.vt_tray && typeof raw.vt_tray === "object") spools.push({ slot: 254, tray: raw.vt_tray });
  const profiles = resolvedProfiles(source);
  return spools.map(({ slot, tray }) => {
    const known = typeof tray?.tray_type === "string" && tray.tray_type.trim() !== "";
    // Dual-nozzle printers: 255 feeds the right (main) nozzle and 254 the left.
    const label = !dual ? "External" : slot === 255 ? "Right external" : "Left external";
    const entry = trayEntry(tray, { amsId: slot, trayId: 0, slot, external:true, serial, state: known ? 1 : 0, label }, profiles, bambuModel, nozzleDiameter);
    return { ...entry, loaded: known };
  });
}

/** counterpart/1 slots: every AMS tray (id "<absolute slot>") and external spool ("254"/"255"); no nulls. */
export function counterpartSlots(inventory: PrinterFilamentInventory, external: PrinterFilamentTray[], ams?: unknown): FilamentSlot[] {
  return [...inventory.trays, ...external].flatMap((tray): FilamentSlot[] => {
    const present = trayPresent(ams, tray.ams_id, tray.tray_id);
    // Older AMS reports omit the sensor mask. A known material on an occupied tray can still lack a filament ID.
    const identified = ams !== undefined && tray.state !== 0 && Boolean(tray.tray_type);
    if (tray.slot === null || !(present ?? (tray.loaded || identified))) return [];
    const colour = !tray.tray_type && /^#?[a-f0-9]{6}00$/i.test(tray.tray_color ?? "") ? null : normalizeFilamentColour(tray.tray_color);
    return [{
      id: String(tray.slot),
      ...(tray.tray_type ? { material: tray.tray_type } : {}),
      ...(colour ? { color: colour } : {}),
      ...(tray.spool_name ? { name: tray.spool_name } : tray.tray_sub_brands ? { name: tray.tray_sub_brands } : {}),
      ...(tray.label ? { label: tray.label } : {}),
      ...(tray.tray_info_idx ? { filamentId: tray.tray_info_idx } : {}),
      ...(tray.nameSource?{nameSource:tray.nameSource}:{}), ...(tray.profileSource?{profileSource:tray.profileSource}:{}),
      source: "printer",
      ...(tray.resolved_profile_path ? { profile: tray.resolved_profile_path } : {}),
    }];
  });
}
