import {reproducibleProject} from "../safety/archive.js";
import type { RegionalSetting } from "./section-settings.js";
/** Some 3MF settings take precedence over the slicer's global profile. Reconcile
 * intentional changes at their original scope. The input file remains intact. */
import {checkedInsertProject,insertFile,writeInserts} from "./insert-project.js";
import {globalControls,regionalClarity,opticalParts,type ClarityScope,type SlotProfile} from "./clarity.js";
import { SaxesParser } from "saxes";
import { regionalSettings } from "./section-settings.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { inspectSafe3mfFile, loadSafe3mfArchive, type Safe3mfInspector } from "../safety/archive.js";
import { corePattern, intent, processSpeedCaps, type Intent } from "./process-plan.js";

export type Controls=Partial<Record<string,string>>;
export type Dialect="prusa"|"orca"|"studio";
const number=(v:string|undefined)=>Number.parseFloat(v??"");
const plain=/^(?:\d+\.?\d*|\.\d+)%?$/;
type Edit = {start:number; end:number; after:string};
const escapeXml=(s:string)=>s.replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
  .replace(/\r/g,"&#13;").replace(/\n/g,"&#10;").replace(/\t/g,"&#9;");

function changes(keys:Controls,dialect:Dialect,unresolved:Set<string>){
  const prusa=dialect==="prusa",studio=dialect==="studio";
  const p=keys.process_intent?intent(JSON.parse(keys.process_intent)):undefined;
  const has=(g:Intent["goals"][number])=>p?.goals.includes(g);
  const limits=p?processSpeedCaps(p,prusa):new Map<string,number>();
  const wallFloor=Math.max(number(keys.wall_loops_floor)||0,has("shell-strength")?4:0);
  const fillFloor=number(keys.sparse_infill_density_floor)||0;
  const wall=prusa?"perimeters":"wall_loops",fill=prusa?"fill_density":"sparse_infill_density";
  const pattern=prusa?"fill_pattern":"sparse_infill_pattern";
  const exact=new Map<string,string>();
  for (const [key,value] of [[wall,keys.wall_loops],[fill,keys.sparse_infill_density],["layer_height",keys.layer_height],
    [prusa?"support_material":"enable_support",keys.enable_support],
    ["support_type",prusa?undefined:keys.support_type],
    [prusa?"support_material_threshold":"support_threshold_angle",
      studio&&keys.support_threshold_angle==="0"?undefined:keys.support_threshold_angle]])
    if(key&&value!==undefined)exact.set(key,value);
  const core=corePattern(p,studio);
  if(core)exact.set(prusa?"fill_pattern":"sparse_infill_pattern",core);
  if(has("outside-fit"))exact.set(prusa?"external_perimeters_first":"wall_sequence",prusa?"1":"outer wall/inner wall");
  if(!prusa&&has("beam-interlocking"))exact.set("interlocking_beam","1");
  if(has("diffuser"))exact.set(prusa?"top_fill_pattern":"top_surface_pattern","monotonic");
  if(has("clear-through")){
    exact.set(fill,"100%");
    for(const key of prusa?["fill_pattern","top_fill_pattern","bottom_fill_pattern"]:
      ["internal_solid_infill_pattern","sparse_infill_pattern","bottom_surface_pattern","top_surface_pattern"])
      exact.set(key,"alignedrectilinear");
    if(prusa)for(const face of ["top","bottom"]){
      exact.set(face+"_solid_layers","1");
      exact.set(face+"_solid_min_thickness","0");
    }
  }
  if(has("smooth-top")||has("smooth-highest")){
    if(prusa)exact.set("ironing","1");
    exact.set("ironing_type",has("smooth-top")?"top":"topmost");
    if(p?.direction_deg!==undefined){
      if(prusa)exact.set("fill_angle",String((p.direction_deg+45)%180));
      else if(studio)exact.set("ironing_pattern","zig-zag");
      else{
        exact.set("ironing_angle",String(p.direction_deg));
        exact.set("ironing_angle_fixed","1");
        exact.set("ironing_pattern","rectilinear");
      }
    }
    if(p?.trial&&p.trial!=="preset"){
      exact.set("ironing_speed",p.trial==="flat-60"?"60":"65");
      exact.set(prusa?"ironing_flowrate":"ironing_flow",p.trial==="flat-60"?"30%":"22%");
      exact.set("ironing_spacing","0.15");
    }
  }
  const solid=number(exact.get(fill))===100||fillFloor===100;
  const basePattern=studio?"zig-zag":"rectilinear";
  return (k:string,v:string)=>{
    if(exact.has(k)){
      const target=exact.get(k)!;
      // Slicers can reformat a number, e.g. 0.2 as 0.20.
      return plain.test(v)&&plain.test(target)&&v.endsWith("%")===target.endsWith("%")&&number(v)===number(target)?v:target;
    }
    if(k===pattern&&solid&&![basePattern,"alignedrectilinear","concentric","hilbertcurve",
       "archimedeanchords","octagramspiral"].includes(v))return basePattern;
    if((k===wall&&wallFloor)||(k===fill&&fillFloor)){
      const floor=k===wall?wallFloor:fillFloor;
      if(!plain.test(v))throw new Error("Cannot resolve the project minimum for "+k+". Review the local setting.");
      if(number(v)<floor)return String(floor)+(k===fill?"%":"");
    }
    if(has("curl-control")){
      if(k==="brim_type"&&["no_brim","auto_brim"].includes(v))return "outer_only";
      if(k==="brim_width"&&number(v)<5)return "5";
    }
    if(studio&&p?.direction_deg!==undefined&&(k==="ironing_direction"||k==="infill_direction"))
      unresolved.add("Local "+k+" can change the bed angle. Check the requested surface separately.");
    const ceiling=limits.get(k);
    if(ceiling!==undefined){
      // Studio stores one comma-separated speed per tool. A slow tool
      // may already be below the ceiling. Preserve it and every auto slot.
      const slots=studio && v.length<=2048?v.split(","):[v];
      return slots.map(value=>{
        if(!plain.test(value)||value.endsWith("%")||number(value)===0){
          unresolved.add("Check local relative or automatic "+k+" against "+ceiling+" mm/s.");
          return value;
        }
        return number(value)>ceiling?String(ceiling):value;
      }).join(",");
    }
    return v;
  };
}

