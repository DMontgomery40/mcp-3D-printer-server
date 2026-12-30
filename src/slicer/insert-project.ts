import { createHash } from "node:crypto";
import type JSZip from "jszip";
import { loadSafe3mfArchive, readBoundedPrintFile } from "../safety/archive.js";

/** Only measured geometry crosses from the inspector into the print file.
 * Layer numbers are properties of a slice. No user G-code goes in this record. */
export {insertFile} from "./insert-marker.js";
import {insertFile,assemblyFile,checkInsertPreview} from "./insert-marker.js";
type Seat={
  plate:number;object:string;up:"N"|"S";x_mm:number;y_mm:number;
  floor_mm:number;roof_mm:number;min_radial_mm:number;diameter_mm:number;thickness_mm:number;
  floor_retention_mm?:number;thickness_tolerance_mm?:number;install_note?:string;
};
export type Insert=Seat & {label:string;joint:string;mate:string;grade?:string};
export type BuiltInsert=Insert & {centre_mm:[number,number,number];size_mm:[number,number,number]};
export type Installed={
  plate?:number;
  joint:string;label:string;mate:string;host:string;other:string;diameter_mm:number;thickness_mm:number;
  position_mm:[number,number,number];method:"enclose"|"press_fit"|"cap"|"capture"|"bond";
  facing:"N"|"S";access:"enclose"|"seam"|"back";grade?:string;
  floor_retention_mm?:number;thickness_tolerance_mm?:number;install_note?:string;
  postprocess_note?:string;postprocess_notes?:string[];
};
type Measured={name:string;by:string;between?:[string,string];install_note?:string;postprocess_note?:string;
  layout?:{grade?:string;diameter_mm?:number;thickness_mm?:number};
  seats?:{body:string;host:string;centre_mm:XYZ;diameter_mm?:number;thickness_mm?:number;grade?:string;
    floor_retention_mm?:number;thickness_tolerance_mm?:number;install_note?:string;
    build?:Seat;facing:Installed["facing"];method:Installed["method"];access:Installed["access"]}[]};
