/**
 * Post-slice physical path verifier for multi-material beam interlocking.
 *
 * Inspects actual deposited part roads (via readDeposition) inside a sliced .3mf
 * or G-code stream to determine whether two materials physically weave across
 * alternating Z-bands at the same XY locations (simultaneous A->B and B->A
 * occupancy relabels plus per-column A->B->A / B->A->B oscillation), as opposed
 * to a side-by-side seam, purely planar horizontal interface, sloped ramp, or
 * no-op interlocking setting.
 *
 * Reports scoped toolpath evidence only (observed | inconclusive | absent).
 * Does NOT assert mechanical bond strength, fatigue life, or pull-out capacity.
 */
import { inspectSafe3mfEntries } from "../safety/archive.js";
import { readDeposition } from "./deposition.js";

export type BeamEvidenceStatus = "observed" | "inconclusive" | "absent";

export interface BeamEvidenceOptions {
  /** 1-based plate index to inspect (defaults to first sliced plate in the 3MF). */
  plateIndex?: number;
  /** Expected consecutive layers per interlocking band (defaults to project config or 2). */
  beamLayerCount?: number;
  /** Nominal interlocking beam width in mm (defaults to project config or 0.8). */
  beamWidthMm?: number;
  /** Optional XY occupancy grid pitch in mm (defaults to clamp(beamWidthMm / 2, 0.25, 0.6)). */
  cellSizeMm?: number;
  /** Cap on total layers processed (default 2000). */
  maxLayers?: number;
  /** Cap on distinct XY cells rasterized per layer (default 200000). */
  maxCellsPerLayer?: number;
  /** Whole-plate storage bound, in addition to the per-layer limit. */
  maxCells?: number;
}

export interface BeamToolPairEvidence {
  tools: [number, number];
  bidirectional_transitions: number;
  band_aligned_transitions: number;
  a_to_b_cells: number;
  b_to_a_cells: number;
  oscillating_cells: number;
  peak_transition_min_swaps: number;
  sample_transition_z_mm: number[];
  observed_band_period_layers: number | null;
  band_period_ratio: number | null;
}

export interface BeamEvidenceResult {
  schema: "beam-evidence/1";
  status: BeamEvidenceStatus;
  plate_index: number;
  config_declared: {
    interlocking_beam: boolean | null;
    beam_layer_count: number | null;
    beam_width_mm: number | null;
    interlocking_depth: number | null;
    boundary_avoidance: number | null;
    orientation_deg: number | null;
  };
  scope: {
    method: "part_road_xy_band_occupancy_relabel";
    part_features_only: true;
    excluded_features: string[];
    cell_size_mm: number;
    expected_band_layers: number;
    total_layers_parsed: number;
    multi_tool_layers: number;
    tools_observed: number[];
    deposition_moves: number;
    untagged_moves: number;
    unknown_features: string[];
    caps_hit: boolean;
  };
  evidence: {
    tool_pairs: BeamToolPairEvidence[];
    total_oscillating_cells: number;
    total_bidirectional_transitions: number;
  };
  limits: string[];
  summary: string;
}

const EXCLUDED_FEATURES = [
  "support",
  "prime tower",
  "wipe tower",
  "purge tower",
  "flush",
  "wipe",
  "skirt",
  "brim",
  "raft",
  "ironing",
  "travel",
  "retract",
  "custom",
];

const LIMITS = [
  "The scan checks alternating deposits at the same XY positions on successive bands. It excludes supports, wiping, purging and adhesion structures.",
  "A patterned model can create the same paths. The result does not measure bond strength, peel resistance or fatigue life.",
  "Check the location of the weave on the intended interface. Evidence elsewhere on the plate can involve the same tools.",
];

const DEFAULT_MAX_LAYERS = 2000;
const DEFAULT_MAX_CELLS_PER_LAYER = 200_000;
const MAX_CELLS = 2_000_000;
const MAX_SAMPLES = 20_000_000;
const MAX_PROGRAM = 32 * 1024 * 1024;
const GRID_BIAS = 32768;
const GRID_STRIDE = 65536;
const AMBIGUOUS_TOOL = -2;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function packCell(gx: number, gy: number): number | null {
  const bx = gx + GRID_BIAS;
  const by = gy + GRID_BIAS;
  if (bx < 0 || bx >= GRID_STRIDE || by < 0 || by >= GRID_STRIDE) return null;
  return bx * GRID_STRIDE + by;
}

function parseOptionalNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseOptionalBool(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (raw === 1 || raw === "1" || raw === "true") return true;
  if (raw === 0 || raw === "0" || raw === "false") return false;
  return null;
}

function parseDiameters(cfg: Record<string, unknown> | null): number[] {
  const raw = cfg?.filament_diameter;
  if (Array.isArray(raw) && raw.length > 0) {
    const out = raw.map((x) => {
      const n = parseOptionalNumber(x);
      return n && n >= 0.5 && n <= 4 ? n : 1.75;
    });
    return out;
  }
  const single = parseOptionalNumber(raw);
  if (single && single >= 0.5 && single <= 4) return [single];
  return [1.75, 1.75, 1.75, 1.75, 1.75, 1.75, 1.75, 1.75, 1.75];
}

function extractConfigDeclared(cfg: Record<string, unknown> | null): BeamEvidenceResult["config_declared"] {
  return {
    interlocking_beam: parseOptionalBool(cfg?.interlocking_beam),
    beam_layer_count: parseOptionalNumber(cfg?.interlocking_beam_layer_count),
    beam_width_mm: parseOptionalNumber(cfg?.interlocking_beam_width),
    interlocking_depth: parseOptionalNumber(cfg?.interlocking_depth),
    boundary_avoidance: parseOptionalNumber(cfg?.interlocking_boundary_avoidance),
    orientation_deg: parseOptionalNumber(cfg?.interlocking_orientation),
  };
}

function pairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export function analyzeBeamInterlockingGcode(
  gcode: string,
  diameters: number[],
  options: BeamEvidenceOptions & {
    plateIndex?: number;
    configDeclared?: BeamEvidenceResult["config_declared"];
  } = {},
): BeamEvidenceResult {
  const configDeclared: BeamEvidenceResult["config_declared"] = options.configDeclared ?? {
    interlocking_beam: null,
    beam_layer_count: null,
    beam_width_mm: null,
    interlocking_depth: null,
    boundary_avoidance: null,
    orientation_deg: null,
  };
  const plateIndex = options.plateIndex ?? 1;
  const expectedBandLayers = Math.max(
    1,
    Math.round(options.beamLayerCount ?? configDeclared.beam_layer_count ?? 2),
  );
  const nominalWidth = options.beamWidthMm ?? configDeclared.beam_width_mm ?? 0.8;
  const cellSize = clamp(
    options.cellSizeMm ?? (nominalWidth > 0 ? nominalWidth / 2 : 0.4),
    0.25,
    0.6,
  );
  const maxLayers = Math.max(1, options.maxLayers ?? DEFAULT_MAX_LAYERS);
  const maxCellsPerLayer = Math.max(1000, options.maxCellsPerLayer ?? DEFAULT_MAX_CELLS_PER_LAYER);

  const maxCells = Math.max(1, Math.min(MAX_CELLS, options.maxCells ?? MAX_CELLS));
  let cells = 0, samples = 0;

  // Per-layer occupancy maps: zKey (microns) -> { zMm, hMm, tools, cells: Map<packedCell, tool | AMBIGUOUS_TOOL> }
  const layers = new Map<
    number,
    { zMm: number; hMm: number; tools: Set<number>; cells: Map<number, number> }
  >();
  const toolsObserved = new Set<number>();
  let capsHit = false;

  const hasToolSelect = /(?:^|\n)\s*T\d+\b/.test(gcode);
  const paddedDiameters = !hasToolSelect && diameters.length <= 1
    ? [diameters[0] ?? 1.75]
    : (diameters.length >= 16
      ? diameters
      : [...diameters, ...Array.from({ length: 16 - diameters.length }, () => diameters[0] ?? 1.75)]);

  let stats: ReturnType<typeof readDeposition>;
  try {
    if (gcode.length > MAX_PROGRAM) throw new Error("Plate exceeds the toolpath analysis budget.");
    stats = readDeposition(gcode, paddedDiameters, (_id, tool, x0, y0, x1, y1, zTop, h, vol) => {
      if (tool < 0 || capsHit) return;
      toolsObserved.add(tool);
      const zKey = Math.round(zTop * 1000);
      let layer = layers.get(zKey);
      if (!layer) {
        if (layers.size >= maxLayers) {
          capsHit = true;
          return;
        }
        layer = { zMm: zTop, hMm: h, tools: new Set<number>(), cells: new Map<number, number>() };
        layers.set(zKey, layer);
      }
      layer.tools.add(tool);
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.hypot(dx, dy);
      const steps = Math.max(1, Math.min(2000, Math.ceil(len / (cellSize * 0.5))));
      // Estimate extruded road width to rasterize perpendicular cells when road > cellSize.
      const roadW = len > 1e-4 && h > 0 ? clamp(vol / (len * h), 0, 2.0) : 0;
      const halfSpan = roadW > cellSize ? Math.min(1, Math.floor((roadW * 0.5) / cellSize)) : 0;
      const nx = len > 1e-6 ? -dy / len : 0;
      const ny = len > 1e-6 ? dx / len : 0;
      samples += (steps + 1) * (2 * halfSpan + 1);
      if (samples > MAX_SAMPLES) { capsHit = true; return; }
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const px = x0 + dx * t;
        const py = y0 + dy * t;
        for (let off = -halfSpan; off <= halfSpan; off++) {
          const gx = Math.floor((px + nx * off * cellSize * 0.5) / cellSize);
          const gy = Math.floor((py + ny * off * cellSize * 0.5) / cellSize);
          const key = packCell(gx, gy);
          if (key === null) continue;
          const prev = layer.cells.get(key);
          if (prev === undefined) {
            if (layer.cells.size >= maxCellsPerLayer || ++cells > maxCells) {
              capsHit = true;
              return;
            }
            layer.cells.set(key, tool);
          } else if (prev !== tool) {
            layer.cells.set(key, AMBIGUOUS_TOOL);
          }
        }
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      schema: "beam-evidence/1",
      status: "inconclusive",
      plate_index: plateIndex,
      config_declared: configDeclared,
      scope: {
        method: "part_road_xy_band_occupancy_relabel",
        part_features_only: true,
        excluded_features: [...EXCLUDED_FEATURES],
        cell_size_mm: Number(cellSize.toFixed(4)),
        expected_band_layers: expectedBandLayers,
        total_layers_parsed: 0,
        multi_tool_layers: 0,
        tools_observed: [],
        deposition_moves: 0,
        untagged_moves: 0,
        unknown_features: [],
        caps_hit: false,
      },
      evidence: {
        tool_pairs: [],
        total_oscillating_cells: 0,
        total_bidirectional_transitions: 0,
      },
      limits: [...LIMITS],
      summary: `Inconclusive: could not decode part deposition paths (${msg}).`,
    };
  }

  const ordered = [...layers.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  const multiToolLayers = ordered.filter((l) => l.tools.size >= 2).length;
  const sortedTools = [...toolsObserved].sort((a, b) => a - b);

  // Median layer height for consecutive-layer Z continuity check
  const heights = ordered.map((l) => l.hMm).filter((h) => Number.isFinite(h) && h > 0).sort((a, b) => a - b);
  const medianH = heights.length ? heights[Math.floor(heights.length / 2)] : 0.2;
  const maxStepZ = Math.max(0.6, medianH * 2.5);

  interface PairAccum {
    tools: [number, number];
    bidirectionalTransitionIndices: number[];
    bidirectionalTransitionZ: Array<{ z: number; minSwaps: number }>;
    aToBCells: Set<number>;
    bToACells: Set<number>;
    peakMinSwaps: number;
    // Per-cell transition state for oscillation detection: cell -> { lastTool, flips }
    cellHistory: Map<number, { last: number; flips: number }>;
    oscillatingCells: Set<number>;
  }
  const pairMap = new Map<string, PairAccum>();
  const getPair = (t0: number, t1: number): PairAccum => {
    const a = Math.min(t0, t1);
    const b = Math.max(t0, t1);
    const k = pairKey(a, b);
    let acc = pairMap.get(k);
    if (!acc) {
      acc = {
        tools: [a, b],
        bidirectionalTransitionIndices: [],
        bidirectionalTransitionZ: [],
        aToBCells: new Set<number>(),
        bToACells: new Set<number>(),
        peakMinSwaps: 0,
        cellHistory: new Map(),
        oscillatingCells: new Set<number>(),
      };
      pairMap.set(k, acc);
    }
    return acc;
  };

  // Track each XY cell's most recent deposited (zMm, tool) across layers so
  // interleaved variable-layer-height Z levels from other parts never erase a weave.
  const lastCellState = new Map<number, { zMm: number; tool: number }>();
  for (let k = 0; k < ordered.length; k++) {
    const curr = ordered[k];
    const stepSwaps = new Map<string, { ab: number[]; ba: number[]; a: number; b: number }>();
    for (const [cell, tCurr] of curr.cells) {
      const prevState = lastCellState.get(cell);
      if (prevState && tCurr >= 0 && prevState.tool >= 0 && prevState.tool !== tCurr) {
        const dz = curr.zMm - prevState.zMm;
        if (dz > 0 && dz <= maxStepZ) {
          const tPrev = prevState.tool;
          const a = Math.min(tPrev, tCurr);
          const b = Math.max(tPrev, tCurr);
          const pk = pairKey(a, b);
          let rec = stepSwaps.get(pk);
          if (!rec) {
            rec = { ab: [], ba: [], a, b };
            stepSwaps.set(pk, rec);
          }
          if (tPrev === a && tCurr === b) rec.ab.push(cell);
          else rec.ba.push(cell);

          const acc = getPair(a, b);
          const hist = acc.cellHistory.get(cell);
          if (!hist) {
            acc.cellHistory.set(cell, { last: tCurr, flips: 1 });
          } else if (hist.last !== tCurr) {
            hist.last = tCurr;
            hist.flips += 1;
            if (hist.flips >= 2) acc.oscillatingCells.add(cell);
          }
        }
      }
      lastCellState.set(cell, { zMm: curr.zMm, tool: tCurr });
    }

    // Record simultaneous bidirectional relabels (both A->B and B->A at the same Z boundary)
    for (const rec of stepSwaps.values()) {
      const minSwaps = Math.min(rec.ab.length, rec.ba.length);
      if (minSwaps >= 2) {
        const acc = getPair(rec.a, rec.b);
        acc.bidirectionalTransitionIndices.push(k);
        acc.bidirectionalTransitionZ.push({ z: Number(curr.zMm.toFixed(3)), minSwaps });
        if (minSwaps > acc.peakMinSwaps) acc.peakMinSwaps = minSwaps;
        for (const c of rec.ab) acc.aToBCells.add(c);
        for (const c of rec.ba) acc.bToACells.add(c);
      }
    }
  }

  const toolPairs: BeamToolPairEvidence[] = [];
  let totalOscillating = 0;
  let totalBidir = 0;

  for (const acc of pairMap.values()) {
    const idxs = acc.bidirectionalTransitionIndices;
    let aligned = 0;
    const gapCounts = new Map<number, number>();
    for (let i = 1; i < idxs.length; i++) {
      const gap = idxs[i] - idxs[i - 1];
      if (gap === expectedBandLayers) aligned++;
      gapCounts.set(gap, (gapCounts.get(gap) ?? 0) + 1);
    }
    let observedPeriod: number | null = null;
    let bestGapCount = 0;
    for (const [gap, count] of gapCounts) {
      if (count > bestGapCount || (count === bestGapCount && (observedPeriod === null || gap < observedPeriod))) {
        bestGapCount = count;
        observedPeriod = gap;
      }
    }
    const periodRatio = idxs.length >= 2 ? Number((aligned / (idxs.length - 1)).toFixed(4)) : null;
    const topZ = [...acc.bidirectionalTransitionZ]
      .sort((x, y) => y.minSwaps - x.minSwaps)
      .slice(0, 8)
      .map((x) => x.z)
      .sort((a, b) => a - b);

    totalOscillating += acc.oscillatingCells.size;
    totalBidir += idxs.length;

    toolPairs.push({
      tools: acc.tools,
      bidirectional_transitions: idxs.length,
      band_aligned_transitions: aligned,
      a_to_b_cells: acc.aToBCells.size,
      b_to_a_cells: acc.bToACells.size,
      oscillating_cells: acc.oscillatingCells.size,
      peak_transition_min_swaps: acc.peakMinSwaps,
      sample_transition_z_mm: topZ,
      observed_band_period_layers: observedPeriod,
      band_period_ratio: periodRatio,
    });
  }
  toolPairs.sort((x, y) => y.oscillating_cells - x.oscillating_cells || y.bidirectional_transitions - x.bidirectional_transitions);

  const strongWeave = toolPairs.find(
    (p) =>
      p.bidirectional_transitions >= 2 &&
      p.band_aligned_transitions >= 1 && p.band_period_ratio !== null && p.band_period_ratio >= 0.5 &&
      p.oscillating_cells >= 2 &&
      p.a_to_b_cells >= 2 &&
      p.b_to_a_cells >= 2,
  );
  const weakAmbiguousSignal = !strongWeave && totalBidir > 0;
  const noDecodedPartPaths = stats.moves === 0 || ordered.length === 0;
  const uncertainPaths = noDecodedPartPaths || capsHit || stats.untagged_moves > 0 || stats.unknown_features.length > 0;

  let status: BeamEvidenceStatus;
  let summary: string;
  if (strongWeave && !uncertainPaths) {
    status = "observed";
    const lead = strongWeave;
    summary = `Tools T${lead.tools[0]} and T${lead.tools[1]} exchanged positions in both directions at ${lead.bidirectional_transitions} layer boundaries. ` +
      `${lead.band_aligned_transitions} of ${lead.bidirectional_transitions - 1} intervals matched the ${expectedBandLayers}-layer bands. ` +
      `${lead.oscillating_cells} XY cells switched back. Verify the joint location and strength separately.`;
  } else if (uncertainPaths || weakAmbiguousSignal) {
    status = "inconclusive";
    const reasons: string[] = [];
    if (noDecodedPartPaths) reasons.push("no deposited part-road moves decoded");
    if (capsHit) reasons.push("the toolpath scan reached its budget");
    if (stats.untagged_moves > 0) reasons.push(`${stats.untagged_moves} untagged extrusion moves`);
    if (stats.unknown_features.length > 0) reasons.push(`unrecognized features (${stats.unknown_features.join(", ")})`);
    if (weakAmbiguousSignal) reasons.push(`the pattern did not repeat reliably at ${expectedBandLayers}-layer intervals`);
    summary = `The weave could not be verified because ${reasons.join(" and ")}.`;
  } else {
    status = "absent";
    summary = sortedTools.length < 2
      ? `Only ${sortedTools.length} tool deposited model material across ${ordered.length} layers. No interlocking roads were found.`
      : `No repeated weave was found across ${ordered.length} layers, including ${multiToolLayers} multi-tool layers.`;
  }

  return {
    schema: "beam-evidence/1",
    status,
    plate_index: plateIndex,
    config_declared: configDeclared,
    scope: {
      method: "part_road_xy_band_occupancy_relabel",
      part_features_only: true,
      excluded_features: [...EXCLUDED_FEATURES],
      cell_size_mm: Number(cellSize.toFixed(4)),
      expected_band_layers: expectedBandLayers,
      total_layers_parsed: ordered.length,
      multi_tool_layers: multiToolLayers,
      tools_observed: sortedTools,
      deposition_moves: stats.moves,
      untagged_moves: stats.untagged_moves,
      unknown_features: stats.unknown_features,
      caps_hit: capsHit,
    },
    evidence: {
      tool_pairs: toolPairs,
      total_oscillating_cells: totalOscillating,
      total_bidirectional_transitions: totalBidir,
    },
    limits: [...LIMITS],
    summary,
  };
}

/** The main verifier already has checked archive entries and the selected plate's overrides. */
export function beamEvidenceForPlate(
  program: string | undefined,
  config: Record<string, unknown>,
  options: BeamEvidenceOptions = {},
  reason?: string,
): BeamEvidenceResult {
  const result = analyzeBeamInterlockingGcode(program ?? "", parseDiameters(config),
    { ...options, configDeclared: extractConfigDeclared(config) });
  if (program === undefined) {
    result.status = "inconclusive";
    result.summary = reason ?? "This plate has no readable toolpaths within the 32 MiB scan budget.";
  }
  return result;
}

export async function verifyBeamInterlocking3mf(
  bytes: Buffer | Uint8Array, options: BeamEvidenceOptions = {},
): Promise<BeamEvidenceResult> {
  let config: Record<string, unknown> = {};
  try {
    const archive = inspectSafe3mfEntries(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    const settings = "Metadata/project_settings.config";
    if ((archive.sizeOf(settings) ?? 0) > 16 * 1024 * 1024) throw Error("Oversized project settings");
    const cfg = await archive.read(settings);
    if (cfg) config = JSON.parse(cfg.toString("utf8"));
    const first = archive.names().map(n => /^Metadata\/plate_([1-9]\d{0,3})\.gcode$/.exec(n))
      .flatMap(m => m ? [Number(m[1])] : []).sort((a, b) => a - b)[0];
    const plateIndex = options.plateIndex ?? first ?? 1;
    const name = `Metadata/plate_${plateIndex}.gcode`;
    const data = (archive.sizeOf(name) ?? 0) <= MAX_PROGRAM ? await archive.read(name) : undefined;
    return beamEvidenceForPlate(data && !data.includes(0) ? data.toString("utf8") : undefined, config, { ...options, plateIndex });
  } catch {
    return beamEvidenceForPlate(undefined, {}, options, "The sliced project could not be read.");
  }
}