/** Retain unrelated paint, tool assignment, object IDs, transforms, names
 * and metadata byte-for-byte. Parse XML before locating individual tags. */
export function editSettings(xml:string,keys:Controls,dialect:Dialect) {
  const edits:Edit[]=[], touched=new Map<string,number>(),unresolved=new Set<string>();
  let seen=0;
  const revise=changes(keys,dialect,unresolved);
  const parser=new SaxesParser();
  let range:{key:string;start:number;value:string}|undefined;
  function add(key:string,edit:Edit){
    if(edits.length>=50000)throw new Error("Too many local print overrides to resolve.");
    edits.push(edit);
    touched.set(key,(touched.get(key)??0)+1);
  }
  parser.on("doctype",()=>{throw new Error("Unexpected declaration in local 3MF settings.")});
  parser.on("opentag",tag=>{
    if(range)throw new Error("Nested layer-range options cannot be resolved.");
    const a=tag.attributes;
    if(tag.name==="option"&&a.opt_key&&!tag.isSelfClosing)
      range={key:a.opt_key,start:parser.position,value:""};
    if(tag.name!=="metadata"||!a.key||a.value===undefined)return;
    const v=revise(a.key,a.value);
    if(v===a.value)return;
    const end=parser.position,start=xml.lastIndexOf("<",end-1);
    if(start<0||xml[end-1]!==">")throw new Error("Cannot locate the local 3MF setting "+a.key+".");
    const attributes=Object.entries({...a,value:v}).map(([k,s])=>k+'="'+escapeXml(s)+'"').join(" ");
    add(a.key,{start,end,after:"<metadata "+attributes+(tag.isSelfClosing?"/>":">")});
  });
  parser.on("text",s=>{if(range)range.value+=s});
  parser.on("cdata",s=>{if(range)range.value+=s});
  parser.on("closetag",tag=>{
    if(tag.name!=="option"||!range)return;
    const {key,start,value}=range;
    range=undefined;
    const v=revise(key,value.trim());
    if(v!==value.trim())add(key,{start,end:xml.lastIndexOf("<",parser.position-1),after:escapeXml(v)});
  });
  parser.write(xml).close();
  let value="";
  for(const {start,end,after} of edits){
    if(start<seen||end<=start)throw new Error("Overlapping 3MF print settings.");
    value+=xml.slice(seen,start)+after;
    seen=end;
  }
  return {xml:value+xml.slice(seen),changes:Object.fromEntries(touched),limits:[...unresolved]};
}

