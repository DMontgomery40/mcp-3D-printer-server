import {reproducibleProject} from "../safety/archive.js";
import { plateOrigin } from "../slicer/plate-frame.js";
import { insertFile, locateInserts, writeInserts, type Hardware } from "../slicer/insert-project.js";
import { materialPlan } from "../slicer/optical.js";
import { xmlAttribute } from "../slicer/3mf-xml.js";
/**
 * counterpart_make_3mf: combine separately exported STL parts into one 3MF for
 * multi-colour printing (PRD §8.4/§8.5, M3b).
 *
 * By default the 3MF holds one object, an assembly with one part per STL, and each part
 * names its filament in Metadata/model_settings.config. One object per part
 * does not work with Bambu Studio 02.08.02.61's CLI: it arranges separate
 * objects apart, with arrange off it reports G-code path conflicts between
 * stacked parts, and --load-filament-ids is refused for 3MF input. An assembly
 * keeps the parts where they were exported and still slices one filament per
 * part. Vertices are copied unchanged, so parts keep their relative positions;
 * one shared transform puts the assembly on the plate. The explicit plate
 * layout instead places independent projects, each with its own origin.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type JSZip from "jszip";
import { SaxesParser } from "saxes";
import { MACHINE_LIMITS, normalizeModel } from "../safety/limits.js";
import { AMS_3H_DOCKS } from "../ams-rack.js";
import {assemblyFile,rejectInsertPreview} from "../slicer/insert-marker.js";
import { readSafe3mfArchive } from "../safety/archive.js";
import { listModelPlates } from "./model-plates.js";
import { studioSettings } from "./plate-filaments.js";
import { COUNTERPART_CONTRACT } from "./contract.js";
import { isStatusOnlyModel } from "../safety/status-only-models.js";

let cachedJSZip: typeof JSZip | undefined;
async function loadJSZip(): Promise<typeof JSZip> {
  if (!cachedJSZip) cachedJSZip = (await import("jszip")).default;
  return cachedJSZip;
}
let cachedStlLoader: typeof import("three/examples/jsm/loaders/STLLoader.js")["STLLoader"] | undefined;
async function loadStlLoader() {
  if (!cachedStlLoader) cachedStlLoader = (await import("three/examples/jsm/loaders/STLLoader.js")).STLLoader;
  return cachedStlLoader;
}

const MAX_PARTS = 64;
const MAX_FILAMENT = 64;
const MAX_STL_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_TRIANGLES = 5_000_000;
const PART_KEYS = new Set(["stl_path", "name", "filament", "color"]);

export class Make3mfError extends Error {}

const isFilament = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_FILAMENT;

type Mesh = { vertices: Float32Array; indices: Uint32Array; triangles: number; min: number[]; max: number[] };
type Part = { name: string; stlPath: string; filament: number; mesh: Mesh; color?: string };
export type Make3mfResult = {
  contract: typeof COUNTERPART_CONTRACT;
  path: string;
  objects: number;
  filaments: number;
  parts: { name: string; stl_path: string; filament: number; triangles: number; color?: string }[];
};

function fail(message: string): never { throw new Make3mfError(message); }

function nonEmptyText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) fail(`${label} must be a non-empty string without NUL characters.`);
  return value;
}

/** Parse a binary or ASCII STL buffer into an indexed mesh, merging bit-identical vertices so edges stay shared. */
async function parseMeshBuffer(buffer: Buffer, label: string): Promise<Mesh> {
  rejectInsertPreview(buffer);
  let geometry;
  try {
    const STLLoader = await loadStlLoader();
    geometry = new STLLoader().parse(Uint8Array.from(buffer).buffer);
    const positions = geometry.getAttribute("position");
    if (!positions || positions.count < 3 || positions.count % 3 !== 0) throw new Error("no triangles");
    const source = positions.array as Float32Array;
    const bits = new Uint32Array(source.buffer, source.byteOffset, source.length);
    const lookup = new Map<string, number>();
    const vertices: number[] = [];
    const indices = new Uint32Array(positions.count);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let vertex = 0; vertex < positions.count; vertex++) {
      const offset = vertex * 3;
      for (let axis = 0; axis < 3; axis++) {
        const value = source[offset + axis];
        if (!Number.isFinite(value)) throw new Error("non-finite vertex");
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
      const key = `${bits[offset]},${bits[offset + 1]},${bits[offset + 2]}`;
      let index = lookup.get(key);
      if (index === undefined) {
        index = vertices.length / 3;
        vertices.push(source[offset], source[offset + 1], source[offset + 2]);
        lookup.set(key, index);
      }
      indices[vertex] = index;
    }
    return { vertices: Float32Array.from(vertices), indices, triangles: positions.count / 3, min, max };
  } catch {
    throw new Make3mfError(`${label} contains no valid finite triangle mesh.`);
  } finally {
    geometry?.dispose();
  }
}

async function readMesh(filePath: string, label: string): Promise<Mesh> {
  const stat = await fs.lstat(filePath).catch(() => fail(`${label} does not exist or is not readable.`));
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_STL_BYTES) fail(`${label} must be a non-empty regular STL file of at most 256 MiB.`);
  const buffer = await fs.readFile(filePath);
  return parseMeshBuffer(buffer, label);
}

/** Shortest decimal that reads back as the same float32. */
const coordinate = (value: number) => String(Number(value.toPrecision(9)));

/** One object of a project: an assembly of parts, placed on a plate (1-based). */
type Assembly = { name: string; plate: number; parts: Part[] };

/** Buffered XML, so a large mesh never becomes one giant string. */
function bufferWriter() {
  const chunks: Buffer[] = [];
  let pending: string[] = [];
  return {
    write(line: string) {
      pending.push(line);
      if (pending.length >= 20_000) { chunks.push(Buffer.from(pending.join(""))); pending = []; }
    },
    done(): Buffer { chunks.push(Buffer.from(pending.join(""))); pending = []; return Buffer.concat(chunks); },
  };
}

