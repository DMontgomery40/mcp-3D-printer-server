import { open } from "node:fs/promises";
export const insertFile="Metadata/counterpart_inserts.config";
export const assemblyFile="Metadata/counterpart_assembly.config";
export const partMarker="counterpart_part_meshes CP-INSERT-PREVIEW-V1";
export const partNote="Preview only. The STL lacks the hardware guide. Print the original 3MF or rebuild the complete assembly and its insert positions.";

export function rejectInsertPreview(buffer:Buffer){
  if(buffer.subarray(0,partMarker.length).toString("utf8")===partMarker)throw new Error(partNote);
}

export async function checkInsertPreview(path:string){
  if(!/\.stl$/i.test(path))return;
  const file=await open(path,"r");
  try{
    const data=Buffer.alloc(partMarker.length);
    await file.read(data,0,data.length,0);
    rejectInsertPreview(data);
  }finally{await file.close();}
}

