import {reproducibleProject} from "../safety/archive.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { readBoundedPrintFile, readSafe3mfArchive } from "../safety/archive.js";
import { customGcodesWithPauses, layerTops, machinePauseGcode, pausedLayers, readProjectCustomGcodes } from "./layer-pauses.js";
import { retainAssembly } from "./insert-receipt.js";
import { inspectOpenings, type InsertPlan } from "./insert-check.js";
import type { BuiltInsert, Installed } from "./insert-project.js";
import { listModelPlates } from "../counterpart/model-plates.js";

/** Flat G-code exports keep the project layout. Run the native slicer twice.
 * Prusa reads CustomGCode::PausePrint (enum 1), not an injected G-code line.
 * See PrusaSlicer version_2.9.4 src/libslic3r/Format/3mf.cpp:1620 and 3822.
 * No machine command is selected here. Its own printer profile supplies it. */
const metadata="Metadata/Prusa_Slicer_custom_gcode_per_print_z.xml";
async function prusaCopy(file:string,dir:string,heights:number[]){
  const {zip}=await readSafe3mfArchive(file);
  if(Object.keys(zip.files).some(k=>k.toLowerCase()===metadata.toLowerCase()||/^metadata\/custom_gcode_per_layer\.xml$/i.test(k)))
    throw new Error("This project already has custom layer actions. Keep them intact and combine the insert stops in the source project.");
  const xml=['<?xml version="1.0" encoding="utf-8"?>','<custom_gcodes_per_print_z bed_idx="0">',
    ...heights.map(h=>'<code print_z="'+h+'" type="1" extruder="1" color="" extra="Fit inserts"/>'),
    '<mode value="SingleExtruder"/>','</custom_gcodes_per_print_z>'].join("\n");
  zip.file(metadata,xml,{date:new Date(Date.UTC(1980,0,1))});
  const copy=path.join(dir,path.basename(file));
  await writeFile(copy,await reproducibleProject(zip).generateAsync({type:"nodebuffer",compression:"DEFLATE"}),{flag:"wx"});
  return copy;
}
type Result={path:string;insert_plan?:InsertPlan};
export async function nativeInsertSlice<T extends Result>(file:string,root:string,slicer:"prusaslicer"|"orcaslicer",sites:BuiltInsert[],assembly:Installed[],manual:number[],
  slice:(file:string,custom?:string)=>Promise<T>,includeMaps=false):Promise<T>{
  if((await listModelPlates(file)).plate_count>1||sites.some(s=>s.plate!==1))
    throw new Error("Export this plate on its own to keep its inserts and existing layer actions together in a single G-code file.");
  const dir=await mkdtemp(path.join(root,"inserts-"));
  try{
    const plain=await slice(file);
    const gcode=(await readBoundedPrintFile(plain.path)).toString("utf8");
    const tops=layerTops(gcode);
    const proposed=inspectOpenings(gcode,sites,tops);
    const layers=[...new Set([...manual,...proposed.map(s=>s.layer)])].sort((a,b)=>a-b);
    const other=await readProjectCustomGcodes(file,1);
    if(other?.gcodes.some(g=>g.type!=="PausePrint"&&proposed.some(p=>Math.abs(g.print_z-tops[p.layer-1])<.0001)))
      throw new Error("An existing layer action coincides with a required insertion pause. Move one before slicing.");
    const actions=customGcodesWithPauses(tops,layers,other);
    const json=path.join(dir,"actions.json");
    let final:T;
    if(slicer==="prusaslicer"){
      const withStops=await prusaCopy(file,dir,layers.map(l=>tops[l-1]));
      final=await slice(withStops);
    }else{
      await writeFile(json,JSON.stringify(actions),{flag:"wx"});
      final=await slice(file,json);
    }
    const pathCode=(await readBoundedPrintFile(final.path)).toString("utf8");
    const actual=layerTops(pathCode);
    const stops=inspectOpenings(pathCode,sites,actual,true);
    const placed=pausedLayers(pathCode,machinePauseGcode(pathCode));
    if(actual.length!==tops.length||layers.some(l=>!placed.includes(l))||stops.length!==proposed.length
      ||stops.some((s,i)=>s.layer!==proposed[i].layer))
      throw new Error("The slicer did not preserve the insert layers and pauses. Check the pause command in the active printer profile.");
    return await retainAssembly(final,file,1,sites,assembly,includeMaps);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
}