/** A mesh's <mesh> element. */
function writeMesh(write: (line: string) => void, mesh: Mesh) {
  const { vertices, indices } = mesh;
  write(`   <mesh>\n    <vertices>\n`);
  for (let i = 0; i < vertices.length; i += 3) write(`     <vertex x="${coordinate(vertices[i])}" y="${coordinate(vertices[i + 1])}" z="${coordinate(vertices[i + 2])}"/>\n`);
  write(`    </vertices>\n    <triangles>\n`);
  for (let i = 0; i < indices.length; i += 3) write(`     <triangle v1="${indices[i]}" v2="${indices[i + 1]}" v3="${indices[i + 2]}"/>\n`);
  write(`    </triangles>\n   </mesh>\n`);
}

/** The model XML: every part's mesh object (ids 1..P), then one assembly object per object, one build item each. */
function modelXml(objects: Assembly[], transforms: number[][], application: string): Buffer {
  const { write, done } = bufferWriter();
  write(`<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n`);
  write(` <metadata name="Application">${application}</metadata>\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n`);
  const parts = objects.flatMap(object => object.parts);
  parts.forEach((part, index) => {
    write(`  <object id="${index + 1}" type="model">\n`);
    writeMesh(write, part.mesh);
    write(`  </object>\n`);
  });
  let first = 1;
  objects.forEach((object, index) => {
    write(`  <object id="${parts.length + 1 + index}" type="model">\n   <components>\n`);
    object.parts.forEach((_, at) => write(`    <component objectid="${first + at}"/>\n`));
    first += object.parts.length;
    write(`   </components>\n  </object>\n`);
  });
  write(` </resources>\n <build>\n`);
  objects.forEach((_, index) => write(`  <item objectid="${parts.length + 1 + index}" transform="1 0 0 0 1 0 0 0 1 ${transforms[index].map(coordinate).join(" ")}"/>\n`));
  write(` </build>\n</model>\n`);
  return done();
}

function modelSettingsXml(objects: Assembly[], plates: number, plateNames?: string[]): string {
  const partCount = objects.reduce((sum, object) => sum + object.parts.length, 0);
  let first = 1;
  const blocks = objects.map((object, index) => {
    const partBlocks = object.parts.map((part, at) => `    <part id="${first + at}" subtype="normal_part">
      <metadata key="name" value="${xmlAttribute(part.name)}"/>
      <metadata key="extruder" value="${part.filament}"/>
    </part>`).join("\n");
    first += object.parts.length;
    return `  <object id="${partCount + 1 + index}">
    <metadata key="name" value="${xmlAttribute(object.name)}"/>
    <metadata key="extruder" value="${object.parts[0].filament}"/>
${partBlocks}
  </object>
`;
  }).join("");
  // Preserve the original single-plate format unless the designer named that plate.
  const plateBlocks = plates <= 1 && !plateNames ? "" : Array.from({ length: plates }, (_, i) => `  <plate>
    <metadata key="plater_id" value="${i + 1}"/>
    <metadata key="plater_name" value="${xmlAttribute(plateNames?.[i] ?? "")}"/>
    <metadata key="locked" value="false"/>
${objects.flatMap((object, index) => object.plate !== i + 1 ? [] : [`    <model_instance>
      <metadata key="object_id" value="${partCount + 1 + index}"/>
      <metadata key="instance_id" value="0"/>
      <metadata key="identify_id" value="${partCount + 1 + index}"/>
    </model_instance>
`]).join("")}  </plate>
`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<config>
${blocks}${plateBlocks}</config>
`;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
 <Default Extension="config" ContentType="application/octet-stream"/>
</Types>
`;
const RELATIONSHIPS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;


/**
 * The configured Bambu model's bed (BAMBU_MODEL), else a 256 mm bed. Other printer types slice with their own bed and
 * arrange settings; this only places the assembly.
 */
function bedSize(): [number, number] {
  const model = normalizeModel(process.env.BAMBU_MODEL);
  const volume = model ? MACHINE_LIMITS[model]?.volume : undefined;
  return volume ? [volume[0], volume[1]] : [256, 256];
}


/** One shared translation per plate: its objects keep their relative positions, centred on the plate, lowest point on the bed. */
function plateTransforms(objects: Assembly[]): number[][] {
  const bed = bedSize();
  const plates = Math.max(...objects.map(object => object.plate));
  const shift = new Map<number, number[]>();
  for (const plate of new Set(objects.map(object => object.plate))) {
    const parts = objects.filter(object => object.plate === plate).flatMap(object => object.parts);
    const min = [0, 1, 2].map(axis => Math.min(...parts.map(part => part.mesh.min[axis])));
    const max = [0, 1, 2].map(axis => Math.max(...parts.map(part => part.mesh.max[axis])));
    const [x, y] = plateOrigin(plate, plates, bed);
    shift.set(plate, [x + bed[0] / 2 - (min[0] + max[0]) / 2, y + bed[1] / 2 - (min[1] + max[1]) / 2, -min[2]]);
  }
  return objects.map(object => shift.get(object.plate)!);
}

/** A new path, refusing one that exists; its parent directory must exist. */
async function newOutPath(value: unknown): Promise<string> {
  const requested = path.resolve(nonEmptyText(value, "out_path"));
  if (path.extname(requested).toLowerCase() !== ".3mf") fail("out_path must name a new .3mf file.");
  const directory = await fs.realpath(path.dirname(requested)).catch(() => fail("out_path parent directory must already exist."));
  const outPath = path.join(directory, path.basename(requested));
  const existing = await fs.lstat(outPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") fail("out_path cannot be accessed.");
    return undefined;
  });
  if (existing) fail("out_path already exists; choose a new file. Existing files are never overwritten.");
  return outPath;
}

/** Publish bytes at a new path without replacing anything that appeared there since it was checked. */
async function publish(outPath: string, bytes: Buffer): Promise<void> {
  const staged = path.join(path.dirname(outPath), `.counterpart-${randomUUID()}.3mf`);
  try {
    await fs.writeFile(staged, bytes, { flag: "wx" });
    // link() publishes without replacing a file created since the check above.
    await fs.link(staged, outPath).catch(() => fail("Cannot write out_path; it may already exist or be unwritable."));
  } finally {
    await fs.rm(staged, { force: true }).catch(() => {});
  }
}

/**
 * The project's filament colours, filament 1 first, when the parts give one for every filament they use (#691): Bambu
 * Studio and OrcaSlicer keep a project's colours in project_settings.config filament_colour, slice_stl keeps them per
 * slot, and counterpart_part_meshes reads them back. Some colours but not all, or two for one filament, is refused.
 */
function filamentColours(parts: Part[]): string[] | undefined {
  if (!parts.some(part => part.color)) return undefined;
  const colours: string[] = [];
  for (const part of parts) {
    if (!part.color) fail(`Give every part a color, or none: "${part.name}" has none.`);
    const known = colours[part.filament - 1];
    if (known && known !== part.color) fail(`Filament ${part.filament} has two colours (${known} and ${part.color}); parts on one filament share its colour.`);
    colours[part.filament - 1] = part.color;
  }
  const missing = Array.from(colours, (colour, index) => colour ? undefined : index + 1).filter(Boolean);
  if (missing.length) fail(`No part uses filament ${missing.join(", ")}, so it has no colour; number the filaments from 1 without gaps.`);
  return colours;
}

async function writeAssemblies(objects: Assembly[], outPath: string, application: string,
                               transforms = plateTransforms(objects), labels: {plateNames?: string[]; materials?: string[]; palette?:unknown; inserts?:Hardware} = {}): Promise<void> {
  const JSZip = await loadJSZip();
  const zip = new JSZip();
  const parts = objects.flatMap(object => object.parts);
  const mixed = labels.palette === undefined ? undefined : materialPlan(labels.palette);
  if (mixed) {
    const count = mixed.filament_colour.length;
    if (!parts.some(part=>part.filament===count) || parts.some(part=>part.filament>count))
      fail("Use the virtual filament after the physical palette components for mixed geometry.");
    if (parts.some(part=>part.color && part.color!==mixed.filament_colour[part.filament-1]) ||
        labels.materials?.some(name=>!/^PLA(?: Palette| Basic)?$/i.test(name)))
      fail("Use palette colors in component order. The virtual slot shares the components' PLA family.");
  }
  const colours = mixed?.filament_colour ?? filamentColours(parts);
  // The 3MF identifies the stock. Printer, filament and process profiles are still chosen for the slice.
  if (colours || labels.materials) zip.file("Metadata/project_settings.config",
    JSON.stringify(mixed ?? { filament_colour: colours, filament_type: labels.materials }, null, 2));
  zip.file("[Content_Types].xml", CONTENT_TYPES);
  zip.file("_rels/.rels", RELATIONSHIPS);
  zip.file("3D/3dmodel.model", modelXml(objects, transforms, application));
  zip.file("Metadata/model_settings.config", modelSettingsXml(objects, Math.max(...objects.map(object => object.plate)), labels.plateNames));
  if(labels.inserts?.assembly.length){
    const plates=Math.max(...objects.map(o=>o.plate));
    const seats=locateInserts(labels.inserts.during,objects,transforms,p=>plateOrigin(p,plates,bedSize()));
    const assembly=labels.inserts.assembly.map(item=>{
      const seat=seats.find(s=>s.label===item.label);
      const members=objects.filter(o=>o.name===item.host||o.parts.some(p=>p.name===item.host));
      const single=new Set(members.map(o=>o.plate));
      const plate=seat?.plate??(single.size===1?members[0].plate:undefined);
      return plate===undefined?item:{...item,plate};
    });
    await writeInserts(zip,seats,assembly);
  }
  // A fresh model has no file dates. A timestamp in any ZIP entry (even a directory)
  // changes the printable bytes and would create a new revision on each identical run.
  for (const entry of Object.values(zip.files)) entry.date = new Date(Date.UTC(1980, 0, 1));
  await publish(outPath, await reproducibleProject(zip).generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } }));
}

