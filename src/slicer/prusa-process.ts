/** PrusaSlicer process translation. Only fixed command names and validated
 * numbers may become arguments. No user INI text becomes G-code or a flag. */
import {readFileSync,statSync} from "node:fs";
import {inspectSafe3mfFile} from "../safety/archive.js";
import {corePattern,intent,processSpeedCaps} from "./process-plan.js";

// In PrusaSlicer project settings come first, then each --load in
// order, then the command-line overrides. Verified on 2.9.4.
export async function embeddedPrusa(path:string) {
  if(!/\.3mf$/i.test(path))return "";
  const {archive}=await inspectSafe3mfFile(path);
  const name="Metadata/Slic3r_PE.config";
  if((archive.sizeOf(name)??0)>8*1024*1024)throw new Error("Too much embedded PrusaSlicer configuration.");
  return (await archive.read(name))?.toString("utf8")??"";
}

const readSettings=(files:string[],embedded="")=>{
  const values=new Map<string,string>();
  for(const line of embedded.split(/\r?\n/)){
    const match=/^\s*;?\s*([a-z0-9_]+)\s*=\s*([^#\r\n]{0,384})$/i.exec(line);
    if(match)values.set(match[1],match[2].trim());
  }
  for(const file of files){
    const s=statSync(file);
    if(!s.isFile()||s.size>8*1024*1024)throw new Error("Choose one exported PrusaSlicer print configuration.");
    for(const line of readFileSync(file,"utf8").split(/\r?\n/)){
      const match=/^\s*([a-z0-9_]+)\s*=\s*([^#\r\n]{0,384})$/i.exec(line);
      if(match)values.set(match[1],match[2].trim());
    }
  }
  return values;
};
const number=(v:string|undefined)=>{
  if(v===undefined||!/^(?:\d+\.?\d*|\.\d+)%?$/.test(v))return;
  const n=Number.parseFloat(v);
  return Number.isFinite(n)?n:undefined;
};
type Control=Partial<Record<string,string>>;
export function prusaPlain(files:string[],embedded=""):string[] {
  return readSettings(files,embedded).get("binary_gcode")==="1"?["--no-binary-gcode"]:[];
}
export function prusaProcess(keys:Control,files:string[],embedded=""){
  if(Object.keys(keys).some(k=>["enable_support","support_type","support_threshold_angle"].includes(k)))
    throw new Error("Support overrides apply to Bambu Studio and OrcaSlicer only. Use the selected PrusaSlicer support configuration.");
  const targets=keys.process_intent===undefined?undefined:intent(JSON.parse(keys.process_intent));
  const cfg=readSettings(files,embedded);
  const args:string[]=[];
  const send=(name:string,value:string|number)=>args.push("--"+name,String(value));
  const titles=new Set(targets?.goals);
  const has=(goal:NonNullable<typeof targets>["goals"][number])=>titles.has(goal);
  if(has("beam-interlocking"))throw new Error("This PrusaSlicer path cannot set beam interlocking. Use modeled anchors or a slicer that exports the interlock.");
  if(has("optical-mix"))throw new Error("Mixed optical sublayers require a compatible Studio project.");
  if(keys.layer_height!==undefined)send("layer-height",Number(keys.layer_height));
  const walls=number(keys.wall_loops);
  const floor=Math.max(number(keys.wall_loops_floor)??0,has("shell-strength")?4:0);
  if(walls!==undefined||floor>0)send("perimeters",walls??Math.max(floor,number(cfg.get("perimeters"))??0));
  const density=number(keys.sparse_infill_density);
  const fillFloor=number(keys.sparse_infill_density_floor);
  if(has("clear-through")&&density!==undefined&&density!==100)
    throw new Error("A clear-through solid needs 100% infill. Resolve the explicit infill choice.");
  const fill=has("clear-through")?100:density??(fillFloor!==undefined?
    Math.max(fillFloor,number(cfg.get("fill_density"))??0):undefined);
  if(fill!==undefined)send("fill-density",fill+"%");
  const core=corePattern(targets,false);
  if(core==="gyroid" && [0,100].includes(fill??number(cfg.get("fill_density"))??-1))
    throw new Error("Gyroid needs a sparse core. Resolve the density or remove gyroid-infill.");
  if(core)send("fill-pattern",core);
  else if(fill===100&&!has("clear-through")&&!["rectilinear","alignedrectilinear","concentric","hilbertcurve",
      "archimedeanchords","octagramspiral"].includes(cfg.get("fill_pattern")??""))send("fill-pattern","rectilinear");
  if(!targets)return args;

  // Respect numbers and lower relative limits from a loaded profile. An
  // autospeed of 0 is controlled by the profile's volumetric envelope.
  const speeds=processSpeedCaps(targets,true);
  if(has("outside-fit"))args.push("--external-perimeters-first");
  if(has("curl-control")){
    const brim=cfg.get("brim_type");
    if(!brim||brim==="no_brim")send("brim-type","outer_only");
    send("brim-width",Math.max(5,number(cfg.get("brim_width"))??0));
  }
  if(has("clear-through")){
    // More than one solid skin rotates interior skin passes, even when
    // PrusaSlicer reports aligned top, bottom and infill patterns.
    for(const name of ["fill-pattern","top-fill-pattern","bottom-fill-pattern"])send(name,"alignedrectilinear");
    for(const face of ["top","bottom"]){
      send(face+"-solid-layers",1);
      send(face+"-solid-min-thickness",0);
    }
  }else{
    if(has("diffuser"))send("top-fill-pattern","monotonic");
  }
  if(has("smooth-top")||has("smooth-highest")){
    args.push("--ironing");
    send("ironing-type",has("smooth-top")?"top":"topmost");
    if(targets.direction_deg!==undefined) {
      // 2.9.4 has no separate ironing angle. Measured deposited angle = fill angle - 45°.
      send("fill-angle",(targets.direction_deg+45)%180);
    }
    if(targets.trial && targets.trial!=="preset"){
      const nozzles=(cfg.get("nozzle_diameter")??"").split(/[,;]/);
      const stock=(cfg.get("filament_type")??"").split(/[,;]/);
      if(!nozzles.every(v=>Number(v)===.4)||!stock.every(v=>/^PLA(?:$|[- ])/i.test(v.trim())))
        throw new Error("A named ironing trial needs a confirmed PLA / 0.4 mm configuration. Use the resolved preset or a matched trial.");
      send("ironing-speed",targets.trial==="flat-60"?60:65);
      send("ironing-flowrate",targets.trial==="flat-60"?"30%":"22%");
      send("ironing-spacing",.15);
    }
  }
  // Defaults for a bare CLI in 2.9.4. A resolved profile always takes precedence.
  const defaults:Record<string,string>={perimeter_speed:"60",external_perimeter_speed:"50%",
    infill_speed:"80",solid_infill_speed:"20",top_solid_infill_speed:"15",bridge_speed:"60"};
  const parents:Record<string,string>={external_perimeter_speed:"perimeter_speed",solid_infill_speed:"infill_speed",
    top_solid_infill_speed:"solid_infill_speed"};
  function speed(key:string):number|undefined{
    const raw=cfg.get(key)??defaults[key];
    const v=number(raw);
    if(!v||!raw.endsWith("%"))return v;
    const base=parents[key]&&speed(parents[key]);
    return base?v*base/100:undefined;
  }
  for(const [key,maximum] of speeds){
    const current=speed(key);
    if(current&&current>maximum)send(key.replace(/_/g,"-"),maximum);
  }
  return args;
}

