import { createHash,randomUUID } from "node:crypto";
import { rename,rm,writeFile } from "node:fs/promises";
import zlib, { deflateRawSync } from "node:zlib";
import { inspectSafe3mfEntries,readBoundedPrintFile } from "../safety/archive.js";
import type { Segment } from "../safety/print-preview.js";
import { checkAssembly,insertFile,validateSeats,type BuiltInsert,type Installed } from "./insert-project.js";
import { confirmedPlan,inspectOpenings,slicedLocations,type Placed,type InsertPlan } from "./insert-check.js";
import { layerTops } from "./layer-pauses.js";

const nativeCrc32 = typeof (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32 === "function"
  ? (zlib as unknown as { crc32: (data: Uint8Array) => number }).crc32
  : undefined;
let crcTable: Uint32Array | undefined;
function crc32(bytes: Buffer): number {
  if (nativeCrc32) return nativeCrc32(bytes) >>> 0;
  if (!crcTable) {
    crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
      let value = index;
      for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
      return value >>> 0;
    });
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Copy all verified raw compressed entries verbatim (skipping insertFile and any
 * previous assemblyFile), append freshly compressed assemblyFile, and normalize
 * DOS timestamps to 1980-01-01 00:00:00 for reproducible output without JSZip/pako
 * re-deflating multi-megabyte plate G-code and meshes.
 */
function rewriteArchiveWithReceipt(bytes: Buffer, body: string): Buffer {
  // Validate archive structure, bounds, duplicate/case-colliding names, and local/central parity first.
  inspectSafe3mfEntries(bytes);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { eocd = i; break; }
  }
  if (eocd < 0) return invalid("is not a valid ZIP archive");
  const count = bytes.readUInt16LE(eocd + 10);
  const cdStart = bytes.readUInt32LE(eocd + 16);
  const skip = new Set([insertFile.toLowerCase(), assemblyFile.toLowerCase()]);
  type Kept = { rawName: Buffer; flags: number; method: number; crc: number; compressed: number; uncompressed: number; externalAttrs: number; data: Buffer; localOffset: number };
  const kept: Kept[] = [];
  let offset = cdStart;
  for (let i = 0; i < count; i++) {
    const nameLen = bytes.readUInt16LE(offset + 28);
    const extraLen = bytes.readUInt16LE(offset + 30);
    const commentLen = bytes.readUInt16LE(offset + 32);
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLen);
    const name = rawName.toString("utf8");
    const next = offset + 46 + nameLen + extraLen + commentLen;
    if (!skip.has(name.toLowerCase())) {
      const local = bytes.readUInt32LE(offset + 42);
      const localNameLen = bytes.readUInt16LE(local + 26);
      const localExtraLen = bytes.readUInt16LE(local + 28);
      const compressed = bytes.readUInt32LE(offset + 20);
      const dataStart = local + 30 + localNameLen + localExtraLen;
      kept.push({
        rawName,
        // Clear data-descriptor bit (0x0008) since we write exact CRC/sizes in local header; keep UTF-8 (0x0800) and deflate hints (0x0006).
        flags: bytes.readUInt16LE(offset + 8) & 0x0806,
        method: bytes.readUInt16LE(offset + 10),
        crc: bytes.readUInt32LE(offset + 16),
        compressed,
        uncompressed: bytes.readUInt32LE(offset + 24),
        externalAttrs: bytes.readUInt32LE(offset + 38),
        data: bytes.subarray(dataStart, dataStart + compressed),
        localOffset: 0,
      });
    }
    offset = next;
  }
  const receiptRaw = Buffer.from(body, "utf8");
  const receiptCompressed = deflateRawSync(receiptRaw);
  const receiptName = Buffer.from(assemblyFile, "utf8");
  kept.push({
    rawName: receiptName,
    flags: 0,
    method: 8,
    crc: crc32(receiptRaw),
    compressed: receiptCompressed.length,
    uncompressed: receiptRaw.length,
    externalAttrs: 0,
    data: receiptCompressed,
    localOffset: 0,
  });
  const DOS_TIME = 0x0000;
  const DOS_DATE = 0x0021; // 1980-01-01
  const chunks: Buffer[] = [];
  let cursor = 0;
  for (const entry of kept) {
    entry.localOffset = cursor;
    const lh = Buffer.allocUnsafe(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(entry.flags, 6);
    lh.writeUInt16LE(entry.method, 8);
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(entry.crc, 14);
    lh.writeUInt32LE(entry.compressed, 18);
    lh.writeUInt32LE(entry.uncompressed, 22);
    lh.writeUInt16LE(entry.rawName.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, entry.rawName, entry.data);
    cursor += 30 + entry.rawName.length + entry.data.length;
  }
  const newCdStart = cursor;
  for (const entry of kept) {
    const ch = Buffer.allocUnsafe(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(entry.flags, 8);
    ch.writeUInt16LE(entry.method, 10);
    ch.writeUInt16LE(DOS_TIME, 12);
    ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(entry.crc, 16);
    ch.writeUInt32LE(entry.compressed, 20);
    ch.writeUInt32LE(entry.uncompressed, 24);
    ch.writeUInt16LE(entry.rawName.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(entry.externalAttrs, 38);
    ch.writeUInt32LE(entry.localOffset, 42);
    chunks.push(ch, entry.rawName);
    cursor += 46 + entry.rawName.length;
  }
  const cdSize = cursor - newCdStart;
  const end = Buffer.allocUnsafe(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(kept.length, 8);
  end.writeUInt16LE(kept.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(newCdStart, 16);
  end.writeUInt16LE(0, 20);
  chunks.push(end);
  return Buffer.concat(chunks, cursor + 22);
}

/** Only created on slicer output. The project stores seats in part coordinates.
 * The receipt binds them to this exact plate, its transformed coordinates, and
 * the native toolpath. Rebuild instructions from those data on every read.
 * The checksum detects stale files. It cannot authenticate a publisher. */
export {assemblyFile} from "./insert-marker.js";
import {assemblyFile} from "./insert-marker.js";
export const plainMarker=";CP-INSERT-V1 ";
const prefix=Buffer.from(plainMarker);
const limit=512*1024;
type RecordData={version:1;plate:number;seats:BuiltInsert[];assembly:Installed[]};
type Output={path:string;insert_plan?:InsertPlan};
function invalid(reason:string):never{
  throw new Error("The hardware guide "+reason+". Reslice the original assembly before printing.");
}
const plateName=(plate:number)=>"Metadata/plate_"+plate+".gcode";
function slicedPlates(archive:ReturnType<typeof inspectSafe3mfEntries>):number[]{
  const plates:number[]=[];
  for(const name of archive.names()){
    const m=/^Metadata\/plate_([1-9]\d*)\.gcode$/.exec(name);
    if(!m)continue;
    const n=Number(m[1]);
    if(!Number.isInteger(n)||n<1||n>256)return invalid("has an unsupported plate number");
    plates.push(n);
  }
  return plates.sort((a,b)=>a-b);
}
function stamp(data:RecordData,placed:Placed[],code:Buffer) {
  // Include up/down as it is printed. A rotated or flipped object can have
  // identical cylindrical pockets and need a different pole facing up.
  const placements=placed.map(p=>[p.label,p.x_mm,p.y_mm,p.floor_mm,p.roof_mm,p.up]);
  return createHash("sha256").update(JSON.stringify([data,placements])).update(code).digest("hex");
}
async function readPlateFrom(archive:ReturnType<typeof inspectSafe3mfEntries>,plate:number){
  const code=await archive.read(plateName(plate));
  if(!code)return invalid("has no matching sliced plate");
  return code;
}
async function readPlate(bytes:Buffer,plate:number){
  return readPlateFrom(inspectSafe3mfEntries(bytes),plate);
}
function plainLocations(sites:BuiltInsert[]):Placed[]{
  return sites.map(({centre_mm:_c,size_mm:_s,min_radial_mm:_r,...p})=>p);
}
// Text-only slicers have no project archive. Keep their header and config
// footer in place and add short, inert ASCII comment lines. No G-code
// commands, editable sources or cache entries are changed.
function annotate(code:Buffer,body:string){
  if(code.includes(prefix)||code.includes(0))return invalid("needs unannotated text G-code");
  const data=Buffer.from(body).toString("base64url");
  const nl=code.indexOf(10);
  const start=code[0]===59&&nl>=0&&nl<=512&&/^;\s*generated by /i.test(code.subarray(0,nl).toString())?nl+1:0;
  const block=(data.match(/.{1,56}/g)??[]).map(s=>plainMarker+s+"\n").join("");
  return Buffer.concat([code.subarray(0,start),Buffer.from(block),code.subarray(start)]);
}
function extract(bytes:Buffer){
  const start=bytes.indexOf(prefix);
  if(start<0)return;
  if(start!==0&&bytes[start-1]!==10)return invalid("does not start on a comment line");
  let end=start;
  const parts:string[]=[];
  while(bytes.subarray(end,end+prefix.length).equals(prefix)){
    const from=end+prefix.length,nl=bytes.indexOf(10,from);
    if(nl<0||nl-from>56||nl===from||nl-start>2*limit)return invalid("is incomplete");
    const part=bytes.subarray(from,nl).toString("utf8");
    if(!/^[a-zA-Z0-9_-]+$/.test(part))return invalid("is malformed");
    parts.push(part);end=nl+1;
  }
  if(bytes.indexOf(prefix,end)>=0)return invalid("is duplicated");
  const payload=parts.join("");
  const body=Buffer.from(payload,"base64url");
  if(body.toString("base64url")!==payload)return invalid("is malformed");
  return {body,code:Buffer.concat([bytes.subarray(0,start),bytes.subarray(end)])};
}

export async function readAssembly(bytes:Buffer,plate=1,maps=false):Promise<InsertPlan|undefined>{
  if(!Number.isSafeInteger(plate)||plate<1||plate>256)return invalid("belongs to a different plate or version");
  const archive=bytes[0]===0x50&&bytes[1]===0x4b;
  let body:Buffer,code:Buffer|undefined,zip:ReturnType<typeof inspectSafe3mfEntries>|undefined;
  if(archive){
    const marked=bytes.includes(Buffer.from(assemblyFile));
    if(!marked&&!bytes.includes(Buffer.from(insertFile)))return;
    zip=inspectSafe3mfEntries(bytes);
    if(!zip.has(assemblyFile)){
      if(zip.has(insertFile))return invalid("has no checked slice");
      return;
    }
    if((zip.sizeOf(assemblyFile)??Infinity)>limit)return invalid("is too large");
    body=(await zip.read(assemblyFile))!;
  }else{
    const mark=extract(bytes);
    if(!mark)return;
    if(plate!==1)return invalid("does not apply to this plate");
    ({body,code}=mark);
  }
  if(!body||body.byteLength>limit)return invalid("is missing or too large");
  let raw:any;
  try{raw=JSON.parse(body.toString("utf8"));}catch{return invalid("is not readable");}
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||raw.version!==1)
    return invalid("belongs to a different plate or version");
  // Multi-plate fit-after receipt: binds every sliced plate in the archive by its own digest.
  if(raw.plates!==undefined||raw.digests!==undefined){
    if(!archive||!zip)return invalid("does not apply to this plate");
    if(raw.plate!==undefined||raw.digest!==undefined)return invalid("is malformed");
    const plates:unknown=raw.plates;
    if(!Array.isArray(plates)||!plates.length||plates.some((p,i)=>!Number.isSafeInteger(p)||p<1||p>256||(i>0&&p<=plates[i-1])))
      return invalid("belongs to a different plate or version");
    const {seats,assembly,digests}=raw;
    if(!Array.isArray(seats)||seats.length!==0)return invalid("with enclosed inserts must be bound to one plate");
    validateSeats(seats);
    checkAssembly(seats,assembly);
    if(assembly.some((s:Installed)=>s.method==="enclose"))return invalid("with enclosed inserts must be bound to one plate");
    if(!digests||typeof digests!=="object"||Array.isArray(digests))return invalid("is malformed");
    const keys=Object.keys(digests);
    if(keys.length!==plates.length||plates.some(p=>typeof digests[String(p)]!=="string"))return invalid("is malformed");
    const actual=slicedPlates(zip);
    if(actual.length!==plates.length||actual.some((p,i)=>p!==plates[i]))return invalid("no longer matches this file");
    if(!plates.includes(plate))return invalid("belongs to a different plate or version");
    const plateCode=await readPlateFrom(zip,plate);
    if(digests[String(plate)]!==stamp({version:1,plate,seats:[],assembly},[],plateCode))
      return invalid("no longer matches this file");
    return confirmedPlan(plate,[],assembly,undefined);
  }
  const data=raw as RecordData&{digest:string};
  if(data.plate!==plate)return invalid("belongs to a different plate or version");
  const {seats,assembly}=data;
  validateSeats(seats);
  checkAssembly(seats,assembly);
  const plateCode=archive?await readPlateFrom(zip!,plate):code!;
  const sites=seats.filter(s=>s.plate===plate);
  const positioned=archive&&sites.length?await slicedLocations(bytes,sites):plainLocations(sites);
  if(data.digest!==stamp({version:1,plate,seats,assembly},positioned,plateCode))return invalid("no longer matches this file");
  const gcode=plateCode.toString("utf8");
  const mapLayers=maps&&sites.length?new Map<number,Segment[]>():undefined;
  const stops=sites.length?inspectOpenings(gcode,positioned,layerTops(gcode),true,mapLayers):[];
  return confirmedPlan(plate,stops,assembly,maps?(mapLayers??gcode):undefined);
}
export async function assemblyForFile(path:string,plate=1,maps=false){
  return readAssembly(await readBoundedPrintFile(path),plate,maps);
}
export async function retainAssembly<T extends Output>(
  result:T,source:string,plate:number|undefined,seats:BuiltInsert[],assembly:Installed[],maps=false,
  options?:{expectedStopLayers?:number[]}
):Promise<T>{
  if(!assembly.length)return result;
  if(source===result.path)return invalid("cannot be saved over its original design");
  const bytes=await readBoundedPrintFile(result.path);
  const archive=/\.3mf$/i.test(result.path);
  const allPlates=plate===undefined||plate===0;
  if(!archive&&(!/\.gcode$/i.test(result.path)||(!allPlates&&plate!==1)))
    return invalid("requires a project archive or a text G-code file");
  if(allPlates&&(seats.length||assembly.some(s=>s.method==="enclose")))
    throw new Error("Pausing at a layer works on one plate at a time. Choose the plate with slice_plate.");
  if(allPlates&&archive){
    const zip=inspectSafe3mfEntries(bytes);
    const plates=slicedPlates(zip);
    if(!plates.length)return invalid("has no matching sliced plate");
    if(plates.length>1){
      validateSeats([]);
      checkAssembly([],assembly);
      const digests:Record<string,string>={};
      for(const p of plates){
        const code=await readPlateFrom(zip,p);
        digests[String(p)]=stamp({version:1,plate:p,seats:[],assembly},[],code);
      }
      const body=JSON.stringify({version:1,plates,seats:[],assembly,digests});
      if(Buffer.byteLength(body)>limit)return invalid("is too large");
      const output=rewriteArchiveWithReceipt(bytes,body);
      const plans:InsertPlan[]=[];
      for(const p of plates){
        const verified=await readAssembly(output,p,maps);
        if(!verified)return invalid("was lost while saving");
        plans.push(verified);
      }
      const pending=result.path+"."+randomUUID()+".tmp";
      try{
        await writeFile(pending,output,{flag:"wx",mode:0o600});
        await rename(pending,result.path);
      }finally{await rm(pending,{force:true});}
      return {...result,insert_plan:plans[0]};
    }
    plate=plates[0];
  }
  const targetPlate=archive?plate!:(allPlates?1:plate!);
  if(!Number.isSafeInteger(targetPlate)||targetPlate<1||targetPlate>256)
    return invalid("belongs to a different plate or version");
  const sites=seats.filter(s=>s.plate===targetPlate);
  const code=archive?await readPlate(bytes,targetPlate):bytes;
  const positioned=archive&&sites.length?await slicedLocations(bytes,sites):plainLocations(sites);
  const data:RecordData={version:1,plate:targetPlate,seats,assembly};
  const body=JSON.stringify({...data,digest:stamp(data,positioned,code)});
  if(Buffer.byteLength(body)>limit)return invalid("is too large");
  let output:Buffer;
  if(archive){
    output=rewriteArchiveWithReceipt(bytes,body);
  }else output=annotate(code,body);
  const plan=await readAssembly(output,targetPlate,maps);
  if(!plan)return invalid("was lost while saving");
  const expected=options?.expectedStopLayers;
  if(expected&&(plan.stops.length!==expected.length||plan.stops.some((s,i)=>s.layer!==expected[i])))
    throw new Error("The slicer changed an insert layer on the final pass. No print was sent.");
  // Atomic replacement also breaks any hard link to the unannotated slice cache.
  const pending=result.path+"."+randomUUID()+".tmp";
  try{
    await writeFile(pending,output,{flag:"wx",mode:0o600});
    await rename(pending,result.path);
  }finally{await rm(pending,{force:true});}
  return {...result,insert_plan:plan};
}

