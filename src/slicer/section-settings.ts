import type { Printed } from "../cad/printed-section.js";
import { inspectSafe3mfEntries, type Safe3mfInspector } from "../safety/archive.js";
import { SaxesParser } from "saxes";

/** A transfer between the slice and cad_materials.beam. These settings
 * describe a nominal flat, prismatic region. None measures the part. */
export type SectionSettings = {
  basis:"plate_defaults"|"check_region";
  printed?:Printed;
  check?:string[];
};
type Settings=Record<string,unknown>;
const studio=[
  "sparse_infill_density","sparse_infill_pattern","wall_loops","wall_generator",
  "outer_wall_line_width","inner_wall_line_width","line_width","layer_height","initial_layer_print_height",
  "top_shell_layers","bottom_shell_layers","top_shell_thickness","bottom_shell_thickness",
  "alternate_extra_wall","spiral_mode","infill_combination",
  "skin_infill_density","skeleton_infill_density","sparse_infill_density_skin","sparse_infill_density_skeleton",
  "solid_infill_every_layers","automatic_infill_combination",
];
const prusa=[
  "fill_density","fill_pattern","perimeters","perimeter_generator",
  "external_perimeter_extrusion_width","perimeter_extrusion_width","extrusion_width","layer_height","first_layer_height",
  "top_solid_layers","bottom_solid_layers","top_solid_min_thickness","bottom_solid_min_thickness",
  "extra_perimeters","spiral_vase","infill_every_layers",
  "solid_infill_every_layers","automatic_infill_combination",
];
export const sectionKeys=(legacy:boolean)=>legacy?prusa:studio;
export const regionTools=["wall_filament","solid_infill_filament","sparse_infill_filament",
    "perimeter_extruder","infill_extruder","solid_infill_extruder","bottom_layers","top_layers"];
const relevant=new Set([...studio,...prusa,...regionTools]);

// Studio can copy the entire resolved profile onto each object. Keep a
// single unanimous value per key until we know the *selected plate*. A
// bare key means local evidence conflicts or has an unknown interpretation.
export type RegionalSetting=string|{key:string;value:string};
function normalizedLocal(value:unknown){
  const literal=scalar(value);
  if(!literal||!/^[a-zA-Z0-9_.%+-]+$/.test(literal))return;
  const n=number(literal,true);
  return n===undefined?literal:String(n)+(literal.endsWith("%")?"%":"");
}
function differingRegions(entries:RegionalSetting[],plate:Settings,project:Settings){
  const conflicts=new Set<string>();
  for(const item of entries){
    if(typeof item==="string")conflicts.add(item);
    else if(normalizedLocal(plate[item.key]??project[item.key])!==item.value)conflicts.add(item.key);
  }
  return [...conflicts].sort();
}

// An exported model may retain regional overrides that the plate's global
// footer does not describe. Never infer which part carries the applied load.
export async function regionalSettings(archive:Safe3mfInspector):Promise<RegionalSetting[]>{
  const local=new Map<string,string|undefined>();
  let budget=16*1024*1024;
  for(const name of archive.names()){
    if(/^Metadata\/(?:Prusa_Slicer_)?layer_heights_profile\.txt$/i.test(name) && archive.sizeOf(name))
      local.set("layer_heights_profile",undefined);
    if(!/^Metadata\/(?:model_settings\.config|Slic3r_PE_model\.config|(?:Prusa_Slicer_)?layer_config_ranges\.xml)$/i.test(name))continue;
    budget-=archive.sizeOf(name)??0;
    if(budget<0)return ["regional settings exceed inspection limit"];
    const bytes=await archive.read(name);
    if(!bytes?.length)continue;
    const parser=new SaxesParser();
    parser.on("doctype",()=>{throw new Error("Unexpected DTD in region settings.")});
    parser.on("opentag",t=>{
      const k=t.name==="metadata"?t.attributes.key:t.name==="option"?t.attributes.opt_key:undefined;
      if(!k||!relevant.has(k))return;
      const value=t.name==="metadata"?normalizedLocal(t.attributes.value):undefined;
      local.set(k,local.has(k)&&local.get(k)!==value?undefined:value);
    });
    parser.write(new TextDecoder("utf-8",{fatal:true}).decode(bytes)).close();
  }
  return [...local].map(([key,value])=>value===undefined?key:{key,value});
}

