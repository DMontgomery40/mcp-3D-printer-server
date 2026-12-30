import { intent } from "./process-plan.js";
import type { ProcessOverrides } from "../stl/stl-manipulator.js";

/** Bambu Studio's and OrcaSlicer's support_type values. */
export const SUPPORT_TYPES = ["normal(auto)", "tree(auto)", "normal(manual)", "tree(manual)"] as const;

/** layer_height / wall_loops / sparse_infill_density / support settings (PRD §8.4), validated before slicing. */
export function parseProcessOverrides(args: Record<string, unknown> | undefined, defaultNozzle: number): ProcessOverrides {
  const overrides: ProcessOverrides = {};
  if (args?.process_intent !== undefined) {
    const plan = intent(args.process_intent);
    if (plan.trial && plan.trial !== "preset" && Number(args.nozzle_diameter || defaultNozzle) !== 0.4)
      throw new Error("The selected 0.4 mm trial is not transferable to this nozzle. Use the resolved preset.");
    overrides.processIntent = JSON.stringify(plan);
  }
  if (args?.layer_height !== undefined) {
    const value = args.layer_height;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 2) {
      throw new Error("Invalid layer_height: expected a number of millimetres greater than 0 and at most 2.");
    }
    overrides.layerHeight = value;
  }
  if (args?.wall_loops !== undefined) {
    const value = args.wall_loops;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
      throw new Error("Invalid wall_loops: expected an integer from 0 to 100.");
    }
    overrides.wallLoops = value;
  }
  if (args?.sparse_infill_density !== undefined) {
    const raw = args.sparse_infill_density;
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    const match = text.match(/^(\d+(?:\.\d+)?)\s*%?$/);
    const value = match ? Number(match[1]) : NaN;
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      throw new Error("Invalid sparse_infill_density: expected a percentage such as \"15%\" from 0% to 100%.");
    }
    overrides.sparseInfillDensity = `${value}%`;
  }
  // Written by withPrintQuality for strong/max, never by a caller: they only raise the process's own values.
  if (typeof args?.wall_loops_floor === "number") overrides.wallLoopsFloor = args.wall_loops_floor;
  if (typeof args?.sparse_infill_density_floor === "string") overrides.sparseInfillDensityFloor = args.sparse_infill_density_floor;
  if (args?.enable_support !== undefined) {
    if (typeof args.enable_support !== "boolean") throw new Error("Invalid enable_support: expected true or false.");
    overrides.enableSupport = args.enable_support;
  }
  if (args?.support_type !== undefined) {
    const value = args.support_type;
    if (typeof value !== "string" || !(SUPPORT_TYPES as readonly string[]).includes(value)) {
      throw new Error(`Invalid support_type: expected one of ${SUPPORT_TYPES.join(", ")}.`);
    }
    overrides.supportType = value;
  }
  if (args?.support_threshold_angle !== undefined) {
    const value = args.support_threshold_angle;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 90) {
      throw new Error("Invalid support_threshold_angle: expected an integer number of degrees from 0 to 90.");
    }
    overrides.supportThresholdAngle = value;
  }
  return overrides;
}
