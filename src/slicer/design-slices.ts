import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const GOAL_OR_TRIAL_RE = /^[a-z0-9-]{1,48}$/;
const INFILL_PCT_RE = /^(100|[1-9]?[0-9])%$/;
const SAFE_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const QUALITIES = new Set(["draft", "standard", "fine"]);
const STRENGTHS = new Set(["standard", "strong", "max"]);
const SUPPORT_TYPES = new Set(["normal(auto)", "tree(auto)"]);
const VALID_NOZZLE_DIAMETERS = new Set([0.2, 0.4, 0.6, 0.8]);

export interface DesignSliceProcessIntent {
  goals: string[];
  clear_slots?: number[];
  direction_deg?: number;
  trial?: string;
}

export interface DesignSliceSlicer {
  wallLoops?: number;
  layerHeightMm?: number;
  sparseInfillDensity?: string;
  quality?: "draft" | "fine" | "standard";
  strength?: "standard" | "strong" | "max";
  enableSupport?: boolean;
  supportType?: "normal(auto)" | "tree(auto)";
  processIntent?: DesignSliceProcessIntent;
}

export interface DesignSliceMachine {
  model?: string;
  nozzleDiameterMm?: number;
}

export interface DesignSliceRecord {
  version: 1;
  sourceSha256: string;
  plateIndex: number;
  slicer: DesignSliceSlicer;
  machine?: DesignSliceMachine;
}

export interface CapturedDesignSliceSource {
  outputPath: string;
  stlPath: string;
  sourceSha256: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

interface StatHashEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  sha256: string;
}

const HASH_CACHE_MAX = 64;
const sourceHashCache = new Map<string, StatHashEntry>();

function designSlicesOutputPath(): string | undefined {
  if (process.env.COUNTERPART_DESIGN_PASS !== "code") return undefined;
  const stockPath = process.env.COUNTERPART_PASS_STOCK?.trim();
  if (!stockPath) return undefined;
  return path.join(path.dirname(stockPath), "design-slices.ndjson");
}

function hashFileStream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function statAndHash(filePath: string): Promise<StatHashEntry | undefined> {
  let st: fs.Stats;
  try {
    st = await fsp.stat(filePath);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  const cached = sourceHashCache.get(filePath);
  if (
    cached &&
    cached.size === st.size &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.ino === st.ino
  ) {
    return cached;
  }
  let sha256: string;
  try {
    sha256 = await hashFileStream(filePath);
  } catch {
    return undefined;
  }
  const entry: StatHashEntry = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    ino: st.ino,
    sha256,
  };
  if (sourceHashCache.size >= HASH_CACHE_MAX) {
    const firstKey = sourceHashCache.keys().next().value;
    if (firstKey !== undefined) sourceHashCache.delete(firstKey);
  }
  sourceHashCache.set(filePath, entry);
  return entry;
}

/**
 * Captures the source file's SHA-256 prior to slicing, ONLY inside a scoped
 * Counterpart code design pass (`COUNTERPART_DESIGN_PASS==="code"` and
 * `COUNTERPART_PASS_STOCK` set) and never for cache_only/recipe_only probes.
 * Full slices with `section_probe` are captured normally.
 */
export async function captureDesignSliceSource(
  args: Record<string, unknown> | undefined,
): Promise<CapturedDesignSliceSource | undefined> {
  const outputPath = designSlicesOutputPath();
  if (!outputPath) return undefined;
  if (!args || args.recipe_only === true || args.cache_only === true) {
    return undefined;
  }
  const stlPath = typeof args.stl_path === "string" ? args.stl_path.trim() : "";
  if (!stlPath) return undefined;
  const hashed = await statAndHash(stlPath);
  if (!hashed) return undefined;
  return {
    outputPath,
    stlPath,
    sourceSha256: hashed.sha256,
    size: hashed.size,
    mtimeMs: hashed.mtimeMs,
    ctimeMs: hashed.ctimeMs,
    ino: hashed.ino,
  };
}

