import {open} from "node:fs/promises";
import {SaxesParser} from "saxes";
import type {Safe3mfInspector} from "../safety/archive.js";
import {intent,processSpeedCaps} from "./process-plan.js";
import type {Controls} from "./process-project.js";

/** 1-based 3MF filament IDs. Never AMS addresses, tool docks or colormap indices. */
export type ClarityScope={slots:number[];parts:number};
export type SlotProfile=Record<string,unknown>|undefined;
const MAX_PROFILE_BYTES=1024*1024;
const visible=/\b(?:translucent|transparent|see[- ]through|clear)\b/i;
const patterns=["sparse_infill_pattern","bottom_surface_pattern","top_surface_pattern","internal_solid_infill_pattern"];
const cap=processSpeedCaps({goals:["clear-through"]});
type Grade=Record<string,unknown>;
type Region={start:number; normal:boolean; slot?:number;settings:Map<string,string>};
type Element={slot?:number;parts:Region[]};
const decode=(b:Uint8Array)=>new TextDecoder("utf-8",{fatal:true}).decode(b);
const sameSlots=(a:number[],b:number[])=>a.length===b.length&&a.every((v,i)=>v===b[i]);

/** Keep other feeds, especially the flexures and seals, out of a solid optical process.
 * A known named volume is required. Do not infer transparency from an RGB value. */
export function transparentSlots(project:Grade):number[]{
  const types=Array.isArray(project.filament_type)?project.filament_type:[];
  const ids=Array.isArray(project.filament_settings_id)?project.filament_settings_id:[];
  return Array.from({length:Math.max(types.length,ids.length)},(_,i)=>i+1)
    .filter(n=>[types[n-1],ids[n-1]].some(s=>typeof s==="string"&&visible.test(s)));
}

/** Extract 1-based transparent slots from supplied per-slot filament profile JSONs.
 * Reads only declared profile identity fields (never filenames, RGB/alpha, lone "PETG" or order). */
export function transparentProfileSlots(profiles:readonly SlotProfile[]):number[]{
  const strings=(v:unknown):string[]=>typeof v==="string"?[v]:Array.isArray(v)?v.filter((x):x is string=>typeof x==="string"):[];
  return profiles.flatMap((profile,index)=>{
    if(!profile||typeof profile!=="object"||Array.isArray(profile))return [];
    const fields=[
      ...strings(profile.name),
      ...strings(profile.filament_settings_id),
      ...strings(profile.filament_type),
      ...strings(profile.inherits),
    ];
    return fields.some(s=>visible.test(s))?[index+1]:[];
  });
}

/** Read explicit per-slot filament profile JSONs from a semicolon-separated load_filaments list.
 * Preserves exact positional arity (empty entries stay undefined). Reads only regular bounded files
 * (<= 1 MiB) and never inspects file paths or filenames. Single-entry lists are not per-slot evidence. */
export async function readSlotProfiles(loadFilaments?:string):Promise<SlotProfile[]>{
  if(!loadFilaments||!loadFilaments.trim())return [];
  const entries=loadFilaments.split(";").map(s=>s.trim());
  if(entries.length<2)return [];
  return Promise.all(entries.map(async file=>{
    if(!file)return undefined;
    let handle:Awaited<ReturnType<typeof open>>|undefined;
    try{
      handle=await open(file,"r");
      const info=await handle.stat();
      if(!info.isFile()||info.size<=0||info.size>MAX_PROFILE_BYTES)return undefined;
      const buf=Buffer.alloc(info.size);
      let offset=0;
      while(offset<info.size){
        const {bytesRead}=await handle.read(buf,offset,info.size-offset,offset);
        if(!bytesRead)break;
        offset+=bytesRead;
      }
      const parsed=JSON.parse(decode(buf.subarray(0,offset))) as unknown;
      return parsed&&typeof parsed==="object"&&!Array.isArray(parsed)?parsed as Grade:undefined;
    }catch{
      return undefined;
    }finally{
      await handle?.close().catch(()=>undefined);
    }
  }));
}

/** Resolve explicit part slots, including inherited object slots. Only insert new
 * process metadata inside normal parts. No rewriting coordinates, XML or materials. */
