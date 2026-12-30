import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type JSZip from "jszip";
import { inspectSafe3mfFile, readSafe3mfArchive, reproducibleProject } from "../safety/archive.js";
import { MACHINE_LIMITS } from "../safety/limits.js";
import { plateOrigin } from "./plate-frame.js";

export interface PlateRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

const DEFAULT_WIPE_TOWER_X = 15;
const DEFAULT_WIPE_TOWER_Y = 220;
const DEFAULT_PRIME_TOWER_WIDTH = 35;
const DEFAULT_PRIME_TOWER_BRIM = 3;
const MULTI_NOZZLE_MARGIN = 15;
const BED_EDGE_MARGIN = 5;

type Mat34 = [number, number, number, number, number, number, number, number, number, number, number, number];
const IDENTITY: Mat34 = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

function parseTransform(raw?: string): Mat34 {
  if (!raw) return IDENTITY;
  const nums = raw.trim().split(/\s+/).map(Number);
  if (nums.length !== 12 || nums.some((n) => !Number.isFinite(n))) return IDENTITY;
  return nums as Mat34;
}

/** Compose 3MF row-vector affine transforms: apply `inner` then `outer`. */
function mulTransform(outer: Mat34, inner: Mat34): Mat34 {
  const [a00, a01, a02, a10, a11, a12, a20, a21, a22, atx, aty, atz] = inner;
  const [b00, b01, b02, b10, b11, b12, b20, b21, b22, btx, bty, btz] = outer;
  return [
    a00 * b00 + a01 * b10 + a02 * b20,
    a00 * b01 + a01 * b11 + a02 * b21,
    a00 * b02 + a01 * b12 + a02 * b22,
    a10 * b00 + a11 * b10 + a12 * b20,
    a10 * b01 + a11 * b11 + a12 * b21,
    a10 * b02 + a11 * b12 + a12 * b22,
    a20 * b00 + a21 * b10 + a22 * b20,
    a20 * b01 + a21 * b11 + a22 * b21,
    a20 * b02 + a21 * b12 + a22 * b22,
    atx * b00 + aty * b10 + atz * b20 + btx,
    atx * b01 + aty * b11 + atz * b21 + bty,
    atx * b02 + aty * b12 + atz * b22 + btz,
  ];
}

function applyPointXY(m: Mat34, x: number, y: number, z: number): [number, number] {
  return [
    x * m[0] + y * m[3] + z * m[6] + m[9],
    x * m[1] + y * m[4] + z * m[7] + m[10],
  ];
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)(?:[a-zA-Z0-9_-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = tag.match(re);
  return m?.[1] ?? m?.[2];
}

interface ParsedModel {
  meshes: Map<string, number[]>; // objectId -> flat [x,y,z, ...]
  components: Map<string, Array<{ objectId: string; path?: string; transform: Mat34 }>>;
  buildItems: Array<{ objectId: string; transform: Mat34 }>;
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

function parseModelXml(xml: string): ParsedModel {
  const clean = stripXmlComments(xml);
  const meshes = new Map<string, number[]>();
  const components = new Map<string, Array<{ objectId: string; path?: string; transform: Mat34 }>>();
  const buildItems: Array<{ objectId: string; transform: Mat34 }> = [];

  const objRe = /<object\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/object>/g;
  let objMatch: RegExpExecArray | null;
  while ((objMatch = objRe.exec(clean)) !== null) {
    const id = readAttr(objMatch[1]!, "id");
    if (!id) continue;
    const body = objMatch[2]!;
    const coords: number[] = [];
    const vertRe = /<vertex\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/>/g;
    let vm: RegExpExecArray | null;
    while ((vm = vertRe.exec(body)) !== null) {
      const x = Number(readAttr(vm[1]!, "x"));
      const y = Number(readAttr(vm[1]!, "y"));
      const z = Number(readAttr(vm[1]!, "z"));
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        coords.push(x, y, z);
      }
    }
    if (coords.length) meshes.set(id, coords);

    const comps: Array<{ objectId: string; path?: string; transform: Mat34 }> = [];
    const compRe = /<component\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/g;
    let cm: RegExpExecArray | null;
    while ((cm = compRe.exec(body)) !== null) {
      const cid = readAttr(cm[1]!, "objectid");
      if (!cid) continue;
      const cpath = readAttr(cm[1]!, "path")?.replace(/^\/+/, "");
      comps.push({ objectId: cid, ...(cpath ? { path: cpath } : {}), transform: parseTransform(readAttr(cm[1]!, "transform")) });
    }
    if (comps.length) components.set(id, comps);
  }

  const buildMatch = clean.match(/<(?:\w+:)?build\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/(?:\w+:)?build>/);
  if (buildMatch) {
    const itemRe = /<(?:\w+:)?item\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/g;
    let im: RegExpExecArray | null;
    while ((im = itemRe.exec(buildMatch[1]!)) !== null) {
      const attrs = im[1]!;
      const printable = readAttr(attrs, "printable");
      if (printable === "0" || printable?.toLowerCase() === "false") continue;
      const oid = readAttr(attrs, "objectid");
      if (!oid) continue;
      buildItems.push({ objectId: oid, transform: parseTransform(readAttr(attrs, "transform")) });
    }
  }
  return { meshes, components, buildItems };
}

function metadataValue(xml: string, keyName: string): string | undefined {
  const re = /<metadata\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1]!;
    if (readAttr(attrs, "key") === keyName) return readAttr(attrs, "value");
  }
  return undefined;
}