/**
 * The area an independent plate may use on each printable Bambu model, in bed coordinates (mm): the machine preset's
 * printable_area and printable_height, narrowed to keep clear of bed_exclude_area and to the overlap of both
 * extruders' extruder_printable_area, so a project can print from either nozzle. From the BBL machine presets of Bambu
 * Studio 02.08.02.61 ("Bambu Lab <model> 0.4 nozzle", inherits resolved):
 * - P1P, P1S, X1 Carbon, X1E: printable_area 256 x 256, printable_height 250, bed_exclude_area 0x0-18x28 (the front-left
 *   corner). The plate keeps the whole 18 mm strip at x < 18 clear rather than packing around the corner.
 * - A1: 256 x 256, height 256. A1 mini: 180 x 180, height 180.
 * - H2D: 350 x 320, height 325, extruder_printable_area 0-325 (left) and 25-350 (right).
 * This is MACHINE_LIMITS' envelope only where the presets agree; it is never a thermal or safety limit.
 */
export const PLATE_AREAS: Readonly<Record<string, { x: number; y: number; width: number; depth: number; height: number }>> = {
  p1p: { x: 18, y: 0, width: 238, depth: 256, height: 250 },
  p1s: { x: 18, y: 0, width: 238, depth: 256, height: 250 },
  x1c: { x: 18, y: 0, width: 238, depth: 256, height: 250 },
  x1e: { x: 18, y: 0, width: 238, depth: 256, height: 250 },
  a1: { x: 0, y: 0, width: 256, depth: 256, height: 256 },
  a1mini: { x: 0, y: 0, width: 180, depth: 180, height: 180 },
  h2d: { x: 25, y: 0, width: 300, depth: 320, height: 325 },
  h3c: { x: 0, y: 0, width: 330, depth: 320, height: 325 },
};

/** Whether counterpart_make_3mf can arrange independent projects for this configured Bambu model. */
export function plateLayoutSupported(model: unknown): boolean {
  const key = normalizeModel(model);
  return !!key && !isStatusOnlyModel(model) && Object.prototype.hasOwnProperty.call(PLATE_AREAS, key);
}

/**
 * Place each independent project flat on its own base, retaining orientation and scale. Pack the full XY envelopes,
 * including overhangs, so parts whose bases fit can never intersect higher up. The slicer still checks the final
 * toolpaths, supports, brim and purge tower when the person picks spools.
 */
