import {catalog} from "../cad/grade-book.js";
import {identity} from "../cad/estimate.js";
import {feedClasses,labelledProduct,sliceMaterial,strandDiameter,type ReportedFeed} from "../cad/stock-identity.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COUNTERPART_CONTRACT } from "../counterpart/contract.js";
import { MACHINE_LIMITS, normalizeMaterial, normalizeModel, validateTemperature } from "../safety/limits.js";
import { type FilamentProvenanceHint } from "./manufacturing-check.js";
import { genericCeilings } from "../safety/gcode-thermal.js";
import { studioFlow, type FilamentNozzle } from "../h3c-nozzles.js";
import { profileJsonFiles } from "./profile-files.js";
import { flattenByName } from "./profile-flatten.js";
import { parseLooseSlicerConfig } from "./templates.js";

export type FilamentOpacity = "opaque" | "translucent" | "clear";

/**
 * Normalize a filament hex color while preserving non-opaque alpha.
 * - Opaque (#RRGGBB or #RRGGBBFF) -> "#RRGGBB" (backwards-compatible)
 * - Clear (#RRGGBB00) -> "#00000000"
 * - Translucent (#RRGGBBAA with 00 < AA < FF) -> "#RRGGBBAA"
 */
export function normalizeFilamentColour(color: string | null | undefined): string | null {
  if (!color) return null;
  const hex = color.trim().replace(/^#/, "").toUpperCase();
  if (/^[0-9A-F]{6}$/.test(hex)) return `#${hex}`;
  if (!/^[0-9A-F]{8}$/.test(hex)) return null;
  const alpha = hex.slice(6, 8);
  if (alpha === "FF") return `#${hex.slice(0, 6)}`;
  if (alpha === "00") return "#00000000";
  return `#${hex}`;
}

/** Infer visual opacity from RGBA hex and/or preset/spool name. */
export function filamentOpacity(color?: string | null, name?: string | null): FilamentOpacity {
  const hex = color?.trim().replace(/^#/, "").toUpperCase();
  if (hex && /^[0-9A-F]{8}$/.test(hex)) {
    const alpha = Number.parseInt(hex.slice(6, 8), 16);
    if (alpha === 0) return "clear";
    if (alpha < 0xf0) return "translucent";
  }
  const text = (name ?? "").trim();
  if (/\btranslucent\b/i.test(text)) {
    if (/\bclear\b/i.test(text) && !/\b(pink|teal|blue|green|red|orange|purple|gray|grey|brown|olive|yellow|smoke|black)\b/i.test(text)) {
      return "clear";
    }
    return "translucent";
  }
  if (/\b(transparent|clear)\b/i.test(text) && !/\bclear\s+(black|blue|red|green|pink|orange|purple|yellow|teal|gray|grey)\b/i.test(text)) {
    return "clear";
  }
  return "opaque";
}

/** Apply an explicit opacity choice to a `#RRGGBB` / `#RRGGBBAA` colour. */
export function colourWithOpacity(color: string | undefined, opacity: FilamentOpacity): string {
  if (opacity === "clear") return "#00000000";
  const cleaned = color?.trim().replace(/^#/, "").toUpperCase();
  const rgb = cleaned && /^[0-9A-F]{6}([0-9A-F]{2})?$/.test(cleaned) ? cleaned.slice(0, 6) : "808080";
  if (opacity === "translucent") {
    const existingAlpha = cleaned && cleaned.length === 8 ? Number.parseInt(cleaned.slice(6, 8), 16) : 0x80;
    const alpha = existingAlpha > 0 && existingAlpha < 0xf0 ? existingAlpha : 0x80;
    return `#${rgb}${alpha.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return `#${rgb}`;
}

export interface FilamentSlicerSettings {
  nozzleTempInitial?: number;
  nozzleTemp?: number;
  nozzleTempMin?: number;
  nozzleTempMax?: number;
  bedTempTexturedInitial?: number;
  bedTempTextured?: number;
  bedTempSmoothInitial?: number;
  bedTempSmooth?: number;
  bedTempCoolInitial?: number;
  bedTempCool?: number;
  bedTempSuperTackInitial?: number;
  bedTempSuperTack?: number;
  bedTempEngInitial?: number;
  bedTempEng?: number;
  chamberTemp?: number;
  softeningTemp?: number;
  flowRatio?: number;
  maxVolumetricSpeed?: number;
  pressureAdvance?: number | null;
  diameterMm?: number;
  density?: number;
  shrinkagePct?: number;
  costPerKg?: number;
  fanMinSpeed?: number;
  fanMaxSpeed?: number;
  noCoolingFirstLayers?: number;
  fullFanSpeedLayer?: number;
  slowDownLayerTime?: number;
  slowDownMinSpeed?: number;
  overhangFanSpeed?: number;
  auxFanSpeed?: number;
  exhaustFanSpeed?: number;
  retractionLength?: number | null;
  retractionSpeed?: number | null;
  zHop?: number | null;
  wipe?: boolean | null;
  wipeDistance?: number | null;
  dryingTemp?: number | null;
  dryingHours?: number | null;
  requiredNozzleHrc?: number | null;
}

export interface FilamentPresetSummary {
  id: string;
  displayName: string;
  vendor: string;
  material: string;
  source: "system" | "user";
  inherits?: string;
  filamentId?: string;
  defaultColour?: string;
  defaultOpacity: FilamentOpacity;
  settings: FilamentSlicerSettings;
}

export interface CustomFilamentSpec {
  reportedFeed?: ReportedFeed;
  name: string;
  basePreset?: string;
  vendor?: string;
  material: string;
  filamentId?: string;
  colour?: string;
  opacity?: FilamentOpacity;
  settings?: FilamentSlicerSettings;
}

const PRINTER_NAMES: Record<string, string> = {
  a1: "Bambu Lab A1",
  a1mini: "Bambu Lab A1 mini",
  p1p: "Bambu Lab P1P",
  p1s: "Bambu Lab P1S",
  p2s: "Bambu Lab P2S",
  x1c: "Bambu Lab X1 Carbon",
  x1e: "Bambu Lab X1E",
  x2d: "Bambu Lab X2D",
  h2c: "Bambu Lab H2C",
  h2d: "Bambu Lab H2D",
  h2dpro: "Bambu Lab H2D Pro",
  h2s: "Bambu Lab H2S",
  h3c: "Bambu Lab H3C",
};

const MODEL_CODES: Record<string, string> = {
  a1: "A1", a1mini: "A1M", p1p: "P1P", p1s: "P1S", p2s: "P2S",
  x1c: "X1C", x1e: "X1E", x2d: "X2D", h2c: "H2C", h2d: "H2D",
  h2dpro: "H2DP", h2s: "H2S", h3c: "H3C",
};

export function supportsFilamentPresets(slicerType: string): boolean {
  return ["bambustudio", "orcaslicer-bambulab", "orcaslicer", "prusaslicer", "slic3r"].includes(slicerType);
}

function appDataDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, "Library", "Application Support"),
    path.join(home, ".config"),
    ...(process.env.APPDATA ? [process.env.APPDATA] : []),
  ];
}

export function defaultUserFilamentDirs(slicerType: string): string[] {
  const override = process.env.BAMBU_USER_FILAMENT_DIRS ?? process.env.SLICER_USER_FILAMENT_DIRS;
  if (override !== undefined) {
    return override.split(path.delimiter).filter(Boolean).map(d => path.resolve(d));
  }
  const home = os.homedir();
  if (slicerType === "prusaslicer" || slicerType === "slic3r") {
    const name = slicerType === "slic3r" ? "Slic3r" : "PrusaSlicer";
    const candidates = [
      ...appDataDirs().map(dir => path.join(dir, name, "filament")),
      ...(name === "PrusaSlicer"
        ? [path.join(home, ".PrusaSlicer", "filament"), path.join(home, ".var", "app", "com.prusa3d.PrusaSlicer", "config", "PrusaSlicer", "filament")]
        : [path.join(home, ".Slic3r", "filament")]),
    ];
    return candidates.filter(dir => fs.existsSync(dir));
  }
  const appNames = slicerType === "orcaslicer" || slicerType === "orcaslicer-bambulab"
    ? ["OrcaSlicer", "BambuStudio"]
    : ["BambuStudio", "OrcaSlicer"];
  const dirs: string[] = [];
  for (const root of appDataDirs()) {
    for (const appName of appNames) {
      const userRoot = path.join(root, appName, "user");
      let accounts: fs.Dirent[];
      try { accounts = fs.readdirSync(userRoot, { withFileTypes: true }); }
      catch { continue; }
      for (const account of accounts.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!account.isDirectory()) continue;
        const filamentDir = path.join(userRoot, account.name, "filament");
        if (fs.existsSync(filamentDir)) dirs.push(filamentDir);
      }
    }
  }
  return dirs;
}

function firstValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function num(value: unknown): number | undefined {
  return numAt(value, 0);
}