/** Missing or unreadable optional settings affect the interpretation of
 * a section. They do not veto an otherwise inspectable print. */
export async function inspectedRegions(bytes:Buffer,source?:RegionalSetting[]){
  let local:RegionalSetting[];
  try { local=await regionalSettings(inspectSafe3mfEntries(bytes)); }
  catch { local=["unreadable local options"]; }
  return [...(source??[]),...local];
}

function scalar(v:unknown):string|undefined{
  if(Array.isArray(v)){
    const first=v[0];
    if(!v.length||v.length>128||v.some(x=>x!==first))return;
    v=first;
  }
  if(typeof v!=="string" && typeof v!=="number")return;
  const s=String(v).trim();
  if(s && s.length<=80)return s;
}
function number(s:string|undefined,percent=false){
  if(!s || !/^(?:\d+(?:\.\d*)?|\.\d+)%?$/.test(s) || (s.endsWith("%") && !percent))return;
  const n=Number.parseFloat(s);
  return n>=0 && n<=100000?n:undefined;
}
function mm(value:number){return Number(value.toFixed(6))}
function count(s:string|undefined){
  const n=number(s);
  return n!==undefined && Number.isInteger(n)?n:undefined;
}

function skin(count:number,min:number,first:number,h:number){
  // A zero layer count disables the surface even if a minimum is retained.
  if(!count)return 0;
  return mm(first + h*Math.max(count-1, Math.ceil((min-first)/h-1e-7)));
}
function emittedWidth(header:string,outer:boolean){
  // Prusa/Orca resolve a zero or relative setting into explicit mm here.
  const re=outer?/^; external perimeters extrusion width = ([\d.]+)mm\s*$/gm:
                 /^; perimeters extrusion width = ([\d.]+)mm\s*$/gm;
  const values=new Set<number>();
  for(const [,s] of header.matchAll(re)){
    const w=number(s);
    if(w && w<10)values.add(w);
  }
  return [...values];
}
function zProfile(gcode:string,height:number,first:number){
  let last=0;
  // A bridge can declare a different extrusion HEIGHT in the middle
  // of one layer. Only compare successive layer-change Z markers.
  const re=/^; ?(?:LAYER_CHANGE|CHANGE_LAYER)\s*\r?\n; ?(?:Z:|Z_HEIGHT:) *([\d.]+)\s*$/gm;
  for(const [,mark] of gcode.matchAll(re)){
    const z=number(mark);
    if(!z || Math.abs(z-last-(last?height:first))>.002)return false;
    last=z;
  }
  return last>0;
}