export function opticalParts(xml:string,slots:number[],verify=false){
  const parser=new SaxesParser({xmlns:false});
  let object:Element|undefined,part:Region|undefined;
  const target:Region[]=[];
  let unresolved=false,normal=0;
  parser.on("doctype",()=>{throw new Error("Unexpected declaration in optical project.")});
  parser.on("opentag",tag=>{
    if(tag.name==="object"){
      if(object) throw new Error("Nested optical objects cannot be resolved.");
      object={parts:[]};
    }
    if(!object)return;
    if(tag.name==="part"){
      if(part)throw new Error("Nested optical parts cannot be resolved.");
      part={start:parser.position,normal:!tag.attributes.subtype||tag.attributes.subtype==="normal_part",settings:new Map()};
      if(tag.isSelfClosing&&part.normal)unresolved=true;
      object.parts.push(part);
    }
    if(tag.name!=="metadata")return;
    const {key,value}=tag.attributes;
    if(!key||value===undefined)return;
    if(key==="extruder"){
      const owner=part??object;
      if(owner.slot!==undefined||!/^\d+$/.test(value))unresolved=true;
      owner.slot=Number(value);
    }
    if(part){
      if(part.settings.has(key)&&[...patterns,"sparse_infill_density",...cap.keys()].includes(key))unresolved=true;
      part.settings.set(key,value);
    }
  });
  parser.on("closetag",tag=>{
    if(tag.name==="part")part=undefined;
    if(tag.name!=="object"||!object)return;
    if(!object.parts.length)unresolved=true;
    for(const p of object.parts){
      if(!p.normal)continue;
      normal++;
      const slot=p.slot||object.slot;
      if(!slot)unresolved=true;
      else if(slots.includes(slot))target.push(p);
    }
    object=undefined;
  });
  parser.write(xml).close();
  if(!normal||unresolved||!target.length)
    throw new Error("Cannot map transparent filament to the printable parts. Check the project’s per-part filament assignments.");
  let body="",offset=0;
  for(const t of target){
    const settings=new Map([...patterns.map(k=>[k,"alignedrectilinear"] as const),["sparse_infill_density","100%"]] as [string,string][]);
    for(const [key,ceiling] of cap)settings.set(key,String(ceiling));
    body+=xml.slice(offset,t.start);offset=t.start;
    for(const [k,v] of settings){
      const previous=t.settings.get(k);
      if(previous!==undefined&&cap.has(k)&&previous.split(",").every(s=>Number(s)>0&&Number(s)<=Number(v)))continue;
      if(previous===v)continue;
      if(verify||previous!==undefined)throw new Error("Check "+k+" on the transparent part. Its local setting "+(previous??"was not exported")+" differs from "+v+".");
      body+='\n      <metadata key="'+k+'" value="'+v+'"/>';
    }
  }
  return {xml:body+xml.slice(offset),parts:target.length};
}

