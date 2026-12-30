/**
 * slice_stl's `quality` and `strength` (PRD §8.4): a client's print-sheet choice, mapped here to the
 * slicer's own numbers so no client carries layer heights, wall counts or infill. Draft and Fine set
 * the layer height for the nozzle in use (0.28 and 0.12 mm on a 0.4 mm nozzle, scaled with it); Strong
 * and Max raise walls and infill to at least their values: a process that already has more (a
 * designer's 3MF at 100% infill) keeps it, so a stronger choice never prints weaker. Standard sends
 * nothing: the resolved process decides. An explicit layer_height, wall_loops or
 * sparse_infill_density normally wins. With design_minimums, explicit
 * wall and infill values also act as lower bounds on the selected strength.
 */
import { parseProcessOverrides } from "./process-overrides.js";
export const PRINT_QUALITIES = ["draft", "standard", "fine"] as const;
export const PRINT_STRENGTHS = ["standard", "strong", "max"] as const;

export type PrintQuality = (typeof PRINT_QUALITIES)[number];
export type PrintStrength = (typeof PRINT_STRENGTHS)[number];

/** Layer heights on the reference 0.4 mm nozzle; other nozzles scale from it. */
const REFERENCE_NOZZLE_MM = 0.4;
const LAYER_MM_ON_REFERENCE: Partial<Record<PrintQuality, number>> = { draft: 0.28, fine: 0.12 };
const STRENGTH: Partial<Record<PrintStrength, { wall_loops: number; sparse_infill_density: string }>> = {
  strong: { wall_loops: 4, sparse_infill_density: "25%" },
  max: { wall_loops: 6, sparse_infill_density: "40%" },
};

/** Combine a sheet choice with the structural requirements of an accepted design.
 * Keep both as minima so an even stronger printer profile still wins. */
function strengthFloor(choice: PrintStrength, input: unknown) {
  const requested = STRENGTH[choice];
  if (input === undefined) return requested;
  if (!requested || !input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("design_minimums requires an object and strength strong or max.");
  }
  const baseline = input as Record<string, unknown>;
  const { wall_loops: walls, sparse_infill_density: fill, strength } = baseline;
  const keys = Object.keys(baseline);
  if (!keys.length || keys.some(k => !["wall_loops", "sparse_infill_density", "strength"].includes(k))
      || (walls !== undefined && !(typeof walls === "number" && Number.isInteger(walls) && walls >= 1 && walls <= 20))
      || (fill !== undefined && !(typeof fill === "string" && /^(100|[1-9]?[0-9])%$/.test(fill)))
      || (strength !== undefined && strength !== "strong" && strength !== "max")) {
    throw new Error("Invalid design_minimums. Use a wall count, an infill percentage or a strength level.");
  }
  // Exact design values took precedence over its named strength on the accepted slice.
  const named = strength ? STRENGTH[strength] : undefined;
  const minimumWalls = typeof walls === "number" ? walls : named?.wall_loops ?? 0;
  const minimumFill = typeof fill === "string" ? fill : named?.sparse_infill_density ?? "0%";
  return {
    wall_loops: Math.max(requested.wall_loops, minimumWalls),
    sparse_infill_density: Math.max(parseInt(requested.sparse_infill_density, 10), parseInt(minimumFill, 10)) + "%",
  };
}