function numAt(value: unknown, index: number): number | undefined {
  const v = Array.isArray(value) ? (index >= 0 && index < value.length ? value[index] : value[0]) : value;
  if (v === undefined || v === null || v === "" || v === "nil") return undefined;
  const cleaned = typeof v === "string" ? v.replace(/%$/, "").trim() : v;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

function nullableNum(value: unknown): number | null {
  const n = num(value);
  return n === undefined ? null : n;
}

function nullableBool(value: unknown): boolean | null {
  const v = firstValue(value);
  if (v === undefined || v === null || v === "" || v === "nil") return null;
  if (v === true || v === "1" || v === 1 || v === "true") return true;
  if (v === false || v === "0" || v === 0 || v === "false") return false;
  return null;
}

function str(value: unknown): string | undefined {
  const v = firstValue(value);
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

/** Extract editable slicer fields from a flattened JSON (BambuStudio/Orca) or PrusaSlicer INI object. */
export function extractFilamentSettings(flat: Record<string, unknown>): FilamentSlicerSettings {
  const out: FilamentSlicerSettings = {};
  const set = <K extends keyof FilamentSlicerSettings>(key: K, value: FilamentSlicerSettings[K]) => {
    if (value !== undefined) out[key] = value;
  };
  set("nozzleTempInitial", num(flat.nozzle_temperature_initial_layer) ?? num(flat.first_layer_temperature));
  set("nozzleTemp", num(flat.nozzle_temperature) ?? num(flat.temperature));
  set("nozzleTempMin", num(flat.nozzle_temperature_range_low));
  set("nozzleTempMax", num(flat.nozzle_temperature_range_high));
  set("bedTempTexturedInitial", num(flat.textured_plate_temp_initial_layer) ?? num(flat.first_layer_bed_temperature));
  set("bedTempTextured", num(flat.textured_plate_temp) ?? num(flat.bed_temperature));
  set("bedTempSmoothInitial", num(flat.hot_plate_temp_initial_layer) ?? num(flat.first_layer_bed_temperature));
  set("bedTempSmooth", num(flat.hot_plate_temp) ?? num(flat.bed_temperature));
  set("bedTempCoolInitial", num(flat.cool_plate_temp_initial_layer));
  set("bedTempCool", num(flat.cool_plate_temp));
  set("bedTempSuperTackInitial", num(flat.supertack_plate_temp_initial_layer));
  set("bedTempSuperTack", num(flat.supertack_plate_temp));
  set("bedTempEngInitial", num(flat.eng_plate_temp_initial_layer));
  set("bedTempEng", num(flat.eng_plate_temp));
  set("chamberTemp", num(flat.chamber_temperatures) ?? num(flat.chamber_temperature));
  set("softeningTemp", num(flat.temperature_vitrification) ?? num(flat.filament_vitrification_temperature));

  set("flowRatio", num(flat.filament_flow_ratio) ?? num(flat.extrusion_multiplier));
  set("maxVolumetricSpeed", num(flat.filament_max_volumetric_speed));
  const paEnabled = nullableBool(flat.enable_pressure_advance);
  const paVal = num(flat.pressure_advance);
  set("pressureAdvance", paEnabled === true && paVal !== undefined ? paVal : null);
  set("diameterMm", num(flat.filament_diameter));
  set("density", num(flat.filament_density));
  set("shrinkagePct", num(flat.filament_shrink));
  set("costPerKg", num(flat.filament_cost));

  set("fanMinSpeed", num(flat.fan_min_speed) ?? num(flat.min_fan_speed));
  set("fanMaxSpeed", num(flat.fan_max_speed) ?? num(flat.max_fan_speed));
  set("noCoolingFirstLayers", num(flat.close_fan_the_first_x_layers) ?? num(flat.disable_fan_first_layers));
  set("fullFanSpeedLayer", num(flat.full_fan_speed_layer));
  set("slowDownLayerTime", num(flat.slow_down_layer_time) ?? num(flat.slowdown_below_layer_time));
  set("slowDownMinSpeed", num(flat.slow_down_min_speed) ?? num(flat.min_print_speed));
  set("overhangFanSpeed", num(flat.overhang_fan_speed));
  set("auxFanSpeed", num(flat.additional_cooling_fan_speed));
  set("exhaustFanSpeed", num(flat.during_print_exhaust_fan_speed));

  set("retractionLength", nullableNum(flat.filament_retraction_length ?? flat.filament_retract_length));
  set("retractionSpeed", nullableNum(flat.filament_retraction_speed ?? flat.filament_retract_speed));
  set("zHop", nullableNum(flat.filament_z_hop ?? flat.filament_retract_lift));
  set("wipe", nullableBool(flat.filament_wipe));
  set("wipeDistance", nullableNum(flat.filament_wipe_distance));

  // Studio uses zero for unset drying fields. A single placeholder must not invalidate the whole preset list.
  const drying = (raw: unknown, low: number, high: number) => {
    const n = nullableNum(raw);
    return n !== null && Number.isInteger(n) && n >= low && n <= high ? n : null;
  };
  set("dryingTemp", drying(flat.filament_dev_ams_drying_temperature, 30, 120) ?? drying(flat.filament_dev_chamber_drying_bed_temperature, 30, 120));
  set("dryingHours", drying(flat.filament_dev_ams_drying_time, 1, 72));
  set("requiredNozzleHrc", nullableNum(flat.required_nozzle_HRC));
  return out;
}

type IndexedFilament = {
  filePath: string;
  data: Record<string, unknown>;
  source: "system" | "user";
};

interface CachedFilamentJson {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  data: Record<string, unknown> | null;
}
const MAX_FILAMENT_JSON_CACHE = 6_000;
const filamentJsonCache = new Map<string, CachedFilamentJson>();

function readFilamentJsonSyncCached(filePath: string): Record<string, unknown> | null {
  let stat: fs.Stats;
  try { stat = fs.statSync(filePath); }
  catch { filamentJsonCache.delete(filePath); return null; }
  const cached = filamentJsonCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.size === stat.size) {
    return cached.data;
  }
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch { data = null; }
  if (filamentJsonCache.size >= MAX_FILAMENT_JSON_CACHE) filamentJsonCache.clear();
  filamentJsonCache.set(filePath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, data });
  return data;
}

function loadJsonDir(dir: string, source: "system" | "user", index: Map<string, IndexedFilament>, entries: IndexedFilament[]): void {
  for (const filePath of profileJsonFiles(dir)) {
    if (path.basename(filePath) === "filaments_color_codes.json") continue;
    const data = readFilamentJsonSyncCached(filePath);
    if (!data) continue;
    const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : path.basename(filePath, ".json");
    const entry: IndexedFilament = { filePath, data: { ...data, name }, source };
    entries.push(entry);
    if (!index.has(name)) index.set(name, entry);
  }
}

function buildJsonFilamentIndex(systemDirs: string[], userDirs: string[]): {
  index: Map<string, IndexedFilament>;
  entries: IndexedFilament[];
} {
  const index = new Map<string, IndexedFilament>();
  const entries: IndexedFilament[] = [];
  for (const dir of systemDirs) loadJsonDir(dir, "system", index, entries);
  for (const dir of userDirs) loadJsonDir(dir, "user", index, entries);
  return { index, entries };
}

function listOrcaVendorFilamentDirs(profilesRoot: string): string[] {
  const dirs: string[] = [];
  let vendors: fs.Dirent[];
  try { vendors = fs.readdirSync(profilesRoot, { withFileTypes: true }); }
  catch { return dirs; }
  for (const vendor of vendors.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!vendor.isDirectory()) continue;
    const filamentDir = path.join(profilesRoot, vendor.name, "filament");
    if (fs.existsSync(filamentDir)) dirs.push(filamentDir);
  }
  return dirs;
}

function cleanDisplayName(name: string): string {
  return name.replace(/\s*@BBL\s+.*$/i, "").replace(/\s*@System$/i, "").replace(/\s*@base$/i, "").trim() || name;
}

function matchesPrinter(flat: Record<string, unknown>, targetPreset?: string, printerName?: string): number {
  if (!targetPreset && !printerName) return 0;
  const compatible = Array.isArray(flat.compatible_printers)
    ? flat.compatible_printers.filter((v): v is string => typeof v === "string")
    : [];
  if (compatible.length === 0) return 2;
  if (targetPreset && compatible.includes(targetPreset)) return 0;
  if (printerName && compatible.some(cp => cp.startsWith(printerName + " "))) return 1;
  return -1;
}

function flattenEntry(
  entry: IndexedFilament,
  index: Map<string, IndexedFilament>,
  memo?: Map<string, Record<string, unknown>>
): Record<string, unknown> {
  const parentName = typeof entry.data.inherits === "string" && entry.data.inherits.trim() ? entry.data.inherits.trim() : "";
  if (!parentName) return { ...entry.data };
  const base = flattenByName(parentName, index, new Set(), memo);
  return { ...base, ...entry.data };
}

function discoverPrusaPresets(options: {
  slicerType: string;
  userFilamentDirs: string[];
  query?: string;
  material?: string;
}): FilamentPresetSummary[] {
  const presets: FilamentPresetSummary[] = [];
  for (const dir of options.userFilamentDirs) {
    let items: fs.Dirent[];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!item.isFile() || !item.name.toLowerCase().endsWith(".ini")) continue;
      try {
        const parsed = parseLooseSlicerConfig(fs.readFileSync(path.join(dir, item.name), "utf8"));
        const name = path.basename(item.name, path.extname(item.name));
        const material = str(parsed.filament_type) ?? "PLA";
        const vendor = str(parsed.filament_vendor) ?? "User";
        const defaultColour = normalizeFilamentColour(str(parsed.filament_colour)) ?? undefined;
        const defaultOpacity = filamentOpacity(defaultColour, `${name} ${material}`);
        const settings = extractFilamentSettings(parsed);
        if (settings.nozzleTemp === undefined && settings.nozzleTempInitial === undefined) continue;
        presets.push({
          id: name,
          displayName: name,
          vendor,
          material,
          source: "user",
          ...(typeof parsed.inherits === "string" && parsed.inherits ? { inherits: parsed.inherits } : {}),
          ...(defaultColour ? { defaultColour } : {}),
          defaultOpacity,
          settings,
        });
      } catch { /* skip unreadable ini */ }
    }
  }
  return filterPresets(presets, options.material, options.query);
}

function filterPresets(presets: FilamentPresetSummary[], material?: string, query?: string): FilamentPresetSummary[] {
  let out = presets;
  const materialFilter = material?.trim().toUpperCase();
  if (materialFilter) out = out.filter(p => p.material.toUpperCase() === materialFilter);
  const q = query?.trim().toLowerCase();
  if (q) {
    out = out.filter(p =>
      p.displayName.toLowerCase().includes(q)
      || p.vendor.toLowerCase().includes(q)
      || p.material.toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || p.defaultOpacity.includes(q)
    );
  }
  return out;
}

/**
 * List available system + user filament presets with pre-filled slicer settings
 * resolved from the installed slicer's inheritance chain.
 */