function independentTransforms(parts: Part[], model: string | undefined): number[][] {
  if (typeof model === "string" && isStatusOnlyModel(model))
    fail("This printer is status-only here. Choose a printable Bambu Lab printer to arrange projects on a plate.");
  const key = normalizeModel(model);
  const area = key && Object.prototype.hasOwnProperty.call(PLATE_AREAS, key) ? PLATE_AREAS[key] : undefined;
  if (!area) fail("Choose a configured printable Bambu Lab printer (BAMBU_MODEL) to arrange independent projects on a plate.");
  if (parts.length < 2) fail("Select at least two projects for a shared plate.");
  const filaments = new Set(parts.map(p => p.filament));
  if (filaments.size !== Math.max(...filaments)) fail("Number the plate's filaments from 1 without gaps.");
  if (key === "h3c" && filaments.size > AMS_3H_DOCKS) fail("The H3C has nine docks. Use a shared spool for some projects or split the plate.");
  const { width, depth, height } = area;
  const margin = 6, gap = 8;
  const boxes = parts.map(({ name, mesh: { min, max } }, index) => {
    const [w, d, h] = max.map((v, axis) => v - min[axis]);
    if (!(w > 0 && d > 0 && h > 0)) fail(`"${name}" needs a three-dimensional printable model.`);
    if (w > width - margin * 2 || d > depth - margin * 2 || h > height)
      fail(`"${name}" is too large for this plate in its current orientation. No model was scaled.`);
    return { index, w, d, min };
  });
  // Try the edges of already placed items in both directions. Keep the most
  // compact fit. Allocation order never changes object or filament numbering.
  type Placement = { x: number; y: number; right: number; back: number };
  type Box = typeof boxes[number];
  let best: number[][] | undefined, score = Infinity;
  for (const by of [(b: Box) => b.w * b.d, (b: Box) => b.d, (b: Box) => b.w]) {
    const placed: Placement[] = [];
    let right = 0, back = 0;
    const ordered = [...boxes].sort((a, b) => by(b) - by(a));
    for (const item of ordered) {
      let next: Placement | undefined, cost = Infinity;
      const xs = new Set([0, ...placed.map(b => b.right + gap)]);
      const ys = new Set([0, ...placed.map(b => b.back + gap)]);
      for (const y of ys) for (const x of xs) {
        const r = x + item.w, t = y + item.d;
        if (r > width - margin * 2 || t > depth - margin * 2) continue;
        const cover = Math.max(r, right) * Math.max(t, back);
        if (cover >= cost || placed.some(b => x < b.right + gap && b.x < r + gap && y < b.back + gap && b.y < t + gap)) continue;
        cost = cover;
        next = { x, y, right: r, back: t };
      }
      if (!next) break;
      placed.push(next);
      right = Math.max(right, next.right);
      back = Math.max(back, next.back);
    }
    if (placed.length !== boxes.length || right * back >= score) continue;
    score = right * back;
    const transforms: number[][] = [];
    ordered.forEach(({ index, min }, i) => {
      transforms[index] = [area.x + placed[i].x + (width - right) / 2 - min[0], area.y + placed[i].y + (depth - back) / 2 - min[1], -min[2]];
    });
    best = transforms;
  }
  return best ?? fail("These projects could not be arranged on one plate at full size. Select fewer projects.");
}

/**
 * `model` is the configured Bambu model for `layout: "plate"`; the default assembly needs none. Other printer types
 * have no verified plate area here, so they keep the assembly.
 */
export async function makeCounterpart3mf(args: Record<string, unknown>, model?: string): Promise<Make3mfResult> {
  if (Object.keys(args).some(key => key !== "parts" && key !== "out_path" && key !== "layout")) fail("counterpart_make_3mf accepts only parts, layout and out_path.");
  if (args.layout !== undefined && args.layout !== "assembly" && args.layout !== "plate") fail("layout must be assembly or plate.");
  if (!Array.isArray(args.parts) || args.parts.length === 0 || args.parts.length > MAX_PARTS) fail(`parts must list 1 to ${MAX_PARTS} STL parts.`);
  const outPath = await newOutPath(args.out_path);

  const parts: Part[] = [];
  let triangles = 0;
  for (const [index, value] of args.parts.entries()) {
    const label = `parts[${index}]`;
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object with stl_path and name.`);
    const entry = value as Record<string, unknown>;
    if (Object.keys(entry).some(key => !PART_KEYS.has(key))) fail(`${label} accepts only stl_path, name, filament and color.`);
    if (entry.color !== undefined && (typeof entry.color !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(entry.color))) fail(`${label}.color must be a colour as #RRGGBB.`);
    const color = typeof entry.color === "string" ? entry.color.toUpperCase() : undefined;
    const name = nonEmptyText(entry.name, `${label}.name`).trim();
    const stlPath = path.resolve(nonEmptyText(entry.stl_path, `${label}.stl_path`));
    if (path.extname(stlPath).toLowerCase() !== ".stl") fail(`${label}.stl_path must name an STL file.`);
    const filament = entry.filament ?? index + 1;
    if (!isFilament(filament)) fail(`${label}.filament must be an integer from 1 to ${MAX_FILAMENT}.`);
    const mesh = await readMesh(await fs.realpath(stlPath).catch(() => fail(`${label}.stl_path does not exist.`)), `${label}.stl_path`);
    triangles += mesh.triangles;
    if (triangles > MAX_TOTAL_TRIANGLES) fail(`The parts have more than ${MAX_TOTAL_TRIANGLES} triangles in total; decimate them first.`);
    parts.push({ name, stlPath, filament, mesh, ...(color ? { color } : {}) });
  }
  const independent = args.layout === "plate";
  const objects = independent ? parts.map(part => ({ name: part.name, plate: 1, parts: [part] }))
    : [{ name: path.basename(outPath, path.extname(outPath)), plate: 1, parts }];
  // The layout is computed before anything is written: a plate that does not fit writes nothing.
  await writeAssemblies(objects, outPath, "mcp-3D-printer-server counterpart_make_3mf",
    independent ? independentTransforms(parts, model) : undefined);
  return {
    contract: COUNTERPART_CONTRACT,
    path: outPath,
    objects: objects.length,
    filaments: Math.max(...parts.map(part => part.filament)),
    parts: parts.map(part => ({ name: part.name, stl_path: part.stlPath, filament: part.filament, triangles: part.mesh.triangles, ...(part.color ? { color: part.color } : {}) })),
  };
}

