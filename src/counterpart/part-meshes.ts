/**
 * counterpart_part_meshes (counterpart/1, scan-to-make #691 and #845): one STL per printable part of any 3MF, in its
 * filament's colour, so a client can draw a multi-colour design part by part, or show a designer's published 3MF in
 * AR, without reading 3MF itself.
 *
 * Plates, parts and filaments come from list_3mf_plates (model-plates.ts), so both tools agree on what a part is and
 * which filament it prints with. Each part is written in the 3MF's build frame, in millimetres: its component
 * transforms and its build item's transform applied, and the root model's unit converted, so the parts line up when drawn
 * together. Only bounded model text is read; nothing in the file is run. Shared by bambu-printer-mcp and
 * mcp-3D-printer-server.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { inspectSafe3mfFile, type Safe3mfInspector } from "../safety/archive.js";
import { listModelPlates } from "./model-plates.js";
import {assemblyFile,insertFile,partMarker,partNote} from "../slicer/insert-marker.js";
import { COUNTERPART_CONTRACT } from "./contract.js";

const RE_VERTEX = /<(?:\w+:)?vertex\b([^>]*)\/?>/g;
const RE_X = /\bx="([^"]+)"/;
const RE_Y = /\by="([^"]+)"/;
const RE_Z = /\bz="([^"]+)"/;
const RE_TRIANGLE = /<(?:\w+:)?triangle\b([^>]*)\/?>/g;
const RE_V1 = /\bv1="(\d+)"/;
const RE_V2 = /\bv2="(\d+)"/;
const RE_V3 = /\bv3="(\d+)"/;

const MAX_MODEL_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_DEPTH = 8;
/** All the STLs one call writes, together: about 200 MB of binary STL. Parts beyond it are listed in skipped. */
export const MAX_TOTAL_TRIANGLES = 4_000_000;
const ROOT = "3D/3dmodel.model";
const UNITS: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

export class PartMeshesError extends Error {}
function fail(message: string): never { throw new PartMeshesError(message); }

export interface PartMesh {
  id: string;
  name: string;
  plate?: number;
  color?: string;
  filament?: number;
  painted?: true;
  stl_path: string;
  triangles: number;
  size_mm: [number, number, number];
}
export interface PartMeshes {
  contract: typeof COUNTERPART_CONTRACT;
  units: "mm";
  folder: string;
  parts: PartMesh[];
  preview_only?: string;
  skipped?: { id: string; name: string; reason: string }[];
}

/** A 3MF transform ("m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32", row vectors) as 12 numbers; identity when absent. */
function matrix(value: string | undefined): number[] {
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  if (!value) return identity;
  const numbers = value.trim().split(/\s+/).map(Number);
  return numbers.length === 12 && numbers.every(Number.isFinite) ? numbers : fail(`A transform in the 3MF is malformed: "${value.slice(0, 80)}".`);
}
/** First a, then b (p' = (p a) b). */
function compose(a: number[], b: number[]): number[] {
  const out = new Array<number>(12);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++)
    out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c] + (r === 3 ? b[9 + c] : 0);
  return out;
}

type ModelFile = { scale: number; text: string; objects: Map<string, string> };

/** The model files, read once each within the byte budgets. */
function modelReader(archive: Safe3mfInspector) {
  const files = new Map<string, ModelFile | string>();
  let total = 0;
  return async (name: string): Promise<ModelFile | string> => {
    const known = files.get(name);
    if (known !== undefined) return known;
    let result: ModelFile | string;
    if (!archive.has(name)) result = `the model part ${name} is missing from the file`;
    else {
      const declared = archive.sizeOf(name);
      if (declared !== undefined && declared > MAX_MODEL_BYTES) result = `its model part ${name} is larger than ${MAX_MODEL_BYTES / 1024 / 1024} MiB`;
      else if (declared !== undefined && total + declared > MAX_TOTAL_BYTES) result = `the 3MF's model parts are larger than ${MAX_TOTAL_BYTES / 1024 / 1024} MiB in all`;
      else {
        const bytes = await archive.read(name);
        if (!bytes) result = `the model part ${name} is missing from the file`;
        else {
          total += bytes.length;
          if (bytes.length > MAX_MODEL_BYTES) result = `its model part ${name} is larger than ${MAX_MODEL_BYTES / 1024 / 1024} MiB`;
          else if (total > MAX_TOTAL_BYTES) result = `the 3MF's model parts are larger than ${MAX_TOTAL_BYTES / 1024 / 1024} MiB in all`;
          else {
            const text = bytes.toString("utf8");
            const unit = /<(?:\w+:)?model\b[^>]*\bunit="(\w+)"/.exec(text)?.[1] ?? "millimeter";
            const objects = new Map<string, string>();
            // An <object .../> closes itself: its (empty) body never runs on into the next object's.
            for (const object of text.matchAll(/<(?:\w+:)?object\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?object>)/g)) {
              const id = /\bid="(\d+)"/.exec(object[1])?.[1];
              if (id) objects.set(id, object[2] ?? "");
            }
            // Only the root model's unit counts (3MF core spec); a model part's own is read and ignored.
            result = { scale: UNITS[unit] ?? (name === ROOT ? fail(`The 3MF's unit "${unit}" is not one the 3MF standard defines.`) : 1), text, objects };
          }
        }
      }
    }
    files.set(name, result);
    return result;
  };
}