export type Hardware={during:Insert[];assembly:Installed[]};
export function measuredInserts(connections?:Measured[]):Hardware{
  const during:Insert[]=[],assembly:Installed[]=[];
  const samePair=(a?:[string,string],b?:[string,string])=>Boolean(a&&b&&((a[0]===b[0]&&a[1]===b[1])||(a[0]===b[1]&&a[1]===b[0])));
  for(const row of connections??[]){
    if(row.by!=="magnet")continue;
    const items=row.seats??[],q=row.layout;
    if(!q||!items.length||items.length%2)throw new Error("Incomplete magnetic joint in the installed assembly.");
    const companionNotes=(connections??[])
      .filter(o=>o.by!=="magnet"&&o.postprocess_note&&samePair(o.between,row.between))
      .map(o=>o.name+": "+o.postprocess_note);
    const ppParts=[...(row.postprocess_note?[row.name+": "+row.postprocess_note]:[]),...companionNotes];
    const postprocess_notes=ppParts.length?[...new Set(ppParts)]:undefined;
    items.forEach((s,k)=>{
      const diameter=s.diameter_mm??s.build?.diameter_mm??q.diameter_mm;
      const thickness=s.thickness_mm??s.build?.thickness_mm??q.thickness_mm;
      if(!(diameter&&diameter>0&&thickness&&thickness>0))throw new Error("Incomplete magnetic joint in the installed assembly.");
      const grade=s.grade??q.grade;
      const install_note=s.install_note??s.build?.install_note??row.install_note;
      const floor_retention_mm=s.floor_retention_mm??s.build?.floor_retention_mm;
      const thickness_tolerance_mm=s.thickness_tolerance_mm??s.build?.thickness_tolerance_mm;
      const extra={
        ...(install_note?{install_note}:{}),
        ...(floor_retention_mm!==undefined&&floor_retention_mm>0?{floor_retention_mm:round(floor_retention_mm)}:{}),
        ...(thickness_tolerance_mm!==undefined&&thickness_tolerance_mm>0?{thickness_tolerance_mm:round(thickness_tolerance_mm)}:{}),
      };
      const common={label:s.body,joint:row.name,mate:items[k^1].body,...(grade?{grade}:{}),...extra};
      assembly.push({...common,...(postprocess_notes?{postprocess_notes}:{}),host:s.host,other:items[k^1].host,position_mm:s.centre_mm.map(round) as XYZ,
        diameter_mm:round(diameter),thickness_mm:round(thickness),facing:s.facing,method:s.method,access:s.access});
      if(s.method!=="enclose")return;
      if(!s.build)throw new Error("An enclosed insert could not be located on the build plate.");
      const other=during.find(v=>v.label===s.body);
      if(!other)during.push({...s.build,...common});
      else if(other.up!==s.build.up||other.plate!==s.build.plate||other.object!==s.build.object
        ||Math.abs(other.diameter_mm-s.build.diameter_mm)>1e-4||Math.abs(other.thickness_mm-s.build.thickness_mm)>1e-4)
        throw new Error("Shared insert has conflicting placement instructions.");
    });
  }
  return {during,assembly};
}
type XYZ=[number,number,number];
const axes=[0,1,2] as const;
type ObjectBounds={plate:number;name:string;parts:{mesh:{min:readonly number[];max:readonly number[]}}[]};
const round=(x:number)=>Math.round(x*1e5)/1e5;
export function locateInserts(sites:Insert[],objects:ObjectBounds[],transforms:number[][],origin:(plate:number)=>number[]){
  const out=sites.map((item):BuiltInsert=>{
    const matches=objects.map((o,i)=>({o,i})).filter(({o})=>o.plate===item.plate&&o.name===item.object);
    if(matches.length!==1)throw new Error("Give every body with captive inserts a unique object name on its plate.");
    const {o,i}=matches[0], offset=origin(item.plate);
    const shift=axes.map(k=>transforms[i][k]-(offset[k]??0));
    const lo=axes.map(k=>Math.min(...o.parts.map(p=>p.mesh.min[k]))+shift[k]);
    const hi=axes.map(k=>Math.max(...o.parts.map(p=>p.mesh.max[k]))+shift[k]);
    return {...item,x_mm:round(item.x_mm+shift[0]),y_mm:round(item.y_mm+shift[1]),
      floor_mm:round(item.floor_mm+shift[2]),roof_mm:round(item.roof_mm+shift[2]),
      diameter_mm:round(item.diameter_mm),thickness_mm:round(item.thickness_mm),min_radial_mm:round(item.min_radial_mm),
      centre_mm:axes.map(k=>round((lo[k]+hi[k])/2)) as XYZ,size_mm:axes.map(k=>round(hi[k]-lo[k])) as XYZ};
  });
  validateSeats(out);
  return out;
}
function validNumber(value:number){
  return Number.isFinite(value)&&Math.abs(value)<10000;
}
export function validateSeats(seats:BuiltInsert[]){
  const named=new Set<string>();
  if(!Array.isArray(seats)||seats.length>128)throw new Error("Invalid number of insert positions.");
  for(const s of seats){
    const validText=(a:string)=>typeof a==="string"&&a.length>=1&&a.length<=200&&!/[\u0000-\u001f\u007f-\u009f]/u.test(a);
    if(!s||!Number.isInteger(s.plate)||s.plate<1||s.plate>256||!["N","S"].includes(s.up)
      ||![s.object,s.joint,s.label,s.mate].every(validText)||named.has(s.label)
      ||s.grade!==undefined&&!(typeof s.grade==="string"&&/^N\d\d(?:M|H|SH|UH|EH|AH)?$/.test(s.grade))
      ||s.install_note!==undefined&&!validText(s.install_note)
      ||s.floor_retention_mm!==undefined&&!(validNumber(s.floor_retention_mm)&&s.floor_retention_mm>=0)
      ||s.thickness_tolerance_mm!==undefined&&!(validNumber(s.thickness_tolerance_mm)&&s.thickness_tolerance_mm>=0)
      ||![s.x_mm,s.y_mm,s.floor_mm,s.roof_mm,s.thickness_mm,s.diameter_mm,s.min_radial_mm].every(validNumber)
      ||s.floor_mm<=0||s.min_radial_mm<=0||s.thickness_mm<=0||s.diameter_mm<=0||s.roof_mm-s.floor_mm-(s.floor_retention_mm??0)-(s.thickness_tolerance_mm??0)<s.thickness_mm+.0499
      ||![s.centre_mm,s.size_mm].every(v=>Array.isArray(v)&&v.length===3&&v.every(validNumber))
      ||s.size_mm.some(v=>v<=0)
      ||[s.x_mm,s.y_mm].some((v,k)=>Math.abs(v-s.centre_mm[k])+s.diameter_mm/2>s.size_mm[k]/2+.01)
      ||s.floor_mm<s.centre_mm[2]-s.size_mm[2]/2-.01||s.roof_mm>s.centre_mm[2]+s.size_mm[2]/2+.01)
      throw new Error("Invalid insert geometry. Rebuild the original assembly.");
    named.add(s.label);
  }
}

