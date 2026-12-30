/**
 * A Studio project contains a snapshot of machine, print and filament defaults.
 * The first difference list records which print settings the author changed.
 * The remaining entries belong to filaments and the machine.
 */
const selectors = ["wall_filament", "sparse_infill_filament", "solid_infill_filament"];
const processShape = [
  "layer_height","wall_loops","top_shell_layers","bottom_shell_layers","top_shell_thickness","bottom_shell_thickness",
  "sparse_infill_density","sparse_infill_pattern","enable_support","support_type","support_filament","support_interface_filament",
  "interlocking_beam","interlocking_beam_width","interlocking_beam_layer_count","interlocking_depth",
  "interlocking_boundary_avoidance","interlocking_orientation",
];
const hardware = new Set([
  "print_extruder_id","print_extruder_variant","print_compatible_printers","default_filament_profile",
  "unprintable_filament_types","printer_settings_id","printer_model","nozzle_diameter","nozzle_type",
  "nozzle_volume_type","machine_start_gcode","machine_end_gcode","machine_pause_gcode","change_filament_gcode",
  "print_settings_id","inherits","include","default_print_profile","compatible_printers",
]);

export function projectProcessForTarget(
  project: Record<string,unknown>, target: Record<string,unknown> | undefined,
): Record<string,unknown> {
  if (project.from !== "project") return project;
  const changed = project.different_settings_to_system;
  // An absent difference list gives us no reason to undo a designer's choice.
  if (!Array.isArray(changed) || typeof changed[0] !== "string") return project;
  const overrides = new Set(changed[0].split(";").map(s=>s.trim()).filter(Boolean));
  const output = {...project};
  // Older projects materialized "1" even when the part controlled the tool.
  // The current Studio CLI treats it as an explicit override of *all* parts.
  // 0 follows the part. Leave deliberately assigned selectors (and support)
  // untouched. A process saved from another slicer has no such convention.
  const legacy = /^0?2\.0?[0-8]\./.test(String(project.version));
  if (legacy) {
    for (const key of selectors) {
      if (!overrides.has(key) && String(project[key]) === "1") output[key] = "0";
    }
  }
  const base = target?.default_print_profile;
  const foreign = typeof project.printer_model === "string" && typeof target?.printer_model === "string"
    && project.printer_model !== target.printer_model;
  if (!foreign || typeof base !== "string" || !base.trim()) return output;

  // On a different printer, inherit that machine's process. Do not replay
  // another toolhead's variant tables, start code or limits. Carry the design
  // and authored process overrides, including any deliberately assigned tools.
  const process:Record<string,unknown> = {from:"project",name:"project_settings",print_settings_id:base};
  for (const key of [...processShape,...selectors,...overrides]) {
    if (Object.prototype.hasOwnProperty.call(output,key) && !hardware.has(key) && key !== "__proto__") process[key]=output[key];
  }
  return process;
}

