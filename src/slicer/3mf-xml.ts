import {reproducibleProject} from "../safety/archive.js";
/** XML output boundary for 3MF metadata; no printer calls or geometry/G-code changes. */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type JSZip from "jszip";
import { SaxesParser } from "saxes";
import { inspectSafe3mfEntries, loadSafe3mfArchive, readBoundedPrintFile } from "../safety/archive.js";

/** Encode text for a quoted XML attribute, preserving whitespace through XML parsing. */
export function xmlAttribute(value: string): string {
  const entities: Record<string,string> = {"&":"&amp;",'"':"&quot;","'":"&apos;","<":"&lt;",">":"&gt;","\t":"&#9;","\n":"&#10;","\r":"&#13;"};
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/[&"'<>\t\r\n]/g, char=>entities[char]);
}
const parses = (xml:string) => {
  try {
    let root:string|undefined;
    const parser=new SaxesParser();
    parser.on("error",error=>{throw error;});
    parser.on("opentag",node=>{root ??= node.name;});
    parser.write(xml).close();
    return root === "config";
  } catch { return false; }
};

/** Studio 02.08.02.61 bbs_3mf.cpp writes object opt_serialize values without XML escaping.
 * Only repair its single-line key/value metadata form. Unexpected malformed XML fails closed. */
export async function escapedModelSettings(xml:string):Promise<string> {
  if (Buffer.byteLength(xml)>16*1024*1024) throw Error("3MF model settings exceed the 16 MiB XML limit.");
  if (await parses(xml)) return xml;
  const lines=xml.split(/(?<=\n)/);
  for(let i=0;i<lines.length;i++) {
    const match=/^([ \t]*<metadata\s+key="[\w.:-]+"\s+value=")(.*)("\s*\/>[ \t]*\r?\n?)$/.exec(lines[i]);
    if (!match || await parses('<config>'+lines[i]+'</config>')) continue;
    lines[i]=match[1]+xmlAttribute(match[2])+match[3];
  }
  const repaired=lines.join('');
  if (!await parses(repaired)) throw Error("Slicer produced malformed Metadata/model_settings.config; no safe attribute repair is available.");
  return repaired;
}

/** Normalize only a newly produced/restored slice, before caching or handing it to the client. */
export async function normalize3mfMetadata(filePath:string):Promise<void> {
  const bytes=await readBoundedPrintFile(filePath);
  const inspected=inspectSafe3mfEntries(bytes);
  const rawEntry=await inspected.read('Metadata/model_settings.config');
  if(!rawEntry) return;
  const original=rawEntry.toString('utf8'), repaired=await escapedModelSettings(original);
  if (repaired===original) return;
  const zip=await loadSafe3mfArchive(bytes);
  zip.file('Metadata/model_settings.config',repaired);
  const staged=filePath+'.'+randomUUID()+'.xml-tmp';
  try {
    await fs.writeFile(staged,await reproducibleProject(zip).generateAsync({type:'nodebuffer',compression:'DEFLATE'}),{flag:'wx',mode:0o600});
    await fs.rename(staged,filePath);
  } finally { await fs.rm(staged,{force:true}).catch(()=>{}); }
}

const STUDIO_APP_META = /<metadata\s+name="Application"[^>]*>\s*(?:BambuStudio|OrcaSlicer|OrcaStudio)[^<]*<\/metadata>\s*/gi;
const STUDIO_VER_META = /<metadata\s+name="BambuStudio:3mfVersion"[^>]*>[^<]*<\/metadata>\s*/gi;

/**
 * Bambu Studio CLI crashes with SIGSEGV (BambuStudio.cpp:2162) when a 3MF declares BambuStudio/OrcaSlicer
 * Application or BambuStudio:3mfVersion metadata in 3D/3dmodel.model without Metadata/project_settings.config.
 * Checks the central directory lazily first (zero mesh inflation for normal archives); only when that broken
 * combination is present, writes a sanitized copy into workDir so the CLI imports it cleanly as a generic 3MF.
 */
export async function sanitizePartialStudio3mf(filePath: string, workDir: string): Promise<string> {
  if (!/\.3mf$/i.test(filePath)) return filePath;
  let bytes: Buffer;
  try {
    bytes = await readBoundedPrintFile(filePath);
  } catch {
    return filePath;
  }
  let inspected: ReturnType<typeof inspectSafe3mfEntries>;
  try {
    inspected = inspectSafe3mfEntries(bytes);
  } catch {
    return filePath;
  }
  if (inspected.has("Metadata/project_settings.config") || !inspected.has("3D/3dmodel.model")) return filePath;
  let centralRootSample: string;
  try {
    const rawRoot = await inspected.read("3D/3dmodel.model");
    if (!rawRoot) return filePath;
    // Metadata sits at the top or bottom of <model>; avoid decoding huge inline-mesh bodies unless metadata matches.
    centralRootSample = rawRoot.length > 128 * 1024
      ? rawRoot.subarray(0, 64 * 1024).toString("utf8") + "\n" + rawRoot.subarray(rawRoot.length - 64 * 1024).toString("utf8")
      : rawRoot.toString("utf8");
  } catch {
    return filePath;
  }
  if (centralRootSample.replace(STUDIO_APP_META, "").replace(STUDIO_VER_META, "") === centralRootSample) return filePath;

  let zip: JSZip;
  try {
    zip = await loadSafe3mfArchive(bytes);
  } catch {
    return filePath;
  }
  const rootEntry = zip.file("3D/3dmodel.model");
  if (!rootEntry) return filePath;
  const original = await rootEntry.async("string");
  const cleaned = original.replace(STUDIO_APP_META, "").replace(STUDIO_VER_META, "");
  if (cleaned === original) return filePath;
  zip.file("3D/3dmodel.model", cleaned, { createFolders: false });
  for (const name of Object.keys(zip.files)) {
    if (/^Metadata\/(?:plate_\d+\.json|slice_info\.config)$/.test(name)) zip.remove(name);
  }
  // The reopened archive carries the current time in every entry, which would slice the same model again.

  await fs.mkdir(workDir, { recursive: true });
  const outPath = path.join(workDir, `sanitized-${randomUUID()}-${path.basename(filePath)}`);
  await fs.writeFile(outPath, await reproducibleProject(zip).generateAsync({ type: "nodebuffer", compression: "STORE" }), { flag: "wx", mode: 0o600 });
  return outPath;
}
