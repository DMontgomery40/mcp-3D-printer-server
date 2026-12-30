import type { RegionalSetting } from "./section-settings.js";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import JSZip from "jszip";
import {plateProcess, processValues} from "./plate-process.js";
import { sectionKeys, regionTools, inspectedRegions, sectionSettings, sectionNote, type SectionSettings } from "./section-settings.js";

/**
 * Exact-artifact post-slice manufacturing verifier.
 *
 * Inspects the actual sliced G-code (inside a sliced .3mf or textual .gcode) to detect
 * real-world print killers that slicer CLI warnings miss — especially broad external
 * unsupported roofs/bridges, isolated mid-air floating extrusions, fast solid overlays on
 * top of fragile unsupported roofs, and custom filament overlays that drop nozzle
 * temperature far below their matched base preset without reducing volumetric flow.
 *
 * Shared by bambu-printer-mcp and mcp-3D-printer-server. Never second-guesses calibrated
 * printer/system filament presets or mutates user-authored 3MFs.
 */

export type ManufacturingSeverity = "advisory" | "review_required" | "refused";
export type ManufacturingVerdict = "pass" | "advisory" | "review_required" | "refused";
export type ManufacturingCoverage = "complete" | "partial" | "unavailable";

export interface FilamentProvenanceHint {
  /** Zero-based logical filament/tool index matching G-code T0, T1, ... */
  filamentIndex: number;
  name: string;
  material: string;
  basePreset: string;
  baseNozzleTemp?: number;
  customNozzleTemp?: number;
  baseMaxVolumetricSpeed?: number;
  customMaxVolumetricSpeed?: number;
  customNozzleTempRange?: [number, number];
}

export interface ManufacturingFinding {
  id: string;
  code:
    | "floating_extrusion"
    | "unsupported_external_bridge"
    | "free_air_hairpin"
    | "fast_solid_over_fragile_bridge"
    | "unverified_custom_filament_envelope"
    | "dormant_bridge_speed_override"
    | "petg_crossing_infill"
    | "verification_incomplete";
  severity: ManufacturingSeverity;
  layer_range?: [number, number];
  z_range?: [number, number];
  bounds_mm?: { min: [number, number]; max: [number, number] };
  max_unsupported_span_mm?: number;
  longest_unsupported_path_mm?: number;
  unsupported_length_mm?: number;
  span_count?: number;
  detail: string;
  action: string;
}

export interface ManufacturingReport {
  schema: "manufacturing-report/1";
  artifact_sha256?: string;
  plate_index: number;
  plates_checked?: number[];
  coverage: ManufacturingCoverage;
  verdict: ManufacturingVerdict;
  summary: string;
  objects: {
    count: number;
    label_object_enabled: boolean;
    skip_object_ready: boolean;
  };
  resolved_process: {
    /** Shared by all depositing tools, omitted when their values differ. */
    material?: string;
    /** Logical T numbers on this plate, not slots in the printer inventory. */
    depositing_tools?: Array<{
      tool: number; material?: string; nozzle_temp_c?: number; bed_temp_c?: number;
      filament_bridge_speed_mms?: number; override_process_overhang_speed?: boolean;
    }>;
    nozzle_diameter_mm?: number;
    layer_height_mm?: number;
    nozzle_temp_c?: number;
    bed_temp_c?: number;
    support_enabled: boolean;
    support_used: boolean;
    sparse_infill_pattern?: string;
    /** Nominal settings for cad_materials.beam.printed, not part measurements. */
    construction?: SectionSettings;
    construction_note?: string;
    bridge_speed_mms?: number;
    filament_bridge_speed_mms?: number;
    override_process_overhang_speed?: boolean;
    thick_bridges?: boolean;
    sustained_max_mvs_mm3s?: number;
    peak_first_layer_mvs_mm3s?: number;
  };
  findings: ManufacturingFinding[];
}

type CanonicalRole =
  | "bridge"
  | "internal_bridge"
  | "overhang_wall"
  | "outer_wall"
  | "inner_wall"
  | "solid_infill"
  | "sparse_infill"
  | "support"
  | "support_interface"
  | "skirt_brim"
  | "prime_tower"
  | "non_model"
  | "other";

interface DepositedSeg {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  len: number;
  halfWidth: number;
  // Height of this road in an interleaved multi-height print, in mm.
  stackStep?: number;
  role: CanonicalRole;
  speedMms: number;
  mvs: number;
  tool: number;
  isSupport: boolean;
  line: number;
}

interface LayerSlab {
  zKey: number; // Math.round(z * 100)
  z: number;
  layerIndex: number;
  declaredLayerHeight?: number;
  maxStackStep?: number;
  isSpiral: boolean;
  indexComplete: boolean;
  hasModelSeg: boolean;
  segs: DepositedSeg[];
  grid: Map<number, number[]>;
  indexedEntries: number;
}

const CELL_MM = 1.0;
const GRID_STRIDE = 8192;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_UNCOMPRESSED_GCODE_BYTES = 128 * 1024 * 1024;
const MAX_GCODE_LINES = 2_500_000;
const MAX_ANALYZED_SEGMENTS = 1_500_000;
const MAX_INDEXED_ENTRIES_PER_SLAB = 350_000;
const CROSSING_INFILL_PATTERNS = new Set(["grid", "triangles", "tri-hexagon", "trihexagon", "cubic"]);

function cellKey(gx: number, gy: number): number {
  const cx = gx < -4095 ? -4095 : gx > 4095 ? 4095 : gx;
  const cy = gy < -4095 ? -4095 : gy > 4095 ? 4095 : gy;
  return (cx + 4096) * GRID_STRIDE + (cy + 4096);
}

function pushCell(slab: LayerSlab, gx: number, gy: number, idx: number): boolean {
  if (slab.indexedEntries >= MAX_INDEXED_ENTRIES_PER_SLAB) return false;
  const k = cellKey(gx, gy);
  let bucket = slab.grid.get(k);
  if (!bucket) {
    bucket = [];
    slab.grid.set(k, bucket);
  }
  bucket.push(idx);
  slab.indexedEntries++;
  return true;
}

/**
 * Supercover grid traversal (Amanatides & Woo DDA) along the actual line segment instead of
 * filling its axis-aligned bounding rectangle. Keeps dense diagonal skins O(length) in memory.
 */
function indexSegment(slab: LayerSlab, idx: number, seg: DepositedSeg): boolean {
  const x0 = seg.x0 / CELL_MM;
  const y0 = seg.y0 / CELL_MM;
  const x1 = seg.x1 / CELL_MM;
  const y1 = seg.y1 / CELL_MM;

  let gx = Math.floor(x0);
  let gy = Math.floor(y0);
  const endGx = Math.floor(x1);
  const endGy = Math.floor(y1);

  if (!pushCell(slab, gx, gy, idx)) return false;
  if (gx === endGx && gy === endGy) return true;

  const dx = x1 - x0;
  const dy = y1 - y0;
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
  let tMaxX =
    stepX > 0
      ? (Math.floor(x0) + 1 - x0) * tDeltaX
      : stepX < 0
        ? (x0 - Math.floor(x0)) * tDeltaX
        : Infinity;
  let tMaxY =
    stepY > 0
      ? (Math.floor(y0) + 1 - y0) * tDeltaY
      : stepY < 0
        ? (y0 - Math.floor(y0)) * tDeltaY
        : Infinity;

  const maxSteps = Math.abs(endGx - gx) + Math.abs(endGy - gy) + 2;
  for (let s = 0; s < maxSteps && (gx !== endGx || gy !== endGy); s++) {
    if (tMaxX < tMaxY) {
      gx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY < tMaxX) {
      gy += stepY;
      tMaxY += tDeltaY;
    } else {
      // Corner crossing: mark both adjacent cells so diagonal supercover has no gaps.
      if (!pushCell(slab, gx + stepX, gy, idx)) return false;
      if (!pushCell(slab, gx, gy + stepY, idx)) return false;
      gx += stepX;
      gy += stepY;
      tMaxX += tDeltaX;
      tMaxY += tDeltaY;
    }
    if (!pushCell(slab, gx, gy, idx)) return false;
  }
  return true;
}

function pointToSegDistSq(px: number, py: number, s: DepositedSeg): number {
  const dx = s.x1 - s.x0;
  const dy = s.y1 - s.y0;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) {
    const ex = px - s.x0;
    const ey = py - s.y0;
    return ex * ex + ey * ey;
  }
  let t = ((px - s.x0) * dx + (py - s.y0) * dy) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = s.x0 + t * dx;
  const cy = s.y0 + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

function closestPointOnSeg(px: number, py: number, s: DepositedSeg): { cx: number; cy: number; distSq: number } {
  const dx = s.x1 - s.x0;
  const dy = s.y1 - s.y0;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) {
    const ex = px - s.x0;
    const ey = py - s.y0;
    return { cx: s.x0, cy: s.y0, distSq: ex * ex + ey * ey };
  }
  let t = ((px - s.x0) * dx + (py - s.y0) * dy) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = s.x0 + t * dx;
  const cy = s.y0 + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return { cx, cy, distSq: ex * ex + ey * ey };
}

function orient2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(a: DepositedSeg, b: DepositedSeg): boolean {
  const o1 = orient2d(a.x0, a.y0, a.x1, a.y1, b.x0, b.y0);
  const o2 = orient2d(a.x0, a.y0, a.x1, a.y1, b.x1, b.y1);
  const o3 = orient2d(b.x0, b.y0, b.x1, b.y1, a.x0, a.y0);
  const o4 = orient2d(b.x0, b.y0, b.x1, b.y1, a.x1, a.y1);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}

function segToSegDistSq(a: DepositedSeg, b: DepositedSeg): number {
  if (segmentsIntersect(a, b)) return 0;
  return Math.min(
    pointToSegDistSq(a.x0, a.y0, b),
    pointToSegDistSq(a.x1, a.y1, b),
    pointToSegDistSq(b.x0, b.y0, a),
    pointToSegDistSq(b.x1, b.y1, a),
  );
}

function runsPhysicallyTouch(
  a: { segs: DepositedSeg[]; minX: number; minY: number; maxX: number; maxY: number },
  b: { segs: DepositedSeg[]; minX: number; minY: number; maxX: number; maxY: number },
  gapMm: number,
): boolean {
  if (!boxesTouch(a, b, gapMm + 1.0)) return false;
  for (let i = 0; i < a.segs.length; i++) {
    const sa = a.segs[i];
    const aMinX = Math.min(sa.x0, sa.x1);
    const aMaxX = Math.max(sa.x0, sa.x1);
    const aMinY = Math.min(sa.y0, sa.y1);
    const aMaxY = Math.max(sa.y0, sa.y1);
    for (let j = 0; j < b.segs.length; j++) {
      const sb = b.segs[j];
      const thresh = sa.halfWidth + sb.halfWidth + gapMm;
      if (
        aMinX > Math.max(sb.x0, sb.x1) + thresh ||
        aMaxX < Math.min(sb.x0, sb.x1) - thresh ||
        aMinY > Math.max(sb.y0, sb.y1) + thresh ||
        aMaxY < Math.min(sb.y0, sb.y1) - thresh
      ) {
        continue;
      }
      if (segToSegDistSq(sa, sb) <= thresh * thresh) return true;
    }
  }
  return false;
}

function normalizeRole(raw: string): CanonicalRole {
  const s = raw.trim().toLowerCase();
  if (!s) return "other";
  if (s.includes("support") && s.includes("interface")) return "support_interface";
  if (s.includes("support")) return "support";
  if (s.includes("prime") || s.includes("wipe tower") || s.includes("purge tower")) return "prime_tower";
  if (s.includes("skirt") || s.includes("brim")) return "skirt_brim";
  if (s === "custom" || s === "flush" || s === "wipe" || s === "raft" || s === "travel" || s === "none" || s === "prime line" || s === "ironing") return "non_model";
  if (s.includes("internal") && s.includes("bridge")) return "internal_bridge";
  if (s.includes("bridge")) return "bridge";
  if (s.includes("overhang")) return "overhang_wall";
  if (s.includes("outer") || s.includes("external perimeter") || s === "wall-outer") return "outer_wall";
  if (s.includes("inner") || s.includes("perimeter") || s === "wall-inner" || s.includes("vertical shell")) return "inner_wall";
  if (s.includes("sparse") || s === "infill" || s === "fill" || s === "internal infill") return "sparse_infill";
  if (s.includes("solid") || s.includes("top") || s.includes("bottom") || s.includes("skin")) return "solid_infill";
  return "other";
}

function listVals(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
  if (v === undefined || v === null) return [];
  return String(v).split(/[;,]/).map(s => s.trim()).filter(Boolean);
}

// Filament position is meaningful. Filtering an empty entry would give every
// subsequent tool the wrong material, temperature, diameter and bridge settings.
function toolValues(v: unknown): string[] {
  if (v == null) return [];
  return (Array.isArray(v) ? v : String(v).split(/[;,]/)).map(x => String(x ?? "").trim());
}

function firstVal(v: unknown): string | undefined {
  return listVals(v)[0];
}

function firstNum(v: unknown): number | undefined {
  const s = firstVal(v);
  if (!s) return undefined;
  const n = Number.parseFloat(s.replace(/%$/, ""));
  return Number.isFinite(n) ? n : undefined;
}