export async function regionalClarity(archive:Safe3mfInspector,keys:Controls,suppliedProfiles:readonly SlotProfile[]=[]){
  if(!keys.process_intent)return;
  const plan=intent(JSON.parse(keys.process_intent));
  if(!plan.goals.includes("clear-through"))return;
  const explicitSlots=plan.clear_slots;
  const project="Metadata/project_settings.config",model="Metadata/model_settings.config";
  if((archive.sizeOf(project)??0)>16*1024*1024)throw new Error("Optical project metadata exceeds 16 MiB.");
  const file=await archive.read(project);
  if(!file){
    if(explicitSlots?.length)
      throw new Error("Missing project filament metadata (Metadata/project_settings.config) required for process_intent.clear_slots. Export a Bambu Studio 3MF with filament declarations, or slice the viewing part on its own plate without clear_slots.");
    return;
  }
  const p=JSON.parse(decode(file));
  const count=Math.max(...[p.filament_type,p.filament_settings_id,p.filament_colour].map(v=>Array.isArray(v)?v.length:0));
  if(explicitSlots?.some(s=>s>count)){
    const bad=explicitSlots.find(s=>s>count)!;
    throw new Error(`process_intent.clear_slots includes slot ${bad}, but this 3MF declares only ${count} filament slot${count===1?"":"s"}.`);
  }
  if(count<=1)return;
  const projectSlots=transparentSlots(p);
  const slotProfiles=suppliedProfiles.length>=2?suppliedProfiles.slice(0,count):[];
  const hasCompleteProfiles=slotProfiles.length===count&&slotProfiles.every(item=>item!==undefined);
  const profileSlots=transparentProfileSlots(slotProfiles);
  let slots:number[];
  if(explicitSlots?.length){
    // Honor explicit subsets of named transparent slots (e.g. only one of two translucent slots is the viewing pane),
    // while refusing genuine contradictions where an explicit slot is outside named transparent slots.
    if(projectSlots.length&&explicitSlots.some(s=>!projectSlots.includes(s)))
      throw new Error(`process_intent.clear_slots [${explicitSlots.join(", ")}] conflicts with the 3MF’s named transparent slot(s) [${projectSlots.join(", ")}]. Align the 3MF filament names or update clear_slots.`);
    if(profileSlots.length&&explicitSlots.some(s=>!profileSlots.includes(s)))
      throw new Error(`process_intent.clear_slots [${explicitSlots.join(", ")}] conflicts with supplied load_filaments transparent slot(s) [${profileSlots.join(", ")}]. Align load_filaments with the 1-based model slots or update clear_slots.`);
    slots=explicitSlots;
  }else{
    if(projectSlots.length&&profileSlots.length&&!sameSlots(projectSlots,profileSlots)){
      throw new Error(`Transparent filament slot mismatch: the 3MF names slot ${projectSlots.join(", ")}, while supplied load_filaments profiles name slot ${profileSlots.join(", ")}. Align the model’s filament slots with load_filaments, or pass process_intent.clear_slots if only a subset should use clear-through.`);
    }
    slots=projectSlots.length?projectSlots:(hasCompleteProfiles?profileSlots:[]);
  }
  if(slots.length>=count)return;
  if(!slots.length){
    const declared=Array.from({length:count},(_,i)=>{
      const label=(Array.isArray(p.filament_type)&&typeof p.filament_type[i]==="string"&&p.filament_type[i])
        ||(Array.isArray(p.filament_settings_id)&&typeof p.filament_settings_id[i]==="string"&&p.filament_settings_id[i])
        ||"unnamed";
      return `${i+1}=${label}`;
    }).join(", ");
    const incompleteNote=suppliedProfiles.length>=2&&!hasCompleteProfiles
      ?" Supplied load_filaments is incomplete or unreadable for at least one model slot.":"";
    throw new Error(
      `Cannot identify the clear-through viewing slot on this mixed-material 3MF (declared model slots: ${declared}).${incompleteNote} ` +
      `Do not guess from colour or order. Resolve in one step by either: ` +
      `(1) setting process_intent.clear_slots to the 1-based model filament slot(s) (e.g. {"goals":["clear-through"],"clear_slots":[1]}), ` +
      `(2) passing complete named transparent per-slot filament profiles in load_filaments, or ` +
      `(3) naming the transparent material (e.g. "PETG Translucent") on that slot in the 3MF.`
    );
  }
  if(keys.sparse_infill_density!==undefined&&keys.sparse_infill_density!=="100%")
    throw new Error("A clear-through solid needs 100% infill. Resolve the explicit infill choice.");
  if((archive.sizeOf(model)??0)>16*1024*1024)throw new Error("Optical part metadata exceeds 16 MiB.");
  const data=await archive.read(model);
  if(!data)throw new Error("Missing per-part filament assignments for this mixed clear-through project.");
  return {slots,xml:decode(data),model};
}

/** Rejects mixed-material clear-through on non-Studio slicers so local optics never silently leak onto flexible/opaque bodies. */
export async function assertNonStudioClaritySafe(archive:Safe3mfInspector):Promise<void>{
  const project="Metadata/project_settings.config";
  if((archive.sizeOf(project)??0)>16*1024*1024)throw new Error("Optical project metadata exceeds 16 MiB.");
  const file=await archive.read(project);
  if(!file)return;
  const p=JSON.parse(decode(file));
  const count=Math.max(...[p.filament_type,p.filament_settings_id,p.filament_colour].map(v=>Array.isArray(v)?v.length:0));
  if(count<=1)return;
  if(transparentSlots(p).length>=count)return;
  throw new Error("Per-part clear-through on a mixed-material 3MF requires Bambu Studio so non-viewing parts keep their own process. On this slicer, slice the transparent viewing part on its own plate.");
}

/** Only the optical settings are local. Supports, strength, explicit choices and
 * any other requested process keep their usual scope. */
export function globalControls(keys:Controls){
  const {process_intent:encoded,...others}=keys;
  if(!encoded)return others;
  const p=intent(JSON.parse(encoded));
  const goals=p.goals.filter(s=>s!=="clear-through");
  if(!goals.length)return others;
  const {clear_slots:_clear,...rest}=p;
  return {...others,process_intent:JSON.stringify({...rest,goals})};
}

/** Match the resolved stock grade and variant values before applying the trial.
 * Leave calibrated, third-party, different nozzle and custom profiles alone.
 * No grade widening. Keep first layer, bridge cooling and volumetric limits. */