export function discoverFilamentPresets(options: {
  profilesRoot?: string;
  slicerType: string;
  model?: string;
  nozzleDiameter?: string;
  userFilamentDirs?: string[];
  query?: string;
  material?: string;
  match?: FilamentPresetMatch;
}): {
  contract: typeof COUNTERPART_CONTRACT;
  slicer: string;
  model?: string;
  nozzleDiameter?: string;
  presets: FilamentPresetSummary[];
  matchedMaterial?: string;
  matchedPreset?: FilamentPresetSummary;
} {
  const userDirs = options.userFilamentDirs ?? defaultUserFilamentDirs(options.slicerType);
  const normalizedModel = normalizeModel(options.model);
  const nozzle = options.nozzleDiameter?.trim() || "0.4";

  if (options.slicerType === "prusaslicer" || options.slicerType === "slic3r") {
    const presets = discoverPrusaPresets({
      slicerType: options.slicerType,
      userFilamentDirs: userDirs,
      query: options.query,
      material: options.material,
    });
    const matched = options.match ? matchFilamentPreset(presets, options.match) : undefined;
    return {
      contract: COUNTERPART_CONTRACT,
      slicer: options.slicerType,
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(nozzle ? { nozzleDiameter: nozzle } : {}),
      presets,
      ...(matched?.matchedMaterial ? { matchedMaterial: matched.matchedMaterial } : {}),
      ...(matched?.matchedPreset ? { matchedPreset: matched.matchedPreset } : {}),
    };
  }

  const systemDirs: string[] = [];
  let colourCodesPath: string | undefined;
  if (options.profilesRoot) {
    const bblDir = path.join(options.profilesRoot, "BBL", "filament");
    if (normalizedModel || options.slicerType === "bambustudio" || options.slicerType === "orcaslicer-bambulab") {
      if (fs.existsSync(bblDir)) systemDirs.push(bblDir);
      colourCodesPath = path.join(bblDir, "filaments_color_codes.json");
    } else {
      systemDirs.push(...listOrcaVendorFilamentDirs(options.profilesRoot));
      colourCodesPath = path.join(bblDir, "filaments_color_codes.json");
    }
  }

  const { index, entries } = buildJsonFilamentIndex(systemDirs, userDirs);
  const printerName = normalizedModel ? PRINTER_NAMES[normalizedModel] : undefined;
  const targetPreset = printerName ? `${printerName} ${nozzle} nozzle` : undefined;
  const modelCode = normalizedModel ? MODEL_CODES[normalizedModel] : undefined;

  const colourByFilamentId = new Map<string, string>();
  if (colourCodesPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(colourCodesPath, "utf8")) as { data?: any[] };
      for (const row of raw.data ?? []) {
        const id = typeof row?.fila_id === "string" ? row.fila_id.trim().toUpperCase() : "";
        const col = Array.isArray(row?.fila_color) && row.fila_color.length === 1 ? row.fila_color[0] : undefined;
        if (id && typeof col === "string" && !colourByFilamentId.has(id)) {
          const normalized = normalizeFilamentColour(col);
          if (normalized) colourByFilamentId.set(id, normalized);
        }
      }
    } catch { /* optional */ }
  }

  const bestSystem = new Map<string, { rank: number; modelBonus: number; preset: FilamentPresetSummary }>();
  const userPresets: FilamentPresetSummary[] = [];
  const flattenMemo = new Map<string, Record<string, unknown>>();

  for (const entry of entries) {
    const isSystem = entry.source === "system";
    if (isSystem) {
      if (String(entry.data.instantiation ?? "true").toLowerCase() === "false") continue;
      const name = String(entry.data.name ?? "");
      if (name.startsWith("fdm_") || /@base$/i.test(name)) continue;
      if (entry.data.type && entry.data.type !== "filament") continue;
    }
    let flat: Record<string, unknown>;
    try { flat = flattenEntry(entry, index, flattenMemo); }
    catch { continue; }

    const rank = isSystem && printerName ? matchesPrinter(flat, targetPreset, printerName) : 0;
    if (isSystem && rank < 0) continue;

    const name = String(entry.data.name ?? "");
    const displayName = isSystem ? cleanDisplayName(name) : name;
    const material = str(flat.filament_type) ?? "PLA";
    const vendor = str(flat.filament_vendor) ?? (isSystem && displayName.startsWith("Bambu ") ? "Bambu Lab" : "Generic");
    const filamentId = str(flat.filament_id);
    const rawColour = str(flat.default_filament_colour) ?? str(flat.filament_colour)
      ?? (filamentId ? colourByFilamentId.get(filamentId.toUpperCase()) : undefined);
    const defaultColour = normalizeFilamentColour(rawColour) ?? undefined;
    const defaultOpacity = filamentOpacity(defaultColour, `${displayName} ${material}`);
    const settings = extractFilamentSettings(flat);
    if (settings.nozzleTemp === undefined && settings.nozzleTempInitial === undefined) continue;

    const preset: FilamentPresetSummary = {
      id: name,
      displayName,
      vendor,
      material,
      source: entry.source,
      ...(typeof entry.data.inherits === "string" && entry.data.inherits ? { inherits: entry.data.inherits } : {}),
      ...(filamentId ? { filamentId } : {}),
      ...(defaultColour ? { defaultColour } : {}),
      defaultOpacity,
      settings,
    };

    if (!isSystem) {
      userPresets.push(preset);
      continue;
    }
    const modelBonus = modelCode && name.includes(`@BBL ${modelCode}`) ? 0 : 1;
    const key = displayName.toLowerCase();
    const existing = bestSystem.get(key);
    if (!existing || rank < existing.rank || (rank === existing.rank && modelBonus < existing.modelBonus)
      || (rank === existing.rank && modelBonus === existing.modelBonus && name.length < existing.preset.id.length)) {
      bestSystem.set(key, { rank, modelBonus, preset });
    }
  }

  const ordered = [
    ...userPresets.sort((a, b) => a.displayName.localeCompare(b.displayName)),
    ...[...bestSystem.values()].map(v => v.preset).sort((a, b) => {
      const tier = (p: FilamentPresetSummary) => p.displayName.startsWith("Bambu ") ? 0 : p.displayName.startsWith("Generic ") ? 1 : 2;
      return tier(a) - tier(b) || a.displayName.localeCompare(b.displayName);
    }),
  ];

  const presets = filterPresets(ordered, options.material, options.query);
  const matched = options.match ? matchFilamentPreset(presets, options.match) : undefined;
  return {
    contract: COUNTERPART_CONTRACT,
    slicer: options.slicerType,
    ...(normalizedModel ? { model: normalizedModel } : {}),
    ...(nozzle ? { nozzleDiameter: nozzle } : {}),
    presets,
    ...(matched?.matchedMaterial ? { matchedMaterial: matched.matchedMaterial } : {}),
    ...(matched?.matchedPreset ? { matchedPreset: matched.matchedPreset } : {}),
  };
}

function assertRange(value: number | undefined | null, label: string, min: number, max: number, integer = false): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${label} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}.`);
  }
}

/** Validate CustomFilamentSpec bounds against target printer ceilings (Bambu MACHINE_LIMITS or generic ceilings). */
/**
 * Merge explicit caller filament_colours with colours compiled from custom_filaments.
 * Preserves per-slot custom colours even when mixed with null entries, and expands
 * a single explicit colour if the custom_filaments array covers multiple slots.
 */
export function mergeCustomFilamentColours(
  explicitColours: (string | undefined)[] | undefined,
  compiledColours: (string | undefined)[],
  targetCount: number
): (string | undefined)[] | undefined {
  const hasCompiled = compiledColours.some((c): c is string => typeof c === "string");
  if (!explicitColours || explicitColours.length === 0) {
    return hasCompiled ? compiledColours : undefined;
  }
  const expandedExplicit = explicitColours.length === 1 && targetCount > 1
    ? Array(targetCount).fill(explicitColours[0])
    : explicitColours;
  if (expandedExplicit.length !== targetCount) return expandedExplicit;
  return expandedExplicit.map((colour, index) => colour ?? compiledColours[index]);
}

export function validateCustomFilamentSpec(spec: CustomFilamentSpec, model?: string): void {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error("Custom filament must be an object.");
  }
  if (typeof spec.name !== "string" || !spec.name.trim() || spec.name.length > 120) {
    throw new Error("Custom filament requires a name up to 120 characters.");
  }
  if (typeof spec.material !== "string" || !spec.material.trim() || spec.material.length > 48) {
    throw new Error("Custom filament requires a material type (e.g. PLA, PETG, TPU).");
  }
  if (spec.opacity !== undefined && !["opaque", "translucent", "clear"].includes(spec.opacity)) {
    throw new Error('Custom filament opacity must be "opaque", "translucent", or "clear".');
  }
  if (spec.colour !== undefined && !normalizeFilamentColour(spec.colour)) {
    throw new Error(`Invalid custom filament colour "${spec.colour}"; expected #RRGGBB or #RRGGBBAA.`);
  }
  const s = spec.settings;
  if (!s) return;
  if (typeof s !== "object" || Array.isArray(s)) throw new Error("Custom filament settings must be an object.");

  const key = normalizeModel(model);
  const limits = key ? MACHINE_LIMITS[key] : undefined;
  const fallback = limits ?? genericCeilings();
  const maxNozzle = fallback.nozzle;
  const maxBed = fallback.bed;
  // A printer without a chamber heater ignores this value, and stock ASA and ABS presets carry it.
  const maxChamber = fallback.chamber || 65;

  assertRange(s.nozzleTempInitial, "nozzleTempInitial", 1, maxNozzle, true);
  assertRange(s.nozzleTemp, "nozzleTemp", 1, maxNozzle, true);
  // These two describe the filament, not what this print commands. Stock PPA-CF lists 320 °C on a 300 °C printer.
  assertRange(s.nozzleTempMin, "nozzleTempMin", 1, 500, true);
  assertRange(s.nozzleTempMax, "nozzleTempMax", 1, 500, true);
  if (s.nozzleTempMin !== undefined && s.nozzleTempMax !== undefined && s.nozzleTempMin > s.nozzleTempMax) {
    throw new Error("nozzleTempMin must not exceed nozzleTempMax.");
  }
  if (s.nozzleTemp !== undefined && s.nozzleTempMax !== undefined && s.nozzleTemp > s.nozzleTempMax) {
    throw new Error("nozzleTemp must not exceed nozzleTempMax.");
  }
  if (s.nozzleTempInitial !== undefined && s.nozzleTempMax !== undefined && s.nozzleTempInitial > s.nozzleTempMax) {
    throw new Error("nozzleTempInitial must not exceed nozzleTempMax.");
  }

  for (const field of [
    "bedTempTexturedInitial", "bedTempTextured",
    "bedTempSmoothInitial", "bedTempSmooth",
    "bedTempCoolInitial", "bedTempCool",
    "bedTempSuperTackInitial", "bedTempSuperTack",
    "bedTempEngInitial", "bedTempEng",
  ] as const) {
    assertRange(s[field], field, 0, maxBed, true);
  }
  assertRange(s.chamberTemp, "chamberTemp", 0, maxChamber, true);
  assertRange(s.softeningTemp, "softeningTemp", 20, 300, true);

  assertRange(s.flowRatio, "flowRatio", 0.5, 1.5);
  assertRange(s.maxVolumetricSpeed, "maxVolumetricSpeed", 0.5, 100);
  assertRange(s.pressureAdvance, "pressureAdvance", 0, 2);
  assertRange(s.diameterMm, "diameterMm", 1.5, 3.0);
  assertRange(s.density, "density", 0.5, 5.0);
  assertRange(s.shrinkagePct, "shrinkagePct", 80, 120);
  assertRange(s.costPerKg, "costPerKg", 0, 10000);

  for (const field of ["fanMinSpeed", "fanMaxSpeed", "overhangFanSpeed", "auxFanSpeed", "exhaustFanSpeed"] as const) {
    assertRange(s[field], field, 0, 100, true);
  }
  if (s.fanMinSpeed !== undefined && s.fanMaxSpeed !== undefined && s.fanMinSpeed > s.fanMaxSpeed) {
    throw new Error("fanMinSpeed must not exceed fanMaxSpeed.");
  }
  assertRange(s.noCoolingFirstLayers, "noCoolingFirstLayers", 0, 100, true);
  assertRange(s.fullFanSpeedLayer, "fullFanSpeedLayer", 0, 100, true);
  assertRange(s.slowDownLayerTime, "slowDownLayerTime", 0, 300);
  assertRange(s.slowDownMinSpeed, "slowDownMinSpeed", 1, 500);

  assertRange(s.retractionLength, "retractionLength", 0, 15);
  assertRange(s.retractionSpeed, "retractionSpeed", 1, 150);
  assertRange(s.zHop, "zHop", 0, 10);
  if (s.wipe !== undefined && s.wipe !== null && typeof s.wipe !== "boolean") {
    throw new Error("wipe must be a boolean or null.");
  }
  assertRange(s.wipeDistance, "wipeDistance", 0, 20);

  assertRange(s.dryingTemp, "dryingTemp", 30, 120, true);
  assertRange(s.dryingHours, "dryingHours", 1, 72, true);
  assertRange(s.requiredNozzleHrc, "requiredNozzleHrc", 0, 100, true);
}