function firstBool(v: unknown): boolean | undefined {
  const s = firstVal(v)?.toLowerCase();
  if (s === "1" || s === "true") return true;
  if (s === "0" || s === "false") return false;
  return undefined;
}

/** Parse ONLY the selected 1-based plate block from slice_info.config (never aggregating across plates). */
function parseSliceInfoForPlate(
  xml: string | undefined,
  plateIndex: number,
): { count: number; labelEnabled: boolean; supportUsed: boolean } {
  if (!xml) return { count: 0, labelEnabled: false, supportUsed: false };
  const cleanXml = xml.replace(/<!--[\s\S]*?-->/g, "");
  const targetIndex = String(plateIndex + 1);
  const plateBlocks = cleanXml.match(/<plate\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/plate>/gi) ?? [];
  const metaValue = (block: string, keyName: string): string | undefined => {
    for (const m of block.matchAll(/<metadata\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/gi)) {
      const attrs = m[1];
      const k = /(?:^|\s)key\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const key = k?.[1] ?? k?.[2];
      if (key?.toLowerCase() === keyName) {
        const v = /(?:^|\s)value\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        return v?.[1] ?? v?.[2];
      }
    }
    return undefined;
  };
  let chosen: string | undefined;
  for (const block of plateBlocks) {
    const idxVal = metaValue(block, "index");
    if (idxVal !== undefined && idxVal.trim() === targetIndex) {
      chosen = block;
      break;
    }
  }
  if (!chosen && plateBlocks.length === 1 && plateIndex === 0) {
    chosen = plateBlocks[0];
  }
  if (!chosen) return { count: 0, labelEnabled: false, supportUsed: false };

  const objTags = chosen.match(/<object\b[^>]*>/gi) ?? [];
  let activeCount = 0;
  for (const tag of objTags) {
    if (!/\bskipped="true"/i.test(tag)) activeCount++;
  }
  const labelVal = metaValue(chosen, "label_object_enabled");
  const supportVal = metaValue(chosen, "support_used");
  return {
    count: activeCount,
    labelEnabled: labelVal?.toLowerCase() === "true",
    supportUsed: supportVal?.toLowerCase() === "true",
  };
}

