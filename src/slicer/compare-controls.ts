import type {Controls} from "./process-project.js";
import {plateProcess,processValues} from "./plate-process.js";
import {inspectSafe3mfFile, readBoundedPrintFile} from "../safety/archive.js";
import type {NativeNotice} from "./slice-notices.js";

const supportKeys=["enable_support","support_type","support_threshold_angle"];
export {supportKeys};
const keys=["wall_loops","sparse_infill_density","layer_height","perimeters","fill_density",
  "spiral_mode","spiral_vase","support_material","support_material_threshold",...supportKeys];
const numeric=(value:unknown,pct=false)=>{
  const t=String(value??"").trim();
  if(!/^(?:\d+\.?\d*|\.\d+)%?$/.test(t) || (!pct&&t.endsWith("%")))return;
  const n=Number.parseFloat(t);
  return Number.isFinite(n)?n:undefined;
};
const toggle=(value:unknown)=>/^(1|true)$/i.test(String(value))?"on":/^(0|false)$/i.test(String(value))?"off":undefined;

/** Compare a request with settings, never with the number of support
 * moves actually needed by this shape. A minimum allows a stronger preset. */
export function compareControls(cfg:Record<string,unknown>,prusa:boolean,plate:number,req:Controls,
    strength=false,limits?:string[]){
  const differences:string[]=[];
  const wall=prusa?"perimeters":"wall_loops",fill=prusa?"fill_density":"sparse_infill_density";
  const enabled=prusa?"support_material":"enable_support",angle=prusa?"support_material_threshold":"support_threshold_angle";
  const say=(key:string,requested:string,actual:string)=>{
    differences.push("Changed "+key+" on plate "+(plate+1)+". Requested "+requested+", plate reports "+actual+".");
  };
  const missing=(key:string)=>limits?.push("The output does not confirm "+key+".");
  const vase=toggle(cfg[prusa?"spiral_vase":"spiral_mode"])==="on";
  const minWalls=Math.max(strength?4:0,numeric(req.wall_loops_floor)??0);
  for(const [k,target,minimum] of [
    [wall,req.wall_loops,minWalls],[fill,req.sparse_infill_density,numeric(req.sparse_infill_density_floor,true)??0],
    ["layer_height",req.layer_height,0]
  ] as const){
    if(target===undefined&&!minimum)continue;
    const n=target===undefined?minimum:numeric(target,k===fill);
    if(n===undefined)continue;
    const reported=numeric(cfg[k],k===fill);
    if(reported===undefined){missing(k);continue}
    const suffix=k===fill?"%":k==="layer_height"?" mm":"";
    if(target===undefined?reported<n:Math.abs(reported-n)>1e-5)
      say(k,(target===undefined?"at least ":"")+n+suffix,reported+suffix+(vase&&k!=="layer_height"?" in vase mode":""));
  }
  const support=toggle(cfg[enabled]),want=toggle(req.enable_support);
  if(want!==undefined){
    if(support===undefined)missing(enabled);
    else if(want!==support)say(enabled,want,support);
  }
  if(support==="on"&&want!=="off"){
    const type=cfg.support_type;
    if(req.support_type!==undefined && !prusa){
      if(typeof type!=="string"||!/^(?:normal|tree)\((?:auto|manual)\)$/.test(type))missing("support_type");
      else if(type!==req.support_type)say("support_type",req.support_type,type);
    }
    const a=numeric(req.support_threshold_angle),v=numeric(cfg[angle]);
    if(a!==undefined&&a!==0&&!String(type).includes("manual")){
      if(v===undefined)missing(angle);
      else if(a!==v)say(angle,a+"°",v+"°");
    }
  }
  return differences;
}

/** Ordinary jobs have no named process intent. Review a known difference,
 * keeping an otherwise valid slice and its native report intact. The
 * inspector still checks the final file before dispatch. */
export async function changedControls(path:string,index:number|undefined,req:Controls):Promise<NativeNotice[]>{
  if(!Object.keys(req).some(k=>keys.includes(k)||k.endsWith("_floor")))return [];
  const notes:NativeNotice[]=[];
  function observe(bytes:Buffer,plate:number){
    const {block,prusa}=plateProcess(bytes);
    if(!block)return;
    const different=compareControls(processValues(block,keys),prusa,plate,req);
    if(different.length)notes.push({kind:"review",text:different.join(" ")});
  }
  if(/\.3mf$/i.test(path)){
    const {archive}=await inspectSafe3mfFile(path);
    for(const name of archive.names()){
      const m=/^Metadata\/plate_([1-9]\d{0,3})\.gcode$/.exec(name);
      if(!m)continue;
      const plate=Number(m[1])-1;
      if(index!==undefined && plate!==index)continue;
      const data=await archive.read(name);
      if(data)observe(data,plate);
      if(notes.length>=12)break;
    }
  }else if(/\.(?:gcode|gco|g)$/i.test(path))observe(await readBoundedPrintFile(path),index??0);
  return notes;
}

