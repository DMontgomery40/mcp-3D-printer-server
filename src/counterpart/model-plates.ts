/**
 * list_3mf_plates: a Bambu Studio / OrcaSlicer project's plates as its designer laid them out, before slicing
 * (Counterpart PRD §5.5 "Plates of an imported 3MF", §8.0 item 9). Bambu Studio shows a downloaded kit as its
 * plates straight away; clients show the same from here instead of parsing the project files themselves.
 *
 * Plates come from Metadata/model_settings.config (`<plate>` with `plater_id`, `plater_name` and the objects it
 * holds) and, for a sliced file, from Metadata/plate_N.json and plate_N.gcode. A plain 3MF with no plate metadata
 * is one plate. Only bounded metadata is read; nothing is extracted or run.
 */
import { inspectSafe3mfFile, type Safe3mfInspector } from "../safety/archive.js";
import { PAINT_LIMITS, plateFilaments, type PaintLimits, type PlateFilament, type PlateLayout, type PlatePart } from "./plate-filaments.js";

export interface ModelPlate {
  /** Zero-based, as inspect_print_file's plate_index; slice_stl's slice_plate is index + 1. */
  index: number;
  name: string;
  objects: string[];
  /**
   * Each object copy on the plate with its identify_id, from model_settings.config's <model_instance> entries
   * (Bambu Studio 02.08.02.61 bbs_3mf.cpp:8448-8482). These are the ids slice_stl's skip_objects takes: the
   * CLI matches them against each instance's loaded id (BambuStudio.cpp:1785-1789, 6530-6545).
   */
  instances: { identify_id: number; name: string }[];
  /** The file already holds this plate's G-code. */
  sliced: boolean;
  /**
   * The project filaments this plate prints with, and only those (counterpart/1): what a client asks the person to
   * choose spools for. From the slice when the file holds one (plate_N.json filament_ids), otherwise worked out as
   * Bambu Studio does for the objects on this plate (see plate-filaments.ts). Filaments of other plates never appear.
   */
  filaments: PlateFilament[];
  /**
   * false when the plate's list may hold filaments it doesn't print: a part's mesh was too large to read its painting,
   * so every declared filament is listed rather than risk leaving out one that prints. A client offers them all.
   */
  filaments_complete: boolean;
  /**
   * The root 3D/3dmodel.model build items on this plate, 0-based in build order (counterpart/1): the copies a client
   * places to draw this plate from the open 3MF standard alone. Empty for a sliced-only file without a model.
   */
  build_items: number[];
  /** Each model part of this plate's objects once, with the filament it prints in (counterpart/1; see PlatePart). */
  parts: PlatePart[];
  /** How many more parts the plate has beyond the 1000 listed, when it has more. */
  parts_truncated?: number;
  /** The plate's own preview from the file (Metadata/plate_N.png), when asked for and present. */
  thumbnail_png_base64?: string;
}
export interface ModelPlates {
  plate_count: number;
  plates: ModelPlate[];
  title?: string;
  designer?: string;
  licence?: string;
  /**
   * Every filament the project declares (project_settings.config), used on a plate or not, from 1: slice_stl takes one
   * load_filaments profile per declared filament. Empty for a 3MF that declares none.
   */
  project_filaments: PlateFilament[];
}

/** For the settings and plate files; the model file can be large and is only scanned. */
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const MAX_PLATES = 1000;
const MAX_INSTANCES_PER_PLATE = 1000;

const words = (value: string) => value
  .replace(/&(?:amp|lt|gt|quot|apos);/g, entity => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&apos;": "'" }[entity]!))
  .replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 256);

