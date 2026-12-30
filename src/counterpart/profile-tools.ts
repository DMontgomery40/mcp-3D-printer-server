import { readFile, stat } from "node:fs/promises";
export type ProfileTools = {
  model?: string;
  nozzleDiametersMm: number[];
  singleExtruderMultiMaterial?: boolean;
};
/** A selected, exported flat config only. Vendor bundles can describe hundreds of
 * machines which the user does not own. A profile is never live discovery. */
export function prusaProfileTools(text: string): ProfileTools | undefined {
  if (/^\s*\[/m.test(text)) return;
  const keys = new Map<string,string>();
  for(const line of text.split(/\r?\n/)) {
    const match=line.match(/^\s*(printer_model|nozzle_diameter|single_extruder_multi_material)\s*=\s*(.*?)\s*$/);
    if(!match) continue;
    if(keys.has(match[1])) return;
    keys.set(match[1],match[2]);
  }
  const diameters=keys.get("nozzle_diameter")?.split(",").map(s=>s.trim());
  if(!diameters?.length || diameters.length>64 ||
    diameters.some(s=>!/^(\d+(\.\d*)?|\.\d+)$/.test(s) || Number(s)<=0 || Number(s)>10)) return;
  const model=keys.get("printer_model"), shared=keys.get("single_extruder_multi_material");
  return {nozzleDiametersMm:diameters.map(Number),
    ...(model && /^[a-zA-Z0-9 ._+-]{1,64}$/.test(model)?{model}:{}),
    ...(shared==="1"||shared==="0"?{singleExtruderMultiMaterial:shared==="1"}:{})};
}
export async function configuredTools(type:string, env:NodeJS.ProcessEnv=process.env) {
  const path=env.SLICER_PROFILE;
  if(!path || !/\.ini$/i.test(path) || !/^(?:prusaslicer|slic3r)$/i.test(type)) return;
  try {
    const info=await stat(path);
    if (!info.isFile() || info.size>2_000_000) return;
    return prusaProfileTools(await readFile(path,"utf8"));
  } catch { return; }
}