type ParsedMesh = { vertices: Float64Array; corners: Uint32Array } | string;
/** Each mesh object parsed once, however many copies and components place it. */
const parsed = new WeakMap<ModelFile, Map<string, ParsedMesh>>();
function parseMesh(model: ModelFile, file: string, id: string, mesh: string): ParsedMesh {
  let cache = parsed.get(model);
  if (!cache) parsed.set(model, cache = new Map());
  const known = cache.get(id);
  if (known) return known;
  let result: ParsedMesh;
  const vertices: number[] = [];
  RE_VERTEX.lastIndex = 0;
  for (let v = RE_VERTEX.exec(mesh); v !== null; v = RE_VERTEX.exec(mesh)) {
    const attrs = v[1];
    const x = Number(RE_X.exec(attrs)?.[1]), y = Number(RE_Y.exec(attrs)?.[1]), z = Number(RE_Z.exec(attrs)?.[1]);
    vertices.push(x, y, z);
  }
  const count = vertices.length / 3;
  const corners: number[] = [];
  if (!vertices.every(Number.isFinite)) result = `a vertex of object ${id} in ${file} is not a number`;
  else {
    result = { vertices: Float64Array.from(vertices), corners: new Uint32Array() };
    RE_TRIANGLE.lastIndex = 0;
    for (let tri = RE_TRIANGLE.exec(mesh); tri !== null; tri = RE_TRIANGLE.exec(mesh)) {
      const attrs = tri[1];
      const v1 = Number(RE_V1.exec(attrs)?.[1]);
      const v2 = Number(RE_V2.exec(attrs)?.[1]);
      const v3 = Number(RE_V3.exec(attrs)?.[1]);
      if (!Number.isInteger(v1) || v1 < 0 || v1 >= count || !Number.isInteger(v2) || v2 < 0 || v2 >= count || !Number.isInteger(v3) || v3 < 0 || v3 >= count) {
        result = `a triangle of object ${id} in ${file} names a vertex it doesn't have`; break;
      }
      corners.push(v1, v2, v3);
    }
    if (typeof result !== "string") result.corners = Uint32Array.from(corners);
  }
  cache.set(id, result);
  return result;
}