const INI_CONTROL_RE = /[\r\n\u0000-\u001f\u007f]/;
const INI_KEY_RE = /^[A-Za-z0-9_.-]+$/;

function assertSafeIniScalar(value: string, label: string): string {
  if (INI_CONTROL_RE.test(value)) {
    throw new Error(`Custom filament ${label} must not contain newlines or control characters.`);
  }
  return value.trim();
}

function resolvePrusaBasePresetPath(basePreset: string, userFilamentDirs: string[]): string | undefined {
  const requested = assertSafeIniScalar(basePreset, "basePreset");
  if (!requested) return undefined;
  if (requested.includes("/") || requested.includes("\\") || requested.includes("..") || requested.includes("\0")) {
    throw new Error(`Invalid PrusaSlicer basePreset "${requested}": path traversal is not allowed.`);
  }
  for (const dir of userFilamentDirs) {
    let resolvedDir: string;
    let items: fs.Dirent[];
    try {
      resolvedDir = fs.realpathSync(path.resolve(dir));
      items = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!item.name.toLowerCase().endsWith(".ini")) continue;
      const presetId = path.basename(item.name, path.extname(item.name));
      if (presetId !== requested) continue;
      let resolvedFile: string;
      let stat: fs.Stats;
      try {
        resolvedFile = fs.realpathSync(path.resolve(resolvedDir, item.name));
        stat = fs.statSync(resolvedFile);
      } catch {
        continue;
      }
      const rel = path.relative(resolvedDir, resolvedFile);
      if (!stat.isFile() || rel.startsWith("..") || path.isAbsolute(rel) || !resolvedFile.startsWith(resolvedDir + path.sep)) {
        throw new Error(`PrusaSlicer basePreset "${requested}" resolves outside the configured filament preset directory.`);
      }
      return resolvedFile;
    }
  }
  return undefined;
}

async function compilePrusaCustomFilament(
  spec: CustomFilamentSpec,
  options: { tempDir: string; userFilamentDirs: string[]; filamentIndex?: number }
): Promise<{ filePath: string; baseLeafName: string; colour: string; opacity: FilamentOpacity; provenance: FilamentProvenanceHint }> {
  const safeName = assertSafeIniScalar(spec.name, "name");
  const safeMaterial = assertSafeIniScalar(spec.material, "material");
  const safeVendor = spec.vendor !== undefined ? assertSafeIniScalar(spec.vendor, "vendor") : undefined;
  const safeBasePreset = spec.basePreset !== undefined ? assertSafeIniScalar(spec.basePreset, "basePreset") : undefined;

  const opacity: FilamentOpacity = spec.opacity ?? filamentOpacity(spec.colour, `${safeName} ${safeBasePreset ?? ""}`);
  const colour = colourWithOpacity(spec.colour, opacity);
  const values: Record<string, string> = {};

  if (safeBasePreset) {
    const candidate = resolvePrusaBasePresetPath(safeBasePreset, options.userFilamentDirs);
    if (!candidate) {
      throw new Error(`Requested PrusaSlicer base preset "${safeBasePreset}" was not found in the configured filament preset directories. Choose an installed preset or clear basePreset to compile from custom settings.`);
    }
    try {
      const parsed = parseLooseSlicerConfig(fs.readFileSync(candidate, "utf8"));
      for (const [k, v] of Object.entries(parsed)) {
        if (!INI_KEY_RE.test(k)) continue;
        const raw = typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : undefined;
        if (raw !== undefined && !INI_CONTROL_RE.test(raw)) values[k] = raw;
      }
    } catch { /* ignore */ }
  }

  const baseNozzleTemp = num(values.temperature);
  const baseMaxVolumetricSpeed = num(values.filament_max_volumetric_speed);

  const s = spec.settings ?? {};
  const setVal = (key: string, val: number | string | boolean | null | undefined) => {
    if (val === undefined) return;
    if (val === null) { values[key] = "nil"; return; }
    if (typeof val === "boolean") { values[key] = val ? "1" : "0"; return; }
    values[key] = assertSafeIniScalar(String(val), key);
  };

  values.filament_type = safeMaterial;
  values.filament_colour = colour.slice(0, 7);
  if (safeVendor) values.filament_vendor = safeVendor;
  setVal("first_layer_temperature", s.nozzleTempInitial ?? s.nozzleTemp);
  setVal("temperature", s.nozzleTemp ?? s.nozzleTempInitial);
  setVal("first_layer_bed_temperature", s.bedTempTexturedInitial ?? s.bedTempSmoothInitial ?? s.bedTempTextured ?? s.bedTempSmooth);
  setVal("bed_temperature", s.bedTempTextured ?? s.bedTempSmooth ?? s.bedTempTexturedInitial ?? s.bedTempSmoothInitial);
  setVal("chamber_temperature", s.chamberTemp);
  setVal("extrusion_multiplier", s.flowRatio);
  setVal("filament_max_volumetric_speed", s.maxVolumetricSpeed);
  setVal("filament_diameter", s.diameterMm);
  setVal("filament_density", s.density);
  setVal("filament_cost", s.costPerKg);
  setVal("min_fan_speed", s.fanMinSpeed);
  setVal("max_fan_speed", s.fanMaxSpeed);
  setVal("disable_fan_first_layers", s.noCoolingFirstLayers);
  setVal("full_fan_speed_layer", s.fullFanSpeedLayer);
  setVal("slowdown_below_layer_time", s.slowDownLayerTime);
  setVal("min_print_speed", s.slowDownMinSpeed);
  setVal("filament_retract_length", s.retractionLength);
  setVal("filament_retract_speed", s.retractionSpeed);
  setVal("filament_retract_lift", s.zHop);
  setVal("filament_wipe", s.wipe);

  const ini = Object.entries(values)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => {
      if (!INI_KEY_RE.test(k)) throw new Error(`Invalid PrusaSlicer INI key "${k}".`);
      if (INI_CONTROL_RE.test(v)) throw new Error(`Invalid PrusaSlicer INI value for "${k}": newlines and control characters are not allowed.`);
      return `${k} = ${v}`;
    })
    .join("\n") + "\n";

  await fs.promises.mkdir(options.tempDir, { recursive: true });
  const hash = crypto.createHash("sha256").update(ini).digest("hex").slice(0, 16);
  const safe = spec.name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48) || "filament";
  const filePath = path.join(options.tempDir, `custom-filament-${safe}-${hash}.ini`);
  const partial = `${filePath}.${crypto.randomUUID()}.partial`;
  await fs.promises.writeFile(partial, ini, "utf8");
  await fs.promises.rename(partial, filePath);
  const baseLeafName = spec.basePreset?.trim() || spec.material.trim();
  const effectiveCustomNozzleTemp = s.nozzleTemp ?? s.nozzleTempInitial;
  const provenance: FilamentProvenanceHint = {
    filamentIndex: options.filamentIndex ?? 0,
    name: spec.name.trim(),
    material: spec.material.trim(),
    basePreset: baseLeafName,
    ...(baseNozzleTemp !== undefined ? { baseNozzleTemp } : {}),
    ...(effectiveCustomNozzleTemp !== undefined && effectiveCustomNozzleTemp !== null ? { customNozzleTemp: effectiveCustomNozzleTemp } : {}),
    ...(baseMaxVolumetricSpeed !== undefined ? { baseMaxVolumetricSpeed } : {}),
    ...(s.maxVolumetricSpeed !== undefined && s.maxVolumetricSpeed !== null ? { customMaxVolumetricSpeed: s.maxVolumetricSpeed } : {}),
    ...(s.nozzleTempMin !== undefined && s.nozzleTempMax !== undefined ? { customNozzleTempRange: [s.nozzleTempMin, s.nozzleTempMax] as [number, number] } : {}),
  };
  return { filePath, baseLeafName, colour, opacity, provenance };
}