function parseProcessIntent(raw: unknown): DesignSliceProcessIntent | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.goals) || obj.goals.length < 1 || obj.goals.length > 6) return undefined;
  const goals: string[] = [];
  for (const g of obj.goals) {
    if (typeof g !== "string" || !GOAL_OR_TRIAL_RE.test(g)) return undefined;
    goals.push(g);
  }
  const out: DesignSliceProcessIntent = { goals };
  if (obj.clear_slots !== undefined) {
    if (!Array.isArray(obj.clear_slots) || obj.clear_slots.length < 1 || obj.clear_slots.length > 16) return undefined;
    const seen = new Set<number>();
    const slots: number[] = [];
    for (const s of obj.clear_slots) {
      if (typeof s !== "number" || !Number.isInteger(s) || s < 1 || s > 64 || seen.has(s)) return undefined;
      seen.add(s);
      slots.push(s);
    }
    out.clear_slots = slots;
  }
  if (obj.direction_deg !== undefined) {
    if (typeof obj.direction_deg !== "number" || !Number.isInteger(obj.direction_deg) || obj.direction_deg < 0 || obj.direction_deg > 179) {
      return undefined;
    }
    out.direction_deg = obj.direction_deg;
  }
  if (obj.trial !== undefined) {
    if (typeof obj.trial !== "string" || !GOAL_OR_TRIAL_RE.test(obj.trial)) return undefined;
    out.trial = obj.trial;
  }
  return out;
}

/**
 * Extracts ONLY explicit, recognized design-process inputs from `slice_stl` args
 * matching `printerSlicerSchema`. Never infers values from profiles or defaults.
 * Returns `{}` when no explicit design-process inputs were supplied.
 */
export function extractDesignSliceSlicer(args: Record<string, unknown> | undefined): DesignSliceSlicer {
  const slicer: DesignSliceSlicer = {};
  if (!args) return slicer;

  if (typeof args.wall_loops === "number" && Number.isInteger(args.wall_loops) && args.wall_loops >= 1 && args.wall_loops <= 20) {
    slicer.wallLoops = args.wall_loops;
  }
  if (typeof args.layer_height === "number" && Number.isFinite(args.layer_height) && args.layer_height >= 0.04 && args.layer_height <= 1.2) {
    slicer.layerHeightMm = args.layer_height;
  }
  if (typeof args.sparse_infill_density === "string") {
    const norm = args.sparse_infill_density.trim().replace(/\s*%\s*$/, "%");
    if (INFILL_PCT_RE.test(norm)) {
      slicer.sparseInfillDensity = norm;
    }
  }
  if (typeof args.quality === "string" && QUALITIES.has(args.quality)) {
    slicer.quality = args.quality as DesignSliceSlicer["quality"];
  }
  if (typeof args.strength === "string" && STRENGTHS.has(args.strength)) {
    slicer.strength = args.strength as DesignSliceSlicer["strength"];
  }
  if (typeof args.enable_support === "boolean") {
    slicer.enableSupport = args.enable_support;
  }
  if (typeof args.support_type === "string" && SUPPORT_TYPES.has(args.support_type)) {
    slicer.supportType = args.support_type as DesignSliceSlicer["supportType"];
  }
  if (args.process_intent !== undefined) {
    const intent = parseProcessIntent(args.process_intent);
    if (intent) slicer.processIntent = intent;
  }
  return slicer;
}

function sanitizeMachine(raw: DesignSliceMachine | undefined): DesignSliceMachine | undefined {
  if (!raw) return undefined;
  const out: DesignSliceMachine = {};
  if (typeof raw.model === "string") {
    const m = raw.model.trim().toLowerCase();
    if (m && SAFE_MODEL_RE.test(m)) out.model = m;
  }
  if (typeof raw.nozzleDiameterMm === "number" && VALID_NOZZLE_DIAMETERS.has(raw.nozzleDiameterMm)) {
    out.nozzleDiameterMm = raw.nozzleDiameterMm;
  }
  return out.model !== undefined || out.nozzleDiameterMm !== undefined ? out : undefined;
}