export function throughProfile(profile:Grade){
  const entries=(key:string)=>Array.isArray(profile[key])?profile[key]:[];
  const same=(key:string,n:number)=>entries(key).length>0&&entries(key).every(v=>Number(v)===n);
  const name="Bambu PETG Translucent @BBL H3C";
  if(profile.name!==name||profile.filament_id!=="GFG01"||entries("filament_settings_id")[0]!==name||
      entries("filament_type")[0]!=="PETG"||!same("filament_diameter",1.75)||!same("nozzle_temperature",245)||
      !same("filament_flow_ratio",.95)||!same("fan_min_speed",10)||!same("fan_max_speed",30)||
      !same("additional_cooling_fan_speed",10)||!same("filament_max_volumetric_speed",6)||
      !entries("nozzle_temperature_range_high").length||!entries("nozzle_temperature_range_low").length||
      !entries("nozzle_temperature_range_high").every(v=>Number(v)>=260)||
      !entries("nozzle_temperature_range_low").every(v=>Number(v)<=260))return;
  const overhang=same("override_process_overhang_speed",0)&&same("filament_enable_overhang_speed",1)&&
    same("filament_overhang_2_4_speed",50)&&same("filament_overhang_3_4_speed",30);
  return {...profile,...(overhang?{
      override_process_overhang_speed:entries("override_process_overhang_speed").map(()=>"1"),
      filament_overhang_2_4_speed:entries("filament_overhang_2_4_speed").map(()=>"20"),
      filament_overhang_3_4_speed:entries("filament_overhang_3_4_speed").map(()=>"20"),
    }:{}),nozzle_temperature:entries("nozzle_temperature").map(()=>"260"),
    filament_flow_ratio:entries("filament_flow_ratio").map(()=>"1"),
    fan_min_speed:entries("fan_min_speed").map(()=>"0"),
    fan_max_speed:entries("fan_max_speed").map(()=>"0"),
    additional_cooling_fan_speed:entries("additional_cooling_fan_speed").map(()=>"0")};
}

/**
 * Bambu Studio applies `overhang_2_4_speed` (50 mm/s) and `overhang_3_4_speed` (30 mm/s) as absolute
 * speeds even when a transparent part's wall speeds are capped to 20 mm/s for `clear-through`.
 * Cap only overhang speeds > 20 mm/s on the transparent filament slot(s), preserving thermal, flow,
 * fan, volumetric and lower-speed settings and leaving other slots (e.g. TPU) untouched.
 */
export function throughOverhangCap(profile:Grade):Grade|undefined{
  const keys=[
    "filament_overhang_1_4_speed",
    "filament_overhang_2_4_speed",
    "filament_overhang_3_4_speed",
    "filament_overhang_4_4_speed",
    "filament_overhang_totally_speed",
  ];
  const entries=(k:string)=>Array.isArray(profile[k])?profile[k]:[];
  const len=Math.max(
    entries("override_process_overhang_speed").length,
    entries("filament_overhang_2_4_speed").length,
    entries("filament_overhang_3_4_speed").length,
    entries("filament_type").length,
  );
  if(!len)return undefined;
  const overrideArr=entries("override_process_overhang_speed");
  const alreadyOverrides=overrideArr.length>0&&overrideArr.every(v=>Number(v)===1);
  const enableArr=entries("filament_enable_overhang_speed");
  if(alreadyOverrides&&enableArr.length>0&&enableArr.every(v=>Number(v)===0))return undefined;
  let changed=!alreadyOverrides;
  const patch:Grade={};
  if(!alreadyOverrides){
    patch.override_process_overhang_speed=Array.from({length:len},()=>"1");
    if(!enableArr.length||enableArr.some(v=>Number(v)!==1)){
      patch.filament_enable_overhang_speed=Array.from({length:enableArr.length||len},()=>"1");
    }
  }
  for(const k of keys){
    const arr=entries(k);
    if(!arr.length){
      if(k==="filament_overhang_2_4_speed"||k==="filament_overhang_3_4_speed"){
        patch[k]=Array.from({length:len},()=>"20");
        changed=true;
      }
      continue;
    }
    const capped=arr.map(v=>Number(v)>20?"20":v);
    if(capped.some((v,i)=>v!==arr[i])){
      patch[k]=capped;
      changed=true;
    }
  }
  return changed?{...profile,...patch}:undefined;
}

/** Studio treats the first layer as a shared process even when it serializes
 * a different number on a part. Cap only positive absolute speed entries.
 * Use the compatible non-crossing base beneath local optical volumes. */
export function opticalBase<T extends Grade>(profile:T,slots?:number[]){
  if(!slots)return profile;
  const out:Grade={...profile};
  const cap=(v:unknown)=>Number(v)>20? "20":v;
  for(const key of ["initial_layer_speed","initial_layer_infill_speed"]){
    const v=profile[key];
    if(v!==undefined)out[key]=Array.isArray(v)?v.map(cap):cap(v);
  }
  if(slots.length&&profile.sparse_infill_pattern==="grid")out.sparse_infill_pattern="zig-zag";
  return out as T;
}