/**
 * Resolve a CustomFilamentSpec against the installed slicer's presets and write
 * a real slicer-ready filament file (JSON for Bambu/Orca, INI for PrusaSlicer).
 */
export async function compileCustomFilamentProfile(
  spec: CustomFilamentSpec,
  options: {
    profilesRoot?: string;
    slicerType: string;
    model?: string;
    nozzleDiameter?: string;
    nozzle?: FilamentNozzle;
    filamentIndex?: number;
    tempDir: string;
    userFilamentDirs?: string[];
  }
): Promise<{ filePath: string; baseLeafName: string; colour: string; opacity: FilamentOpacity; provenance: FilamentProvenanceHint }> {
  validateCustomFilamentSpec(spec, options.model);
  const declared={...spec,strandMm:spec.settings?.diameterMm};
  const feedType=spec.reportedFeed ? sliceMaterial(declared,catalog()) : spec.material.trim();
  const intendedDiameter=strandDiameter(declared,catalog());
  const userDirs = options.userFilamentDirs ?? defaultUserFilamentDirs(options.slicerType);

  if (options.slicerType === "prusaslicer" || options.slicerType === "slic3r") {
    return compilePrusaCustomFilament(spec, { tempDir: options.tempDir, userFilamentDirs: userDirs, filamentIndex: options.filamentIndex });
  }

  const normalizedModel = normalizeModel(options.model);
  const bambuRoute = Boolean(normalizedModel) || options.slicerType === "bambustudio" || options.slicerType === "orcaslicer-bambulab";
  const systemDirs: string[] = [];
  if (options.profilesRoot) {
    if (bambuRoute) {
      const bblDir = path.join(options.profilesRoot, "BBL", "filament");
      if (fs.existsSync(bblDir)) systemDirs.push(bblDir);
    } else {
      systemDirs.push(...listOrcaVendorFilamentDirs(options.profilesRoot));
    }
  }
  const { index, entries } = buildJsonFilamentIndex(systemDirs, userDirs);
  const printerName = normalizedModel ? PRINTER_NAMES[normalizedModel] : undefined;
  const nozzleDiameter = options.nozzle ? String(options.nozzle.diameter) : (options.nozzleDiameter?.trim() || "0.4");
  const targetPreset = printerName ? `${printerName} ${nozzleDiameter} nozzle` : undefined;
  if (options.nozzle && intendedDiameter && (intendedDiameter > 2.5) !== (options.nozzle.flow === "tpu285")) {
    throw new Error("This " + intendedDiameter + " mm filament needs a matching hotend and feed. Check the installed tool before slicing.");
  }
  const requiredVariant = options.nozzle ? `Direct Drive ${studioFlow(options.nozzle)}` : undefined;

  const flattenMemo = new Map<string, Record<string, unknown>>();
  const compatibleSystemLeaves: Array<{ entry: IndexedFilament; flat: Record<string, unknown>; rank: number; nameLen: number }> = [];
  for (const entry of entries) {
    if (entry.source !== "system") continue;
    if (String(entry.data.instantiation ?? "true").toLowerCase() === "false") continue;
    const name = String(entry.data.name ?? "");
    if (name.startsWith("fdm_") || /@base$/i.test(name)) continue;
    let flat: Record<string, unknown>;
    try { flat = flattenByName(name, index, new Set(), flattenMemo); } catch { continue; }
    const rank = printerName ? matchesPrinter(flat, targetPreset, printerName) : 0;
    if (rank < 0) continue;
    if (requiredVariant) {
      const variants = Array.isArray(flat.filament_extruder_variant) ? flat.filament_extruder_variant.map(String) : [];
      if (!variants.includes(requiredVariant)) continue;
    }
    compatibleSystemLeaves.push({ entry, flat, rank, nameLen: name.length });
  }
  compatibleSystemLeaves.sort((a, b) => a.rank - b.rank || a.nameLen - b.nameLen || String(a.entry.data.name).localeCompare(String(b.entry.data.name)));

  let userPresetOverrides: Record<string, unknown> | undefined;
  let searchBase = spec.basePreset?.trim();
  if (searchBase) {
    const userChain: Record<string, unknown>[] = [];
    const visited = new Set<string>();
    let cursor: string | undefined = searchBase;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const direct = entries.find(e => String(e.data.name) === cursor);
      if (!direct || direct.source !== "user") break;
      userChain.push(direct.data);
      cursor = typeof direct.data.inherits === "string" ? direct.data.inherits.trim() || undefined : undefined;
    }
    if (userChain.length > 0) {
      userPresetOverrides = {};
      for (const layer of userChain.reverse()) {
        Object.assign(userPresetOverrides, layer);
      }
      delete userPresetOverrides.name;
      delete userPresetOverrides.inherits;
      delete userPresetOverrides.from;
      delete userPresetOverrides.version;
      delete userPresetOverrides.filament_settings_id;
      searchBase = cursor;
    }
  }

  const pickSystemLeaf = (predicate: (entry: IndexedFilament, flat: Record<string, unknown>) => boolean): { entry: IndexedFilament; flat: Record<string, unknown> } | undefined => {
    for (const candidate of compatibleSystemLeaves) {
      if (predicate(candidate.entry, candidate.flat)) return candidate;
    }
    return undefined;
  };

  const explicitBase = spec.basePreset?.trim();
  let resolved: { entry: IndexedFilament; flat: Record<string, unknown> } | undefined;
  if (searchBase) {
    const bare = cleanDisplayName(searchBase).toLowerCase();
    resolved = pickSystemLeaf(e => String(e.data.name) === searchBase);
    if (!resolved) resolved = pickSystemLeaf(e => cleanDisplayName(String(e.data.name)).toLowerCase() === bare);
  }
  if (explicitBase && !resolved) {
    throw new Error(
      `Requested base preset "${explicitBase}" is not installed or not compatible with ${targetPreset ?? options.model ?? options.slicerType}. Choose an installed preset or clear basePreset to resolve by material family.`
    );
  }
  // A tagged, named profile (especially a release material) can share
  // the tray's base type with an unrelated structural preset.
  if(!resolved && !spec.filamentId && spec.reportedFeed?.filamentId){
    const named=labelledProduct(spec.name,catalog())??labelledProduct(spec.material,catalog());
    if(named && named.id===spec.reportedFeed.filamentId){
      resolved=pickSystemLeaf((_,flat)=>str(flat.filament_id)?.toUpperCase()===named.id);
      if(!resolved && (named.role==="support"||named.role==="foam"))
        throw new Error("No matching "+named.grade+" preset is installed for this nozzle. Choose its starting recipe in Filament Library.");
    }
  }
  if (!resolved && spec.filamentId?.trim()) {
    const wantedId = spec.filamentId.trim().toUpperCase();
    resolved = pickSystemLeaf((_, flat) => str(flat.filament_id)?.toUpperCase() === wantedId);
  }
  if (!resolved) {
    const mat = spec.material.trim().toUpperCase();
    const wantsTranslucent = spec.opacity === "translucent" || spec.opacity === "clear";
    if (wantsTranslucent) {
      resolved = pickSystemLeaf((e, flat) =>
        str(flat.filament_type)?.toUpperCase() === mat && /translucent/i.test(String(e.data.name))
      );
    }
    if (!resolved) {
      resolved = pickSystemLeaf((e, flat) =>
        str(flat.filament_type)?.toUpperCase() === mat && /^Generic\b/i.test(String(e.data.name))
      );
    }
    if (!resolved) {
      resolved = pickSystemLeaf((_, flat) => str(flat.filament_type)?.toUpperCase() === mat);
    }
  }

  if (!resolved) {
    // Resolve labelled variants with the same matcher that selected the
    // preset for the library. Consider only leaves already filtered by the
    // actual machine and nozzle, including the flow variant.
    const available: FilamentPresetSummary[] = compatibleSystemLeaves.map(({entry,flat})=>{
      const id=String(entry.data.name);
      const displayName=cleanDisplayName(id);
      return {id,displayName,source:"system",material:str(flat.filament_type)??displayName,
        vendor:str(flat.filament_vendor)??"",defaultOpacity:filamentOpacity(undefined,displayName),settings:{}};
    });
    const {matchedPreset}=matchFilamentPreset(available,spec);
    if (matchedPreset) resolved=pickSystemLeaf(e=>String(e.data.name)===matchedPreset.id);
    // A custom declaration can use a related recipe explicitly assigned
    // to this feeder. Don't invent an unrelated recipe when none exists.
    if (!resolved && spec.reportedFeed?.filamentId) {
      const configured=spec.reportedFeed.filamentId.toUpperCase();
      resolved=pickSystemLeaf((entry,flat)=>{
        if (str(flat.filament_id)?.toUpperCase()!==configured) return false;
        const material=str(flat.filament_type);
        if(!material)return false;
        const loaded=[{material,filamentId:configured,name:cleanDisplayName(String(entry.data.name))}];
        return feedClasses({loaded,sparesOnHand:[{...spec,source:"manual"}]},catalog()).indices[0].length>0;
      });
    }
    // For third-party engineering stock without an explicit basePreset, allow a
    // bounded chemically-related carrier leaf ONLY when the caller supplies
    // custom thermal metadata (never invent process temps from another family).
    if (!resolved && !explicitBase && (spec.settings?.nozzleTemp !== undefined || spec.settings?.nozzleTempInitial !== undefined)) {
      const carriers = carrierFamiliesForThirdParty(spec.material, spec.name);
      for (const carrier of carriers) {
        resolved =
          pickSystemLeaf((e, flat) => str(flat.filament_type)?.toUpperCase() === carrier && /^Generic\b/i.test(String(e.data.name))) ??
          pickSystemLeaf((_, flat) => str(flat.filament_type)?.toUpperCase() === carrier);
        if (resolved) break;
      }
    }
  }

  if (!resolved) {
    throw new Error(
      `No compatible slicer filament preset found for "${spec.name}" (${spec.material}${spec.basePreset ? `, base "${spec.basePreset}"` : ""}) on ${targetPreset ?? options.model ?? options.slicerType}.`
    );
  }

  const baseLeafName = String(resolved.entry.data.name);
  const baseFlat = resolved.flat;
  const opacity: FilamentOpacity = spec.opacity ?? filamentOpacity(spec.colour, `${spec.name} ${spec.basePreset ?? ""}`);
  const colour = colourWithOpacity(spec.colour, opacity);

  // For Bambu-compatible CLI, write a clean overlay inheriting from the BBL leaf (flattenForCli flattens it).
  // For generic OrcaSlicer, write a fully flattened self-contained User JSON because Orca CLI doesn't resolve `inherits`.
  const overlay: Record<string, unknown> = bambuRoute
    ? {
        ...(userPresetOverrides ?? {}),
        type: "filament",
        from: "User",
        inherits: baseLeafName,
        name: spec.name.trim(),
        filament_settings_id: [spec.name.trim()],
        filament_type: [feedType],
        ...(spec.vendor?.trim() ? { filament_vendor: [spec.vendor.trim()] } : {}),
        ...(spec.filamentId?.trim() ? { filament_id: spec.filamentId.trim() } : {}),
        filament_colour: [colour],
        default_filament_colour: [colour],
      }
    : {
        ...baseFlat,
        ...(userPresetOverrides ?? {}),
        type: "filament",
        from: "User",
        name: spec.name.trim(),
        filament_settings_id: [spec.name.trim()],
        filament_type: [feedType],
        ...(spec.vendor?.trim() ? { filament_vendor: [spec.vendor.trim()] } : {}),
        ...(spec.filamentId?.trim() ? { filament_id: spec.filamentId.trim() } : {}),
        filament_colour: [colour],
        default_filament_colour: [colour],
      };
  if (!bambuRoute) {
    delete overlay.inherits;
    delete overlay.instantiation;
  }

  // A preset can hold one value per nozzle, and only the first is listed. An
  // unchanged value must leave the others alone: the X2D's Bowden nozzle
  // retracts 3 mm where its direct nozzle retracts 0.4 mm.
  const PER_NOZZLE = new Set(["filament_retraction_length", "filament_retraction_speed", "filament_z_hop",
    "filament_wipe_distance", "filament_dev_ams_drying_temperature", "filament_dev_ams_drying_time"]);
  const applyKey = (key: string, value: string) => {
    const existing = overlay[key] ?? baseFlat[key];
    if (!Array.isArray(existing) || existing.length < 2) { overlay[key] = [value]; return; }
    const first = Number.parseFloat(String(existing[0])), next = Number.parseFloat(value);
    const same = (v: unknown) => String(v) === value || Number.parseFloat(String(v)) === next;
    if (same(existing[0])) return;
    if (PER_NOZZLE.has(key)) {
      overlay[key] = existing.map(v => String(v) === String(existing[0]) ? value : v);
    } else if (key === "filament_max_volumetric_speed" && first > 0 && next > 0) {
      // A high-flow nozzle keeps its share of the new limit, bounded by the valid MVS ceiling.
      overlay[key] = existing.map(v => {
        const own = Number.parseFloat(String(v));
        if (!Number.isFinite(own)) return value;
        const scaled = Number((own * next / first).toFixed(2));
        assertRange(scaled, "maxVolumetricSpeed (scaled nozzle variant)", 0.5, 100);
        return String(scaled);
      });
    } else overlay[key] = Array(existing.length).fill(value);
  };

  const s = spec.settings ?? {};
  const setNum = (key: string, value: number | undefined | null, suffix = "") => {
    if (value === undefined) return;
    if (value === null) { applyKey(key, "nil"); return; }
    applyKey(key, `${value}${suffix}`);
  };
  const setBool = (key: string, value: boolean | undefined | null) => {
    if (value === undefined) return;
    if (value === null) { applyKey(key, "nil"); return; }
    applyKey(key, value ? "1" : "0");
  };

  setNum("nozzle_temperature_initial_layer", s.nozzleTempInitial);
  setNum("nozzle_temperature", s.nozzleTemp);
  setNum("nozzle_temperature_range_low", s.nozzleTempMin);
  setNum("nozzle_temperature_range_high", s.nozzleTempMax);
  setNum("textured_plate_temp_initial_layer", s.bedTempTexturedInitial);
  setNum("textured_plate_temp", s.bedTempTextured);
  setNum("hot_plate_temp_initial_layer", s.bedTempSmoothInitial);
  setNum("hot_plate_temp", s.bedTempSmooth);
  setNum("cool_plate_temp_initial_layer", s.bedTempCoolInitial);
  setNum("cool_plate_temp", s.bedTempCool);
  setNum("supertack_plate_temp_initial_layer", s.bedTempSuperTackInitial);
  setNum("supertack_plate_temp", s.bedTempSuperTack);
  setNum("eng_plate_temp_initial_layer", s.bedTempEngInitial);
  setNum("eng_plate_temp", s.bedTempEng);
  setNum("chamber_temperatures", s.chamberTemp);
  setNum("temperature_vitrification", s.softeningTemp);

  setNum("filament_flow_ratio", s.flowRatio);
  setNum("filament_max_volumetric_speed", s.maxVolumetricSpeed);
  if (s.pressureAdvance !== undefined) {
    if (s.pressureAdvance === null) {
      applyKey("enable_pressure_advance", "0");
    } else {
      applyKey("enable_pressure_advance", "1");
      applyKey("pressure_advance", String(s.pressureAdvance));
    }
  }
  setNum("filament_diameter", s.diameterMm);
  setNum("filament_density", s.density);
  setNum("filament_shrink", s.shrinkagePct, "%");
  setNum("filament_cost", s.costPerKg);

  setNum("fan_min_speed", s.fanMinSpeed);
  setNum("fan_max_speed", s.fanMaxSpeed);
  setNum("close_fan_the_first_x_layers", s.noCoolingFirstLayers);
  setNum("full_fan_speed_layer", s.fullFanSpeedLayer);
  setNum("slow_down_layer_time", s.slowDownLayerTime);
  setNum("slow_down_min_speed", s.slowDownMinSpeed);
  setNum("overhang_fan_speed", s.overhangFanSpeed);
  setNum("additional_cooling_fan_speed", s.auxFanSpeed);
  setNum("during_print_exhaust_fan_speed", s.exhaustFanSpeed);

  setNum("filament_retraction_length", s.retractionLength);
  setNum("filament_retraction_speed", s.retractionSpeed);
  setNum("filament_z_hop", s.zHop);
  setBool("filament_wipe", s.wipe);
  setNum("filament_wipe_distance", s.wipeDistance);

  if (s.dryingTemp !== undefined && s.dryingTemp !== null) {
    applyKey("filament_dev_ams_drying_temperature", String(s.dryingTemp));
  }
  if (s.dryingHours !== undefined && s.dryingHours !== null) {
    applyKey("filament_dev_ams_drying_time", String(s.dryingHours));
  }
  if (s.requiredNozzleHrc !== undefined && s.requiredNozzleHrc !== null) {
    applyKey("required_nozzle_HRC", String(s.requiredNozzleHrc));
  }

  const effectiveDiameter=numAt(overlay.filament_diameter??baseFlat.filament_diameter,0);
  if(intendedDiameter && effectiveDiameter && (intendedDiameter>2.5)!==(effectiveDiameter>2.5))
    throw new Error("This "+intendedDiameter+" mm filament cannot use a "+effectiveDiameter+" mm fallback. Select a matching tool and recipe.");
  // Mapping a library grade to a broader feeder or carrier leaf changes Studio's
  // metadata. Never use that alias to widen a declared thermal range.
  const libraryClass=normalizeMaterial(spec.material), feedClass=normalizeMaterial(feedType);
  if(normalizeModel(options.model) && libraryClass){
    const variant=requiredVariant && Array.isArray(baseFlat.filament_extruder_variant)
      ? Math.max(0,baseFlat.filament_extruder_variant.indexOf(requiredVariant)) : 0;
    for(const field of ["nozzle_temperature_initial_layer","nozzle_temperature"]){
      const value=numAt(overlay[field]??baseFlat[field],variant);
      if(value===undefined)continue;
      validateTemperature("nozzle",value,options.model!,[libraryClass]);
      if(spec.reportedFeed && feedClass && libraryClass!==feedClass){
        try {validateTemperature("nozzle",value,options.model!,[feedClass]);}
        catch(error) {
          throw new Error((error instanceof Error?error.message:"Check the reported material.")+
            " The feed reports "+feedType+". Assign the exact "+spec.material+" grade to that slot or select a recipe within both ranges.");
        }
      }
    }
  }

  await fs.promises.mkdir(options.tempDir, { recursive: true });
  const serialized = JSON.stringify(overlay, null, 2);
  const hash = crypto.createHash("sha256").update(serialized).digest("hex").slice(0, 16);
  const safe = spec.name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48) || "filament";
  const filePath = path.join(options.tempDir, `custom-filament-${safe}-${hash}.json`);
  const partial = `${filePath}.${crypto.randomUUID()}.partial`;
  await fs.promises.writeFile(partial, serialized, "utf8");
  await fs.promises.rename(partial, filePath);
  const variantIdx =
    requiredVariant && Array.isArray(baseFlat.filament_extruder_variant)
      ? Math.max(0, baseFlat.filament_extruder_variant.indexOf(requiredVariant))
      : 0;
  const baseNozzleTemp = numAt(baseFlat.nozzle_temperature, variantIdx);
  const baseMaxVolumetricSpeed = numAt(baseFlat.filament_max_volumetric_speed, variantIdx);
  const effectiveCustomNozzleTemp = numAt(overlay.nozzle_temperature ?? baseFlat.nozzle_temperature, variantIdx);
  const effectiveCustomMaxVolumetricSpeed = numAt(
    overlay.filament_max_volumetric_speed ?? baseFlat.filament_max_volumetric_speed,
    variantIdx
  );
  const provenance: FilamentProvenanceHint = {
    filamentIndex: options.filamentIndex ?? 0,
    name: spec.name.trim(),
    material: spec.material.trim(),
    basePreset: baseLeafName,
    ...(baseNozzleTemp !== undefined ? { baseNozzleTemp } : {}),
    ...(effectiveCustomNozzleTemp !== undefined ? { customNozzleTemp: effectiveCustomNozzleTemp } : {}),
    ...(baseMaxVolumetricSpeed !== undefined ? { baseMaxVolumetricSpeed } : {}),
    ...(effectiveCustomMaxVolumetricSpeed !== undefined ? { customMaxVolumetricSpeed: effectiveCustomMaxVolumetricSpeed } : {}),
    ...(s.nozzleTempMin !== undefined && s.nozzleTempMax !== undefined ? { customNozzleTempRange: [s.nozzleTempMin, s.nozzleTempMax] as [number, number] } : {}),
  };
  return { filePath, baseLeafName, colour, opacity, provenance };
}