export function sectionSettings(project:Settings,plate:Settings,gcode:string|undefined,regional?:RegionalSetting[]):SectionSettings|undefined {
  const own=(data:Settings,key:string)=>Object.prototype.hasOwnProperty.call(data,key);
  const has=(k:string)=>own(plate,k)||own(project,k);
  const legacy=own(plate,"perimeters")||(!own(plate,"wall_loops") && has("perimeters")&&!has("wall_loops"));
  const keys=sectionKeys(legacy);
  if(!has(keys[0]) || !has(keys[2]))return;
  const issues=new Set<string>();
  const check=(s:string)=>issues.add(s);
  const fallback=():SectionSettings=>({basis:"check_region",check:[...issues]});
  // A regional setting may change only a few layers of one object.
  const cautions:string[]=[];
  const conflicts=differingRegions(regional??[],plate,project);
  if(conflicts.length)check("Local settings include "+conflicts.slice(0,5).join(", ")+". Check the loaded region.");
  const get=(i:number)=>scalar(plate[keys[i]]??project[keys[i]]);
  const fill=number(get(0),true),pattern=get(1),walls=count(get(2)),h=number(get(7)),first=number(get(8));
  const top=count(get(9)),bottom=count(get(10)),minTop=number(get(11)),minBottom=number(get(12));
  const nozzle=number(scalar(plate.nozzle_diameter??project.nozzle_diameter));
  const feeds=plate.filament_type??project.filament_type;
  if((Array.isArray(feeds)&&feeds.length>1) || (typeof feeds==="string"&&/[;,]/.test(feeds)))
    check("Several feeds are configured. Verify the material of the section.");
  if(["1","true"].includes(get(14)??""))check("Continuous spiral walls require a separate section.");
  const enabled=(v:string|undefined)=>v==="1"||v==="true";
  const named=(k:string)=>scalar(plate[k]??project[k]);
  if(enabled(get(13))){
    if(legacy)cautions.push("Extra perimeters allowed on slopes. Confirm wall count.");
    else check("Wall count varies.");
  }
  if(enabled(named("automatic_infill_combination"))||(!legacy && enabled(get(15)))||
      (number(get(15))??0)>(legacy?1:0))check("Sparse layers may be combined.");
  if((number(named("solid_infill_every_layers"))??0)>0)check("Solid layers may interrupt the sparse core.");
  if(pattern?.toLowerCase()==="lockedzag")check("Skin and skeleton can use different densities. Confirm the local core.");
  if(fill===undefined||fill>100||walls===undefined||!h||h>5||!first||first>5||
      top===undefined||bottom===undefined||minTop===undefined||minBottom===undefined){
    check("Missing or relative layer, wall, fill or minimum skin settings.");
    return fallback();
  }
  if(!gcode||!zProfile(gcode,h,first))check("Layer markers missing, varying or sequential. Measure the skins.");
  const header=gcode?.slice(0,131072)??"";
  const width=(outer:boolean)=>{
    const s=get(outer?4:5);
    const explicit=number(s);
    // Relative widths depend on slicer and tool. Never treat 120% as 120 mm.
    const shown=emittedWidth(header,outer);
    // Width comments may be rounded to 0.01 mm or repeat by region.
    if(shown.length>1 || (explicit && shown.length && Math.abs(shown[0]-explicit)>.00501))
      check("Reported extrusion widths differ. Check the loaded region.");
    return explicit||shown[0]||((s===undefined || explicit===0)?number(get(6)):undefined);
  };
  const outer=width(true),inner=width(false);
  const valid=(n:number|undefined)=>n!==undefined && n>h*(1-Math.PI/4) && n<10;
  if((walls>0&&!valid(outer))||(walls>1&&!valid(inner)))check("Wall extrusion widths are unresolved.");
  if(pattern && !/^[a-z0-9_-]{1,64}$/i.test(pattern))check("Unrecognized sparse pattern.");
  if(issues.size)return fallback();
  const printed:Printed={infill_percent:fill,wall_loops:walls,layer_height_mm:h,first_layer_height_mm:first,
    top_mm:skin(top,minTop,h,h),bottom_mm:skin(bottom,minBottom,first,h),
    ...(walls?{outer_line_width_mm:outer}:{}),...(walls>1?{inner_line_width_mm:inner}:{}),
    ...(pattern?{pattern}:{}),...(nozzle && nozzle<10?{nozzle_mm:nozzle}:{})};
  if(get(3)?.toLowerCase()==="arachne")cautions.unshift("Variable-width walls. Check the actual perimeter thickness.");
  if(!regional)cautions.push("Standalone G-code cannot confirm local overrides. Check the source project.");
  return {basis:"plate_defaults",printed,...(cautions.length?{check:cautions}:{})};
}

export function sectionNote(s:SectionSettings|undefined){
  if(!s)return;
  if(!s.printed)return s.check?.join(" ");
  const p=s.printed;
  const core=p.infill_percent===100?"solid fill":p.infill_percent===0?"no sparse fill":String(p.infill_percent)+"% "+(p.pattern??"fill");
  const widths=p.wall_loops===1?" at "+p.outer_line_width_mm+" mm":
    p.wall_loops && p.wall_loops>1?" at "+p.outer_line_width_mm+"/"+p.inner_line_width_mm+" mm outer/inner":"";
  return "Plate defaults · "+p.wall_loops+(p.wall_loops===1?" wall":" walls")+widths+" · "+core+" · top "+p.top_mm+" mm · bottom "+p.bottom_mm+" mm."+
    (s.check?" "+s.check.join(" "):" Check thin areas in the preview.");
}