function plateInfoFromConfig(
  xml: string,
  plate: number,
): { ids: Set<string>; originX?: number; originY?: number } | undefined {
  const clean = stripXmlComments(xml);
  const plateRe = /<plate\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/plate>/g;
  let m: RegExpExecArray | null;
  let foundAny = false;
  while ((m = plateRe.exec(clean)) !== null) {
    foundAny = true;
    const body = m[1]!;
    const platerId = Number(metadataValue(body, "plater_id"));
    if (Number.isInteger(platerId) && platerId === plate) {
      const ids = new Set<string>();
      const instRe = /<model_instance\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/model_instance>/g;
      let im: RegExpExecArray | null;
      while ((im = instRe.exec(body)) !== null) {
        const oid = metadataValue(im[1]!, "object_id");
        if (oid) ids.add(oid);
      }
      // Bambu Studio lays out Plate >= 2 at plate_origin offset in model space.
      // Resolve each axis independently so declaring only one axis keeps the other axis's grid default.
      const rawOx = metadataValue(body, "plate_origin_x");
      const rawOy = metadataValue(body, "plate_origin_y");
      const ox = rawOx !== undefined ? Number(rawOx) : undefined;
      const oy = rawOy !== undefined ? Number(rawOy) : undefined;
      return {
        ids,
        originX: ox !== undefined && Number.isFinite(ox) ? ox : undefined,
        originY: oy !== undefined && Number.isFinite(oy) ? oy : undefined,
      };
    }
  }
  return foundAny ? { ids: new Set() } : undefined;
}

/** Per-copy printable flags from root 3D/3dmodel.model <build><item .../>, in build order per objectid. */
function buildItemPrintableFlags(modelBytes: Buffer | undefined): Map<string, boolean[]> {
  const flags = new Map<string, boolean[]>();
  if (!modelBytes || !modelBytes.length) return flags;
  const start = modelBytes.lastIndexOf("<build");
  const slice = stripXmlComments(
    start >= 0
      ? modelBytes.subarray(start).toString("utf8")
      : (modelBytes.length <= 2 * 1024 * 1024 ? modelBytes.toString("utf8") : modelBytes.subarray(-2 * 1024 * 1024).toString("utf8")),
  );
  const buildMatch = slice.match(/<(?:\w+:)?build\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/(?:\w+:)?build>/);
  if (!buildMatch) return flags;
  const itemRe = /<(?:\w+:)?item\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/g;
  let im: RegExpExecArray | null;
  while ((im = itemRe.exec(buildMatch[1]!)) !== null) {
    const attrs = im[1]!;
    const oid = readAttr(attrs, "objectid");
    if (!oid) continue;
    const rawPrintable = readAttr(attrs, "printable");
    const printable = rawPrintable !== "0" && rawPrintable?.toLowerCase() !== "false";
    const list = flags.get(oid) ?? [];
    list.push(printable);
    flags.set(oid, list);
  }
  return flags;
}

/** How many build plates a 3MF lays its objects out on; 0 when it does not say. */
export async function definedPlates(threeMfPath: string): Promise<number> {
  const { archive } = await inspectSafe3mfFile(threeMfPath);
  const settings = await archive.read("Metadata/model_settings.config");
  return (stripXmlComments(settings?.toString("utf8") ?? "").match(/<plate\b/g) ?? []).length;
}