export const FILAMENT_SLICER_SETTINGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    nozzleTempInitial: { type: "integer", minimum: 1, maximum: 350 },
    nozzleTemp: { type: "integer", minimum: 1, maximum: 350 },
    nozzleTempMin: { type: "integer", minimum: 1, maximum: 500 },
    nozzleTempMax: { type: "integer", minimum: 1, maximum: 500 },
    bedTempTexturedInitial: { type: "integer", minimum: 0, maximum: 150 },
    bedTempTextured: { type: "integer", minimum: 0, maximum: 150 },
    bedTempSmoothInitial: { type: "integer", minimum: 0, maximum: 150 },
    bedTempSmooth: { type: "integer", minimum: 0, maximum: 150 },
    bedTempCoolInitial: { type: "integer", minimum: 0, maximum: 150 },
    bedTempCool: { type: "integer", minimum: 0, maximum: 150 },
    bedTempSuperTackInitial: { type: "integer", minimum: 0, maximum: 150 },
    bedTempSuperTack: { type: "integer", minimum: 0, maximum: 150 },
    bedTempEngInitial: { type: "integer", minimum: 0, maximum: 150 },
    bedTempEng: { type: "integer", minimum: 0, maximum: 150 },
    chamberTemp: { type: "integer", minimum: 0, maximum: 100 },
    softeningTemp: { type: "integer", minimum: 20, maximum: 300 },
    flowRatio: { type: "number", minimum: 0.5, maximum: 1.5 },
    maxVolumetricSpeed: { type: "number", minimum: 0.5, maximum: 100 },
    pressureAdvance: { type: ["number", "null"], minimum: 0, maximum: 2 },
    diameterMm: { type: "number", minimum: 1.5, maximum: 3.0 },
    density: { type: "number", minimum: 0.5, maximum: 5.0 },
    shrinkagePct: { type: "number", minimum: 80, maximum: 120 },
    costPerKg: { type: "number", minimum: 0, maximum: 10000 },
    fanMinSpeed: { type: "integer", minimum: 0, maximum: 100 },
    fanMaxSpeed: { type: "integer", minimum: 0, maximum: 100 },
    noCoolingFirstLayers: { type: "integer", minimum: 0, maximum: 100 },
    fullFanSpeedLayer: { type: "integer", minimum: 0, maximum: 100 },
    slowDownLayerTime: { type: "number", minimum: 0, maximum: 300 },
    slowDownMinSpeed: { type: "number", minimum: 1, maximum: 500 },
    overhangFanSpeed: { type: "integer", minimum: 0, maximum: 100 },
    auxFanSpeed: { type: "integer", minimum: 0, maximum: 100 },
    exhaustFanSpeed: { type: "integer", minimum: 0, maximum: 100 },
    retractionLength: { type: ["number", "null"], minimum: 0, maximum: 15 },
    retractionSpeed: { type: ["number", "null"], minimum: 1, maximum: 150 },
    zHop: { type: ["number", "null"], minimum: 0, maximum: 10 },
    wipe: { type: ["boolean", "null"] },
    wipeDistance: { type: ["number", "null"], minimum: 0, maximum: 20 },
    dryingTemp: { type: ["integer", "null"], minimum: 30, maximum: 120 },
    dryingHours: { type: ["integer", "null"], minimum: 1, maximum: 72 },
    requiredNozzleHrc: { type: ["integer", "null"], minimum: 0, maximum: 100 },
  },
} as const;