/** The call's arguments with `quality` and `strength` written out as slicer settings. */
export function withPrintQuality(args: Record<string, unknown>, nozzleDiameter?: number): Record<string, unknown> {
  if (args.quality === undefined && args.strength === undefined && args.design_minimums === undefined) return args;
  const quality = args.quality === undefined ? "standard" : args.quality;
  const strength = args.strength === undefined ? "standard" : args.strength;
  if (typeof quality !== "string" || !(PRINT_QUALITIES as readonly string[]).includes(quality)) {
    throw new Error(`quality must be one of ${PRINT_QUALITIES.join(", ")}.`);
  }
  if (typeof strength !== "string" || !(PRINT_STRENGTHS as readonly string[]).includes(strength)) {
    throw new Error(`strength must be one of ${PRINT_STRENGTHS.join(", ")}.`);
  }
  const out: Record<string, unknown> = { ...args };
  const scale = typeof nozzleDiameter === "number" && Number.isFinite(nozzleDiameter) && nozzleDiameter > 0 ? nozzleDiameter / REFERENCE_NOZZLE_MM : 1;
  const layer = LAYER_MM_ON_REFERENCE[quality as PrintQuality];
  if (layer !== undefined && out.layer_height === undefined) out.layer_height = Math.round(layer * scale * 100) / 100;
  const walls = strengthFloor(strength as PrintStrength, args.design_minimums);
  if (walls) {
    if (args.design_minimums !== undefined) {
      // STL jobs can also carry printer-wide defaults. Treat those independently
      // as minima, and retain a stronger profile that the slicer resolves later.
      const profile = parseProcessOverrides({wall_loops:out.wall_loops, sparse_infill_density:out.sparse_infill_density}, scale * REFERENCE_NOZZLE_MM);
      out.wall_loops_floor = Math.max(walls.wall_loops, Number(profile.wallLoops ?? 0));
      out.sparse_infill_density_floor = Math.max(parseFloat(walls.sparse_infill_density), parseFloat(profile.sparseInfillDensity ?? "0")) + "%";
      delete out.wall_loops;
      delete out.sparse_infill_density;
    } else {
      if (out.wall_loops === undefined) out.wall_loops_floor = walls.wall_loops;
      if (out.sparse_infill_density === undefined) out.sparse_infill_density_floor = walls.sparse_infill_density;
    }
  }
  return out;
}

/** slice_stl input-schema properties for both arguments. */
export const PRINT_QUALITY_PROPERTIES = {
  design_minimums: {
    type: "object", additionalProperties: false, minProperties: 1,
    description: "With Strong or Max, treat the design and any supplied wall and infill values as minimums. Use the larger value for each.",
    properties: {
      wall_loops: { type: "integer", minimum: 1, maximum: 20 },
      sparse_infill_density: { type: "string", pattern: "^(100|[1-9]?[0-9])%$" },
      strength: { type: "string", enum: ["strong", "max"] },
    },
  },
  quality: {
    type: "string", enum: [...PRINT_QUALITIES],
    description: "Print quality: draft (thicker layers, faster), standard (the preset's own layer height) or fine (thinner layers). The server picks the layer height for the nozzle in use; an explicit layer_height wins.",
  },
  strength: {
    type: "string", enum: [...PRINT_STRENGTHS],
    description: "Part strength: standard (the process's own walls and infill), strong or max (at least more walls and denser infill; a process that already has more keeps it). The server picks the values; explicit wall_loops or sparse_infill_density win.",
  },
} as const;

/**
 * Process keys written over a resolved process profile. `wall_loops_floor` and
 * `sparse_infill_density_floor` (a strength choice) only raise the profile's own value.
 */
import { applyPlan } from "./process-plan.js";
export function mergeProcessKeys(
  profile: Record<string, unknown>, keys: Record<string, string>,
  slicer: "bambustudio" | "orcaslicer" | "orcaslicer-bambulab",
): Record<string, unknown> {
  const { process_intent, wall_loops_floor: wallFloor, sparse_infill_density_floor: densityFloor, ...exact } = keys;
  const out: Record<string, unknown> = { ...profile };
  const number = (value: unknown) => {
    const parsed = Number.parseFloat(String(Array.isArray(value) ? value[0] : value ?? ""));
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  if (wallFloor !== undefined && (number(out.wall_loops) ?? -1) < Number(wallFloor)) out.wall_loops = wallFloor;
  if (densityFloor !== undefined && (number(out.sparse_infill_density) ?? -1) < Number.parseFloat(densityFloor)) out.sparse_infill_density = densityFloor;
  // At 100% the slicer only accepts sparse patterns it can also use on a top surface.
  // Studio offers Rectilinear here in its UI. Its preset spells that "zig-zag", distinct from "zigzag".
  if ((exact.sparse_infill_density ?? densityFloor) === "100%") {
    const rectilinear = slicer === "bambustudio" ? "zig-zag" : "rectilinear";
    const solid = [rectilinear, "concentric", "alignedrectilinear", "hilbertcurve", "archimedeanchords", "octagramspiral"];
    if (!solid.includes(String(out.sparse_infill_pattern))) out.sparse_infill_pattern = rectilinear;
  }
  return { ...applyPlan(out, process_intent, slicer === "bambustudio", exact), ...exact };
}