export async function listModelPlates(filePath: string, options: { thumbnails?: boolean; paintLimits?: PaintLimits; archive?: Safe3mfInspector } = {}): Promise<ModelPlates> {
  const archive = options.archive ?? (await inspectSafe3mfFile(filePath)).archive;
  const text = async (name: string) => {
    if (!archive.has(name)) return "";
    const declared = archive.sizeOf(name);
    if (declared !== undefined && declared > MAX_METADATA_BYTES) throw new Error(`${name} is too large to read.`);
    const bytes = await archive.read(name);
    if (!bytes) return "";
    if (bytes.length > MAX_METADATA_BYTES) throw new Error(`${name} is too large to read.`);
    return bytes.toString("utf8");
  };
  // The model file can hold the whole mesh (a plain 3MF): scanned as bytes, never made one string.
  const modelBytes = await archive.read("3D/3dmodel.model");
  const head = modelBytes?.subarray(0, 1024 * 1024).toString("utf8") ?? "";
  if (!/<(?:\w+:)?model\b/.test(head)) throw new Error("That file is not a 3MF model.");
  // An element named `tag`, plain or with a namespace prefix (<item …>, <p:item …>).
  const has = (tag: string) => !!modelBytes && [" ", ">", "/", "\n", "\r", "\t"].some(end => modelBytes.includes(`<${tag}${end}`) || modelBytes.includes(`:${tag}${end}`));
  const result: ModelPlates = { plate_count: 0, plates: [], project_filaments: [] };
  const metadata = new Map([...head.matchAll(/<metadata\s+name="([^"]+)"[^>]*>([^<]*)<\/metadata>/g)].map(match => [match[1], words(match[2])]));
  if (metadata.get("Title")) result.title = metadata.get("Title");
  if (metadata.get("Designer")) result.designer = metadata.get("Designer");
  if (metadata.get("License")) result.licence = metadata.get("License");

const XML_ATTRS = /(?:"[^"]*"|'[^']*'|[^>"'])*/;
const XML_METADATA_RE = /<metadata\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/g;
const stripXmlComments = (xml: string): string => xml.replace(/<!--[\s\S]*?-->/g, "");
const readXmlAttr = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m?.[1] ?? m?.[2];
};
const metadataValue = (block: string, keyName: string): string | undefined => {
  for (const m of block.matchAll(XML_METADATA_RE)) {
    if (readXmlAttr(m[1], "key") === keyName) return readXmlAttr(m[1], "value");
  }
  return undefined;
};
const metadataValues = (block: string, keyName: string): string[] => {
  const out: string[] = [];
  for (const m of block.matchAll(XML_METADATA_RE)) {
    if (readXmlAttr(m[1], "key") === keyName) {
      const val = readXmlAttr(m[1], "value");
      if (val !== undefined) out.push(val);
    }
  }
  return out;
};
void XML_ATTRS;

  const settings = stripXmlComments(await text("Metadata/model_settings.config"));
  const objects = new Map([...settings.matchAll(/<object\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/object>/g)].flatMap(match => {
    const id = readXmlAttr(match[1], "id");
    if (!id || !/^\d+$/.test(id)) return [];
    const name = metadataValue(match[2], "name");
    return [[id, words(name ?? "")] as const];
  }));
  const plates = new Map<number, ModelPlate>();
  const layouts = new Map<number, PlateLayout>();
  // A plate number out of range is skipped, as a slicer would not show it.
  const valid = (number: number) => Number.isSafeInteger(number) && number >= 1 && number <= MAX_PLATES;
  for (const match of settings.matchAll(/<plate\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/plate>/g)) {
    const idRaw = metadataValue(match[1], "plater_id");
    if (!idRaw || !/^\d+$/.test(idRaw)) continue;
    const number = Number(idRaw);
    if (!valid(number)) continue;
    const name = metadataValue(match[1], "plater_name");
    const instanceBlocks = [...match[1].matchAll(/<model_instance\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/model_instance>/g)];
    const instances = instanceBlocks.flatMap(instance => {
      const object = metadataValue(instance[1], "object_id");
      const identifyRaw = metadataValue(instance[1], "identify_id");
      const identify = identifyRaw && /^\d+$/.test(identifyRaw) ? Number(identifyRaw) : NaN;
      return object !== undefined && /^\d+$/.test(object) && Number.isSafeInteger(identify) && identify > 0
        ? [{ identify_id: identify, name: objects.get(object) ?? "" }] : [];
    }).slice(0, MAX_INSTANCES_PER_PLATE);
    const objectIds = metadataValues(match[1], "object_id").filter(v => /^\d+$/.test(v));
    layouts.set(number, { number, objectIds,
      instances: instanceBlocks.flatMap(instance => {
        const objectId = metadataValue(instance[1], "object_id");
        const instanceRaw = metadataValue(instance[1], "instance_id");
        const instanceId = instanceRaw && /^\d+$/.test(instanceRaw) ? Number(instanceRaw) : 0;
        return objectId && /^\d+$/.test(objectId) ? [{ objectId, instanceId }] : [];
      }) });
    plates.set(number, { index: number - 1, name: words(name ?? "") || `Plate ${number}`, sliced: false, instances, filaments: [], filaments_complete: true, build_items: [], parts: [],
      objects: objectIds.flatMap(item => objects.get(item) ? [objects.get(item)!] : []) });
  }
  for (const name of archive.names()) {
    const match = /^Metadata\/plate_([1-9]\d*)\.(json|gcode)$/.exec(name);
    if (!match) continue;
    const number = Number(match[1]);
    if (!valid(number)) continue;
    const plate = plates.get(number) ?? { index: number - 1, name: `Plate ${number}`, objects: [], instances: [], sliced: false, filaments: [], filaments_complete: true, build_items: [], parts: [] };
    const layout = layouts.get(number) ?? { number, objectIds: [] };
    layouts.set(number, layout);
    if (match[2] === "gcode") plate.sliced = true;
    else {
      try {
        const value = JSON.parse(await text(name)) as { bbox_objects?: { name?: unknown }[]; filament_ids?: unknown };
        // Studio's record of the filaments this plate's slice uses (0-based project positions).
        // Studio 2.9 also writes plate_N.json on unsliced plates with filament_ids: []; only a sliced plate replaces derivation.
        if (archive.has(`Metadata/plate_${number}.gcode`) && Array.isArray(value.filament_ids)) {
          layout.slicedFilamentIds = value.filament_ids.filter((id): id is number => Number.isInteger(id) && id >= 0 && id < 64);
        }
        if (Array.isArray(value.bbox_objects)) plate.objects = value.bbox_objects
          .flatMap(object => typeof object.name === "string" && object.name !== "wipe_tower" ? [words(object.name)] : []).slice(0, 200);
      } catch { /* the plate keeps the objects model_settings lists */ }
    }
    plates.set(number, plate);
  }
  result.plates = [...plates.values()].sort((a, b) => a.index - b.index);
  // A standard single-build 3MF has no Bambu plate metadata: it is one plate.
  if (!result.plates.length) {
    result.plates.push({ index: 0, name: "Plate 1", objects: [], instances: [], sliced: false, filaments: [], filaments_complete: true, build_items: [], parts: [] });
    // Without plates every object is on the one plate.
    layouts.set(1, { number: 1, allItems: true, objectIds: [...settings.matchAll(/<object\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)].flatMap(match => { const id = readXmlAttr(match[1], "id"); return id && /^\d+$/.test(id) ? [id] : []; }) });
  }
  const geometry = has("item") && (has("mesh") || has("component"));
  if (!geometry) {
    // A sliced-only file (previews and G-code, no model): only its sliced plates can print.
    result.plates = result.plates.filter(plate => plate.sliced);
    if (!result.plates.length) throw new Error("This 3MF has previews and settings but no model or printable plate.");
  }
  // A slice's G-code without its plate_N.json gives no filament list: the derivation stands.
  // A model file too large to read whole: its resources come first and its build items last (a plain 3MF).
  const modelText = !modelBytes ? "" : modelBytes.length <= 128 * 1024 * 1024 ? modelBytes.toString("utf8")
    : `${head}${modelBytes.subarray(-1024 * 1024).toString("utf8")}`;
  const filaments = await plateFilaments(archive, settings, modelText,
    result.plates.map(plate => layouts.get(plate.index + 1) ?? { number: plate.index + 1, objectIds: [] }), options.paintLimits ?? PAINT_LIMITS);
  for (const plate of result.plates) {
    plate.filaments = filaments.plates.get(plate.index + 1) ?? [];
    plate.filaments_complete = !filaments.incomplete.has(plate.index + 1);
    // A sliced-only file has no model to draw from.
    if (geometry) {
      plate.build_items = filaments.buildItems.get(plate.index + 1) ?? [];
      plate.parts = filaments.parts.get(plate.index + 1) ?? [];
      const truncated = filaments.partsTruncated.get(plate.index + 1);
      if (truncated) plate.parts_truncated = truncated;
    }
  }
  result.project_filaments = filaments.project;
  if (options.thumbnails) for (const plate of result.plates) {
    const thumbName = `Metadata/plate_${plate.index + 1}.png`;
    if (!archive.has(thumbName)) continue;
    const declared = archive.sizeOf(thumbName);
    if (declared !== undefined && declared > MAX_THUMBNAIL_BYTES) continue;
    const bytes = await archive.read(thumbName);
    if (bytes && bytes.length <= MAX_THUMBNAIL_BYTES && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
      plate.thumbnail_png_base64 = bytes.toString("base64");
  }
  result.plate_count = result.plates.length;
  return result;
}