export const CUSTOM_FILAMENT_SPEC_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "material"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 120 },
    reportedFeed: {
      type:"object", additionalProperties:false, required:["material"],
      description:"Feed from the printer proposal, when known. The slice uses its exact reported type only after checking the declared library material.",
      properties:{
        material:{type:"string",minLength:1,maxLength:128},filamentId:{type:"string",maxLength:128},
        name:{type:"string",minLength:1,maxLength:256},nameSource:{type:"string",enum:["manual","rfid"]},
        profileSource:{type:"string",enum:["rfid"]},
      },
    },
    basePreset: { type: "string", minLength: 1, maxLength: 200 },
    vendor: { type: "string", minLength: 1, maxLength: 80 },
    material: { type: "string", minLength: 1, maxLength: 48 },
    filamentId: { type: "string", maxLength: 32 },
    colour: { type: "string", pattern: "^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$" },
    opacity: { type: "string", enum: ["opaque", "translucent", "clear"] },
    settings: FILAMENT_SLICER_SETTINGS_SCHEMA,
  },
} as const;

export interface FilamentPresetMatch {
  material: string;
  finish?: string;
  vendor?: string;
  opacity?: FilamentOpacity;
  basePreset?: string;
}

const MATCH_CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const MATCH_OPACITIES = new Set<FilamentOpacity>(["opaque", "translucent", "clear"]);
const MATCH_KEYS = new Set(["material", "finish", "vendor", "opacity", "basePreset"]);
const SPECIAL_BLEND_TOKENS = new Set([
  "SILK", "WOOD", "GLOW", "MARBLE", "AERO", "MATTE", "TRANSLUCENT", "HF", "SPARKLE",
]);