// --- cad_run 3MF projects (project_3mf in a design script) --------------------------------------------------------

const MAX_PLATES = 64;
const MAX_EDIT_SETTINGS_BYTES = 8 * 1024 * 1024;
const MAX_EDIT_MODEL_BYTES = 128 * 1024 * 1024;
const MAX_EDIT_TOTAL_BYTES = 256 * 1024 * 1024;
const IDENTITY_COMPONENT = "1 0 0 0 1 0 0 0 1 0 0 0";
const IDENTITY_MATRIX = "1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1";
type ProjectEdit =
  | { op: "add_part"; object_id: number; name: string; filament: number; stl: number }
  | { op: "replace_part"; object_id: number; part_id: number; path: string; stl: number }
  | { op: "set_part"; object_id: number; part_id: number; name?: string; filament?: number };

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One element by tag and id in XML text: its start offset, end offset and full text. */
function elementById(xml: string, tag: string, id: number): { start: number; end: number; text: string } | undefined {
  const pattern = new RegExp(`<((?:\\w+:)?${tag})\\b[^>]*\\bid="${id}"[^>]*?(?:/>|>[\\s\\S]*?</\\1>)`, "g");
  const match = pattern.exec(xml);
  return match ? { start: match.index, end: match.index + match[0].length, text: match[0] } : undefined;
}

/**
 * Whether XML text is a 3MF model document: well-formed, a <model> root and one <resources> directly under it, closed
 * once in the text, so a splice at its close lands inside the model's resources and nowhere else.
 */
function isModelDocument(xml: string): boolean {
  if ((xml.match(/<\/(?:\w+:)?resources\s*>/g) ?? []).length !== 1) return false;
  // A self-closing <resources/> has no close tag of its own, so the one "</resources>" the text holds (in a comment, say)
  // is not the element's: the splice would land there. Refused.
  let depth = 0, root = "", resources = 0, selfClosed = false;
  try {
    const parser = new SaxesParser({ xmlns: false });
    parser.on("error", error => { throw error; });
    parser.on("opentag", tag => {
      const local = tag.name.replace(/^\w+:/, "");
      if (depth === 0) root = local;
      else if (depth === 1 && local === "resources") { resources += 1; if (tag.isSelfClosing) selfClosed = true; }
      depth += 1;
    });
    parser.on("closetag", () => { depth -= 1; });
    parser.write(xml).close();
  } catch { return false; }
  return root === "model" && resources === 1 && !selfClosed;
}

/** The prefix a document binds to the 3MF production extension, if any. */
const productionPrefix = (xml: string) => /\bxmlns:(\w+)="http:\/\/schemas\.microsoft\.com\/3dmanufacturing\/production\/2015\/06"/.exec(xml)?.[1];

/** A mesh as <mesh> text, for splicing into an existing model part. */
function meshText(mesh: Mesh): string {
  const { write, done } = bufferWriter();
  writeMesh(write, mesh);
  return done().toString("utf8");
}

function setMetadata(block: string, key: string, value: string, child?: { start: number; end: number }): string {
  const entry = `<metadata key="${key}" value="${xmlAttribute(value)}"/>`;
  const existing = new RegExp(`<metadata\\s+key="${escapeRegExp(key)}"\\s+value="[^"]*"\\s*/>`, "g");
  for (const match of block.matchAll(existing)) {
    if (child && match.index >= child.start && match.index < child.end) continue;
    return block.slice(0, match.index) + entry + block.slice(match.index + match[0].length);
  }
  // A self-closing <part …/> opens up, so the metadata lands inside the part and not on its object.
  const empty = /^<((?:\w+:)?part)\b([^>]*?)\s*\/>$/.exec(block);
  if (empty) return `<${empty[1]}${empty[2]}>\n      ${entry}\n    </${empty[1]}>`;
  return block.replace(/^<(?:\w+:)?(?:part|object)\b[^>]*>/, open => `${open}\n      ${entry}`);
}

/**
 * Write the 3MF a cad_run design script returned as project_3mf() (src/cad/project3mf.py): `manifest` is the
 * sandbox's <name>.project.json, `partsDir` its STL parts, `inputs` the run's input snapshots by alias. A new project
 * is written as counterpart_make_3mf writes one, an object per assembly on its plate. An edit copies the base 3MF and
 * changes only what the script changed, so its print settings, painting, plates and other parts stay as they were.
 */