/** An object's triangles in the build frame: its own mesh, or its components' meshes, each through its transform. */
async function collect(read: ReturnType<typeof modelReader>, file: string, id: string, transform: number[], out: {length:number;push(x:number,y:number,z:number):unknown}, budget: number, depth = 0): Promise<string | undefined> {
  if (depth > MAX_DEPTH) return "its components nest too deeply";
  const model = await read(file);
  if (typeof model === "string") return model;
  const body = model.objects.get(id);
  if (body === undefined) return `object ${id} is missing from ${file}`;
  const mesh = /<(?:\w+:)?mesh\b[^>]*>([\s\S]*?)<\/(?:\w+:)?mesh>/.exec(body)?.[1];
  if (mesh) {
    const parsedMesh = parseMesh(model, file, id, mesh);
    if (typeof parsedMesh === "string") return parsedMesh;
    const t = transform, v = parsedMesh.vertices, corners = parsedMesh.corners;
    // Checked before each mesh is expanded: nested components placing one mesh many times stop here, not in memory.
    if (out.length / 9 + corners.length / 3 > budget) return `it has more triangles than this call's remaining ${Math.max(0, Math.floor(budget))} of ${MAX_TOTAL_TRIANGLES}`;
    // A mirroring placement (negative determinant) turns the surface inside out: each triangle's winding is reversed.
    const mirrored = t[0] * (t[4] * t[8] - t[5] * t[7]) - t[1] * (t[3] * t[8] - t[5] * t[6]) + t[2] * (t[3] * t[7] - t[4] * t[6]) < 0;
    for (let i = 0; i < corners.length; i += 3) for (const k of mirrored ? [0, 2, 1] : [0, 1, 2]) {
      const c = corners[i + k];
      const x = v[c * 3], y = v[c * 3 + 1], z = v[c * 3 + 2];
      out.push(x * t[0] + y * t[3] + z * t[6] + t[9], x * t[1] + y * t[4] + z * t[7] + t[10], x * t[2] + y * t[5] + z * t[8] + t[11]);
    }
    return undefined;
  }
  for (const component of body.matchAll(/<(?:\w+:)?component\b([^>]*)\/?>/g)) {
    const child = /\bobjectid="(\d+)"/.exec(component[1])?.[1];
    if (!child) continue;
    const childFile = /\b(?:\w+:)?path="\/?([^"]+)"/.exec(component[1])?.[1] ?? file;
    const problem = await collect(read, childFile, child, compose(matrix(/\btransform="([^"]+)"/.exec(component[1])?.[1]), transform), out, budget, depth + 1);
    if (problem) return problem;
  }
  return undefined;
}

/** Mesh bounds before the build-item transform. A slicer may centre the
 * components of a multipart object separately, leaving its origin outside
 * the solid. Resolve each referenced object once without expanding an STL. */
export function localObjectFrame(archive:Safe3mfInspector) {
  const read=modelReader(archive),cache=new Map<string,{centre:number[];size:number[]}>();
  let left=MAX_TOTAL_TRIANGLES;
  return async (id:string)=>{
    const cached=cache.get(id);
    if(cached)return cached;
    const low=[Infinity,Infinity,Infinity],high=[-Infinity,-Infinity,-Infinity];
    const sink={length:0,push(x:number,y:number,z:number){
      low[0]=Math.min(low[0],x);low[1]=Math.min(low[1],y);low[2]=Math.min(low[2],z);
      high[0]=Math.max(high[0],x);high[1]=Math.max(high[1],y);high[2]=Math.max(high[2],z);
      this.length+=3;
    }};
    const problem=await collect(read,ROOT,id,matrix(undefined),sink,left);
    if(problem||!sink.length)throw new Error("Cannot locate the insert host. "+(problem??"Empty mesh."));
    left-=sink.length/9;
    const frame={centre:low.map((v,i)=>(high[i]+v)/2),size:low.map((v,i)=>high[i]-v)};
    cache.set(id,frame);
    return frame;
  };
}

/** A binary STL of a flat triangle list, with each facet's normal. */
function stl(values: number[],previewOnly:boolean): Buffer {
  const count = values.length / 9;
  const buffer = Buffer.alloc(84 + count * 50);
  buffer.write(previewOnly?partMarker:"counterpart_part_meshes", 0, "ascii");
  buffer.writeUInt32LE(count, 80);
  for (let i = 0; i < count; i++) {
    const base = i * 9;
    const p0 = values[base], p1 = values[base + 1], p2 = values[base + 2];
    const p3 = values[base + 3], p4 = values[base + 4], p5 = values[base + 5];
    const p6 = values[base + 6], p7 = values[base + 7], p8 = values[base + 8];
    const ux = p3 - p0, uy = p4 - p1, uz = p5 - p2;
    const vx = p6 - p0, vy = p7 - p1, vz = p8 - p2;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz) || 1;
    const at = 84 + i * 50;
    buffer.writeFloatLE(nx / length, at);
    buffer.writeFloatLE(ny / length, at + 4);
    buffer.writeFloatLE(nz / length, at + 8);
    buffer.writeFloatLE(p0, at + 12);
    buffer.writeFloatLE(p1, at + 16);
    buffer.writeFloatLE(p2, at + 20);
    buffer.writeFloatLE(p3, at + 24);
    buffer.writeFloatLE(p4, at + 28);
    buffer.writeFloatLE(p5, at + 32);
    buffer.writeFloatLE(p6, at + 36);
    buffer.writeFloatLE(p7, at + 40);
    buffer.writeFloatLE(p8, at + 44);
  }
  return buffer;
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "part";