/** 1-based plate numbers declared in Metadata/model_settings.config that hold at least one printable non-skipped object. */
export async function occupiedPlates(threeMfPath: string, skipObjects?: string): Promise<number[]> {
  if (!/\.3mf$/i.test(threeMfPath)) return [];
  const { archive } = await inspectSafe3mfFile(threeMfPath);
  const rawXml = (await archive.read("Metadata/model_settings.config"))?.toString("utf8");
  if (!rawXml) return [];
  const xml = stripXmlComments(rawXml);
  const modelEntry = archive.names().find((n) => n.toLowerCase() === "3d/3dmodel.model");
  const itemPrintable = buildItemPrintableFlags(modelEntry ? await archive.read(modelEntry) : undefined);
  const skipSet = new Set(
    (skipObjects ?? "")
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const nonPrintableObjects = new Set<string>();
  const objRe = /<object\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/object>/g;
  let om: RegExpExecArray | null;
  while ((om = objRe.exec(xml)) !== null) {
    const id = readAttr(om[1]!, "id");
    if (id && metadataValue(om[2]!, "printable") === "0") nonPrintableObjects.add(id);
  }
  const plates: number[] = [];
  const plateRe = /<plate\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/plate>/g;
  let m: RegExpExecArray | null;
  while ((m = plateRe.exec(xml)) !== null) {
    const body = m[1]!;
    const id = Number(metadataValue(body, "plater_id"));
    if (!Number.isInteger(id) || id < 1) continue;
    const instRe = /<model_instance\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/model_instance>/g;
    let im: RegExpExecArray | null;
    let hasActiveInstance = false;
    while ((im = instRe.exec(body)) !== null) {
      const instBody = im[1]!;
      if (metadataValue(instBody, "printable") === "0") continue;
      const objectId = metadataValue(instBody, "object_id");
      if (objectId && nonPrintableObjects.has(objectId)) continue;
      if (objectId) {
        const flags = itemPrintable.get(objectId);
        if (flags && flags.length > 0) {
          const rawInst = metadataValue(instBody, "instance_id");
          const idx = rawInst !== undefined ? Number(rawInst) : 0;
          if (Number.isInteger(idx) && idx >= 0 && idx < flags.length) {
            if (!flags[idx]) continue;
          } else if (flags.every((f) => !f)) {
            continue;
          }
        }
      }
      if (skipSet.size > 0) {
        // Bambu Studio --skip-objects matches identify_id only, never object_id.
        const identifyId = metadataValue(instBody, "identify_id");
        if (identifyId && skipSet.has(identifyId)) continue;
      }
      hasActiveInstance = true;
      break;
    }
    if (hasActiveInstance) plates.push(id);
  }
  return [...new Set(plates)].sort((a, b) => a - b);
}

/** The plates of a sliced 3MF that hold G-code, 1-based. */
export async function slicedPlates(threeMfPath: string): Promise<number[]> {
  const { archive } = await inspectSafe3mfFile(threeMfPath);
  return archive.names().flatMap(name => {
    const match = /^Metadata\/plate_(\d+)\.gcode$/.exec(name);
    return match && (archive.sizeOf(name) ?? 1) > 0 ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
}

/** Each build item's object and its exact XY bounds in the project's own frame. */
async function itemBounds(zip: JSZip): Promise<Array<{ objectId: string; rect: PlateRect }>> {
  const modelEntry = Object.keys(zip.files).find((k) => k.toLowerCase() === "3d/3dmodel.model");
  if (!modelEntry) return [];
  const parsedByPath = new Map<string, ParsedModel>();
  const loadModel = async (entryPath: string): Promise<ParsedModel | undefined> => {
    const norm = entryPath.replace(/^\/+/, "").toLowerCase();
    if (parsedByPath.has(norm)) return parsedByPath.get(norm);
    const actualKey = Object.keys(zip.files).find((k) => k.toLowerCase() === norm);
    if (!actualKey) return undefined;
    const xml = await zip.files[actualKey]!.async("string");
    const parsed = parseModelXml(xml);
    parsedByPath.set(norm, parsed);
    return parsed;
  };

  const rootModel = await loadModel(modelEntry);
  const bounds: Array<{ objectId: string; rect: PlateRect }> = [];
  for (const item of rootModel?.buildItems ?? []) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const visit = async (modelPath: string, objectId: string, mat: Mat34, depth: number): Promise<void> => {
      if (depth > 8) return;
      const m = await loadModel(modelPath);
      if (!m) return;
      const coords = m.meshes.get(objectId);
      if (coords) {
        for (let i = 0; i < coords.length; i += 3) {
          const [x, y] = applyPointXY(mat, coords[i]!, coords[i + 1]!, coords[i + 2]!);
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      const comps = m.components.get(objectId);
      if (comps) {
        for (const comp of comps) {
          await visit(comp.path ?? modelPath, comp.objectId, mulTransform(mat, comp.transform), depth + 1);
        }
      }
    };
    await visit(modelEntry, item.objectId, item.transform, 0);
    if (Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minY) && Number.isFinite(maxY)) {
      bounds.push({ objectId: item.objectId, rect: { minX, maxX, minY, maxY } });
    }
  }
  return bounds;
}

/** Beds a project without a printer may have been laid out for: ours, largest first. */
const LAYOUT_BEDS: Array<[number, number]> = [...new Set(["256x256", ...Object.values(MACHINE_LIMITS).map(m => `${m.volume[0]}x${m.volume[1]}`)])]
  .map(size => size.split("x").map(Number) as [number, number]).sort((a, b) => b[0] * b[1] - a[0] * a[1]);

/**
 * A copy of a several-plate 3MF whose plates sit in the grid of the bed it is sliced for. Studio moves the plates
 * itself when the project names its printer. A project without one, such as cad_run writes, keeps the grid of the
 * bed it was written for, and on a larger or smaller bed its later plates miss theirs. Objects keep their places
 * on the plate relative to its centre. Returns the same path when nothing has to move or the layout is not clear.
 */
export async function fitPlatesToBed(threeMfPath: string, printableArea: unknown, workDir: string): Promise<string> {
  const target = parsePointsRect(printableArea);
  if (!target || !/\.3mf$/i.test(threeMfPath) || await definedPlates(threeMfPath) < 2) return threeMfPath;
  const { zip } = await readSafe3mfArchive(threeMfPath);
  const read = async (name: string) => zip.file(name)?.async("string");
  let projectSettings: Record<string, unknown> | undefined;
  let declaredBed: [number, number] | undefined;
  const rawProjectSettings = await read("Metadata/project_settings.config");
  if (rawProjectSettings) {
    try {
      const parsed = JSON.parse(rawProjectSettings) as Record<string, unknown>;
      const rect = parsePointsRect(parsed.printable_area);
      if (rect && rect.maxX > rect.minX && rect.maxY > rect.minY) {
        projectSettings = parsed;
        declaredBed = [rect.maxX - rect.minX, rect.maxY - rect.minY];
      }
    } catch { return threeMfPath; }
  }
  const bed: [number, number] = [target.maxX - target.minX, target.maxY - target.minY];
  if (declaredBed && Math.abs(declaredBed[0] - bed[0]) < 0.01 && Math.abs(declaredBed[1] - bed[1]) < 0.01) {
    return threeMfPath;
  }
  const settings = await read("Metadata/model_settings.config"), model = await read("3D/3dmodel.model");
  if (!settings || !model) return threeMfPath;
  const plates = (stripXmlComments(settings).match(/<plate\b/g) ?? []).length, plateOf = new Map<string, number>();
  const explicitOrigins = new Map<number, { x?: number; y?: number }>();
  for (let plate = 1; plate <= plates; plate++) {
    const info = plateInfoFromConfig(settings, plate);
    if (info && (info.originX !== undefined || info.originY !== undefined)) {
      explicitOrigins.set(plate, { x: info.originX, y: info.originY });
    }
    for (const id of info?.ids ?? []) {
      if (plateOf.has(id)) return threeMfPath;      // copies of one object on two plates share its id
      plateOf.set(id, plate);
    }
  }
  const sourceOriginFor = (plate: number, size: [number, number]): [number, number] => {
    const [gx, gy] = plateOrigin(plate, plates, size);
    const exp = explicitOrigins.get(plate);
    return [exp?.x ?? gx, exp?.y ?? gy];
  };
  const placed = (await itemBounds(zip)).flatMap(({ objectId, rect }) => {
    const plate = plateOf.get(objectId);
    return plate ? [{ plate, rect }] : [];
  });
  const centres = new Map<number, [number, number]>();
  for (const plate of new Set(placed.map(item => item.plate))) {
    const own = placed.filter(item => item.plate === plate).map(item => item.rect);
    centres.set(plate, [(Math.min(...own.map(r => r.minX)) + Math.max(...own.map(r => r.maxX))) / 2,
      (Math.min(...own.map(r => r.minY)) + Math.max(...own.map(r => r.maxY))) / 2]);
  }
  // How far the plates are off centre if the project was laid out for this bed; undefined if a part leaves its plate.
  const offCentre = (size: [number, number]): number | undefined => {
    const off = Math.max(...[...centres].map(([plate, centre]) => {
      const [x, y] = sourceOriginFor(plate, size);
      return Math.hypot(centre[0] - x - size[0] / 2, centre[1] - y - size[1] / 2);
    }));
    if (off < .01) return off;
    for (const { plate, rect } of placed) {
      const [x, y] = sourceOriginFor(plate, size);
      if (rect.minX < x - .01 || rect.minY < y - .01 || rect.maxX > x + size[0] + .01 || rect.maxY > y + size[1] + .01) return undefined;
    }
    return off;
  };
  if (!placed.length) return threeMfPath;
  let from: [number, number];
  if (declaredBed) {
    // A saved Studio project explicitly names the bed its plates were laid out on.
    if (offCentre(declaredBed) === undefined) return threeMfPath;
    from = declaredBed;
  } else {
    // Our own writer centres every plate, so its bed fits exactly. Any other layout that already fits stays as it is.
    const fits = LAYOUT_BEDS.flatMap(size => { const off = offCentre(size); return off === undefined ? [] : [{ size, off }]; })
      .sort((a, b) => a.off - b.off);
    const here = offCentre(bed);
    if (!fits.length || (here !== undefined && !(fits[0].off < .01 && here > .01))) return threeMfPath;
    from = fits[0].size;
  }
  const moved = model.replace(/<!--[\s\S]*?-->|<(?:\w+:)?item\b(?:"[^"]*"|'[^']*'|[^>"'])*>/g, tag => {
    if (tag.startsWith("<!--")) return tag;
    const plate = plateOf.get(readAttr(tag, "objectid") ?? "");
    if (!plate) return tag;
    const [x, y] = sourceOriginFor(plate, from), [toX, toY] = plateOrigin(plate, plates, bed);
    const m = [...parseTransform(readAttr(tag, "transform"))];
    m[9] += toX + (target.minX + target.maxX) / 2 - x - from[0] / 2;
    m[10] += toY + (target.minY + target.maxY) / 2 - y - from[1] / 2;
    const transform = m.map(v => Number(v.toFixed(6))).join(" ");
    return /\stransform\s*=/.test(tag) ? tag.replace(/(\stransform\s*=\s*)(?:"[^"]*"|'[^']*')/, `$1"${transform}"`)
      : tag.replace(/\s*\/?>$/, end => ` transform="${transform}"${end.trim()}`);
  });
  zip.file("3D/3dmodel.model", moved, { createFolders: false });
  if (explicitOrigins.size > 0) {
    // Keep explicit plate_origin_x / plate_origin_y synchronized with the relocated target grid
    // while preserving original XML tag structure (self-closing or paired) and comments.
    const replaceValueAttr = (tag: string, value: string): string =>
      tag.replace(/(\bvalue\s*=\s*)(?:"[^"]*"|'[^']*')/, `$1"${value}"`);
    const updatedSettings = settings.replace(
      /<!--[\s\S]*?-->|<plate\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/plate>/g,
      (block) => {
        if (block.startsWith("<!--")) return block;
        const pid = Number(metadataValue(stripXmlComments(block), "plater_id"));
        if (!Number.isInteger(pid) || pid < 1) return block;
        const [toX, toY] = plateOrigin(pid, plates, bed);
        return block.replace(
          /<!--[\s\S]*?-->|<metadata\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/g,
          (metaTag, attrs: string | undefined) => {
            if (attrs === undefined) return metaTag;
            const key = readAttr(attrs, "key");
            if (key === "plate_origin_x") return replaceValueAttr(metaTag, String(Number(toX.toFixed(6))));
            if (key === "plate_origin_y") return replaceValueAttr(metaTag, String(Number(toY.toFixed(6))));
            return metaTag;
          },
        );
      },
    );
    zip.file("Metadata/model_settings.config", updatedSettings, { createFolders: false });
  }
  if (projectSettings) {
    const updated = { ...projectSettings, printable_area: printableArea };
    zip.file("Metadata/project_settings.config", JSON.stringify(updated, null, 2), { createFolders: false });
  }
  await fs.mkdir(workDir, { recursive: true });
  const out = path.join(workDir, `placed-${randomUUID()}-${path.basename(threeMfPath)}`);
  await fs.writeFile(out, await reproducibleProject(zip).generateAsync({ type: "nodebuffer", compression: "STORE" }), { flag: "wx", mode: 0o600 });
  return out;
}

/**
 * Extracts exact transformed XY bounding boxes for all build items on the selected plate of a 3MF,
 * without modifying the source file. Returns `[]` for non-3MF or unreadable inputs.
 */
export async function extractPlateFootprints(threeMfPath: string, plate?: number, printableArea?: unknown): Promise<PlateRect[]> {
  if (!/\.3mf$/i.test(threeMfPath)) return [];
  try {
    const { zip } = await readSafe3mfArchive(threeMfPath);
    return await footprintsOnPlate(zip, await itemBounds(zip), plate, printableArea);
  } catch {
    return [];
  }
}

async function footprintsOnPlate(zip: JSZip, items: Awaited<ReturnType<typeof itemBounds>>, plate?: number, printableArea?: unknown): Promise<PlateRect[]> {
  if (!items.length) return [];

  let allowedIds: Set<string> | undefined;
  let explicitOriginX: number | undefined;
  let explicitOriginY: number | undefined;
  let plates = 0;
  if (plate && plate > 0) {
    const cfgKey = Object.keys(zip.files).find((k) => k.toLowerCase() === "metadata/model_settings.config");
    if (cfgKey) {
      const cfgXml = await zip.files[cfgKey]!.async("string");
      const info = plateInfoFromConfig(cfgXml, plate);
      plates = (stripXmlComments(cfgXml).match(/<plate\b/g) ?? []).length;
      if (info) {
        allowedIds = info.ids;
        explicitOriginX = info.originX;
        explicitOriginY = info.originY;
      }
    }
    // Plates sit in Studio's grid, sized by the target printer's bed. Resolve missing axes independently.
    if (plate >= 2 && (explicitOriginX === undefined || explicitOriginY === undefined)) {
      let area = printableArea;
      const projKey = Object.keys(zip.files).find((k) => k.toLowerCase() === "metadata/project_settings.config");
      if (projKey) {
        try {
          const proj = JSON.parse(await zip.files[projKey]!.async("string")) as Record<string, unknown>;
          if (parsePointsRect(proj.printable_area)) area = proj.printable_area;
        } catch { /* ignore */ }
      }
      const bed = parsePointsRect(area);
      if (bed && plates >= plate && bed.maxX > bed.minX && bed.maxY > bed.minY) {
        const [gx, gy] = plateOrigin(plate, plates, [bed.maxX - bed.minX, bed.maxY - bed.minY]);
        if (explicitOriginX === undefined) explicitOriginX = gx;
        if (explicitOriginY === undefined) explicitOriginY = gy;
      }
    }
  }
  const originX = explicitOriginX ?? 0;
  const originY = explicitOriginY ?? 0;
  if (allowedIds && allowedIds.size === 0) return [];

  return items.filter(item => !allowedIds || allowedIds.has(item.objectId)).map(({ rect }) => (
    { minX: rect.minX - originX, maxX: rect.maxX - originX, minY: rect.minY - originY, maxY: rect.maxY - originY }));
}

/**
 * The footprints on each plate once fitPlatesToBed has placed them on this bed, plate 1 first. With one plate
 * selected the others come back empty, since nothing on them is sliced.
 */
export async function fittedPlateFootprints(
  threeMfPath: string,
  plate: number | undefined,
  printableArea: unknown,
  workDir: string,
  fitToBed = true,
): Promise<PlateRect[][]> {
  if (!/\.3mf$/i.test(threeMfPath)) return [];
  let fitted = threeMfPath;
  try {
    const plates = await definedPlates(threeMfPath);
    if (plates < 2) return [await extractPlateFootprints(threeMfPath, plate, printableArea)];
    if (fitToBed) fitted = await fitPlatesToBed(threeMfPath, printableArea, workDir);
    const { zip } = await readSafe3mfArchive(fitted), items = await itemBounds(zip), found: PlateRect[][] = [];
    for (let n = 1; n <= plates; n++) found.push(plate && plate !== n ? [] : await footprintsOnPlate(zip, items, n, printableArea));
    return found;
  } catch {
    return [];     // the slice itself reports a project it cannot read
  } finally {
    if (fitted !== threeMfPath) await fs.rm(fitted, { force: true });
  }
}

function parsePointsRect(points: unknown): PlateRect | undefined {
  if (!Array.isArray(points) || points.length < 3) return undefined;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const entry of points) {
    if (typeof entry !== "string") return undefined;
    const [x, y] = entry.trim().split("x").map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    xs.push(x);
    ys.push(y);
  }
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

function parseAreaString(area: string): PlateRect | undefined {
  return parsePointsRect(area.split(","));
}

/** Parse Bambu `bed_exclude_area` (4-vertex rectangles concatenated in one string array). */
function parseExcludeRects(raw: unknown): PlateRect[] {
  if (!Array.isArray(raw) || raw.length < 3) return [];
  const rects: PlateRect[] = [];
  // Bambu machine profiles list exclusion zones as sequential 4-point quads (e.g. 8 points = 2 rects).
  if (raw.length % 4 === 0) {
    for (let i = 0; i < raw.length; i += 4) {
      const r = parsePointsRect(raw.slice(i, i + 4));
      if (r && (r.maxX > r.minX || r.maxY > r.minY)) rects.push(r);
    }
    return rects;
  }
  const single = parsePointsRect(raw);
  return single ? [single] : [];
}

/** Chebyshev (L-infinity) separation between two axis-aligned boxes; <= 0 means overlapping/touching. */
function boxSeparation(a: PlateRect, b: PlateRect): number {
  const dx = Math.max(a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(a.minY - b.maxY, b.minY - a.maxY);
  return Math.max(dx, dy);
}

function towerBoundsForMachine(
  machineFlat: Record<string, unknown>,
  processFlat: Record<string, unknown>,
): { rawReach: PlateRect; legal: PlateRect; towerW: number; towerD: number; brim: number; excludes: PlateRect[] } | undefined {
  const bed = parsePointsRect(machineFlat["printable_area"]);
  if (!bed) return undefined;
  let rawReach: PlateRect = { ...bed };
  let legal: PlateRect = {
    minX: bed.minX + BED_EDGE_MARGIN,
    maxX: bed.maxX - BED_EDGE_MARGIN,
    minY: bed.minY + BED_EDGE_MARGIN,
    maxY: bed.maxY - BED_EDGE_MARGIN,
  };
  const areas = machineFlat["extruder_printable_area"];
  if (Array.isArray(areas) && areas.length >= 2) {
    const rects = areas.map((a) => (typeof a === "string" ? parseAreaString(a) : undefined));
    if (rects.some((r) => !r)) return undefined;
    const valid = rects as PlateRect[];
    const sharedMinX = Math.max(...valid.map((r) => r.minX));
    const sharedMaxX = Math.min(...valid.map((r) => r.maxX));
    const sharedMinY = Math.max(...valid.map((r) => r.minY));
    const sharedMaxY = Math.min(...valid.map((r) => r.maxY));
    rawReach = {
      minX: Math.max(rawReach.minX, sharedMinX),
      maxX: Math.min(rawReach.maxX, sharedMaxX),
      minY: Math.max(rawReach.minY, sharedMinY),
      maxY: Math.min(rawReach.maxY, sharedMaxY),
    };
    legal = {
      minX: Math.max(legal.minX, sharedMinX + MULTI_NOZZLE_MARGIN),
      maxX: Math.min(legal.maxX, sharedMaxX - MULTI_NOZZLE_MARGIN),
      minY: Math.max(legal.minY, sharedMinY + MULTI_NOZZLE_MARGIN),
      maxY: Math.min(legal.maxY, sharedMaxY - MULTI_NOZZLE_MARGIN),
    };
  }
  const rawWidth = Number(processFlat["prime_tower_width"] ?? DEFAULT_PRIME_TOWER_WIDTH);
  const towerW = Number.isFinite(rawWidth) && rawWidth > 0 ? Math.min(Math.max(rawWidth, 25), 65) : DEFAULT_PRIME_TOWER_WIDTH;
  const towerD = Math.min(towerW, 45);
  const rawBrim = Number(processFlat["prime_tower_brim_width"] ?? DEFAULT_PRIME_TOWER_BRIM);
  const brim = Number.isFinite(rawBrim) && rawBrim >= 0 ? Math.min(rawBrim, 15) : DEFAULT_PRIME_TOWER_BRIM;
  const excludes = parseExcludeRects(machineFlat["bed_exclude_area"]);
  return { rawReach, legal, towerW, towerD, brim, excludes };
}

/** Whether a saved prime tower origin (x, y) fits inside this machine's bed, shared nozzle reach, and clears fitted plate models. */
export function isTowerPositionReachable(
  machineFlat: Record<string, unknown>,
  processFlat: Record<string, unknown>,
  x: number,
  y: number,
  footprints: PlateRect[] = [],
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const bounds = towerBoundsForMachine(machineFlat, processFlat);
  if (!bounds) return true;
  const { rawReach, towerW, towerD, brim, excludes } = bounds;
  if (x < rawReach.minX || x + towerW > rawReach.maxX || y < rawReach.minY || y + towerD > rawReach.maxY) {
    return false;
  }
  const rect: PlateRect = { minX: x, maxX: x + towerW, minY: y, maxY: y + towerD };
  if (!excludes.every((ex) => boxSeparation(rect, ex) > 0)) return false;
  if (footprints.length) {
    const withBrim: PlateRect = { minX: x - brim, maxX: x + towerW + brim, minY: y - brim, maxY: y + towerD + brim };
    if (!footprints.every((fp) => boxSeparation(withBrim, fp) > 0)) return false;
  }
  return true;
}

/**
 * When a multi-material plate has no explicit `wipe_tower_x`/`wipe_tower_y` and Bambu Studio's
 * default prime tower position collides with a model or bed exclusion zone, deterministically
 * chooses a collision-free position inside the legal printable area without moving any models.
 * Returns `undefined` when no relocation is needed or when no safe position fits (leaving the
 * slicer to report its own real error).
 */
export function chooseClearPrimeTowerPosition(
  machineFlat: Record<string, unknown>,
  processFlat: Record<string, unknown>,
  footprints: PlateRect[],
  filamentCount: number,
): { x: number; y: number } | undefined {
  if (filamentCount < 2 || !footprints.length) return undefined;
  if (processFlat["wipe_tower_x"] !== undefined || processFlat["wipe_tower_y"] !== undefined) return undefined;
  if (["0", "false"].includes(String(processFlat["enable_prime_tower"]).toLowerCase())) return undefined;

  const bounds = towerBoundsForMachine(machineFlat, processFlat);
  if (!bounds) return undefined;
  const { rawReach, legal, towerW, towerD, brim, excludes } = bounds;

  const minX = Math.ceil(legal.minX + brim);
  const maxX = Math.floor(legal.maxX - towerW - brim);
  const minY = Math.ceil(legal.minY + brim);
  const maxY = Math.floor(legal.maxY - towerD - brim);
  if (maxX < minX || maxY < minY) return undefined;

  const towerRect = (x: number, y: number): PlateRect => ({
    minX: x - brim,
    maxX: x + towerW + brim,
    minY: y - brim,
    maxY: y + towerD + brim,
  });
  const clearOfExcludes = (r: PlateRect) => excludes.every((ex) => boxSeparation(r, ex) > 0);
  const minObjectClearance = (r: PlateRect) => Math.min(...footprints.map((fp) => boxSeparation(r, fp)));

  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const defX = clamp(DEFAULT_WIPE_TOWER_X, minX, maxX);
  const defY = clamp(DEFAULT_WIPE_TOWER_Y, minY, maxY);
  const defaultFitsReach =
    DEFAULT_WIPE_TOWER_X >= rawReach.minX &&
    DEFAULT_WIPE_TOWER_X + towerW <= rawReach.maxX &&
    DEFAULT_WIPE_TOWER_Y >= rawReach.minY &&
    DEFAULT_WIPE_TOWER_Y + towerD <= rawReach.maxY;
  // Only leave Studio's default alone when the un-clamped default itself lies inside the
  // machine's bed & shared nozzle reach and clears exclusion zones and models.
  if (defaultFitsReach) {
    const actualDefaultRect = towerRect(DEFAULT_WIPE_TOWER_X, DEFAULT_WIPE_TOWER_Y);
    if (clearOfExcludes(actualDefaultRect) && minObjectClearance(actualDefaultRect) >= 10) {
      return undefined;
    }
  } else {
    const clampedRect = towerRect(defX, defY);
    if (clearOfExcludes(clampedRect) && minObjectClearance(clampedRect) >= 10) {
      return { x: defX, y: defY };
    }
  }

  for (const requiredClearance of [10, 6]) {
    let best: { x: number; y: number; clearance: number; distToDefault: number } | undefined;
    const xs = new Set<number>([minX, maxX, Math.round((minX + maxX) / 2)]);
    const ys = new Set<number>([minY, maxY, Math.round((minY + maxY) / 2)]);
    for (let x = minX; x <= maxX; x += 5) xs.add(x);
    for (let y = minY; y <= maxY; y += 5) ys.add(y);

    for (const x of [...xs].sort((a, b) => a - b)) {
      for (const y of [...ys].sort((a, b) => a - b)) {
        const rect = towerRect(x, y);
        if (!clearOfExcludes(rect)) continue;
        const clearance = minObjectClearance(rect);
        if (clearance < requiredClearance) continue;
        // Cap clearance reward at 25 mm so once comfortably clear we stay near Studio's rear-left preference.
        const capped = Math.min(clearance, 25);
        const distToDefault = Math.hypot(x - defX, y - defY);
        if (
          !best ||
          capped > Math.min(best.clearance, 25) + 0.5 ||
          (Math.abs(capped - Math.min(best.clearance, 25)) <= 0.5 && distToDefault < best.distToDefault - 0.5)
        ) {
          best = { x, y, clearance, distToDefault };
        }
      }
    }
    if (best) return { x: best.x, y: best.y };
  }
  return undefined;
}