export async function writeCadProject3mf(
  manifest: unknown,
  partsDir: string,
  inputs: Record<string, string>,
  outPath: string,
  partBuffers?: ReadonlyMap<number, Buffer>,
  inserts:Hardware = {during:[],assembly:[]},
): Promise<{ base: string | null; changed: string[] }> {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) fail("The design's 3MF project manifest is malformed.");
  const project = manifest as Record<string, unknown>;
  if (project.version !== 1) fail("The design's 3MF project manifest has an unknown version.");
  const hasObjects = project.objects !== undefined && project.objects !== null;
  const hasBase = project.base !== undefined && project.base !== null;
  const hasEdits = project.edits !== undefined && project.edits !== null;
  if (hasObjects && (hasBase || hasEdits)) fail("The design's 3MF project manifest cannot mix objects with base or edits.");
  if (hasEdits && !hasBase) fail("The design's 3MF project manifest has edits without a base.");
  let triangles = 0;
  const stlIndexes = new Set<number>();
  const partMesh = async (index: unknown, label: string): Promise<Mesh> => {
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= MAX_PARTS || stlIndexes.has(index)) fail(`${label} names no part file.`);
    stlIndexes.add(index);
    let mesh: Mesh;
    if (partBuffers !== undefined) {
      const preloaded = partBuffers.get(index);
      if (!preloaded) fail(`${label} is missing from verified part buffers.`);
      mesh = await parseMeshBuffer(preloaded, label);
    } else {
      mesh = await readMesh(path.join(partsDir, `${index}.stl`), label);
    }
    if ((triangles += mesh.triangles) > MAX_TOTAL_TRIANGLES) fail(`The project's new parts have more than ${MAX_TOTAL_TRIANGLES} triangles; decimate them first.`);
    return mesh;
  };
  const text = (value: unknown, label: string) => nonEmptyText(value, label).trim().slice(0, 200);

  if (project.base === null || project.base === undefined) {
    if (!Array.isArray(project.objects) || !project.objects.length || project.objects.length > MAX_PARTS) fail("A new 3MF project needs 1 to 64 objects.");
    const objects: Assembly[] = [];
    for (const [index, value] of project.objects.entries()) {
      const entry = value as Record<string, unknown>;
      const plate = entry?.plate;
      if (typeof plate !== "number" || !Number.isInteger(plate) || plate < 1 || plate > MAX_PLATES) fail(`objects[${index}].plate must be from 1 to ${MAX_PLATES}.`);
      if (!Array.isArray(entry.parts) || !entry.parts.length) fail(`objects[${index}] has no parts.`);
      const parts: Part[] = [];
      for (const [at, part] of (entry.parts as Record<string, unknown>[]).entries()) {
        if (!isFilament(part?.filament)) fail(`objects[${index}].parts[${at}].filament must be from 1 to ${MAX_FILAMENT}.`);
        const color = typeof part.color === "string" && /^#[0-9A-F]{6}$/.test(part.color) ? part.color : undefined;
        if (part.color !== undefined && !color) fail(`objects[${index}].parts[${at}].color must be #RRGGBB.`);
        parts.push({ name: text(part.name, "part name"), stlPath: "", filament: part.filament, mesh: await partMesh(part.stl, `objects[${index}].parts[${at}]`), ...(color ? { color } : {}) });
      }
      objects.push({ name: text(entry.name, "object name"), plate, parts });
    }
    const labels = (key: "plate_names" | "materials", count: number, limit: number) => {
      const values = project[key];
      if (values === undefined) return;
      if (!Array.isArray(values) || values.length !== count) fail(`${key} needs exactly ${count} entries in index order.`);
      return Array.from(values, value => {
        const name = nonEmptyText(value, key).trim();
        if (name.length > limit || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffe\uffff]/.test(name))
          fail(`${key} entries must be single lines of at most ${limit} characters.`);
        return name;
      });
    };
    await writeAssemblies(objects, outPath, "mcp-3D-printer-server cad_run", undefined, {
      plateNames: labels("plate_names", Math.max(...objects.map(object => object.plate)), 200),
      palette: project.palette,
      inserts,
      materials: labels("materials", Math.max(...objects.flatMap(object => object.parts.map(part => part.filament))), 64),
    });
    return { base: null, changed: objects.flatMap(object => object.parts.map(part => `${object.name}: ${part.name} (filament ${part.filament}, plate ${object.plate})`)) };
  }

  if (project.plate_names !== undefined || project.materials !== undefined || project.palette !== undefined)
    fail("plate_names and materials apply only to a new project.");
  const alias = project.base;
  if (typeof alias !== "string" || !Object.prototype.hasOwnProperty.call(inputs, alias)) fail("The 3MF project's base is not one of this run's inputs.");
  const { zip } = await readSafe3mfArchive(inputs[alias]);
  if(zip.file(insertFile)||zip.file(assemblyFile)||inserts.assembly.length)fail("Edit the source assembly and rerun use() so captive pockets and pause positions can be measured again.");
  if (Object.keys(zip.files).some(name => /^Metadata\/plate_\d+\.gcode$/.test(name))) fail("The base 3MF holds G-code: edit the project file, not a sliced .gcode.3mf.");
  // The base's files the edit rewrites become strings in this process: each is capped as list_3mf_plates caps what it
  // reads (settings 8 MiB, a model part 128 MiB), and all of them together at 256 MiB.
  const files = new Map<string, string>();
  let textBytes = 0;
  const read = async (name: string) => {
    if (!files.has(name)) {
      const file = zip.file(name);
      if (!file) fail(`The base 3MF has no ${name}.`);
      const bytes = await file.async("nodebuffer");
      const cap = name.toLowerCase().endsWith(".model") ? MAX_EDIT_MODEL_BYTES : MAX_EDIT_SETTINGS_BYTES;
      if (bytes.length > cap || (textBytes += bytes.length) > MAX_EDIT_TOTAL_BYTES)
        fail(`The base 3MF's ${name} is too large to edit (settings up to ${MAX_EDIT_SETTINGS_BYTES / 1024 / 1024} MiB, a model part up to ${MAX_EDIT_MODEL_BYTES / 1024 / 1024} MiB, ${MAX_EDIT_TOTAL_BYTES / 1024 / 1024} MiB in all).`);
      files.set(name, bytes.toString("utf8"));
    }
    return files.get(name)!;
  };
  const ROOT = "3D/3dmodel.model", SETTINGS = "Metadata/model_settings.config";
  // A component's path comes from the untrusted base: only a model part may take a mesh.
  const checkedModels = new Set<string>();
  const readModel = async (name: string) => {
    const model = await read(name);
    if (!checkedModels.has(name)) {
      if ((name !== ROOT && !name.toLowerCase().endsWith(".model")) || !isModelDocument(model)) fail(`The base 3MF's ${name} is not a 3MF model part; a part's mesh can only go into one.`);
      checkedModels.add(name);
    }
    return model;
  };
  await readModel(ROOT);
  await read(SETTINGS);
  if (!Array.isArray(project.edits) || !project.edits.length || project.edits.length > 256) fail("A 3MF edit needs 1 to 256 edits.");
  // A part can only print in a filament the project declares (none declared: the slicer's own list decides).
  const declared = (await listModelPlates(inputs[alias], { paintLimits: { meshBytes: 0, totalBytes: 0 } })).project_filaments.length;
  const declaredFilament = (value: unknown, label: string) => {
    if (!isFilament(value)) fail(`${label} must be from 1 to ${MAX_FILAMENT}.`);
    if (declared && value > declared) fail(`${label} ${value} is not one of the ${declared} filaments the base 3MF declares.`);
    return value;
  };
  const changed: string[] = [];
  // A component's or build item's reference, resolved: the model file it names (no path: the file it is written in;
  // with or without one leading "/") and the object id there.
  const reference = (attributes: string, file: string) => ({
    id: Number(/\bobjectid="(\d+)"/.exec(attributes)?.[1]),
    path: ((/\b(?:\w+:)?path="([^"]*)"/.exec(attributes)?.[1]) ?? "").replace(/^\//, "") || file,
  });
  const COMPONENT = /<(?:\w+:)?component\b([^>]*)\/?>/g;
  // A root object's components: the file each part's mesh lives in and its id there.
  const componentsOf = (objectId: number) => {
    const object = elementById(files.get(ROOT)!, "object", objectId);
    if (!object) fail(`The base 3MF has no object ${objectId}.`);
    return [...object.text.matchAll(COMPONENT)].map(match => reference(match[1], ROOT));
  };
  const settingsObject = (objectId: number) => {
    const block = elementById(files.get(SETTINGS)!, "object", objectId);
    if (!block) fail(`The base 3MF's model_settings.config does not describe object ${objectId}.`);
    return block;
  };
  // The components that assemblies inside the other model files hold, resolved once: an edit never changes them (it
  // adds mesh objects to those files and re-points only root components). A file without the word "component" is
  // skipped without becoming a string.
  let partReferences: { id: number; path: string }[] | undefined;
  const modelPartReferences = async () => {
    if (!partReferences) {
      partReferences = [];
      for (const [name, entry] of Object.entries(zip.files)) {
        if (entry.dir || name === ROOT || !name.toLowerCase().endsWith(".model")) continue;
        let xml = files.get(name);
        if (xml === undefined) {
          const bytes = await entry.async("nodebuffer");
          if (!bytes.includes("component")) continue;
          if (bytes.length > MAX_EDIT_MODEL_BYTES) fail(`The base 3MF's ${name} is too large to edit (a model part up to ${MAX_EDIT_MODEL_BYTES / 1024 / 1024} MiB).`);
          xml = bytes.toString("utf8");
        }
        for (const match of xml.matchAll(COMPONENT)) partReferences.push(reference(match[1], name));
      }
    }
    return partReferences;
  };
  // Every use of mesh resource `id` in model file `target`: the root model's components and build items (a build item
  // may place another file's object through p:path), and the components of assemblies in any model part.
  const usesOf = async (target: string, id: number) => {
    const root = [...files.get(ROOT)!.matchAll(/<(?:\w+:)?(?:component|item)\b([^>]*)\/?>/g)].map(match => reference(match[1], ROOT));
    return [...root, ...await modelPartReferences()].filter(entry => entry.id === id && entry.path === target).length;
  };
  // A part given its own copy of a shared mesh: (object, model file, original part id) -> the copy's id, so a later edit
  // of the same part finds it.
  const copies = new Map<string, number>();
  let studioProject: boolean | undefined;
  const partKey = (objectId: number, file: string, partId: number) => `${objectId}\n${file}\n${partId}`;
  const currentId = (objectId: number, file: string, partId: number) => copies.get(partKey(objectId, file, partId)) ?? partId;
  for (const [index, value] of project.edits.entries()) {
    const edit = value as ProjectEdit;
    if (!edit || typeof edit !== "object" || !isId(edit.object_id)) fail(`edits[${index}] is malformed.`);
    if (edit.op === "add_part") {
      declaredFilament(edit.filament, `edits[${index}].filament`);
      const name = text(edit.name, "part name");
      const components = componentsOf(edit.object_id);
      if (!components.length) fail(`Object ${edit.object_id} is a single mesh without parts; a part can only join an object made of parts.`);
      const target = components[0].path;
      const model = await readModel(target);
      const ids = [...model.matchAll(/<(?:\w+:)?object\b[^>]*\bid="(\d+)"/g)].map(match => Number(match[1]));
      const id = Math.max(0, ...ids, ...components.map(component => component.id)) + 1;
      const filePrefix = productionPrefix(model);
      const objectXml = `  <object id="${id}"${filePrefix ? ` ${filePrefix}:UUID="${randomUUID()}"` : ""} type="model">\n${meshText(await partMesh(edit.stl, `edits[${index}]`))}  </object>\n `;
      // A mesh kept in the root model goes before the object that uses it: the 3MF core forbids forward references.
      const at = target === ROOT ? elementById(model, "object", edit.object_id)!.start : model.lastIndexOf("</resources>");
      if (at < 0) fail(`${target} has no resources.`);
      files.set(target, model.slice(0, at) + objectXml + model.slice(at));
      const root = files.get(ROOT)!;
      const object = elementById(root, "object", edit.object_id)!;
      const rootPrefix = productionPrefix(root);
      if (target !== ROOT && !rootPrefix) fail("The base 3MF keeps parts in other model files without declaring the production extension.");
      const component = `<component${target !== ROOT ? ` ${rootPrefix}:path="/${xmlAttribute(target)}"` : ""} objectid="${id}"${rootPrefix ? ` ${rootPrefix}:UUID="${randomUUID()}"` : ""} transform="${IDENTITY_COMPONENT}"/>`;
      const close = object.text.search(/<\/(?:\w+:)?components>/);
      files.set(ROOT, root.slice(0, object.start) + object.text.slice(0, close) + component + object.text.slice(close) + root.slice(object.end));
      const settings = files.get(SETTINGS)!;
      const block = settingsObject(edit.object_id);
      const part = `  <part id="${id}" subtype="normal_part">\n      <metadata key="name" value="${xmlAttribute(name)}"/>\n      <metadata key="matrix" value="${IDENTITY_MATRIX}"/>\n      <metadata key="extruder" value="${edit.filament}"/>\n    </part>\n  `;
      let updated = block.text;
      if (components.length === 1) {
        // Adding a second volume would activate a stale extruder ignored on import.
        // First restore the original part's inheritance from the object.
        const original = elementById(updated, "part", components[0].id);
        if (original && (studioProject ??= (await studioSettings(zip, root)).studioProject)) {
          const inherited = original.text.replace(/<metadata\s+key="extruder"\s+value="[^"]*"\s*\/>/g, "");
          updated = updated.slice(0, original.start) + inherited + updated.slice(original.end);
        }
      }
      const end = updated.lastIndexOf("</object>");
      files.set(SETTINGS, settings.slice(0, block.start) + updated.slice(0, end) + part + updated.slice(end) + settings.slice(block.end));
      changed.push(`added ${name} to object ${edit.object_id} (filament ${edit.filament})`);
    } else if (edit.op === "replace_part" || edit.op === "set_part") {
      if (!isId(edit.part_id)) fail(`edits[${index}].part_id is malformed.`);
      // A part is its (objectid, model file): two model files may reuse an object id.
      const component = componentsOf(edit.object_id).find(entry => entry.id === currentId(edit.object_id, entry.path, edit.part_id)
        && (edit.op !== "replace_part" || `/${entry.path}` === edit.path));
      if (!component) fail(`Object ${edit.object_id} has no part ${edit.part_id}${edit.op === "replace_part" ? ` in ${String(edit.path).slice(0, 200)}` : ""}.`);
      if (edit.op === "replace_part") {
        let model = await readModel(component.path);
        const mesh = elementById(model, "object", component.id);
        if (!mesh || !/<(?:\w+:)?mesh\b/.test(mesh.text)) fail(`Part ${edit.part_id} of object ${edit.object_id} has no mesh to replace.`);
        const fresh = meshText(await partMesh(edit.stl, `edits[${index}]`)).trim();
        const next = mesh.text.replace(/<((?:\w+:)?mesh)\b[\s\S]*<\/\1>/, () => fresh);
        // The edited object's own uses of the mesh (an object may place one mesh twice) all take the replacement.
        const own = componentsOf(edit.object_id).filter(entry => entry.id === component.id && entry.path === component.path).length;
        const others = await usesOf(component.path, component.id) - own;
        if (others <= 0) {
          files.set(component.path, model.slice(0, mesh.start) + next + model.slice(mesh.end));
          changed.push(`replaced part ${edit.part_id} of object ${edit.object_id} (its painting, if any, went with the old mesh)`);
          continue;
        }
        // Other objects use this mesh too: the edited object gets its own copy under a new id, and every other use
        // keeps the original bytes. The copy follows the original, so it still precedes the objects that use it.
        // Its id is new in its model file and among the root objects, so no settings entry can mistake it for another.
        const ids = [model, files.get(ROOT)!].flatMap(xml => [...xml.matchAll(/<(?:\w+:)?object\b[^>]*\bid="(\d+)"/g)].map(match => Number(match[1])));
        const id = Math.max(0, ...ids, ...componentsOf(edit.object_id).map(entry => entry.id)) + 1;
        const copy = next.replace(/^<[^>]*>/, open => open
          .replace(/\bid="\d+"/, `id="${id}"`)
          .replace(/\b((?:\w+:)?UUID)="[^"]*"/g, (_, attribute) => `${attribute}="${randomUUID()}"`));
        model = model.slice(0, mesh.end) + "\n  " + copy + model.slice(mesh.end);
        files.set(component.path, model);
        // Point the edited object's components at the copy.
        const root = files.get(ROOT)!;
        const object = elementById(root, "object", edit.object_id)!;
        const objectText = object.text.replace(COMPONENT, (tag, attributes: string) => {
          const target = reference(attributes, ROOT);
          if (target.path !== component.path || target.id !== component.id) return tag;
          return tag.replace(/\bobjectid="\d+"/, `objectid="${id}"`);
        });
        files.set(ROOT, root.slice(0, object.start) + objectText + root.slice(object.end));
        // Its part settings (name, filament) move to the copy's id; other objects' settings stay as they were.
        const settings = files.get(SETTINGS)!;
        const block = elementById(settings, "object", edit.object_id);
        const part = block && elementById(block.text, "part", component.id);
        if (block && part) {
          const renamed = part.text.replace(/^(<(?:\w+:)?part\b[^>]*?\bid=")\d+"/, `$1${id}"`);
          const updated = block.text.slice(0, part.start) + renamed + block.text.slice(part.end);
          files.set(SETTINGS, settings.slice(0, block.start) + updated + settings.slice(block.end));
        }
        copies.set(partKey(edit.object_id, component.path, edit.part_id), id);
        changed.push(`replaced part ${edit.part_id} of object ${edit.object_id} with its own copy, now part ${id}: ${others} other use${others === 1 ? "" : "s"} of the shared mesh keep the original (its painting, if any, went with the old mesh)`);
      } else {
        const settings = files.get(SETTINGS)!;
        const block = settingsObject(edit.object_id);
        const part = elementById(block.text, "part", component.id);
        if (!part) fail(`model_settings.config has no part ${edit.part_id} in object ${edit.object_id}.`);
        let next = part.text;
        if (edit.name !== undefined) next = setMetadata(next, "name", text(edit.name, "part name"));
        if (edit.filament !== undefined) {
          declaredFilament(edit.filament, `edits[${index}].filament`);
          next = setMetadata(next, "extruder", String(edit.filament));
        }
        let updated = block.text.slice(0, part.start) + next + block.text.slice(part.end);
        // Studio reads a single-volume object's colour from the object itself.
        // Keep the part in sync too, in case another part is added later.
        if (edit.filament !== undefined && componentsOf(edit.object_id).length === 1) {
          updated = setMetadata(updated, "extruder", String(edit.filament), { start: part.start, end: part.start + next.length });
        }
        files.set(SETTINGS, settings.slice(0, block.start) + updated + settings.slice(block.end));
        changed.push(`set part ${edit.part_id} of object ${edit.object_id}:${edit.name !== undefined ? ` name ${edit.name}` : ""}${edit.filament !== undefined ? ` filament ${edit.filament}` : ""}`);
      }
    } else fail(`edits[${index}].op is unknown.`);
  }
  // A fresh archive with the base's files in their order: JSZip would otherwise add directory entries the base never had.
  const JSZip = await loadJSZip();
  const output = new JSZip();
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    output.file(name, files.get(name) ?? await entry.async("nodebuffer"), { createFolders: false, date: entry.date });
  }
  await publish(outPath, await reproducibleProject(output).generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } }));
  return { base: alias, changed };
}