/** A new folder inside out_dir, named after the 3MF; nothing that exists is reused or overwritten. */
async function newFolder(outDir: string, base: string): Promise<string> {
  const parent = await fs.realpath(outDir).catch(() => fail("out_dir must be an existing folder."));
  if (!(await fs.stat(parent)).isDirectory()) fail("out_dir must be an existing folder.");
  for (let n = 1; n <= 1000; n++) {
    const folder = path.join(parent, `${slug(base)}-parts-${n}`);
    try { await fs.mkdir(folder); return folder; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  return fail("out_dir already holds 1000 part folders for this 3MF; choose another out_dir.");
}

export async function partMeshes(args: Record<string, unknown>): Promise<PartMeshes> {
  if (Object.keys(args).some(key => key !== "three_mf_path" && key !== "out_dir")) fail("counterpart_part_meshes accepts only three_mf_path and out_dir.");
  if (typeof args.three_mf_path !== "string" || !args.three_mf_path.trim()) fail("three_mf_path must name a 3MF file.");
  if (typeof args.out_dir !== "string" || !args.out_dir.trim()) fail("out_dir must name an existing folder.");
  const source = path.resolve(args.three_mf_path);
  const { archive } = await inspectSafe3mfFile(source);
  const previewOnly=archive.has(insertFile)||archive.has(assemblyFile);
  const plates = await listModelPlates(source, { archive });
  const settings = (await archive.read("Metadata/model_settings.config"))?.toString("utf8") ?? "";
  const hasPlates = /<plate\b/.test(settings);
  const colours = new Map(plates.project_filaments.flatMap(f => f.colour && /^#[0-9A-Fa-f]{6}/.test(f.colour) ? [[f.index, f.colour.slice(0, 7).toUpperCase()]] : []));
  const read = modelReader(archive);
  const root = await read(ROOT);
  if (typeof root === "string") fail(`This 3MF has no model to draw: ${root}.`);
  const rootScale = (root as ModelFile).scale;
  const items = [...(root as ModelFile).text.matchAll(/<(?:\w+:)?item\b([^>]*)\/?>/g)].map(item => item[1]);
  if (!plates.plates.some(plate => plate.parts.length)) fail("This 3MF has no printable part to draw.");

  const folder = await newFolder(args.out_dir, path.basename(source, path.extname(source)));
  const parts: PartMesh[] = [];
  const skipped: NonNullable<PartMeshes["skipped"]> = [];
  const seenIds = new Map<string, number>();
  let written = 0;
  try {
  for (const plate of plates.plates) if (plate.parts_truncated)
    skipped.push({ id: `plate ${plate.index + 1}`, name: plate.name, reason: `${plate.parts_truncated} more parts beyond the first 1000 on this plate were not read` });
  for (const plate of plates.plates) for (const itemIndex of plate.build_items) {
    const item = items[itemIndex];
    if (!item || /\bprintable="(?:0|false)"/.test(item)) continue;
    const objectId = /\bobjectid="(\d+)"/.exec(item)?.[1];
    for (const part of plate.parts.filter(p => String(p.build_object_id) === objectId)) {
      const file = part.path?.replace(/^\//, "") ?? ROOT;
      // Each place the object puts this mesh: itself, or every component that names it (one mesh placed twice is two
      // parts on the plate, like a plain 3MF's pair of wheels).
      // Object ids are local to each model file: only a part in the root model with the build object's own id is that
      // object's own mesh (Codex review, #169).
      const placements: (string | undefined)[] = String(part.object_id) === objectId && file === ROOT ? [undefined]
        : [...((root as ModelFile).objects.get(objectId ?? "") ?? "").matchAll(/<(?:\w+:)?component\b([^>]*)\/?>/g)]
          .map(match => match[1]).filter(attrs => /\bobjectid="(\d+)"/.exec(attrs)?.[1] === String(part.object_id)
            && (/\b(?:\w+:)?path="\/?([^"]+)"/.exec(attrs)?.[1] ?? ROOT) === file);
      if (!placements.length) {
        const baseId = `${itemIndex + 1}/${part.object_id}`;
        const seq = (seenIds.get(baseId) ?? 0) + 1;
        seenIds.set(baseId, seq);
        skipped.push({ id: seq === 1 ? baseId : `${baseId}/${seq}`, name: part.name, reason: `its component is missing from object ${objectId}` });
        continue;
      }
      for (const component of placements) {
      const baseId = `${itemIndex + 1}/${part.object_id}`;
      const seq = (seenIds.get(baseId) ?? 0) + 1;
      seenIds.set(baseId, seq);
      const id = seq === 1 ? baseId : `${baseId}/${seq}`;
      const triangles: number[] = [];
      let problem: string | undefined;
      try {
        const placed = matrix(/\btransform="([^"]+)"/.exec(item)?.[1]);
        const budget = MAX_TOTAL_TRIANGLES - written;
        problem = component === undefined ? await collect(read, ROOT, objectId!, placed, triangles, budget)
          : await collect(read, file, String(part.object_id), compose(matrix(/\btransform="([^"]+)"/.exec(component)?.[1]), placed), triangles, budget);
      } catch (error) {
        // A malformed transform spoils this part only: it is listed with why, and the others are still written.
        if (!(error instanceof PartMeshesError)) throw error;
        problem = error.message;
      }
      if (!problem && !triangles.length) problem = "it has no triangles";
      // The root model's unit covers every model part and transform in the package (3MF core spec, 3.4).
      if (rootScale !== 1) for (let i = 0; i < triangles.length; i++) triangles[i] *= rootScale;
      if (problem) { skipped.push({ id, name: part.name, reason: problem }); continue; }
      written += triangles.length / 9;
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < triangles.length; i++) { min[i % 3] = Math.min(min[i % 3], triangles[i]); max[i % 3] = Math.max(max[i % 3], triangles[i]); }
      const stlPath = path.join(folder, `${parts.length + 1}-${slug(part.name)}.stl`);
      await fs.writeFile(stlPath, stl(triangles,previewOnly), { flag: "wx" });
      const colour = colours.get(part.filament);
      parts.push({
        id, name: part.name,
        ...(hasPlates ? { plate: plate.index + 1 } : {}),
        ...(colour ? { color: colour } : {}),
        filament: part.filament,
        ...(part.painted ? { painted: true as const } : {}),
        stl_path: stlPath,
        triangles: triangles.length / 9,
        size_mm: [0, 1, 2].map(k => Math.round((max[k] - min[k]) * 1000) / 1000) as [number, number, number],
      });
      }
    }
  }
  } catch (error) {
    // Nothing half-written is left behind.
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return { contract: COUNTERPART_CONTRACT, units: "mm", folder, parts, ...(previewOnly?{preview_only:partNote}:{}), ...(skipped.length ? { skipped } : {}) };
}

export const PART_MESHES_OUTPUT_SCHEMA = {
  type: "object" as const,
  properties: {
    contract: { type: "string", const: COUNTERPART_CONTRACT },
    units: { type: "string", const: "mm" },
    preview_only: { type:"string",description:"Assembly hardware instructions cannot travel with loose STLs. Use the original 3MF." },
    folder: { type: "string", description: "The new folder the STLs were written in." },
    parts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "<build item, from 1>/<part's object id>, with /<n> for its second and later placements as a component: stable for the same file; a key, not to be parsed." },
          name: { type: "string" },
          plate: { type: "integer", minimum: 1, description: "Plate number from 1 (list_3mf_plates index + 1); absent without plate metadata." },
          color: { type: "string", pattern: "^#[0-9A-F]{6}$", description: "The filament's colour as the 3MF declares it; absent when it declares none." },
          filament: { type: "integer", minimum: 1 },
          painted: { type: "boolean", const: true, description: "Slicer painting recolours some facets; color is the base filament's." },
          stl_path: { type: "string" },
          triangles: { type: "integer", minimum: 1 },
          size_mm: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
        },
        required: ["id", "name", "stl_path", "triangles", "size_mm"],
      },
    },
    skipped: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, reason: { type: "string" } }, required: ["id", "name", "reason"] } },
  },
  required: ["contract", "units", "folder", "parts"],
};
