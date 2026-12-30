import { FILAMENT_NOZZLE_SCHEMA, readFilamentNozzles, studioFlow } from "../h3c-nozzles.js";
import type { BambuSliceOptions } from "../stl/stl-manipulator.js";
import { inspectProjectFilaments } from "./project-filaments.js";

export const FILAMENT_NOZZLES = {
  type: "array", minItems: 1, maxItems: 9, items: FILAMENT_NOZZLE_SCHEMA,
  description: "H3C in Bambu Studio. One {diameter,flow} for an STL or one per project filament, in project order, on one 3MF plate. Use the matching nozzle_diameter for a uniform size. Replaces nozzle_volume_type."
};

/** An AMS auto-pick is a convenience for an unassigned model. It's never a
 * material override for a project with assigned flexible, structural or support parts. */
export async function hasProjectMaterials(input:string) {
  if (!/\.3mf$/i.test(input)) return false;
  const info = await inspectProjectFilaments(input);
  return !!info?.slots.some(s => s.type || s.settingsId || s.filamentId);
}

export async function configureFilamentNozzles(args:Record<string,unknown>, model:string, slicer:string, options:BambuSliceOptions) {
  if (args.filament_nozzles === undefined) return;
  const file = String(args.stl_path);
  const singleStl = /\.stl$/i.test(file) && Array.isArray(args.filament_nozzles) && args.filament_nozzles.length === 1;
  if (model !== "h3c" || slicer !== "bambustudio" || (!singleStl && !/\.3mf$/i.test(file)))
    throw new Error("filament_nozzles requires a Bambu Studio H3C 3MF or a single nozzle for an STL.");
  if (args.nozzle_volume_type !== undefined)
    throw new Error("Use either filament_nozzles or nozzle_volume_type.");
  const nozzles = readFilamentNozzles(args.filament_nozzles);
  const profiles = options.loadFilaments?.split(";");
  options.slicePlate ??= 1;
  if (!Number.isSafeInteger(options.slicePlate) || options.slicePlate < 1)
    throw new Error("Select one H3C plate with slice_plate (starts at 1).");
  if (!profiles) {
    const info = !singleStl && await inspectProjectFilaments(file,options.slicePlate);
    if (!info || info.count !== nozzles.length || info.slots.some(s =>
      (!info.usedSlots?.size || info.usedSlots.has(s.index)) && !s.type && !s.settingsId && !s.filamentId))
      throw new Error("Supply a compatible filament profile for each unassigned H3C material slot.");
  } else if (profiles.some(p => !p.trim()) || (profiles.length !== nozzles.length && profiles.length !== 1)) {
    throw new Error("Supply one compatible filament profile for like materials or one profile per H3C nozzle choice.");
  }
  // Keep original cardinality. Only the project resolver knows whether a
  // single choice can be reused without silently replacing a distinct grade.
  options.filamentNozzles = nozzles;
  options.nozzleVolumeType = studioFlow(nozzles[0]);
}