function readMatchString(value: unknown, field: string, maxLen: number, required = false): string | undefined {
  if (value === undefined) {
    if (required) throw new Error(`match.${field} must be a non-empty string.`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`match.${field} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw new Error(`match.${field} must be a non-empty string.`);
    return undefined;
  }
  if (trimmed.length > maxLen) throw new Error(`match.${field} must be at most ${maxLen} characters.`);
  if (MATCH_CONTROL_CHARS.test(trimmed)) throw new Error(`match.${field} cannot contain control characters.`);
  return trimmed;
}

/** Validate the optional `match` object passed to `counterpart_filament_presets`. */
export function parseFilamentPresetMatch(raw: unknown): FilamentPresetMatch | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("match must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!MATCH_KEYS.has(key)) throw new Error(`Unknown match property: ${key}`);
  }
  const material = readMatchString(obj.material, "material", 48, true)!;
  const finish = readMatchString(obj.finish, "finish", 48);
  const vendor = readMatchString(obj.vendor, "vendor", 64);
  const basePreset = readMatchString(obj.basePreset, "basePreset", 200);
  let opacity: FilamentOpacity | undefined;
  if (obj.opacity !== undefined) {
    if (typeof obj.opacity !== "string" || !MATCH_OPACITIES.has(obj.opacity as FilamentOpacity)) {
      throw new Error("match.opacity must be opaque, translucent, or clear.");
    }
    opacity = obj.opacity as FilamentOpacity;
  }
  return {
    material,
    ...(finish ? { finish } : {}),
    ...(vendor ? { vendor } : {}),
    ...(opacity ? { opacity } : {}),
    ...(basePreset ? { basePreset } : {}),
  };
}

function presetPolymerFamily(material: string): string {
  const cleaned = material.trim().toUpperCase().replace(/\s+/g, " ");
  const reinforced = /^(PLA|PET[- ]?G|ABS|ASA|PCTG|PET|PP|PE|PC|PPA|PPS|PA(?:6|11|12|46|66|610|612|HT)?|NYLON)[- +]?(CF|GF)(?:\d{1,2}%?)?\b/.exec(cleaned);
  if (reinforced) return canonicalPolymer(reinforced[1].replace(/^PET[- ]?G$/, "PETG")) + "-" + reinforced[2];
  if (/^PLA\b/.test(cleaned) || cleaned === "PLA+") return "PLA";
  if (/^PET[- ]?G\b/.test(cleaned) || cleaned === "PETG+" || cleaned === "PET-G+") return "PETG";
  if (/^TPU\b/.test(cleaned)) return "TPU";
  if (/^ABS\b/.test(cleaned)) return "ABS";
  if (/^ASA\b/.test(cleaned)) return "ASA";
  if (/^(PA|PA6|PA12|PAHT|NYLON)\b/.test(cleaned)) return "PA";
  if (/^PC\b/.test(cleaned)) return "PC";
  if (/^PVA\b/.test(cleaned)) return "PVA";
  if (/^BVOH\b/.test(cleaned)) return "BVOH";
  if (/^HIPS\b/.test(cleaned)) return "HIPS";
  if (/^PP\b/.test(cleaned)) return "PP";
  return cleaned;
}

function matchTokens(text: string): string[] {
  const normalized = text
    .toUpperCase()
    .replace(/\bPET[- ]G\b/g, "PETG")
    .replace(/\b(CF|GF)([1-9]\d?)%?\b/g, "$1 $2")
    .replace(/\b([1-9]\d?)%?(CF|GF)\b/g, "$1 $2")
    .replace(/\b(PA|NYLON)[ -](6|11|12|46|66|610|612|HT)\b/g,"PA$2")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\bCARBON FIB(?:ER|RE)\b/g, "CF")
    .replace(/\bGLASS FIB(?:ER|RE)\b/g, "GF")
    .replace(/\bHIGH FLOW\b/g, "HF")
    .replace(/\bTPU\s+(?:FOR\s+)?AMS\b/g, "TPU 68D");
  return normalized ? normalized.split(" ") : [];
}

const KNOWN_POLYMER_TOKEN = /^(?:PPA|PPS|PPSU|PETG|PCTG|EVA|PE|PEBA|HDPE|LDPE|PHA|PLA|ABS|ASA|TPU|TPEE|TPC|TPE|PVB|PVA|BVOH|HIPS|PP|POM|PET|PBT|PEEK|PEKK|PEI|PVDF|PA(?:6|11|12|46|66|610|612|HT)?|PC|NYLON)$/;

const THIRD_PARTY_CARRIERS: Readonly<Record<string, readonly string[]>> = {
  PCTG: ["PCTG", "PETG"],
  "PCTG-ESD": ["PCTG", "PETG"],
  "PCTG-CF": ["PCTG-CF", "PETG-CF", "PETG"],
  "PCTG-GF": ["PCTG-GF", "PETG-CF", "PETG"],
  TPE: ["TPE", "TPU"],
  TPEE: ["TPE", "TPU"],
  TPC: ["TPE", "TPU"],
  PEBA: ["PEBA", "TPU"],
  "PC-PBT": ["PC-PBT", "PC"],
  "PLA-HT": ["PLA-HT", "PLA"],
  HDPE: ["HDPE", "PE"],
  LDPE: ["LDPE", "PE"],
  "HDPE-CF": ["HDPE-CF", "PE-CF"],
};

function carrierFamiliesForThirdParty(material: string, name?: string): readonly string[] {
  const all = catalog();
  const id = identity(material, all);
  const byName = name ? identity(name, all) : undefined;
  if (id.role === "support" || id.role === "foam" || byName?.role === "support" || byName?.role === "foam") {
    return [];
  }
  const key = (id.polymer ?? normalizeMaterial(material) ?? material.trim().toUpperCase()).toUpperCase();
  return THIRD_PARTY_CARRIERS[key] ?? [];
}

function supportMaterialCode(text: string): "SUPPORT-PLA" | "SUPPORT-PA" | undefined {
  const upper = text.trim().toUpperCase().replace(/^BAMBU(?: LAB)?\s+/, "").replace(/^GENERIC\s+/, "");
  if (
    upper === "SUPPORT-PLA" ||
    /\bSUPPORT(?: FOR)?[\s-]+(?:PLA(?:[ /]+PETG)?|W)\b/.test(upper) ||
    /\bPLA(?:[ /]+PETG)?[\s-]+SUPPORT\b/.test(upper)
  ) return "SUPPORT-PLA";
  if (
    upper === "SUPPORT-PA" ||
    /\bSUPPORT(?: FOR)?[\s-]+(?:PA(?:[ /]+PET)?|G)\b/.test(upper) ||
    /\bPA(?:[ /]+PET)?[\s-]+SUPPORT\b/.test(upper)
  ) return "SUPPORT-PA";
  return undefined;
}

function canonicalPolymer(token: string): string {
  if (token === "HDPE" || token === "LDPE") return "PE";
  if (token === "NYLON" || /^PA(?:6|11|12|46|66|610|612|HT)$/.test(token)) return "PA";
  return token;
}

function samePolymerSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

/**
 * Resolve a spool label's material, finish, vendor, opacity, and optional basePreset hint
 * against the installed slicer preset catalog.
 */
export function matchFilamentPreset(
  presets: readonly FilamentPresetSummary[],
  match: FilamentPresetMatch,
): { matchedMaterial?: string; matchedPreset?: FilamentPresetSummary } {
  const rawLabel = [match.material, match.finish].filter(Boolean).join(" ");
  const tokens = matchTokens(rawLabel);
  const supportCode = supportMaterialCode(rawLabel);
  const isSupport = supportCode !== undefined || tokens.includes("SUPPORT");
  const reinforcement = tokens.find(t => t === "CF" || t === "GF");
  const knownList = tokens.filter(t => KNOWN_POLYMER_TOKEN.test(t));
  const polymer = knownList[0] ?? tokens.find(t => t && t !== "CF" && t !== "GF");
  if (!isSupport && (!polymer || !/[A-Z]/.test(polymer))) return {};

  const requestedPolymers = new Set(knownList.map(canonicalPolymer));
  const canonicalKnown = [...new Set(knownList.map(t => (t === "NYLON" ? "PA" : t)))];
  const basePolymer = canonicalKnown.length > 0 ? canonicalKnown.join("-") : (polymer ?? "");
  const matchedMaterial = isSupport
    ? (supportCode ?? (knownList.length > 0 ? basePolymer : match.material.trim()))
    : reinforcement
      ? `${basePolymer}-${reinforcement}`
      : knownList.length > 0
        ? basePolymer
        : match.material.trim();
  const family = isSupport ? (supportCode ?? presetPolymerFamily(matchedMaterial)) : presetPolymerFamily(matchedMaterial);
  const polymerTokenSet = new Set(
    isSupport
      ? ["SUPPORT", "FOR"]
      : knownList.length > 0
        ? knownList.filter(t => !/^PA(?:6|12|HT)$/.test(t))
        : [polymer!],
  );
  const variants = new Set(tokens.filter(t => !polymerTokenSet.has(t)));
  const hardness = tokens.find(t => /^\d{2,3}[AD]$/.test(t));
  if (
    match.opacity === "translucent" ||
    match.opacity === "clear" ||
    (match.opacity !== "opaque" && (variants.has("CLEAR") || variants.has("TRANSPARENT")))
  ) {
    variants.add("TRANSLUCENT");
  }

  let best: FilamentPresetSummary | undefined;
  let score = -Infinity;
  for (const preset of presets) {
    const presetText = [preset.material, preset.displayName, preset.id.split("@")[0]].join(" ");
    const tags = matchTokens(presetText);
    if ((tags.includes("CLEAR") || tags.includes("TRANSPARENT")) && !tags.includes("TRANSLUCENT")) {
      tags.push("TRANSLUCENT");
    }
    if ((tags.includes("HDPE") && tokens.includes("LDPE")) ||
        (tags.includes("LDPE") && tokens.includes("HDPE"))) continue;
    const presetSupportCode = supportMaterialCode(presetText);
    const presetIsSupport = presetSupportCode !== undefined || tags.includes("SUPPORT");
    if (isSupport !== presetIsSupport) continue;
    const presetPolymers = new Set(tags.filter(t => KNOWN_POLYMER_TOKEN.test(t)).map(canonicalPolymer));
    if (isSupport) {
      if (supportCode) {
        if (presetSupportCode !== supportCode) continue;
      } else {
        if (presetSupportCode !== undefined) continue;
        if (requestedPolymers.size > 0 && !samePolymerSet(requestedPolymers, presetPolymers)) continue;
        if (requestedPolymers.size === 0 && (presetPolymers.size > 0 || presetPolymerFamily(preset.material) !== family)) continue;
      }
    } else {
      const fibre = tags.find(t => t === "CF" || t === "GF");
      if (fibre !== reinforcement) continue;
      if (requestedPolymers.size > 0) {
        if (!samePolymerSet(requestedPolymers, presetPolymers)) continue;
      } else {
        if (presetPolymers.size > 0) continue;
        const presetMatTokens = matchTokens(preset.material);
        const presetPolymer = presetMatTokens.find(t => t !== "CF" && t !== "GF") ?? preset.material;
        const presetFamily = presetPolymerFamily(fibre ? `${presetPolymer}-${fibre}` : preset.material);
        if (presetFamily !== family) continue;
      }
    }
    if (hardness && tags.some(t => /^\d{2,3}[AD]$/.test(t) && t !== hardness)) continue;
    if (tags.some(t => SPECIAL_BLEND_TOKENS.has(t) && !variants.has(t))) continue;
    if ((preset.defaultOpacity === "translucent" || preset.defaultOpacity === "clear") && !tags.includes("TRANSLUCENT")) {
      tags.push("TRANSLUCENT");
    }

    const hits = [...variants].filter(t => tags.includes(t)).length;
    const extraSupportPolymer = isSupport && tags.some(t => KNOWN_POLYMER_TOKEN.test(t) && !variants.has(t));
    const vendorTokens = matchTokens(preset.vendor);
    const plain = tags.includes("BASIC") || matchTokens(preset.displayName).every(t => ["GENERIC", ...vendorTokens, ...tokens].includes(t));
    const rank =
      hits * 100 -
      Number(extraSupportPolymer) * 20 +
      Number(Boolean(match.basePreset) && preset.id === match.basePreset) * 40 +
      Number(plain) * 10 +
      Number(Boolean(match.opacity) && preset.defaultOpacity === match.opacity) * 8 +
      Number(Boolean(match.vendor) && preset.vendor.toUpperCase() === match.vendor!.toUpperCase()) * 5 +
      Number(tags.includes("GENERIC")) * 2 +
      Number(preset.source === "system");
    if (rank > score) {
      best = preset;
      score = rank;
    }
  }
  return { matchedMaterial, ...(best ? { matchedPreset: best } : {}) };
}

export const FILAMENT_PRESET_MATCH_INPUT_SCHEMA = {
  type: "object",
  description: "Optional filament label evidence to resolve a canonical material code and best installed slicer preset.",
  additionalProperties: false,
  required: ["material"],
  properties: {
    material: { type: "string", minLength: 1, maxLength: 48 },
    finish: { type: "string", maxLength: 48 },
    vendor: { type: "string", maxLength: 64 },
    opacity: { type: "string", enum: ["opaque", "translucent", "clear"] },
    basePreset: { type: "string", maxLength: 200 },
  },
} as const;

const FILAMENT_PRESET_SUMMARY_SCHEMA = {
  type: "object",
  required: ["id", "displayName", "vendor", "material", "source", "defaultOpacity", "settings"],
  properties: {
    id: { type: "string" },
    displayName: { type: "string" },
    vendor: { type: "string" },
    material: { type: "string" },
    source: { type: "string", enum: ["system", "user"] },
    inherits: { type: "string" },
    filamentId: { type: "string" },
    defaultColour: { type: "string" },
    defaultOpacity: { type: "string", enum: ["opaque", "translucent", "clear"] },
    settings: FILAMENT_SLICER_SETTINGS_SCHEMA,
  },
} as const;

export const FILAMENT_PRESETS_OUTPUT_SCHEMA = {
  type: "object",
  required: ["contract", "slicer", "presets"],
  properties: {
    contract: { type: "string", const: COUNTERPART_CONTRACT },
    slicer: { type: "string" },
    model: { type: "string" },
    nozzleDiameter: { type: "string" },
    presets: {
      type: "array",
      items: FILAMENT_PRESET_SUMMARY_SCHEMA,
    },
    matchedMaterial: { type: "string" },
    matchedPreset: FILAMENT_PRESET_SUMMARY_SCHEMA,
  },
} as const;