export function checkAssembly(seats:BuiltInsert[],items:Installed[]){
  const text=(v:string)=>typeof v==="string"&&v.length>0&&v.length<=200&&!/[\x00-\x1f\x7f-\x9f]/.test(v);
  const noteText=(v:string)=>typeof v==="string"&&v.length>0&&v.length<=400&&!/[\x00-\x1f\x7f-\x9f]/.test(v);
  if(!Array.isArray(items)||!items.length||items.length>256)throw new Error("Invalid assembly size.");
  if(items.some(s=>!s||typeof s!=="object"))throw new Error("Invalid assembly component.");
  for(const s of items){
    if(!s||s.plate!==undefined&&(!Number.isInteger(s.plate)||s.plate<1||s.plate>256)||![s.label,s.mate,s.host,s.other,s.joint].every(text)||s.label===s.mate||
      !["N","S"].includes(s.facing)||!["seam","back","enclose"].includes(s.access)||
      !["enclose","press_fit","cap","capture","bond"].includes(s.method)||
      (s.grade!==undefined&&(!text(s.grade)||!/^N\d\d(?:M|H|SH|UH|EH|AH)?$/.test(s.grade)))||
      (s.install_note!==undefined&&!text(s.install_note))||
      (s.postprocess_note!==undefined&&!noteText(s.postprocess_note))||
      (s.postprocess_notes!==undefined&&(!Array.isArray(s.postprocess_notes)||!s.postprocess_notes.length||s.postprocess_notes.length>32||!s.postprocess_notes.every(noteText)))||
      (s.floor_retention_mm!==undefined&&!(validNumber(s.floor_retention_mm)&&s.floor_retention_mm>=0))||
      (s.thickness_tolerance_mm!==undefined&&!(validNumber(s.thickness_tolerance_mm)&&s.thickness_tolerance_mm>=0))||
      !Array.isArray(s.position_mm)||s.position_mm.length!==3||!s.position_mm.every(validNumber)||
      ![s.diameter_mm,s.thickness_mm].every(v=>validNumber(v)&&v>0)||
      !items.some(t=>t.mate===s.label&&t.label===s.mate&&t.joint===s.joint&&t.host===s.other&&t.other===s.host&&t.facing!==s.facing)||
      (s.method==="enclose")!==seats.some(t=>t.label===s.label&&t.diameter_mm===s.diameter_mm&&t.thickness_mm===s.thickness_mm
        &&(s.plate===undefined||t.plate===s.plate)&&t.grade===s.grade))
      throw new Error("Incomplete assembly instructions. Check both members and run the design again.");
  }
  if(seats.some(t=>!items.some(s=>s.label===t.label&&s.method==="enclose")))throw new Error("An insertion pause has no matching hardware.");
}

// This digest detects stale project edits. It does not authenticate a publisher.
// Recolouring a filament alone does not move the seats or change the chosen poles.
async function digest(zip:JSZip,seats:BuiltInsert[],assembly:Installed[]){
  const hash=createHash("sha256").update(JSON.stringify({seats,assembly}));
  for(const file of Object.keys(zip.files).filter(f=>/^3D\/.*\.model$|^Metadata\/model_settings\.config$/i.test(f)).sort()){
    const data=await zip.file(file)!.async("nodebuffer");
    hash.update(JSON.stringify([file,data.byteLength])).update(data);
  }
  return hash.digest("hex");
}
export async function writeInserts(zip:JSZip,seats:BuiltInsert[],assembly:Installed[]){
  validateSeats(seats);
  checkAssembly(seats,assembly);
  zip.file(insertFile,JSON.stringify({version:1,seats,assembly,digest:await digest(zip,seats,assembly)}),{date:new Date(Date.UTC(1980,0,1)),createFolders:false});
}
export async function readInsertProject(file:string):Promise<{seats:BuiltInsert[];assembly:Installed[]}>{
  const none={seats:[],assembly:[]};
  if(!/\.3mf$/i.test(file)){
    await checkInsertPreview(file);
    return none;
  }
  const bytes=await readBoundedPrintFile(file);
  // A directory member name is stored literally even in a compressed ZIP.
  if(bytes.includes(Buffer.from(assemblyFile)))
    throw new Error("This plate already contains a verified hardware guide. Print the prepared file as is or reslice its original project.");
  if(!bytes.includes(Buffer.from(insertFile)))return none;
  const zip=await loadSafe3mfArchive(bytes);
  return checkedInsertProject(zip);
}

/** Validate the same bytes before modifying per-part process metadata. */
export async function checkedInsertProject(zip:JSZip):Promise<{seats:BuiltInsert[];assembly:Installed[]}>{
  const entry=zip.file(insertFile);
  if(!entry)throw new Error("The insert manifest could not be identified in this project.");
  const text=await entry.async("string");
  if(text.length>524288)throw new Error("The insert record exceeds the project limit.");
  const record=JSON.parse(text);
  if(record?.version!==1)throw new Error("Unsupported insert layout. Rebuild the project.");
  validateSeats(record.seats);
  checkAssembly(record.seats,record.assembly);
  if(await digest(zip,record.seats,record.assembly)!==record.digest)
    throw new Error("The part or its insert positions changed. Rebuild the assembly to check its seats and polarity.");
  for(const item of record.assembly){
    const seat=record.seats.find((s:BuiltInsert)=>s.label===item.label);
    if(!seat)continue;
    if(item.plate!==undefined&&item.plate!==seat.plate)throw new Error("The insert plan and build plate disagree.");
    item.plate=seat.plate;
  }
  return {seats:record.seats,assembly:record.assembly};
}
export async function readInserts(file:string){return (await readInsertProject(file)).seats;}