function parseWord(line: string, letter: string): number | undefined {
  const upper = letter.charCodeAt(0);
  const lower = upper + 32;
  const len = line.length;
  for (let i = 0; i < len; i++) {
    const ch = line.charCodeAt(i);
    if (ch === 59) break; // ';' comment
    if (ch === upper || ch === lower) {
      if (i > 0) {
        const prev = line.charCodeAt(i - 1);
        const isWhitespace = prev <= 32;
        const isNumericEnd = (prev >= 48 && prev <= 57) || prev === 46;
        if (!isWhitespace && !isNumericEnd) continue;
      }
      let j = i + 1;
      if (j < len && (line.charCodeAt(j) === 43 || line.charCodeAt(j) === 45)) j++;
      let hasDigit = false;
      while (j < len) {
        const c = line.charCodeAt(j);
        if (c >= 48 && c <= 57) {
          hasDigit = true;
          j++;
        } else if (c === 46) {
          j++;
        } else {
          break;
        }
      }
      if (hasDigit) {
        const val = Number.parseFloat(line.slice(i + 1, j));
        if (Number.isFinite(val)) return val;
      }
    }
  }
  return undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// One-sided overhangs. A long lip needs review from LEDGE_MM. An arm held at
// one end needs it from ARM_MM however narrow it is. A slope that steps out
// STEEP_LINES line widths leaves its outer bead on air, and needs review once
// it does so for STEEP_LAYERS layers. Crowns of ordinary holes close sooner.
const LEDGE_MM = 1.1;
const ARM_MM = 3;
const STEEP_LINES = 1.5;
const STEEP_LAYERS = 5;
// Beads this close to closing over a gap count as a bridge, not a ledge.
const CLOSING_GAP_MM = 8;

// Real opening widths. Sag starts a little earlier in the materials that run hot.
function bridgeThresholdMm(material: string | undefined): { roofSpanMm: number; mouthSpanMm: number } {
  const m = (material ?? "").toUpperCase();
  if (/(?<![A-Z0-9])(?:PET[- ]?G|TPU|TPE|ASA|ABS|P?PA(?:HT)?|NYLON|PC(?:TG)?|PVB|HIPS)(?![A-Z])/.test(m)) {
    return { roofSpanMm: 16, mouthSpanMm: 13 };
  }
  if (/(?<![A-Z0-9])PLA(?![A-Z])/.test(m)) {
    return { roofSpanMm: 25, mouthSpanMm: 19 };
  }
  return { roofSpanMm: 19, mouthSpanMm: 15 };
}

function selectBedTempForPlate(meta: (k: string) => unknown): number | undefined {
  const bedType = (firstVal(meta("curr_bed_type")) ?? "").toLowerCase();
  if (bedType.includes("textured")) return firstNum(meta("textured_plate_temp"));
  if (bedType.includes("supertack")) return firstNum(meta("supertack_plate_temp"));
  if (bedType.includes("cool")) return firstNum(meta("cool_plate_temp"));
  if (bedType.includes("eng")) return firstNum(meta("eng_plate_temp"));
  if (bedType.includes("effect")) return firstNum(meta("effect_plate_temp"));
  if (bedType.includes("hot") || bedType.includes("smooth") || bedType.includes("high temp")) {
    return firstNum(meta("hot_plate_temp"));
  }
  return (
    firstNum(meta("bed_temperature")) ??
    firstNum(meta("textured_plate_temp")) ??
    firstNum(meta("hot_plate_temp"))
  );
}

function isPointSupported(
  px: number,
  py: number,
  curZ: number,
  slabs: LayerSlab[],
  modelZBandMm: number,
  supportZBandMm: number,
  supportMargin: number,
): boolean {
  const gx = Math.floor(px / CELL_MM);
  const gy = Math.floor(py / CELL_MM);
  for (let si = 0; si < slabs.length; si++) {
    const slab = slabs[si];
    const dz = curZ - slab.z;
    if (dz <= 0.01 || dz > supportZBandMm) continue;
    const allowModel = dz <= modelZBandMm;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = slab.grid.get(cellKey(gx + dx, gy + dy));
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi++) {
          const seg = slab.segs[bucket[bi]];
          // Model material only supports from the immediately preceding layer band;
          // support/interface material can support across a deliberate support_top_z_distance gap.
          if (!seg.isSupport && !allowModel) continue;
          const thresh = seg.halfWidth + supportMargin;
          if (pointToSegDistSq(px, py, seg) <= thresh * thresh) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

// How far a point hangs past the material below it, and whether there is also
// material on the far side. A path can run 60 mm along the crown of a hole and
// never be more than a millimetre from support, so path length is not a span.
const REACH_LIMIT_MM = 60;
function hangAt(
  px: number,
  py: number,
  curZ: number,
  slabs: LayerSlab[],
  modelZBandMm: number,
  supportZBandMm: number,
  ownHalfWidth: number,
): { reachMm: number; twoSided: boolean } {
  const usable = slabs.filter(slab => {
    const dz = curZ - slab.z;
    return dz > 0.01 && dz <= supportZBandMm;
  });
  const gx = Math.floor(px / CELL_MM);
  const gy = Math.floor(py / CELL_MM);
  let best = Infinity, ux = 0, uy = 0;
  const found: { cx: number; cy: number }[] = [];
  for (let ring = 0; ring <= REACH_LIMIT_MM / CELL_MM; ring++) {
    // Everything within three reaches decides whether a far side exists.
    if (best < Infinity && (ring - 1) * CELL_MM > Math.max(best * 3, best + 1, best + ownHalfWidth < 1.5 ? CLOSING_GAP_MM : 0)) break;
    for (let dx = -ring; dx <= ring; dx++) {
      const edge = Math.abs(dx) === ring;
      for (let dy = -ring; dy <= ring; dy += edge ? 1 : Math.max(1, 2 * ring)) {
        const key = cellKey(gx + dx, gy + dy);
        for (const slab of usable) {
          const bucket = slab.grid.get(key);
          if (!bucket) continue;
          for (const index of bucket) {
            const seg = slab.segs[index];
            if (!seg.isSupport && curZ - slab.z > modelZBandMm) continue;
            const { cx, cy, distSq } = closestPointOnSeg(px, py, seg);
            const reach = Math.max(0, Math.sqrt(distSq) - seg.halfWidth);
            found.push({ cx, cy });
            if (reach < best) {
              best = reach;
              const d = Math.sqrt(distSq) || 1;
              ux = (cx - px) / d;
              uy = (cy - py) / d;
            }
          }
        }
      }
    }
  }
  if (best === Infinity) return { reachMm: REACH_LIMIT_MM, twoSided: false };
  const reachMm = best + ownHalfWidth;
  // A narrow gap closing from both sides holds its beads better than an open edge.
  const far = Math.max(3 * reachMm + ownHalfWidth, reachMm < 1.5 ? CLOSING_GAP_MM : 0);
  const twoSided = found.some(({ cx, cy }) => {
    const dx = cx - px, dy = cy - py, d = Math.hypot(dx, dy);
    return d > 0 && d <= far && (dx * ux + dy * uy) / d < -0.5;
  });
  return { reachMm, twoSided };
}

interface UnsupportedInterval {
  len: number;
  startAnchored: boolean;
  endAnchored: boolean;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  segs: DepositedSeg[];
  role: CanonicalRole;
  tool: number;
  avgSpeed: number;
  line: number;
}

interface UnsupportedRunMeta {
  segs: DepositedSeg[];
  totalLen: number;
  supportedSamples: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  tool: number;
}

interface ClusteredBridgeRegion {
  layerIndex: number;
  z: number;
  tool: number;
  maxSpanMm: number;
  totalUnsupportedMm: number;
  spanCount: number;
  mouthSpanMm: number;
  // Furthest one-sided overhang past the layer below, and the longest path.
  ledgeMm: number;
  // The same without strands that run straight from one support to another.
  armMm: number;
  // The same for a slope: how far its outer bead steps out, and over what length.
  steepMm: number;
  steepLenMm: number;
  steepLayers: number;
  longestPathMm: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface FreeAirHairpin {
  layerIndex: number;
  z: number;
  tool: number;
  pathLenMm: number;
  freeAirLenMm: number;
  chordMm: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface LayerAnalysisResult {
  regions: ClusteredBridgeRegion[];
  hairpins: FreeAirHairpin[];
  samplingIncomplete: boolean;
  floatingClusters: {
    layerIndex: number;
    z: number;
    totalLenMm: number;
    maxRunMm: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }[];
}

function boxesTouch(
  a: { minX: number; minY: number; maxX: number; maxY: number },
  b: { minX: number; minY: number; maxX: number; maxY: number },
  pad: number,
): boolean {
  return (
    a.minX <= b.maxX + pad &&
    a.maxX >= b.minX - pad &&
    a.minY <= b.maxY + pad &&
    a.maxY >= b.minY - pad
  );
}

function analyzeLayerAgainstBelow(
  layer: LayerSlab,
  below: LayerSlab[],
  modelZBandMm: number,
  supportZBandMm: number,
  supportMarginForTool: (tool: number) => number,
): LayerAnalysisResult {
  // Stitch contiguous deposited model segments into continuous runs so curved/segmented
  // paths and wall-to-overhang-to-wall runs keep their true anchor endpoints.
  // A thick bridge can report a round strand diameter. Recover the physical
  // build increment from this tool's neighbouring walls in the same Z slab.
  const wallSteps = new Map<number, number>();
  const runs: DepositedSeg[][] = [];
  let current: DepositedSeg[] = [];
  for (const seg of layer.segs) {
    if (seg.isSupport || seg.role === "skirt_brim" || seg.role === "prime_tower" || seg.role === "non_model") {
      if (current.length) {
        runs.push(current);
        current = [];
      }
      continue;
    }
    if (seg.stackStep && (seg.role === "outer_wall" || seg.role === "inner_wall")) {
      wallSteps.set(seg.tool, Math.min(wallSteps.get(seg.tool) ?? Infinity, seg.stackStep));
    }
    if (current.length) {
      const prev = current[current.length - 1];
      const gap2 = (seg.x0 - prev.x1) ** 2 + (seg.y0 - prev.y1) ** 2;
      if (gap2 <= 0.08 * 0.08 && seg.tool === prev.tool) {
        current.push(seg);
      } else {
        runs.push(current);
        current = [seg];
      }
    } else {
      current = [seg];
    }
  }
  if (current.length) runs.push(current);

  // Share the same Z rules for direct support and already-printed lateral walls.
  // The wall step can establish a search depth for bridges, never bed contact.
  function supportBands(seg: DepositedSeg) {
    const onBed = seg.stackStep !== undefined && Math.abs(layer.z - seg.stackStep) <= 0.015;
    const step = seg.stackStep ?? wallSteps.get(seg.tool);
    const band = step === undefined ? modelZBandMm : step * 1.15 + 0.02;
    const supportBand = step === undefined ? supportZBandMm : Math.min(supportZBandMm, band + 0.25);
    return { onBed, band, supportBand };
  }

  const intervals: UnsupportedInterval[] = [];
  const runMetas: UnsupportedRunMeta[] = [];
  const supportedRuns: { segs: DepositedSeg[]; minX: number; minY: number; maxX: number; maxY: number }[] = [];

  const sampleStep = 0.4;
  for (const run of runs) {
    let runSupportedSamples = 0;
    let runTotalLen = 0;
    let rMinX = Infinity, rMinY = Infinity, rMaxX = -Infinity, rMaxY = -Infinity;
    let inAir = false;
    let airLen = 0;
    let airStartAnchored = false;
    let airStartX = 0, airStartY = 0, airEndX = 0, airEndY = 0;
    let airMinX = Infinity, airMinY = Infinity, airMaxX = -Infinity, airMaxY = -Infinity;
    let airSegs: DepositedSeg[] = [];
    let airRole: CanonicalRole = run[0].role;
    let airAllInternalBridge = true;
    let airTool = run[0].tool;
    let airSpeedWeighted = 0;
    let airLine = run[0].line;
    let hadSupportBefore = false;

    const closeAir = (endAnchored: boolean) => {
      if (!inAir) return;
      // Exclude explicit internal infill bridges from external-roof findings.
      if (airLen >= 1.5 && !airAllInternalBridge) {
        intervals.push({
          len: airLen,
          startAnchored: airStartAnchored,
          endAnchored,
          startX: airStartX,
          startY: airStartY,
          endX: airEndX,
          endY: airEndY,
          minX: airMinX,
          minY: airMinY,
          maxX: airMaxX,
          maxY: airMaxY,
          segs: airSegs,
          role: airRole,
          tool: airTool,
          avgSpeed: airLen > 0 ? airSpeedWeighted / airLen : 0,
          line: airLine,
        });
      }
      inAir = false;
      airLen = 0;
      airSegs = [];
    };

    for (const seg of run) {
      runTotalLen += seg.len;
      if (seg.x0 < rMinX) rMinX = seg.x0;
      if (seg.x1 < rMinX) rMinX = seg.x1;
      if (seg.x0 > rMaxX) rMaxX = seg.x0;
      if (seg.x1 > rMaxX) rMaxX = seg.x1;
      if (seg.y0 < rMinY) rMinY = seg.y0;
      if (seg.y1 < rMinY) rMinY = seg.y1;
      if (seg.y0 > rMaxY) rMaxY = seg.y0;
      if (seg.y1 > rMaxY) rMaxY = seg.y1;

      let segAddedToAir = false;
      const steps = Math.max(1, Math.ceil(seg.len / sampleStep));
      const ds = seg.len / steps;
      // A 0.4 mm bead can start on the plate at the fourth 0.1 mm Z event.
      // Keep the narrow tool's band narrow even when the thick tool ran first.
      const { onBed, band, supportBand } = supportBands(seg);
      const segMargin = supportMarginForTool(seg.tool);
      for (let k = 0; k < steps; k++) {
        const t = (k + 0.5) / steps;
        const px = seg.x0 + (seg.x1 - seg.x0) * t;
        const py = seg.y0 + (seg.y1 - seg.y0) * t;
        const sup = onBed || isPointSupported(px, py, layer.z, below, band, supportBand, segMargin);
        if (sup) {
          runSupportedSamples++;
          if (inAir) {
            closeAir(true);
            segAddedToAir = false;
          }
          hadSupportBefore = true;
        } else {
          if (!inAir) {
            inAir = true;
            airLen = 0;
            airStartAnchored = hadSupportBefore;
            airStartX = px;
            airStartY = py;
            airEndX = px;
            airEndY = py;
            airMinX = px;
            airMinY = py;
            airMaxX = px;
            airMaxY = py;
            airSegs = [];
            airRole = seg.role;
            airAllInternalBridge = seg.role === "internal_bridge" || seg.role === "sparse_infill";
            airTool = seg.tool;
            airSpeedWeighted = 0;
            airLine = seg.line;
            segAddedToAir = false;
          }
          if (!segAddedToAir) {
            airSegs.push(seg);
            segAddedToAir = true;
          }
          airLen += ds;
          airEndX = px;
          airEndY = py;
          airSpeedWeighted += seg.speedMms * ds;
          if (seg.role !== "internal_bridge" && seg.role !== "sparse_infill") airAllInternalBridge = false;
          if (px < airMinX) airMinX = px;
          if (px > airMaxX) airMaxX = px;
          if (py < airMinY) airMinY = py;
          if (py > airMaxY) airMaxY = py;
          if (seg.role === "bridge" || seg.role === "overhang_wall") airRole = seg.role;
        }
      }
    }
    if (inAir) closeAir(false);

    if (runSupportedSamples > 0) {
      supportedRuns.push({ segs: run, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY });
    } else if (runTotalLen >= 3.0) {
      runMetas.push({
        segs: run,
        totalLen: runTotalLen,
        supportedSamples: 0,
        minX: rMinX,
        minY: rMinY,
        maxX: rMaxX,
        maxY: rMaxY,
        tool: run[0].tool,
      });
    }
  }

  // Cluster truly isolated floating runs using ACTUAL segment-to-segment physical contact
  // (never bounding-box overlap, so an island floating inside a hollow outer perimeter is caught!).
  const floatingClusters: LayerAnalysisResult["floatingClusters"] = [];
  if (runMetas.length) {
    const anchoredOnLayer = new Uint8Array(runMetas.length);
    // Beads that touch are joined, however many walls the stack has. A long ledge built this way
    // is not floating, and the overhang check below reports how far it hangs. The gap allowance only
    // covers rounding in line width. A print-in-place clearance of 0.2-0.3 mm must stay a gap.
    const anchorQueue: { segs: DepositedSeg[]; minX: number; minY: number; maxX: number; maxY: number }[] = [...supportedRuns];
    while (anchorQueue.length) {
      const src = anchorQueue.pop()!;
      for (let i = 0; i < runMetas.length; i++) {
        if (anchoredOnLayer[i]) continue;
        if (runsPhysicallyTouch(runMetas[i], src, 0.12)) {
          anchoredOnLayer[i] = 1;
          anchorQueue.push(runMetas[i]);
        }
      }
    }
    const isolated = runMetas.filter((r, i) => {
      if (anchoredOnLayer[i]) return false;
      if (r.segs.every(s => s.role === "internal_bridge" || s.role === "sparse_infill")) return false;
      return true;
    });
    const visited = new Uint8Array(isolated.length);
    for (let i = 0; i < isolated.length; i++) {
      if (visited[i]) continue;
      visited[i] = 1;
      const queue = [isolated[i]];
      let totalLenMm = 0, maxRunMm = 0;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      while (queue.length) {
        const cur = queue.pop()!;
        totalLenMm += cur.totalLen;
        if (cur.totalLen > maxRunMm) maxRunMm = cur.totalLen;
        if (cur.minX < minX) minX = cur.minX;
        if (cur.minY < minY) minY = cur.minY;
        if (cur.maxX > maxX) maxX = cur.maxX;
        if (cur.maxY > maxY) maxY = cur.maxY;
        for (let j = 0; j < isolated.length; j++) {
          if (!visited[j] && runsPhysicallyTouch(cur, isolated[j], 2.0)) {
            visited[j] = 1;
            queue.push(isolated[j]);
          }
        }
      }
      if (totalLenMm >= 8.0) {
        floatingClusters.push({
          layerIndex: layer.layerIndex,
          z: layer.z,
          totalLenMm,
          maxRunMm,
          minX,
          minY,
          maxX,
          maxY,
        });
      }
    }
  }

  // Cluster qualifying external unsupported intervals by actual segment proximity (within 3 mm + same tool)
  // so separate parts or unrelated small spans never aggregate into a bogus layer-wide failure.
  const qualifying = intervals.filter(iv => iv.len >= 8.0);
  const regions: ClusteredBridgeRegion[] = [];
  let samplingIncomplete = false;
  const MAX_REGION_SAMPLES = 2400;
  const clipSegToBox = (
    seg: DepositedSeg,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ): { x0: number; y0: number; x1: number; y1: number; len: number; seg: DepositedSeg } | undefined => {
    const dx = seg.x1 - seg.x0;
    const dy = seg.y1 - seg.y0;
    let t0 = 0;
    let t1 = 1;
    const clip = (p: number, q: number): boolean => {
      if (Math.abs(p) < 1e-12) return q >= 0;
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
      return true;
    };
    if (!clip(-dx, seg.x0 - minX) || !clip(dx, maxX - seg.x0) || !clip(-dy, seg.y0 - minY) || !clip(dy, maxY - seg.y0)) {
      return undefined;
    }
    const cx0 = seg.x0 + dx * t0;
    const cy0 = seg.y0 + dy * t0;
    const cx1 = seg.x0 + dx * t1;
    const cy1 = seg.y0 + dy * t1;
    const clen = Math.hypot(cx1 - cx0, cy1 - cy0);
    return clen > 1e-6 ? { x0: cx0, y0: cy0, x1: cx1, y1: cy1, len: clen, seg } : undefined;
  };
  const used = new Uint8Array(qualifying.length);
  for (let i = 0; i < qualifying.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const members: UnsupportedInterval[] = [qualifying[i]];
    const queue = [qualifying[i]];
    while (queue.length) {
      const cur = queue.pop()!;
      for (let j = 0; j < qualifying.length; j++) {
        if (!used[j] && qualifying[j].tool === cur.tool && runsPhysicallyTouch(cur, qualifying[j], 3.0)) {
          used[j] = 1;
          members.push(qualifying[j]);
          queue.push(qualifying[j]);
        }
      }
    }
    let maxSpanMm = 0, mouthSpanMm = 0, totalUnsupportedMm = 0, ledgeMm = 0, armMm = 0, steepMm = 0, steepLenMm = 0, longestPathMm = 0;
    // Sample interior points (always including each clipped unsupported interval's midpoint) within a
    // bounded per-region sample budget, and report incomplete coverage if the budget is exhausted.
    const regionLen = members.reduce((sum, iv) => sum + iv.len, 0);
    // Reserve rounding & odd-midpoint headroom per interval so normal large roofs do not spuriously
    // trip the sampling cap, while truly massive regions (> MAX_REGION_SAMPLES intervals) report partial coverage.
    const targetSamples = Math.max(members.length, MAX_REGION_SAMPLES - 2 * members.length);
    const spacing = Math.max(0.8, regionLen / targetSamples);
    let sampleIndices: Set<number> | undefined;
    if (members.length > MAX_REGION_SAMPLES) {
      samplingIncomplete = true;
      sampleIndices = new Set<number>();
      // Always include the longest intervals plus an evenly strided selection across the region.
      const byLen = members.map((iv, idx) => ({ idx, len: iv.len })).sort((a, b) => b.len - a.len);
      const topCount = Math.min(256, Math.floor(MAX_REGION_SAMPLES / 4));
      for (let k = 0; k < topCount && k < byLen.length; k++) sampleIndices.add(byLen[k].idx);
      const stride = members.length / (MAX_REGION_SAMPLES - sampleIndices.size);
      for (let k = 0; sampleIndices.size < MAX_REGION_SAMPLES && k < members.length; k++) {
        sampleIndices.add(Math.min(members.length - 1, Math.floor(k * stride)));
      }
    }
    let regionSamplesUsed = 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let mi = 0; mi < members.length; mi++) {
      const iv = members[mi];
      totalUnsupportedMm += iv.len;
      if (iv.len > longestPathMm) longestPathMm = iv.len;
      if (iv.minX < minX) minX = iv.minX;
      if (iv.minY < minY) minY = iv.minY;
      if (iv.maxX > maxX) maxX = iv.maxX;
      if (iv.maxY > maxY) maxY = iv.maxY;
      if (sampleIndices && !sampleIndices.has(mi)) continue;

      const clipped: Array<{ x0: number; y0: number; x1: number; y1: number; len: number; seg: DepositedSeg }> = [];
      let clippedLen = 0;
      for (const seg of iv.segs) {
        const c = clipSegToBox(seg, iv.minX - 0.01, iv.minY - 0.01, iv.maxX + 0.01, iv.maxY + 0.01);
        if (c) {
          clipped.push(c);
          clippedLen += c.len;
        }
      }
      if (!clipped.length || clippedLen <= 1e-6) continue;

      const remainingMembers = sampleIndices ? 1 : (members.length - mi);
      const remainingBudget = MAX_REGION_SAMPLES - regionSamplesUsed;
      if (remainingBudget <= 0) {
        samplingIncomplete = true;
        continue;
      }
      // Keep at least one sample (the midpoint) reserved for each remaining interval in the region.
      const maxForThis = sampleIndices ? 1 : Math.max(1, remainingBudget - (remainingMembers - 1));
      const idealCount = Math.max(1, Math.ceil(clippedLen / spacing));
      // Use an odd count when within budget so the center sample lands on clippedLen / 2.
      let sampleCount = idealCount <= maxForThis ? idealCount : maxForThis;
      if (sampleCount % 2 === 0 && sampleCount + 1 <= maxForThis) sampleCount += 1;
      if (sampleCount < idealCount) {
        samplingIncomplete = true;
      }
      const step = clippedLen / sampleCount;

      let gapMm = 0, ledge = 0, ledgeLen = 0;
      let segIdx = 0;
      let segStartArc = 0;
      for (let k = 0; k < sampleCount; k++) {
        const targetArc = (k + 0.5) * step;
        while (segIdx + 1 < clipped.length && segStartArc + clipped[segIdx].len < targetArc) {
          segStartArc += clipped[segIdx].len;
          segIdx++;
        }
        const c = clipped[segIdx];
        const seg = c.seg;
        const { onBed, band, supportBand } = supportBands(seg);
        regionSamplesUsed++;
        if (onBed) continue;
        const localT = c.len > 0 ? Math.min(1, Math.max(0, (targetArc - segStartArc) / c.len)) : 0.5;
        const px = c.x0 + (c.x1 - c.x0) * localT;
        const py = c.y0 + (c.y1 - c.y0) * localT;
        const hang = hangAt(px, py, layer.z, below, band, supportBand, seg.halfWidth);
        // The widest circle that fits in the gap.
        gapMm = Math.max(gapMm, 2 * hang.reachMm);
        if (!hang.twoSided && hang.reachMm >= LEDGE_MM) {
          ledge = Math.max(ledge, hang.reachMm);
          ledgeLen += step;
        }
        if (!hang.twoSided && hang.reachMm >= STEEP_LINES * 2 * seg.halfWidth) {
          steepMm = Math.max(steepMm, hang.reachMm);
          steepLenMm += step;
        }
      }
      // Across a real opening a straight strand spans its own length, which is
      // longer than the opening when it crosses at an angle or lengthwise.
      const chord = Math.hypot(iv.endX - iv.startX, iv.endY - iv.startY);
      const straight = iv.startAnchored && iv.endAnchored && iv.len <= chord * 1.05;
      const strand = straight && gapMm >= 8 ? iv.len : 0;
      // A single short strand cannot span more than its own length plus the bead at each end.
      const spanMm = Math.max(Math.min(gapMm, iv.len + 1), strand);
      if (spanMm > maxSpanMm) maxSpanMm = spanMm;
      if (ledge > ledgeMm) ledgeMm = ledge;
      if (!straight && ledge > armMm) armMm = ledge;
      if (iv.role === "overhang_wall" || iv.role === "outer_wall" || iv.role === "inner_wall" || !iv.startAnchored || !iv.endAnchored) {
        mouthSpanMm = Math.max(mouthSpanMm, spanMm, ledgeLen);
      }
    }
    regions.push({
      layerIndex: layer.layerIndex,
      z: layer.z,
      tool: members[0].tool,
      maxSpanMm,
      totalUnsupportedMm,
      spanCount: members.length,
      mouthSpanMm,
      ledgeMm,
      armMm,
      steepMm,
      steepLenMm,
      steepLayers: 0,
      longestPathMm,
      minX,
      minY,
      maxX,
      maxY,
    });
  }

  // Detect long free-air hairpin returns across open gaps without adding global per-sample overhead:
  // only rare return-shaped external intervals (arc >= 10 mm and >= 2x actual start-to-end chord)
  // are re-checked against prior same-layer supported material in print order.
  const hairpins: FreeAirHairpin[] = [];
  for (const iv of intervals) {
    if (iv.len < 10.0 || iv.segs.length < 2) continue;
    if (iv.segs.every(s => s.role === "sparse_infill" || s.role === "internal_bridge")) continue;
    const chord = Math.hypot(iv.endX - iv.startX, iv.endY - iv.startY);
    if (iv.len < chord * 2.0) continue;

    let freeAirLen = 0;
    let maxExcursionSq = 0;
    for (const seg of iv.segs) {
      const steps = Math.max(1, Math.ceil(seg.len / sampleStep));
      const ds = seg.len / steps;
      const { onBed, band, supportBand } = supportBands(seg);
      const segMargin = supportMarginForTool(seg.tool);
      for (let k = 0; k < steps; k++) {
        const t = (k + 0.5) / steps;
        const px = seg.x0 + (seg.x1 - seg.x0) * t;
        const py = seg.y0 + (seg.y1 - seg.y0) * t;
        if (
          px < iv.minX - 0.5 || px > iv.maxX + 0.5 ||
          py < iv.minY - 0.5 || py > iv.maxY + 0.5
        ) {
          continue;
        }
        if (onBed || isPointSupported(px, py, layer.z, below, band, supportBand, segMargin)) continue;

        const dStartSq = (px - iv.startX) ** 2 + (py - iv.startY) ** 2;
        const dEndSq = (px - iv.endX) ** 2 + (py - iv.endY) ** 2;
        const excursionSq = Math.min(dStartSq, dEndSq);
        if (excursionSq > maxExcursionSq) maxExcursionSq = excursionSq;

        let sideSupported = false;
        const gx = Math.floor(px / CELL_MM);
        const gy = Math.floor(py / CELL_MM);
        for (let dx = -1; dx <= 1 && !sideSupported; dx++) {
          for (let dy = -1; dy <= 1 && !sideSupported; dy++) {
            const bucket = layer.grid.get(cellKey(gx + dx, gy + dy));
            if (!bucket) continue;
            for (let bi = 0; bi < bucket.length; bi++) {
              const ps = layer.segs[bucket[bi]];
              if (ps.line >= iv.line) continue;
              if (ps.isSupport || ps.role === "skirt_brim" || ps.role === "prime_tower" || ps.role === "non_model") continue;
              const touch = ps.halfWidth + seg.halfWidth + 0.12;
              const { cx, cy, distSq } = closestPointOnSeg(px, py, ps);
              if (distSq > touch * touch) continue;
              const prior = supportBands(ps);
              if (prior.onBed || isPointSupported(cx, cy, layer.z, below, prior.band, prior.supportBand, supportMarginForTool(ps.tool))) {
                sideSupported = true;
                break;
              }
            }
          }
        }
        if (!sideSupported) freeAirLen += ds;
      }
    }

    if (maxExcursionSq >= 3.0 * 3.0 && freeAirLen >= 8.0) {
      hairpins.push({
        layerIndex: layer.layerIndex,
        z: layer.z,
        tool: iv.tool,
        pathLenMm: iv.len,
        freeAirLenMm: freeAirLen,
        chordMm: chord,
        minX: iv.minX,
        minY: iv.minY,
        maxX: iv.maxX,
        maxY: iv.maxY,
      });
    }
  }

  return { regions, hairpins, floatingClusters, samplingIncomplete };
}

export interface AnalyzeGcodeOptions {
  plateIndex?: number;
  artifactSha256?: string;
  projectSettings?: Record<string, unknown>;
  regionalSectionSettings?: RegionalSetting[];
  sliceInfoXml?: string;
  filamentProvenance?: (FilamentProvenanceHint | null | undefined)[];
}

/**
 * Analyze textual G-code (+ optional 3MF project_settings / slice_info metadata) using
 * streaming line iteration and bounded supercover spatial indexing.
 */
export function analyzeSlicedGcode(gcode: string, options: AnalyzeGcodeOptions = {}): ManufacturingReport {
  const plateIndex = options.plateIndex ?? 0;
  const project = options.projectSettings ?? {};
  const sliceInfo = parseSliceInfoForPlate(options.sliceInfoXml, plateIndex);

  if (Buffer.byteLength(gcode, "utf8") > MAX_UNCOMPRESSED_GCODE_BYTES) {
    return incompleteReport(
      plateIndex,
      options.artifactSha256,
      "partial",
      `Embedded G-code exceeds ${Math.round(MAX_UNCOMPRESSED_GCODE_BYTES / (1024 * 1024))} MiB analysis limit; toolpath verification was skipped.`,
      sliceInfo,
      project,
    );
  }

  // Extract header & tail comment metadata without splitting the whole file into an array.
  const headerMeta: Record<string, string> = {};
  const scanCommentLine = (line: string) => {
    if (!line.startsWith(";")) return;
    const m = /^;\s*([a-z_][a-z0-9_]*)\s*=\s*(.+?)\s*$/i.exec(line);
    if (m) {
      const k = m[1].toLowerCase();
      if (!(k in headerMeta)) headerMeta[k] = m[2];
    }
  };
  // Scan first ~128 KiB and last ~128 KiB for slicer key=value comments + layer-marker presence.
  const headSlice = gcode.slice(0, 131072);
  let pos = 0;
  while (pos < headSlice.length) {
    let nl = headSlice.indexOf("\n", pos);
    if (nl < 0) nl = headSlice.length;
    let line = headSlice.slice(pos, nl);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    scanCommentLine(line);
    pos = nl + 1;
  }
  if (gcode.length > 131072) {
    const tailSlice = gcode.slice(Math.max(131072, gcode.length - 131072));
    pos = tailSlice.indexOf("\n") + 1;
    while (pos < tailSlice.length) {
      let nl = tailSlice.indexOf("\n", pos);
      if (nl < 0) nl = tailSlice.length;
      let line = tailSlice.slice(pos, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      scanCommentLine(line);
      pos = nl + 1;
    }
  }

  const {block,prusa}=plateProcess(gcode);
  const emitted=processValues(block,[
    ...sectionKeys(prusa),...regionTools,"nozzle_diameter","filament_type","filament_diameter",
    "bridge_speed","enable_support","thick_bridges","spiral_mode","spiral_vase",
    "filament_bridge_speed","override_process_overhang_speed","nozzle_temperature",
    "curr_bed_type","bed_temperature","textured_plate_temp","hot_plate_temp",
    "cool_plate_temp","eng_plate_temp","supertack_plate_temp","effect_plate_temp",
    "filament_diameter_map","multi_nozzle_diameter_mode",
  ]);
  const meta = (key: string): unknown => project[key] ?? emitted[key] ?? headerMeta[key];
  const construction=sectionSettings(project, {...headerMeta,...emitted}, gcode, options.regionalSectionSettings);
  const materials = toolValues(emitted.filament_type ?? meta("filament_type"));
  const materialForTool = (tool: number): string | undefined =>
    materials[materials.length === 1 ? 0 : tool] || undefined;
  const toolSettings = (tool: number) => {
    const field = (key: string) => {
      const values = toolValues(meta(key));
      return values[values.length === 1 ? 0 : tool];
    };
    return {
      tool,
      material: materialForTool(tool),
      nozzle_temp_c: firstNum(field("nozzle_temperature")),
      bed_temp_c: selectBedTempForPlate(key => key === "curr_bed_type" ? meta(key) : field(key)),
      filament_bridge_speed_mms: firstNum(field("filament_bridge_speed")),
      override_process_overhang_speed: firstBool(field("override_process_overhang_speed")),
    };
  };
  const nozzleDiams = toolValues(meta("nozzle_diameter"))
    .map(v => Number.parseFloat(v))
    .map(n => (Number.isFinite(n) && n > 0.05 && n < 5 ? n : 0.4));
  const nozzleDiam = nozzleDiams[0] ?? 0.4;
  const supportMarginForTool = (tool: number): number => {
    const d = nozzleDiams[tool] ?? nozzleDiam;
    return Math.max(0.35, d * 1.15);
  };
  const layerHeight = firstNum(emitted.layer_height??meta("layer_height")) ?? 0.2;
  // In independent-height mode the merged Z schedule contains events for
  // several nozzle diameters. The first tool at a Z cannot define the height
  // of all the others. Prefer the nozzle map in the emitted plate settings.
  const diameterMap = listVals(meta("filament_diameter_map")).map(Number);
  const independentHeights = firstBool(meta("multi_nozzle_diameter_mode"))
    && diameterMap.every(d => d > 0 && Number.isFinite(d)) && new Set(diameterMap).size > 1;
  const supportEnabled = firstBool(meta("enable_support")) ?? false;
  const spiralVaseDeclared = firstBool(meta("spiral_mode")) ?? firstBool(meta("spiral_vase")) ?? false;
  const infillPattern = firstVal(emitted.sparse_infill_pattern??emitted.fill_pattern??meta("sparse_infill_pattern")??meta("fill_pattern"))?.toLowerCase();
  const bridgeSpeed = firstNum(meta("bridge_speed"));
  const thickBridges = firstBool(meta("thick_bridges"));
  const filamentDiams = toolValues(meta("filament_diameter"))
    .map(v => Number.parseFloat(v))
    .map(n => (Number.isFinite(n) && n > 0.5 && n < 5 ? n : 1.75));
  const filamentAreaForTool = (tool: number): number => {
    const d = filamentDiams[tool] ?? filamentDiams[0] ?? 1.75;
    return Math.PI * (d / 2) ** 2;
  };

  const baseSupportZBandMm = Math.max(layerHeight * 2.5, 0.55);

  const LAYER_MARKER_RE = /^\s*;\s*(?:CHANGE_LAYER|LAYER_CHANGE|LAYER:)/;
  const hasLayerMarkers = /(?:^|\n)\s*;\s*(?:CHANGE_LAYER|LAYER_CHANGE|LAYER:)/.test(headSlice) ||
    /(?:^|\n)\s*;\s*(?:CHANGE_LAYER|LAYER_CHANGE|LAYER:)/.test(gcode.slice(0, Math.min(gcode.length, 512 * 1024)));

  // Streaming modal state.
  let absXYZ = true;
  let absE = true;
  let absIJ = false;
  let inFilamentChange = false;
  let ironingActive = false;
  let unitScale = 1.0;
  let x = 0, y = 0, z = 0, e = 0;
  const retractDebtByTool = new Map<number, number>();
  let feedMmMin = 3000;
  let speedFactor = 1.0;
  let flowFactor = 1.0;
  let activeTool = 0;
  let curRole: CanonicalRole = "other";
  let curLineWidth = nozzleDiam * 1.05;
  let curDeclaredLayerHeight: number | undefined;
  let currentLayerIndex = 0;
  let inPrintBody = !hasLayerMarkers;
  let sequenceFirstDepositZ: number | undefined;
  let supportUsedInGcode = sliceInfo.supportUsed;
  let objectCountFromGcode = sliceInfo.count;
  let labelEnabledFromGcode = sliceInfo.labelEnabled;
  const seenObjectIds = new Set<string>();
  let totalSegments = 0;
  let coverage: ManufacturingCoverage = "complete";
  let coverageReason: string | undefined;

  // Scoped spiral-vase detection (never a permanent job-wide kill switch, so Bambu scarf seams
  // or late sloped ramps cannot erase earlier layer findings). Tolerates brief quantized equal-Z
  // moves on high-resolution (360-720 seg/rev) spiral vases rounded to 3 decimal places.
  let spiralRiseSegs = 0;
  let spiralRiseArcMm = 0;
  let spiralFlatArcSinceRiseMm = 0;
  let spiralTotalRiseMm = 0;
  let sawAnySpiralSlab = spiralVaseDeclared;
  let lastDepositZ = -1;
  let highestEvictedSlabZ = -Infinity;

  // Per-tool rolling-window sustained MVS (3 mm path window smooths sub-0.05 mm quantization while capturing curved walls!).
  const toolWindow = new Map<number, { segs: { len: number; vol: number; time: number }[]; sumLen: number; sumVol: number; sumTime: number }>();
  const toolMaxSustainedMvs = new Map<number, number>();
  const toolDepositedLen = new Map<number, number>();
  let sustainedMaxMvs = 0;
  let peakFirstLayerMvs = 0;
  let petgSparseInfillLengthMm = 0;

  const recentSlabs: LayerSlab[] = [];
  const spiralAir = new Map<number, { mm: number; z: number; minX: number; minY: number; maxX: number; maxY: number }>();
  let activeSlab: LayerSlab | undefined;
  const allBridgeRegions: ClusteredBridgeRegion[] = [];
  const allHairpins: FreeAirHairpin[] = [];
  const allFloatingClusters: LayerAnalysisResult["floatingClusters"] = [];
  const fastOverlayAlerts: {
    layerIndex: number;
    z: number;
    bridgeLayer: number;
    maxSpeedMms: number;
    mvs: number;
    bounds: { min: [number, number]; max: [number, number] };
  }[] = [];

  const recordToolMvs = (tool: number, len: number, volMm3: number, vMms: number, isFirstLayer: boolean) => {
    toolDepositedLen.set(tool, (toolDepositedLen.get(tool) ?? 0) + len);
    if (vMms <= 0.1) return;
    const dt = len / vMms;
    let w = toolWindow.get(tool);
    if (!w) {
      w = { segs: [], sumLen: 0, sumVol: 0, sumTime: 0 };
      toolWindow.set(tool, w);
    }
    w.segs.push({ len, vol: volMm3, time: dt });
    w.sumLen += len;
    w.sumVol += volMm3;
    w.sumTime += dt;
    while (w.segs.length > 1 && w.sumLen - w.segs[0].len >= 3.0) {
      const old = w.segs.shift()!;
      w.sumLen -= old.len;
      w.sumVol -= old.vol;
      w.sumTime -= old.time;
    }
    if (w.sumLen >= 1.5 && w.sumTime > 1e-4) {
      const windowMvs = w.sumVol / w.sumTime;
      if (windowMvs < 200) {
        if (isFirstLayer) {
          if (windowMvs > peakFirstLayerMvs) peakFirstLayerMvs = windowMvs;
        } else {
          if (windowMvs > sustainedMaxMvs) sustainedMaxMvs = windowMvs;
          if (windowMvs > (toolMaxSustainedMvs.get(tool) ?? 0)) {
            toolMaxSustainedMvs.set(tool, windowMvs);
          }
        }
      }
    }
  };

  const finalizeSlab = (slab: LayerSlab) => {
    if (!slab.segs.length) return;
    if (sequenceFirstDepositZ === undefined) sequenceFirstDepositZ = slab.z;
    const isFirstLayer = slab.z <= sequenceFirstDepositZ + 0.05;

    if (!isFirstLayer && !slab.isSpiral) {
      // Derive model support strictly from the actual preceding physical model layer and local
      // layer height (handling fine 0.10-0.16 mm layers, variable 0.36+ mm layers, and mid-layer
      // scarf-seam ramp slabs without ever mistaking 2-layer-old geometry for direct support).
      const expectedStep = slab.declaredLayerHeight ?? layerHeight;
      const maxSingleLayerStep = Math.max(expectedStep * 1.25 + 0.02, nozzleDiam * 0.85);
      const minLayerGap = Math.max(0.04, expectedStep * 0.45);
      let prevModelZ: number | undefined;
      for (let i = recentSlabs.length - 1; i >= 0; i--) {
        const s = recentSlabs[i];
        if (!s.hasModelSeg) continue;
        if (hasLayerMarkers && s.layerIndex >= slab.layerIndex) continue;
        if (slab.z - s.z < minLayerGap) continue;
        prevModelZ = s.z;
        break;
      }
      const baselineModelBand = expectedStep * 1.15 + 0.02;
      const modelZBandMm =
        prevModelZ !== undefined && slab.z - prevModelZ <= maxSingleLayerStep
          ? Math.max(baselineModelBand, (slab.z - prevModelZ) + 0.04)
          : baselineModelBand;
      const supportZBandMm = Math.max(modelZBandMm + 0.25, baseSupportZBandMm, (slab.maxStackStep ?? 0) * 1.15 + 0.27);

      const below = recentSlabs.filter(s => s.z < slab.z - 0.01 && slab.z - s.z <= supportZBandMm);
      const evictedWithinWindow = highestEvictedSlabZ >= slab.z - supportZBandMm && highestEvictedSlabZ < slab.z - 0.01;
      const anyBelowIncomplete = evictedWithinWindow || below.some(s => !s.indexComplete);
      if (anyBelowIncomplete) {
        // Never infer missing support or hard-refuse when an underlying slab was truncated or evicted!
        coverage = "partial";
        coverageReason = coverageReason ?? "Underlying layer support map was incomplete or evicted.";
      } else {
        const { regions, hairpins, floatingClusters, samplingIncomplete } = analyzeLayerAgainstBelow(
          slab,
          below,
          modelZBandMm,
          supportZBandMm,
          supportMarginForTool,
        );
        if (samplingIncomplete) {
          coverage = "partial";
          coverageReason = coverageReason ?? "Unsupported region sampling budget exceeded.";
        }
        for (const r of regions) allBridgeRegions.push(r);
        for (const h of hairpins) allHairpins.push(h);
        for (const fc of floatingClusters) allFloatingClusters.push(fc);

        // Check if this layer prints fast solid infill directly over a flagged bridge region on the previous layer.
        for (let bi = allBridgeRegions.length - 1; bi >= 0; bi--) {
          const br = allBridgeRegions[bi];
          if (slab.z - br.z <= 0.05) continue;
          if (slab.z - br.z > Math.max(expectedStep, layerHeight, slab.maxStackStep ?? 0) * 1.6) break;
          const t = bridgeThresholdMm(materialForTool(br.tool));
          if (br.maxSpanMm < t.roofSpanMm && br.mouthSpanMm < t.mouthSpanMm) continue;
          let overlapLen = 0, maxSpd = 0, maxOverlayMvs = 0;
          for (const seg of slab.segs) {
            if (seg.role !== "solid_infill") continue;
            if (seg.stackStep && slab.z - br.z > seg.stackStep * 1.15 + 0.02) continue;
            const mx = (seg.x0 + seg.x1) * 0.5;
            const my = (seg.y0 + seg.y1) * 0.5;
            if (mx >= br.minX - 1 && mx <= br.maxX + 1 && my >= br.minY - 1 && my <= br.maxY + 1) {
              overlapLen += seg.len;
              if (seg.speedMms > maxSpd) maxSpd = seg.speedMms;
              if (seg.len >= 1.0 && seg.mvs > maxOverlayMvs) maxOverlayMvs = seg.mvs;
            }
          }
          if (overlapLen >= 40 && maxSpd >= 100) {
            fastOverlayAlerts.push({
              layerIndex: slab.layerIndex,
              z: slab.z,
              bridgeLayer: br.layerIndex,
              maxSpeedMms: maxSpd,
              mvs: maxOverlayMvs,
              bounds: { min: [round2(br.minX), round2(br.minY)], max: [round2(br.maxX), round2(br.maxY)] },
            });
          }
        }
      }
    }

    // Vase mode: each point sits on the turn below it. A slope that steps out
    // further than the line is wide leaves the new turn touching nothing.
    // The first turn climbs off the bed or the solid floor, so it has no turn below.
    const step = slab.declaredLayerHeight ?? layerHeight;
    if (slab.isSpiral && slab.z > sequenceFirstDepositZ + step + 0.05) {
      const below = recentSlabs.filter(s => s.z < slab.z - 0.01 && slab.z - s.z <= step * 1.6 + 0.02);
      if (highestEvictedSlabZ >= slab.z - step * 1.6 - 0.02 && highestEvictedSlabZ < slab.z - 0.01 || below.some(s => !s.indexComplete)) {
        coverage = "partial";
        coverageReason = coverageReason ?? "Part of the vase wall below was not kept for the overhang check.";
      } else {
        for (const seg of slab.segs) {
          if (seg.isSupport || seg.role === "skirt_brim" || seg.role === "prime_tower" || seg.role === "non_model") continue;
          const steps = Math.max(1, Math.ceil(seg.len / 1.0));
          let air = 0;
          for (let k = 0; k < steps; k++) {
            const t = (k + 0.5) / steps;
            const px = seg.x0 + (seg.x1 - seg.x0) * t, py = seg.y0 + (seg.y1 - seg.y0) * t;
            if (!isPointSupported(px, py, slab.z, below, step * 1.6 + 0.02, step * 1.6 + 0.02, seg.halfWidth)) air += seg.len / steps;
          }
          if (!air) continue;
          let turn = spiralAir.get(slab.layerIndex);
          if (!turn) spiralAir.set(slab.layerIndex, turn = { mm: 0, z: slab.z, minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
          turn.mm += air;
          turn.minX = Math.min(turn.minX, seg.x0, seg.x1);
          turn.minY = Math.min(turn.minY, seg.y0, seg.y1);
          turn.maxX = Math.max(turn.maxX, seg.x0, seg.x1);
          turn.maxY = Math.max(turn.maxY, seg.y0, seg.y1);
        }
      }
    }

    recentSlabs.push(slab);
    // Retain slabs by Z-height window (not a tiny fixed slab count) so intermediate 0.01 mm
    // scarf-seam ramp slabs never evict the real preceding physical supporting layer!
    const retainDepthMm = Math.max(baseSupportZBandMm + 0.6, nozzleDiam * 1.5, 1.2);
    while (recentSlabs.length > 0 && slab.z - recentSlabs[0].z > retainDepthMm) {
      recentSlabs.shift();
    }
    // A vase turn rises in 0.01 mm slabs, and the turn below is one layer height down.
    if (slab.isSpiral) {
      while (recentSlabs.length > 160) highestEvictedSlabZ = Math.max(highestEvictedSlabZ, recentSlabs.shift()!.z);
    } else if (recentSlabs.length > 64) {
      // Drop oldest tiny ramp slabs first, tracking the highest evicted Z so support analysis
      // downgrades only while the evicted plane is inside the active support window and resumes above it.
      let evicted: LayerSlab | undefined;
      for (let i = 0; i < recentSlabs.length - 1; i++) {
        if (recentSlabs[i].segs.length <= 4) {
          evicted = recentSlabs.splice(i, 1)[0];
          break;
        }
      }
      if (!evicted) {
        evicted = recentSlabs.shift();
      }
      if (evicted && evicted.z > highestEvictedSlabZ) {
        highestEvictedSlabZ = evicted.z;
      }
    }
  };

  const addDepositSegment = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    segZ: number,
    segDeltaE: number,
    lineNo: number,
  ) => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len <= 0.005 || segDeltaE <= 0) return;
    if (totalSegments >= MAX_ANALYZED_SEGMENTS) {
      coverage = "partial";
      coverageReason = `Exceeded ${MAX_ANALYZED_SEGMENTS} deposited segments analysis limit.`;
      return;
    }
    totalSegments++;

    // Scoped dynamic spiral-vase detection: requires sustained helical rising deposition
    // (>= 12 rising steps, >= 40 mm arc length, >= 0.03 mm cumulative rise) while tolerating
    // brief quantized equal-Z moves (<= 8 mm arc) on high-resolution (360-720 seg/rev) vases
    // rounded to 3 decimal places. Normal flat layers reset the spiral state after 8 mm flat travel.
    let segInSpiral = spiralVaseDeclared;
    if (!segInSpiral && lastDepositZ >= 0) {
      const dzStep = segZ - lastDepositZ;
      if (dzStep > 0.0002 && dzStep <= 0.04) {
        spiralRiseSegs++;
        spiralRiseArcMm += len;
        spiralTotalRiseMm += dzStep;
        spiralFlatArcSinceRiseMm = 0;
        if (spiralRiseSegs >= 12 && spiralRiseArcMm >= 40.0 && spiralTotalRiseMm >= 0.03) {
          segInSpiral = true;
          sawAnySpiralSlab = true;
        }
      } else if (Math.abs(dzStep) <= 0.0002) {
        spiralFlatArcSinceRiseMm += len;
        if (spiralRiseSegs > 0 && spiralFlatArcSinceRiseMm <= 8.0) {
          spiralRiseArcMm += len;
          if (spiralRiseSegs >= 12 && spiralRiseArcMm >= 40.0 && spiralTotalRiseMm >= 0.03) {
            segInSpiral = true;
            sawAnySpiralSlab = true;
          }
        } else {
          spiralRiseSegs = 0;
          spiralRiseArcMm = 0;
          spiralTotalRiseMm = 0;
        }
      } else {
        spiralRiseSegs = 0;
        spiralRiseArcMm = 0;
        spiralTotalRiseMm = 0;
        spiralFlatArcSinceRiseMm = 0;
      }
    }
    lastDepositZ = segZ;

    const zKey = Math.round(segZ * 100);
    if (!activeSlab || activeSlab.zKey !== zKey) {
      if (activeSlab) {
        const returnedToBed = sequenceFirstDepositZ !== undefined &&
          segZ <= sequenceFirstDepositZ + 0.05 && activeSlab.z > segZ + Math.max(0.15, layerHeight * 0.9);
        if (segZ < activeSlab.z - 1.5 || returnedToBed) {
          // Sequential by-object printing: Z dropped back down for the next object.
          finalizeSlab(activeSlab);
          recentSlabs.length = 0;
          sequenceFirstDepositZ = undefined;
          highestEvictedSlabZ = -Infinity;
          toolWindow.clear();
          spiralRiseSegs = 0;
          spiralRiseArcMm = 0;
          spiralTotalRiseMm = 0;
          spiralFlatArcSinceRiseMm = 0;
        } else {
          finalizeSlab(activeSlab);
        }
      }
      activeSlab = {
        zKey,
        z: segZ,
        layerIndex: currentLayerIndex,
        declaredLayerHeight: curDeclaredLayerHeight,
        isSpiral: segInSpiral,
        indexComplete: true,
        hasModelSeg: false,
        segs: [],
        grid: new Map(),
        indexedEntries: 0,
      };
    } else if (segInSpiral) {
      activeSlab.isSpiral = true;
    }

    const vMms = (feedMmMin / 60) * speedFactor;
    const volMm3 = segDeltaE * flowFactor * filamentAreaForTool(activeTool);
    const mvs = len > 0 ? (volMm3 / len) * vMms : 0;
    const isSupport = curRole === "support" || curRole === "support_interface";
    if (isSupport) supportUsedInGcode = true;
    else if (curRole !== "skirt_brim" && curRole !== "prime_tower" && curRole !== "non_model") activeSlab.hasModelSeg = true;
    if (curRole === "sparse_infill" && /PET-?G/i.test(materialForTool(activeTool) ?? "")) {
      petgSparseInfillLengthMm += len;
    }

    // Studio uses the extrusion diameter as LAYER_HEIGHT on thick bridges.
    // It cannot establish support or bed contact for those strands.
    const diameter = independentHeights ? diameterMap[activeTool] : undefined;
    const stackStep = diameter && curDeclaredLayerHeight && curDeclaredLayerHeight <= diameter
      && curRole !== "bridge" && curRole !== "internal_bridge" && curRole !== "prime_tower"
      ? curDeclaredLayerHeight : undefined;
    if (stackStep) activeSlab.maxStackStep = Math.max(activeSlab.maxStackStep ?? 0, stackStep);
    const isFirst = sequenceFirstDepositZ === undefined || segZ <= sequenceFirstDepositZ + 0.05
      || (stackStep !== undefined && Math.abs(segZ - stackStep) <= 0.015);
    recordToolMvs(activeTool, len, volMm3, vMms, isFirst);

    const seg: DepositedSeg = {
      x0,
      y0,
      x1,
      y1,
      len,
      halfWidth: curLineWidth * 0.5,
      stackStep,
      role: curRole,
      speedMms: vMms,
      mvs,
      tool: activeTool,
      isSupport,
      line: lineNo,
    };
    const idx = activeSlab.segs.length;
    activeSlab.segs.push(seg);
    if (!indexSegment(activeSlab, idx, seg)) {
      activeSlab.indexComplete = false;
      coverage = "partial";
      coverageReason = "Spatial index cell cap reached on a very dense layer.";
    }
  };

  // Stream line-by-line with zero split() array allocation.
  let lineNo = 0;
  let cursor = 0;
  const totalLen = gcode.length;
  while (cursor < totalLen) {
    lineNo++;
    if (lineNo > MAX_GCODE_LINES) {
      coverage = "partial";
      coverageReason = `G-code exceeds ${MAX_GCODE_LINES} line analysis cap.`;
      break;
    }
    let nl = gcode.indexOf("\n", cursor);
    if (nl < 0) nl = totalLen;
    let end = nl;
    if (end > cursor && gcode.charCodeAt(end - 1) === 13) end--;
    const raw = gcode.slice(cursor, end);
    cursor = nl + 1;
    if (!raw) continue;

    // Trim leading whitespace.
    let start = 0;
    while (start < raw.length && raw.charCodeAt(start) <= 32) start++;
    if (start >= raw.length) continue;

    // Comment lines.
    if (raw.charCodeAt(start) === 59) {
      const cmt = start === 0 ? raw : raw.slice(start);
      if (cmt.startsWith("; FEATURE:")) {
        curRole = normalizeRole(cmt.slice(10));
      } else if (cmt.startsWith(";TYPE:")) {
        curRole = normalizeRole(cmt.slice(6));
      } else if (cmt.startsWith("; LINE_WIDTH:")) {
        const w = Number.parseFloat(cmt.slice(13));
        if (Number.isFinite(w) && w > 0.05 && w < 5) curLineWidth = w;
      } else if (cmt.startsWith(";WIDTH:")) {
        const w = Number.parseFloat(cmt.slice(7));
        if (Number.isFinite(w) && w > 0.05 && w < 5) curLineWidth = w;
      } else if (cmt.startsWith("; LAYER_HEIGHT:")) {
        const lh = Number.parseFloat(cmt.slice(15));
        if (Number.isFinite(lh) && lh >= 0.04 && lh <= 2.0) curDeclaredLayerHeight = lh;
      } else if (cmt.startsWith(";HEIGHT:")) {
        const lh = Number.parseFloat(cmt.slice(8));
        if (Number.isFinite(lh) && lh >= 0.04 && lh <= 2.0) curDeclaredLayerHeight = lh;
      } else if (LAYER_MARKER_RE.test(cmt)) {
        if (!inPrintBody) {
          inPrintBody = true;
          retractDebtByTool.clear();
        }
        currentLayerIndex++;
      } else if (
        cmt.startsWith("; EXECUTABLE_BLOCK_END") ||
        cmt.startsWith("; MACHINE_END_GCODE") ||
        cmt.startsWith("; END_GCODE")
      ) {
        inPrintBody = false;
      } else if (cmt.startsWith("; OBJECT_ID:")) {
        const id = cmt.slice(12).trim();
        if (id && id !== "0") seenObjectIds.add(id);
      } else if (cmt.startsWith("; printing object ")) {
        seenObjectIds.add(cmt.slice(18).trim());
      }
      continue;
    }

    // Strip optional line number `N123` (and checksum `*45` is ignored by parseWord).
    let cmdStart = start;
    if (raw.charCodeAt(cmdStart) === 78 || raw.charCodeAt(cmdStart) === 110) {
      let j = cmdStart + 1;
      while (j < raw.length && raw.charCodeAt(j) >= 48 && raw.charCodeAt(j) <= 57) j++;
      if (j > cmdStart + 1) {
        while (j < raw.length && raw.charCodeAt(j) <= 32) j++;
        cmdStart = j;
      }
    }
    if (cmdStart >= raw.length || raw.charCodeAt(cmdStart) === 59) continue;
    const cmdLine = cmdStart === 0 ? raw : raw.slice(cmdStart);
    const c0 = cmdLine.charCodeAt(0);

    const consumeExtrusion = (pe: number | undefined): number => {
      if (pe === undefined) return 0;
      const ev = pe * unitScale;
      const rawDeltaE = absE ? ev - e : ev;
      e = absE ? ev : e + ev;
      if (inFilamentChange) return 0;
      let debt = retractDebtByTool.get(activeTool) ?? 0;
      let effectiveDeltaE = 0;
      if (rawDeltaE < 0) {
        debt = Math.min(25, debt + -rawDeltaE);
      } else if (rawDeltaE > 0) {
        if (debt > 0) {
          if (rawDeltaE <= debt) {
            debt -= rawDeltaE;
          } else {
            effectiveDeltaE = rawDeltaE - debt;
            debt = 0;
          }
        } else {
          effectiveDeltaE = rawDeltaE;
        }
      }
      retractDebtByTool.set(activeTool, debt);
      return effectiveDeltaE;
    };

    if (c0 === 71 || c0 === 103) {
      const codeFloat = Number.parseFloat(cmdLine.slice(1));
      const code = Number.parseInt(cmdLine.slice(1), 10);
      if (codeFloat === 90.1) {
        absIJ = true;
      } else if (codeFloat === 91.1) {
        absIJ = false;
      } else if (code === 0 || code === 1) {
        const px = parseWord(cmdLine, "X");
        const py = parseWord(cmdLine, "Y");
        const pz = parseWord(cmdLine, "Z");
        const pe = parseWord(cmdLine, "E");
        const pf = parseWord(cmdLine, "F");
        if (pf !== undefined && pf > 0) feedMmMin = pf * unitScale;

        const nx = px !== undefined ? (absXYZ ? px * unitScale : x + px * unitScale) : x;
        const ny = py !== undefined ? (absXYZ ? py * unitScale : y + py * unitScale) : y;
        const nz = pz !== undefined ? (absXYZ ? pz * unitScale : z + pz * unitScale) : z;
        const effectiveDeltaE = consumeExtrusion(pe);

        if (inPrintBody && !inFilamentChange && !ironingActive && effectiveDeltaE > 1e-6 && (nx !== x || ny !== y)) {
          addDepositSegment(x, y, nx, ny, nz, effectiveDeltaE, lineNo);
        }
        x = nx;
        y = ny;
        z = nz;
      } else if (code === 2 || code === 3) {
        const px = parseWord(cmdLine, "X");
        const py = parseWord(cmdLine, "Y");
        const pz = parseWord(cmdLine, "Z");
        const pe = parseWord(cmdLine, "E");
        const pf = parseWord(cmdLine, "F");
        const pi = parseWord(cmdLine, "I");
        const pj = parseWord(cmdLine, "J");
        const pr = parseWord(cmdLine, "R");
        if (pf !== undefined && pf > 0) feedMmMin = pf * unitScale;

        const nx = px !== undefined ? (absXYZ ? px * unitScale : x + px * unitScale) : x;
        const ny = py !== undefined ? (absXYZ ? py * unitScale : y + py * unitScale) : y;
        const nz = pz !== undefined ? (absXYZ ? pz * unitScale : z + pz * unitScale) : z;
        const effectiveDeltaE = consumeExtrusion(pe);

        if (inPrintBody && !inFilamentChange && !ironingActive && effectiveDeltaE > 1e-6) {
          let cx: number | undefined;
          let cy: number | undefined;
          const cw = code === 2;
          if (pi !== undefined || pj !== undefined) {
            cx = absIJ ? (pi ?? x) * unitScale : x + (pi ?? 0) * unitScale;
            cy = absIJ ? (pj ?? y) * unitScale : y + (pj ?? 0) * unitScale;
          } else if (pr !== undefined) {
            // Radius-form G2/G3 arc center calculation.
            const rVal = pr * unitScale;
            const rAbs = Math.abs(rVal);
            const dx = nx - x;
            const dy = ny - y;
            const d = Math.hypot(dx, dy);
            if (d > 1e-6 && rAbs * 2 >= d - 1e-4) {
              const h = Math.sqrt(Math.max(0, rAbs * rAbs - (d * d) / 4));
              const mx = (x + nx) * 0.5;
              const my = (y + ny) * 0.5;
              const ux = -dy / d;
              const uy = dx / d;
              // Positive R = minor arc (<=180 deg), negative R = major arc (>180 deg).
              const sign = (cw ? -1 : 1) * (rVal >= 0 ? 1 : -1);
              cx = mx + sign * ux * h;
              cy = my + sign * uy * h;
            } else {
              coverage = "partial";
              coverageReason = "Encountered unsupported radius-form arc extrusion.";
            }
          }
          if (cx !== undefined && cy !== undefined) {
            const radius = Math.hypot(x - cx, y - cy);
            if (radius > 1e-4) {
              const a0 = Math.atan2(y - cy, x - cx);
              const a1 = Math.atan2(ny - cy, nx - cx);
              const fullCircle = Math.hypot(nx - x, ny - y) <= 1e-6;
              let sweep = fullCircle ? Math.PI * 2 : (cw ? a0 - a1 : a1 - a0);
              if (!fullCircle && sweep < 0) sweep += Math.PI * 2;
              const arcLen = radius * sweep;
              if (arcLen > 1e-6) {
                const steps = Math.min(512, Math.max(1, Math.ceil(arcLen / 1.0)));
                let ax = x, ay = y;
                for (let s = 1; s <= steps; s++) {
                  const frac = s / steps;
                  const ang = cw ? a0 - sweep * frac : a0 + sweep * frac;
                  const bx = s === steps ? nx : cx + radius * Math.cos(ang);
                  const by = s === steps ? ny : cy + radius * Math.sin(ang);
                  const bz = z + (nz - z) * frac;
                  addDepositSegment(ax, ay, bx, by, bz, effectiveDeltaE / steps, lineNo);
                  ax = bx;
                  ay = by;
                }
              }
            }
          }
        }
        x = nx;
        y = ny;
        z = nz;
      } else if (code === 5) {
        coverage = "partial";
        coverageReason = "Encountered unsupported Bezier spline (G5) motion.";
      } else if (code === 10) {
        // Firmware retract (when not setting tool temperature with S/R).
        if (!inFilamentChange && parseWord(cmdLine, "S") === undefined && parseWord(cmdLine, "R") === undefined) {
          retractDebtByTool.set(activeTool, Math.min(25, (retractDebtByTool.get(activeTool) ?? 0) + 0.8));
        }
      } else if (code === 11) {
        retractDebtByTool.set(activeTool, 0);
      } else if (code === 90) {
        absXYZ = true;
      } else if (code === 91) {
        absXYZ = false;
      } else if (code === 92) {
        const px = parseWord(cmdLine, "X");
        const py = parseWord(cmdLine, "Y");
        const pz = parseWord(cmdLine, "Z");
        const pe = parseWord(cmdLine, "E");
        if (px !== undefined) x = px * unitScale;
        if (py !== undefined) y = py * unitScale;
        if (pz !== undefined) z = pz * unitScale;
        if (pe !== undefined) {
          e = pe * unitScale;
          if (Math.abs(pe) < 1e-6) retractDebtByTool.set(activeTool, 0);
        }
      } else if (code === 20) {
        unitScale = 25.4;
      } else if (code === 21) {
        unitScale = 1.0;
      }
    } else if (c0 === 77 || c0 === 109) {
      const code = Number.parseInt(cmdLine.slice(1), 10);
      if (code === 82) absE = true;
      else if (code === 83) absE = false;
      else if (code === 220) {
        const s = parseWord(cmdLine, "S");
        if (s !== undefined && s > 0) speedFactor = s / 100;
      } else if (code === 221) {
        const s = parseWord(cmdLine, "S");
        if (s !== undefined && s > 0) flowFactor = s / 100;
      } else if (code === 620) {
        if (parseWord(cmdLine, "S") !== undefined) {
          inFilamentChange = true;
          retractDebtByTool.set(activeTool, 0);
        }
      } else if (code === 621) {
        if (parseWord(cmdLine, "S") !== undefined) {
          inFilamentChange = false;
          retractDebtByTool.set(activeTool, 0);
        }
      } else if (code === 1031) {
        const s = parseWord(cmdLine, "S");
        if (s === 1) ironingActive = true;
        else if (s === 0) ironingActive = false;
      } else if (code === 624 || code === 486) {
        labelEnabledFromGcode = true;
      }
    } else if (c0 === 84 || c0 === 116) {
      const toolIdx = Number.parseInt(cmdLine.slice(1), 10);
      if (Number.isInteger(toolIdx) && toolIdx >= 0 && toolIdx < 64) {
        activeTool = toolIdx;
        retractDebtByTool.set(activeTool, 0);
      }
    }
  }
  if (activeSlab) finalizeSlab(activeSlab);

  if (objectCountFromGcode === 0 && seenObjectIds.size > 0) {
    objectCountFromGcode = seenObjectIds.size;
  }

  // Build concise, high-signal findings.
  const findings: ManufacturingFinding[] = [];

  // 1. Truly isolated disconnected floating extrusions (per-slab spiral-checked, never wiped by late ramps).
  if (allFloatingClusters.length) {
    const worst = allFloatingClusters.reduce((a, b) => (b.totalLenMm > a.totalLenMm ? b : a));
    findings.push({
      id: `floating-L${worst.layerIndex}`,
      code: "floating_extrusion",
      severity: "refused",
      layer_range: [allFloatingClusters[0].layerIndex, allFloatingClusters[allFloatingClusters.length - 1].layerIndex],
      z_range: [round2(allFloatingClusters[0].z), round2(allFloatingClusters[allFloatingClusters.length - 1].z)],
      bounds_mm: { min: [round2(worst.minX), round2(worst.minY)], max: [round2(worst.maxX), round2(worst.maxY)] },
      max_unsupported_span_mm: round2(worst.maxRunMm),
      unsupported_length_mm: round2(worst.totalLenMm),
      detail: `Layer ${worst.layerIndex} (Z=${round2(worst.z)} mm) deposits ${round2(worst.totalLenMm)} mm of isolated unanchored extrusion in mid-air with no underlying or adjacent supported material.`,
      action: "Fix the floating geometry, reorient the part onto the plate, or enable supports and re-slice.",
    });
  }

  // 2. Broad unsupported external bridges / open-mouth roofs (per clustered region).
  // Count how many layers in a row a shallow slope keeps stepping out in one place.
  const byLayer = new Map<number, ClusteredBridgeRegion[]>();
  for (const r of allBridgeRegions) {
    if (r.steepLenMm < bridgeThresholdMm(materialForTool(r.tool)).mouthSpanMm) continue;
    const near = (byLayer.get(r.layerIndex - 1) ?? []).filter(b =>
      b.minX <= r.maxX + 3 && b.maxX >= r.minX - 3 && b.minY <= r.maxY + 3 && b.maxY >= r.minY - 3);
    r.steepLayers = 1 + near.reduce((most, b) => Math.max(most, b.steepLayers), 0);
    byLayer.set(r.layerIndex, [...(byLayer.get(r.layerIndex) ?? []), r]);
  }
  const severeBridges = allBridgeRegions.filter(r => {
    const t = bridgeThresholdMm(materialForTool(r.tool));
    return (r.maxSpanMm >= t.roofSpanMm && r.totalUnsupportedMm >= 60) || r.mouthSpanMm >= t.mouthSpanMm ||
      (r.armMm >= ARM_MM && r.totalUnsupportedMm >= 40) || r.steepLayers >= STEEP_LAYERS;
  });
  if (severeBridges.length) {
    const worst = severeBridges.reduce((a, b) => (b.totalUnsupportedMm > a.totalUnsupportedMm ? b : a));
    const worstMat = materialForTool(worst.tool);
    const matLabel = worstMat || "this filament";
    const worstThresholds = bridgeThresholdMm(worstMat);
    const bridged = worst.maxSpanMm >= worstThresholds.mouthSpanMm && 2 * worst.ledgeMm < worst.maxSpanMm - 0.5;
    const hangMm = Math.max(worst.ledgeMm, worst.steepMm);
    const ledge = hangMm > 0 && !bridged;
    const what = ledge
      ? `hangs up to ${round2(hangMm)} mm past the layer below, with nothing on the far side${worst.steepLayers >= STEEP_LAYERS && worst.armMm < ARM_MM ? `, as ${worst.steepLayers} layers in a row do` : ""},`
      : `bridges up to ${round2(worst.maxSpanMm)} mm across open air`;
    const supportNote = supportEnabled
      ? "Supports were enabled, but no support paths reached underneath this region."
      : "Supports are disabled.";
    findings.push({
      id: `unsupported-bridge-L${worst.layerIndex}`,
      code: "unsupported_external_bridge",
      severity: "review_required",
      layer_range: [severeBridges[0].layerIndex, severeBridges[severeBridges.length - 1].layerIndex],
      z_range: [round2(severeBridges[0].z), round2(severeBridges[severeBridges.length - 1].z)],
      bounds_mm: { min: [round2(worst.minX), round2(worst.minY)], max: [round2(worst.maxX), round2(worst.maxY)] },
      max_unsupported_span_mm: round2(ledge ? hangMm : worst.maxSpanMm),
      longest_unsupported_path_mm: round2(worst.longestPathMm),
      unsupported_length_mm: round2(worst.totalUnsupportedMm),
      span_count: worst.spanCount,
      detail: `Layer ${worst.layerIndex} (Z=${round2(worst.z)} mm) ${what} in ${matLabel} (${worst.spanCount} unsupported ${worst.spanCount === 1 ? "path" : "paths"}, ${round2(worst.totalUnsupportedMm)} mm of line in total). ${supportNote}`,
      action: "Redesign the underside so it does not require a broad unsupported ceiling (especially on a mating surface), reorient the part, or enable supports and verify support coverage under this region.",
    });
  }

  // 2a. Vase walls that step outward past the turn below.
  const looseTurns = [...spiralAir].filter(([, turn]) => turn.mm >= 12);
  if (looseTurns.length) {
    const [layerIndex, worst] = looseTurns.reduce((a, b) => (b[1].mm > a[1].mm ? b : a));
    findings.push({
      id: `vase-overhang-L${layerIndex}`,
      code: "unsupported_external_bridge",
      severity: "review_required",
      layer_range: [looseTurns[0][0], looseTurns[looseTurns.length - 1][0]],
      z_range: [round2(looseTurns[0][1].z), round2(looseTurns[looseTurns.length - 1][1].z)],
      bounds_mm: { min: [round2(worst.minX), round2(worst.minY)], max: [round2(worst.maxX), round2(worst.maxY)] },
      unsupported_length_mm: round2(worst.mm),
      detail: `Around layer ${layerIndex} (Z=${round2(worst.z)} mm) the vase wall steps out further than its own line width. ${round2(worst.mm)} mm of that turn does not touch the turn below.`,
      action: "Make this part of the wall steeper, use a wider line or thinner layers, or print it without vase mode.",
    });
  }

  // 2b. Long free-air hairpin returns across open gaps (advisory only).
  if (allHairpins.length) {
    const worst = allHairpins.reduce((a, b) =>
      b.freeAirLenMm > a.freeAirLenMm || (b.freeAirLenMm === a.freeAirLenMm && b.pathLenMm > a.pathLenMm) ? b : a,
    );
    const worstLayerCount = allHairpins.filter(h => h.layerIndex === worst.layerIndex).length;
    const totalFreeAirMm = allHairpins.reduce((sum, h) => sum + h.freeAirLenMm, 0);
    findings.push({
      id: `free-air-hairpin-L${worst.layerIndex}`,
      code: "free_air_hairpin",
      severity: "advisory",
      layer_range: [allHairpins[0].layerIndex, allHairpins[allHairpins.length - 1].layerIndex],
      z_range: [round2(allHairpins[0].z), round2(allHairpins[allHairpins.length - 1].z)],
      bounds_mm: { min: [round2(worst.minX), round2(worst.minY)], max: [round2(worst.maxX), round2(worst.maxY)] },
      max_unsupported_span_mm: round2(worst.pathLenMm),
      unsupported_length_mm: round2(totalFreeAirMm),
      span_count: allHairpins.length,
      detail: `Layer ${worst.layerIndex} (Z=${round2(worst.z)} mm) reverses direction in mid-air across an open gap (${round2(worst.pathLenMm)} mm unsupported path returning within ${round2(worst.chordMm)} mm of its start, ${round2(worst.freeAirLenMm)} mm without prior adjacent support${worstLayerCount > 1 ? ` and ${worstLayerCount} returns on this layer` : ""}).`,
      action: "Rotate the part or bridge direction so strands span the narrowest gap directly, or support the underside if surface quality matters.",
    });
  }

  // 3. Fast solid infill printed immediately atop a fragile external bridge.
  if (fastOverlayAlerts.length && severeBridges.length) {
    const first = fastOverlayAlerts[0];
    findings.push({
      id: `fast-overlay-L${first.layerIndex}`,
      code: "fast_solid_over_fragile_bridge",
      severity: "review_required",
      layer_range: [first.bridgeLayer, first.layerIndex],
      z_range: [round2(first.z - layerHeight), round2(first.z)],
      bounds_mm: first.bounds,
      detail: `Layer ${first.layerIndex} (Z=${round2(first.z)} mm) prints solid infill at ${round2(first.maxSpeedMms)} mm/s (${round2(first.mvs)} mm³/s) directly on top of layer ${first.bridgeLayer}'s unsupported external bridge — likely to snag and tear loose bridge strands.`,
      action: "Eliminate or support the underlying bridge on layer " + first.bridgeLayer + " rather than relying on fast solid infill over unbonded bridge strands.",
    });
  }

  // 4. Dormant filament_bridge_speed override (only when there IS a real external bridge).
  const depositingTools = [...toolDepositedLen.keys()].sort((a,b) => a - b).map(toolSettings);
  const shared = <K extends keyof ReturnType<typeof toolSettings>>(key: K) => {
    const first = depositingTools[0]?.[key];
    return depositingTools.every(t => t[key] === first) ? first : undefined;
  };
  const bridgeTools = new Set(severeBridges.map(r => r.tool));
  for (const settings of depositingTools) {
    const filamentBridgeSpeed = settings.filament_bridge_speed_mms;
    if (!bridgeTools.has(settings.tool) || filamentBridgeSpeed === undefined ||
        bridgeSpeed === undefined || settings.override_process_overhang_speed !== false ||
        bridgeSpeed <= filamentBridgeSpeed + 5) continue;
    findings.push({
      id: bridgeTools.size > 1 ? `dormant-bridge-speed-T${settings.tool}` : "dormant-bridge-speed",
      code: "dormant_bridge_speed_override",
      severity: "advisory",
      detail: `T${settings.tool} filament profile sets filament_bridge_speed=${filamentBridgeSpeed} mm/s, but override_process_overhang_speed=0 let process bridge_speed=${bridgeSpeed} mm/s win on this unsupported bridge.`,
      action: "Lower process bridge_speed (not blanket overhang overrides) if an intentional bridge is kept.",
    });
  }

  // 5. Custom filament overlay temperature drop vs inherited high MVS — strictly per actual tool used!
  for (const prov of options.filamentProvenance ?? []) {
    if (!prov) continue;
    const deposited = toolDepositedLen.get(prov.filamentIndex) ?? 0;
    if (deposited < 10) continue; // Unused filament slot never fires!
    const toolMvs = toolMaxSustainedMvs.get(prov.filamentIndex) ?? 0;
    if (
      prov.baseNozzleTemp !== undefined &&
      prov.customNozzleTemp !== undefined &&
      prov.baseNozzleTemp - prov.customNozzleTemp >= 15
    ) {
      const mvs = prov.customMaxVolumetricSpeed ?? prov.baseMaxVolumetricSpeed;
      const inheritedHighMvs =
        mvs !== undefined &&
        mvs >= 10 &&
        (prov.baseMaxVolumetricSpeed === undefined || mvs >= prov.baseMaxVolumetricSpeed - 0.5);
      if (inheritedHighMvs && toolMvs >= 9.0) {
        findings.push({
          id: `custom-filament-envelope-t${prov.filamentIndex}-${prov.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 28)}`,
          code: "unverified_custom_filament_envelope",
          severity: "review_required",
          detail: `Custom filament "${prov.name}" (tool ${prov.filamentIndex + 1}) dropped nozzle temperature to ${prov.customNozzleTemp}°C (${prov.baseNozzleTemp - prov.customNozzleTemp}°C below base preset "${prov.basePreset}" at ${prov.baseNozzleTemp}°C) while keeping max volumetric speed at ${mvs} mm³/s (slice runs up to ${round2(toolMvs)} mm³/s on this filament).`,
          action: "Lower maxVolumetricSpeed for the cooler nozzle temperature (e.g. test 6–8 mm³/s first) or verify the spool's real high-speed temperature before running full throughput.",
        });
      }
    }
  }

  // 6. PETG + same-layer crossing infill advisory.
  if (
    infillPattern &&
    CROSSING_INFILL_PATTERNS.has(infillPattern) &&
    petgSparseInfillLengthMm >= 500
  ) {
    findings.push({
      id: "petg-crossing-infill",
      code: "petg_crossing_infill",
      severity: "advisory",
      detail: `PETG job uses "${infillPattern}" infill, which crosses itself on the same layer and increases PETG nozzle clipping/blobbing.`,
      action: "Prefer a non-crossing infill pattern (such as gyroid or crosshatch) for PETG parts.",
    });
  }

  // 7. Never silently present an incomplete scan as a verified pass!
  if (coverage !== "complete") {
    findings.push({
      id: "verification-incomplete",
      code: "verification_incomplete",
      severity: "advisory",
      detail: `Toolpath verification was incomplete (${coverageReason ?? coverage}); remaining toolpaths were not checked.`,
      action: "Review large overhangs and bridges directly in slicer preview.",
    });
  }

  let verdict: ManufacturingVerdict = "pass";
  if (findings.some(f => f.severity === "refused")) verdict = "refused";
  else if (findings.some(f => f.severity === "review_required")) verdict = "review_required";
  else if (findings.some(f => f.severity === "advisory")) verdict = "advisory";

  const headline = findings
    .filter(f => f.severity === "refused" || f.severity === "review_required")
    .map(f => f.detail)
    .join(" ");
  const summary =
    headline ||
    (findings.length
      ? findings[0].detail
      : sawAnySpiralSlab
        ? "Spiral-vase deposition detected; no unsupported flat ceilings flagged."
        : "No major unsupported external roofs or floating extrusions detected.");

  return {
    schema: "manufacturing-report/1",
    artifact_sha256: options.artifactSha256,
    plate_index: plateIndex,
    coverage,
    verdict,
    summary,
    objects: {
      count: objectCountFromGcode,
      label_object_enabled: labelEnabledFromGcode,
      skip_object_ready: objectCountFromGcode >= 2 && labelEnabledFromGcode,
    },
    resolved_process: {
      material: shared("material"),
      depositing_tools: depositingTools,
      nozzle_diameter_mm: nozzleDiam,
      layer_height_mm: layerHeight,
      nozzle_temp_c: shared("nozzle_temp_c"),
      bed_temp_c: shared("bed_temp_c"),
      support_enabled: supportEnabled,
      support_used: supportUsedInGcode,
      sparse_infill_pattern: infillPattern,
      ...(construction ? {construction, construction_note:sectionNote(construction)} : {}),
      bridge_speed_mms: bridgeSpeed,
      filament_bridge_speed_mms: shared("filament_bridge_speed_mms"),
      override_process_overhang_speed: shared("override_process_overhang_speed"),
      thick_bridges: thickBridges,
      sustained_max_mvs_mm3s: sustainedMaxMvs > 0 ? round2(sustainedMaxMvs) : undefined,
      peak_first_layer_mvs_mm3s: peakFirstLayerMvs > 0 ? round2(peakFirstLayerMvs) : undefined,
    },
    findings,
  };
}

function incompleteReport(
  plateIndex: number,
  sha256: string | undefined,
  coverage: "partial" | "unavailable",
  reason: string,
  sliceInfo = { count: 0, labelEnabled: false, supportUsed: false },
  project: Record<string, unknown> = {},
): ManufacturingReport {
  return {
    schema: "manufacturing-report/1",
    artifact_sha256: sha256,
    plate_index: plateIndex,
    coverage,
    verdict: "advisory",
    summary: reason,
    objects: {
      count: sliceInfo.count,
      label_object_enabled: sliceInfo.labelEnabled,
      skip_object_ready: sliceInfo.count >= 2 && sliceInfo.labelEnabled,
    },
    resolved_process: {
      support_enabled: firstBool(project.enable_support) ?? false,
      support_used: sliceInfo.supportUsed,
    },
    findings: [
      {
        id: "verification-incomplete",
        code: "verification_incomplete",
        severity: "advisory",
        detail: reason,
        action: "Review large overhangs and bridges directly in slicer preview.",
      },
    ],
  };
}

/**
 * Inspect a sliced .3mf or textual .gcode file on disk.
 * Never throws on malformed/binary files: returns coverage: "unavailable" + verdict: "advisory"
 * so an incomplete check never masquerades as a verified pass.
 */
export async function analyzeSlicedArtifact(
  filePath: string,
  options: Omit<AnalyzeGcodeOptions, "artifactSha256" | "projectSettings" | "sliceInfoXml"> & { allPlates?: boolean } = {},
): Promise<ManufacturingReport> {
  const plateIndex = options.plateIndex ?? 0;
  try {
    const st = await fs.stat(filePath);
    if (st.size > MAX_ARCHIVE_BYTES) {
      return incompleteReport(plateIndex, undefined, "unavailable", "Sliced artifact exceeds 128 MiB toolpath verification limit.");
    }
    const bytes = await fs.readFile(filePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (/\.3mf$/i.test(filePath)) {
      const zip = await JSZip.loadAsync(bytes);
      // A bad or oversized local settings file affects only the scope of
      // these defaults. It cannot suppress the existing toolpath checks.
      const regionalSectionSettings=await inspectedRegions(bytes,options.regionalSectionSettings);
      let projectSettings: Record<string, unknown> | undefined;
      const cfgEntry = zip.file("Metadata/project_settings.config");
      if (cfgEntry) {
        try {
          const parsed = JSON.parse(await cfgEntry.async("string"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) projectSettings = parsed;
        } catch {
          /* fall back to G-code comments */
        }
      }
      const sliceInfoEntry = zip.file("Metadata/slice_info.config");
      const sliceInfoXml = sliceInfoEntry ? await sliceInfoEntry.async("string") : undefined;

      const analyzePlateEntry = async (pIdx: number): Promise<ManufacturingReport> => {
        const gcodeEntry = zip.file(`Metadata/plate_${pIdx + 1}.gcode`);
        if (!gcodeEntry) {
          return incompleteReport(pIdx, sha256, "unavailable", `Plate ${pIdx + 1} has no embedded G-code in this 3MF.`);
        }
        const uncompressedSize = (gcodeEntry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
        if (typeof uncompressedSize === "number" && uncompressedSize > MAX_UNCOMPRESSED_GCODE_BYTES) {
          return incompleteReport(pIdx, sha256, "partial", "Embedded G-code exceeds 128 MiB uncompressed analysis limit.");
        }
        const gcodeBuf = await gcodeEntry.async("nodebuffer");
        if (gcodeBuf.byteLength > MAX_UNCOMPRESSED_GCODE_BYTES) {
          return incompleteReport(pIdx, sha256, "partial", "Embedded G-code exceeds 128 MiB uncompressed analysis limit.");
        }
        const gcode = gcodeBuf.toString("utf8");
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(gcode.slice(0, 4096))) {
          return incompleteReport(pIdx, sha256, "unavailable", "Binary or malformed G-code is not supported for toolpath verification.");
        }
        return analyzeSlicedGcode(gcode, {
          ...options,
          plateIndex: pIdx,
          artifactSha256: sha256,
          projectSettings,
          regionalSectionSettings,
          sliceInfoXml,
        });
      };

      if (options.allPlates) {
        const plateNums = Object.keys(zip.files)
          .map(name => /^Metadata\/plate_(\d+)\.gcode$/i.exec(name))
          .filter((m): m is RegExpExecArray => Boolean(m))
          .map(m => Number.parseInt(m[1], 10))
          .filter(n => Number.isInteger(n) && n >= 1)
          .sort((a, b) => a - b);
        if (plateNums.length > 1) {
          const perPlate: ManufacturingReport[] = [];
          for (const pNum of plateNums) {
            perPlate.push(await analyzePlateEntry(pNum - 1));
          }
          const primary = perPlate[0];
          const covRank = { unavailable: 0, partial: 1, complete: 2 } as const;
          const verRank = { pass: 0, advisory: 1, review_required: 2, refused: 3 } as const;
          let worstCov: ManufacturingCoverage = "complete";
          let worstVer: ManufacturingVerdict = "pass";
          const combinedFindings: ManufacturingFinding[] = [];
          for (const rep of perPlate) {
            if (covRank[rep.coverage] < covRank[worstCov]) worstCov = rep.coverage;
            if (verRank[rep.verdict] > verRank[worstVer]) worstVer = rep.verdict;
            for (const f of rep.findings) {
              combinedFindings.push({
                ...f,
                id: `plate${rep.plate_index + 1}-${f.id}`,
                detail: `Plate ${rep.plate_index + 1}: ${f.detail}`,
              });
            }
          }
          const headline = combinedFindings
            .filter(f => f.severity === "refused" || f.severity === "review_required")
            .map(f => f.detail)
            .join(" ");
          return {
            ...primary,
            // An aggregate report must not lend plate 1's bending
            // inputs to the other plates in a kit.
            resolved_process: { ...primary.resolved_process, construction: undefined, construction_note: undefined },
            plates_checked: plateNums,
            coverage: worstCov,
            verdict: worstVer,
            summary: headline || (combinedFindings[0]?.detail ?? primary.summary),
            findings: combinedFindings,
          };
        }
      }
      return analyzePlateEntry(plateIndex);
    }
    if (/\.(?:gcode|gco|g)$/i.test(filePath)) {
      const gcode = bytes.toString("utf8");
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(gcode.slice(0, 4096))) {
        return incompleteReport(plateIndex, sha256, "unavailable", "Binary or malformed G-code is not supported for toolpath verification.");
      }
      return analyzeSlicedGcode(gcode, { ...options, plateIndex, artifactSha256: sha256 });
    }
    return incompleteReport(plateIndex, sha256, "unavailable", "Unsupported artifact extension for toolpath verification.");
  } catch (err) {
    return incompleteReport(
      plateIndex,
      undefined,
      "unavailable",
      `Could not analyze sliced artifact: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Merge blocking/review-required manufacturing findings into an existing slicer_report message. */
export function mergeManufacturingIntoSlicerReport<
  T extends { failed: boolean; message?: string } | undefined,
>(report: T, mfg: ManufacturingReport | undefined): T {
  if (!mfg || (mfg.verdict !== "refused" && mfg.verdict !== "review_required")) return report;
  const lines = mfg.findings
    .filter(f => f.severity === "refused" || f.severity === "review_required")
    .map(f => `${f.detail} ${f.action}`);
  if (!lines.length) return report;
  const note = lines.join("\n");
  if (!report) {
    return { failed: mfg.verdict === "refused", message: note } as unknown as T;
  }
  return {
    ...report,
    failed: report.failed || mfg.verdict === "refused",
    message: report.message ? `${report.message}\n${note}` : note,
  };
}
