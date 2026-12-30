/** Narrow only the printer process created for an individual Counterpart design.
 * The app uses a different connection for setup, commissioning and printing. */
import { sourceTools } from "./read-pass-source.js";
import { materialsInput } from "./materials.js";

const basic = ["cad_run", "cad_view", "cad_check_fit", "design_guidance"];
const design = [...basic, ...sourceTools.map(t=>t.name), "cad_examples", "cad_materials", "get_slice_settings", "get_printer_filaments",
  "slice_stl", "inspect_print_file", "counterpart_make_3mf", "counterpart_design_context"];
const archive = [...design, "list_3mf_plates", "list_3mf_plate_objects", "counterpart_part_meshes", "get_stl_info"];
const scopes = {code:design, locate:basic, archive, question:["cad_materials", "design_guidance"]};
const scope = process.env.COUNTERPART_DESIGN_PASS;
const allowed = scope && Object.prototype.hasOwnProperty.call(scopes, scope) ? new Set(scopes[scope as keyof typeof scopes]) : undefined;
export const inDesignWorker = allowed !== undefined;
export function workerAllows(name:string) {return !allowed || allowed.has(name);}

type Tool = { name:string; description?:string; inputSchema?:unknown };
/** Remove long field commentary from the pass copy only. Keep units, enums, unions,
 * field names, required sets and value bounds intact, including nested filament arrays. */
function concise(schema:unknown):unknown {
  if (Array.isArray(schema)) return schema.map(concise);
  if (!schema || typeof schema!=="object") return schema;
  return Object.fromEntries(Object.entries(schema).filter(([name,value])=>name!=="description" || typeof value!=="string" || value.length<80)
    .map(([k,v])=>[k,concise(v)]));
}
const descriptions: Record<string,string> = {
  design_guidance:'Read one relevant chapter per call, e.g. {"name":"fdm_fit"}. Use an exact name from the list.',
  cad_materials:"Call one operation. Use help with an operation name for its full arguments and units. stock reads this pass's library. Compute using mm, N and MPa.",
  slice_stl:"Slice a checkpoint only. Match the profile, stock and nozzle. Inspect per-plate warnings and process verification.",
  get_slice_settings:"Resolve effective process settings before slicing.",
  get_printer_filaments:"Read current loaded feeds for a consequential choice.",
  counterpart_design_context:"Refresh the selected printer's installed hardware, limits and inventory.",
  counterpart_make_3mf:"Pack separate CAD solids with deliberate placement and colour in a 3MF.",
  cad_examples:"List the CAD cookbook or get one named worked example.",
  cad_check_fit:"Check explicit rigid poses, clearance and insertion paths of two watertight manifold STL meshes.",
  cad_run:"Build, check and render. Supply one of script, script_path or example. Use parameters to edit a prior source.",
  cad_view:"Inspect renders or sections in millimetres.",
};
function workerInput(tool:Tool) {
  if(tool.name==="cad_materials") {
    // Retain each callable operation. The lab and analysis schemas are fetched one at
    // a time. The actual handler still validates the full schema on every invocation.
    const inline = new Set(["lookup","estimate","process","decision","stock","catalog","help"]);
    return {...materialsInput, properties:Object.fromEntries(Object.entries(materialsInput.properties).map(([op,schema])=>
      [op,inline.has(op) ? concise(schema) : {type:"object", additionalProperties:true}]))};
  }
  if(tool.name==="design_guidance") {
    const schema=tool.inputSchema as {properties:{name:unknown}};
    return {...schema,properties:{name:schema.properties.name}};
  }
  return concise(tool.inputSchema);
}
export function workerTools<T extends Tool>(tools:T[]):T[] {
  if (!allowed) return tools;
  return tools.filter(t=>workerAllows(t.name)).map(t=>({...t,inputSchema:workerInput(t),
    ...(descriptions[t.name] ? {description:descriptions[t.name]}:{})}));
}