export async function localSettings(archive:Safe3mfInspector,keys:Controls,dialect:Dialect) {
  const files=new Map<string,string>(),adjusted:Record<string,number>={},limits=new Set<string>();
  for(const name of archive.names()){
    if(!/^Metadata\/(?:model_settings\.config|Slic3r_PE_model\.config|(?:Prusa_Slicer_)?layer_config_ranges\.xml)$/i.test(name))continue;
    if((archive.sizeOf(name)??0)>16*1024*1024)throw new Error("Local 3MF settings exceed the 16 MiB process audit budget.");
    const data=await archive.read(name);
    if(!data?.length)continue;
    const text=new TextDecoder("utf-8",{fatal:true}).decode(data);
    const result=editSettings(text,keys,dialect);
    for(const l of result.limits)limits.add(l);
    for(const [k,n] of Object.entries(result.changes))adjusted[k]=(adjusted[k]??0)+n;
    if(result.xml!==text)files.set(name,result.xml);
  }
  return {files,adjusted,limits:[...limits]};
}

export async function withProjectControls<T>(input:string,keys:Controls,dialect:Dialect,
  run:(file:string,adjusted:Record<string,number>,limits:string[],regional:RegionalSetting[],scope?:ClarityScope)=>Promise<T>,
  suppliedProfiles:readonly SlotProfile[]=[]):Promise<T>{
  if(!/\.3mf$/i.test(input))return run(input,{},[],[]);
  if(!Object.keys(keys).length){
    // Metadata is useful even when the user requested an unmodified slice.
    // Failure to inspect it should only reduce confidence in the defaults.
    const regional=await inspectSafe3mfFile(input).then(({archive})=>regionalSettings(archive)).catch(()=>["unknown regions"]);
    return run(input,{},[],regional);
  }
  const {archive,bytes}=await inspectSafe3mfFile(input);
  const local=dialect==="studio"?await regionalClarity(archive,keys,suppliedProfiles):undefined;
  const {files,adjusted,limits}=await localSettings(archive,local?globalControls(keys):keys,dialect);
  let scope:ClarityScope|undefined;
  if(local){
    const edited=opticalParts(files.get(local.model)??local.xml,local.slots);
    files.set(local.model,edited.xml);
    scope={slots:local.slots,parts:edited.parts};
  }
  const regional=await regionalSettings(archive).catch(()=>["unknown regions"]);
  if(!files.size)return run(input,adjusted,limits,regional);
  const zip=await loadSafe3mfArchive(bytes);
  const hardware=zip.file(insertFile)?await checkedInsertProject(zip):undefined;
  for(const [name,body] of files)zip.file(name,body,{date:zip.file(name)?.date,createFolders:false});
  if(hardware)await writeInserts(zip,hardware.seats,hardware.assembly);
  const dir=await mkdtemp(join(tmpdir(),"cp-process-"));
  try{
    const file=join(dir,basename(input));
    await writeFile(file,await reproducibleProject(zip).generateAsync({type:"nodebuffer",compression:"DEFLATE"}),{mode:0o600});
    return await run(file,adjusted,limits,regional,scope);
  }finally{
    await rm(dir,{force:true,recursive:true});
  }
}