/**
 * Resolves zero-based plate indices for a completed slice.
 * - Explicit positive `slice_plate` -> `[slice_plate - 1]`.
 * - Omitted or `0` with `slicerResult.sliced_plates` -> every actual plate `id - 1`
 *   (only when every entry carries a valid positive integer `id`; never guesses partial order).
 * - Multi-plate `plate_count > 1` without `sliced_plates` -> `[]`.
 * - Single-plate / non-3MF default -> `[0]`.
 */
function resolvePlateIndices(
  args: Record<string, unknown> | undefined,
  slicerResult: unknown,
  slicerReport: { plate_count?: number } | undefined,
): number[] {
  const rawPlate = args?.slice_plate;
  if (rawPlate !== undefined) {
    const n = Number(rawPlate);
    if (!Number.isInteger(n) || n < 0) return [];
    if (n >= 1) return [n - 1];
  }
  if (slicerResult && typeof slicerResult === "object" && !Array.isArray(slicerResult)) {
    const plates = (slicerResult as Record<string, unknown>).sliced_plates;
    if (Array.isArray(plates) && plates.length > 0) {
      const seen = new Set<number>();
      const indices: number[] = [];
      for (const entry of plates) {
        if (!entry || typeof entry !== "object") return [];
        const id = (entry as Record<string, unknown>).id;
        if (typeof id !== "number" || !Number.isInteger(id) || id < 1) return [];
        const idx = id - 1;
        if (!seen.has(idx)) {
          seen.add(idx);
          indices.push(idx);
        }
      }
      return indices;
    }
  }
  if (slicerReport?.plate_count !== undefined && slicerReport.plate_count > 1) return [];
  return [0];
}

/**
 * Appends compact JSON line(s) to `design-slices.ndjson` (0600, O_NOFOLLOW) on
 * a completed scoped code-worker slice:
 * - Accepted slice (including full `section_probe` slices): writes explicit `slicer`
 *   fields (or `{}` when none were given) for every resolved plate.
 * - Refused / failed / `review_required` slice: writes an invalidation record with
 *   `slicer: {}` so an older trial cannot stand in for the rejected slice.
 * Never throws or modifies the MCP tool response.
 */
export async function recordDesignSlice(
  captured: CapturedDesignSliceSource | undefined,
  params: {
    args: Record<string, unknown> | undefined;
    slicedPath?: string;
    slicerResult?: unknown;
    slicerReport?: { failed?: boolean; plate_count?: number };
    manufacturingReport?: { verdict?: string };
    machine?: DesignSliceMachine;
    invalidated?: boolean;
  },
): Promise<void> {
  if (!captured) return;
  if (!params.slicedPath) return;

  const plateIndices = resolvePlateIndices(params.args, params.slicerResult, params.slicerReport);
  if (plateIndices.length === 0) return;

  // Verify the source file did not change while slicing.
  const current = await statAndHash(captured.stlPath);
  if (!current || current.sha256 !== captured.sourceSha256) return;

  const verdict = params.manufacturingReport?.verdict;
  const shouldInvalidate =
    params.invalidated === true ||
    params.slicerReport?.failed === true ||
    verdict === "refused" ||
    verdict === "review_required";

  const slicer: DesignSliceSlicer = shouldInvalidate ? {} : extractDesignSliceSlicer(params.args);
  const machine = sanitizeMachine(params.machine);
  const payload = plateIndices
    .map((plateIndex) => {
      const record: DesignSliceRecord = {
        version: 1,
        sourceSha256: captured.sourceSha256,
        plateIndex,
        slicer,
        ...(machine ? { machine } : {}),
      };
      return `${JSON.stringify(record)}\n`;
    })
    .join("");

  try {
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0);
    const fh = await fsp.open(captured.outputPath, flags, 0o600);
    try {
      await fh.writeFile(payload, "utf8");
    } finally {
      await fh.close();
    }
  } catch {
    // Absence, symlink (ELOOP), or unwritable pass dir is harmless.
  }
}
