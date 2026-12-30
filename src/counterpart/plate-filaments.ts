/**
 * The project filaments each plate of a Bambu Studio / OrcaSlicer 3MF prints with, worked out the way Bambu Studio
 * does it (v02.08.02.61), so a client asks the person to choose spools only for the filaments that plate uses.
 *
 * - A sliced plate: Studio's own record, Metadata/plate_N.json `filament_ids` (0-based), written from the slice.
 * - An unsliced plate: PartPlate::get_extruders_under_cli (src/slic3r/GUI/PartPlate.cpp:1298-1420) over the objects
 *   with an instance on the plate (model_settings.config <model_instance>; an instance with printable="0" in the
 *   3dmodel.model build is skipped, PartPlate.cpp:1321):
 *   - each volume's ModelVolume::get_extruders (src/libslic3r/Model.cpp:3357-3412): negative parts, support blockers
 *     and enforcers print nothing; the volume's painted states (mmu_segmentation, `paint_color`); the volume's own
 *     extruder after import (bbs_3mf.cpp:2363-2387 discards a lone volume's extruder), unless paint covers
 *     every facet of a model part or all three features use other filaments;
 *   - the object's layer-range extruders (Metadata/layer_config_ranges.xml, by 1-based model object index);
 *   - the slicer resolves wall, solid and sparse infill individually, even with separate_filaments_for_features off;
 *   - the support and support-interface filaments when the object (or the project) prints support or a raft;
 *   - the plate's tool changes (Metadata/custom_gcode_per_layer.xml, CustomGCode::ToolChange = 2,
 *     PartPlate.cpp:1263-1274).
 * Painting is decoded as FacetsAnnotation::set_triangle_from_string (Model.cpp:4631-4650) and
 * TriangleSelector::deserialize (src/libslic3r/TriangleSelector.cpp:2111-2139) read it; this is a reimplementation
 * from that documented behaviour, not Studio's code.
 *
 * Only bounded metadata and mesh text are read; nothing is extracted or run.
 */
import type JSZip from "jszip";
import type { Safe3mfInspector } from "../safety/archive.js";

export type ArchiveReader = JSZip | Safe3mfInspector;
function isSafeInspector(archive: ArchiveReader): archive is Safe3mfInspector {
  return typeof (archive as Safe3mfInspector).read === "function" && typeof (archive as Safe3mfInspector).sizeOf === "function";
}
async function readArchiveBytes(archive: ArchiveReader, name: string): Promise<Buffer | undefined> {
  if (isSafeInspector(archive)) return archive.read(name);
  return archive.file(name)?.async("nodebuffer");
}
function archiveEntrySize(archive: ArchiveReader, name: string): number | undefined {
  if (isSafeInspector(archive)) return archive.sizeOf(name);
  const file = archive.file(name);
  return (file as unknown as { _data?: { uncompressedSize?: number } } | null)?._data?.uncompressedSize;
}
function hasArchiveEntry(archive: ArchiveReader, name: string): boolean {
  return isSafeInspector(archive) ? archive.has(name) : Boolean(archive.file(name));
}

export interface PlateFilament {
  /** 1-based project filament number: slice_stl's load_filaments/filament_colours position, print_3mf's ams_mapping index + 1. */
  index: number;
  /** As the project declares it (project_settings.config filament_colour), #RRGGBB. */
  colour?: string;
  /** project_settings.config filament_type. */
  material?: string;
  /** project_settings.config filament_ids (Bambu's filament id, e.g. GFA00). */
  filament_id?: string;
  /** The first part (else object) on this plate that prints with it; absent for support, painting or tool changes only. */
  name?: string;
}

/**
 * One part on a plate, as the open 3MF standard places it, so a client draws it in its filament's colour without
 * reading slicer files: the mesh object `object_id`, in the model part `path` when that is not the root
 * 3D/3dmodel.model (production extension p:path, as the file names it), and the 1-based project filament it prints
 * with. `painted` is true when the slicer's painting (paint_color) recolours some of its facets.
 */
export interface PlatePart {
  object_id: number;
  /** The root object (a build item's objectid) this part belongs to: copies of one mesh may print in other filaments. */
  build_object_id: number;
  path?: string;
  name: string;
  filament: number;
  painted?: true;
  /** How many times the object places this mesh as a component, when more than once (a plain 3MF's wheels). */
  components?: number;
}

const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_MESH_BYTES = 128 * 1024 * 1024;
const MAX_MESH_TOTAL = 256 * 1024 * 1024;
const MAX_FILAMENT = 64;

const words = (value: string) => value
  .replace(/&(?:amp|lt|gt|quot|apos);/g, entity => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&apos;": "'" }[entity]!))
  .replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 256);

type Settings = Map<string, string>;
interface Part { id: string; subtype: string; name: string; settings: Settings }
interface ObjectEntry { id: string; name: string; settings: Settings; parts: Part[] }

import { applyXmlSplices, extractXmlElements, parseXmlAttrs, readMetadataMap, readXmlAttr, scanXmlTags } from "../slicer/xml-scan.js";

const metadataOf = (block: string): Settings => readMetadataMap(block);

/** model_settings.config objects with their own settings and parts (parts never nest). */
export function readModelObjects(settings: string): ObjectEntry[] {
  return extractXmlElements(settings, "object").flatMap(obj => {
    const id = readXmlAttr(obj.attrsText, "id");
    if (!id || !/^\d+$/.test(id)) return [];
    const partEls = extractXmlElements(obj.body, "part");
    const parts = partEls.map(part => {
      const own = metadataOf(part.body);
      const attrs = parseXmlAttrs(part.attrsText);
      const pid = attrs.get("id");
      const subtype = attrs.get("subtype");
      return { id: pid && /^\d+$/.test(pid) ? pid : "", subtype: subtype ?? "normal_part", name: words(own.get("name") ?? ""), settings: own };
    });
    // Strip part spans in O(n) before reading object-level metadata so part metadata never leaks to the object.
    const ownXml = applyXmlSplices(obj.body, partEls.map(part => ({ start: part.start, end: part.end, text: "" })));
    const own = metadataOf(ownXml);
    return [{ id, name: words(own.get("name") ?? ""), settings: own, parts }];
  });
}

/** An integer setting (Studio stores "0"/"1"/"3" strings; a project list keeps its first value). */
function intOf(value: unknown): number | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first === "number" && Number.isInteger(first)) return first;
  if (typeof first !== "string" || !/^\s*-?\d+\s*$/.test(first)) return undefined;
  return Number(first);
}
function boolOf(value: unknown): boolean | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first === "boolean") return first;
  if (typeof first !== "string") return undefined;
  if (/^(?:1|true)$/i.test(first.trim())) return true;
  if (/^(?:0|false)$/i.test(first.trim())) return false;
  return undefined;
}

/**
 * The filament states a painted facet string holds (0 is "the volume's own filament"). Studio's string is hex,
 * read last character first, each digit four bits low bit first, so the nibbles are the digits in reverse order.
 * Each node is one nibble: two low bits are the split-side count (children = sides + 1); a leaf's state is the high
 * two bits, or, when both are set, 3 + the next nibble + 15 for every preceding 0b1111 nibble.
 */
export function paintedStates(paint: string): number[] {
  const nibbles: number[] = [];
  for (let i = paint.length - 1; i >= 0; i--) {
    const digit = Number.parseInt(paint[i], 16);
    if (Number.isNaN(digit)) return [];
    nibbles.push(digit);
  }
  const states: number[] = [];
  let at = 0, pending = 1;
  const next = () => (at < nibbles.length ? nibbles[at++] : undefined);
  while (pending > 0) {
    const code = next();
    if (code === undefined) break;
    pending -= 1;
    const sides = code & 0b11;
    if (sides) { pending += sides + 1; continue; }
    if ((code & 0b1100) === 0b1100) {
      let more = 0, value = next();
      while (value === 0b1111) { more += 1; value = next(); }
      if (value === undefined) break;
      states.push(value + 15 * more + 3);
    } else states.push(code >> 2);
  }
  return states;
}

/** What a mesh's painting says: the painted filament states, and whether any facet keeps the volume's own filament. */
interface MeshPaint { states: Set<number>; ownFilament: boolean }

/** How much mesh text is read for painting: one file, and all of them together. */
export interface PaintLimits { meshBytes: number; totalBytes: number }
export const PAINT_LIMITS: PaintLimits = { meshBytes: MAX_MESH_BYTES, totalBytes: MAX_MESH_TOTAL };

/**
 * Per component file and sub-object id, the painting of that mesh. Only files that contain painting are read in full.
 * `unread` names the mesh files past the read limits: their painting is unknown, never taken as unpainted.
 */
async function readPainting(zip: ArchiveReader, paths: Set<string>, limits: PaintLimits): Promise<{ painting: Map<string, MeshPaint>; unread: Set<string> }> {
  const result = new Map<string, MeshPaint>();
  const unread = new Set<string>();
  let total = 0;
  for (const path of paths) {
    if (!hasArchiveEntry(zip, path)) continue;
    // A mesh past the read budget is not read: its painting is unknown, and the listing says so.
    const size = archiveEntrySize(zip, path);
    if (size !== undefined && (size > limits.meshBytes || total + size > limits.totalBytes)) { unread.add(path); continue; }
    const bytes = await readArchiveBytes(zip, path);
    if (!bytes) continue;
    if (bytes.length > limits.meshBytes || (total += bytes.length) > limits.totalBytes) { unread.add(path); continue; }
    if (!bytes.includes("paint_color")) continue;
    const text = bytes.toString("utf8");
    for (const obj of extractXmlElements(text, "object")) {
      const oid = readXmlAttr(obj.attrsText, "id");
      if (!oid || !/^\d+$/.test(oid)) continue;
      const paint: MeshPaint = { states: new Set(), ownFilament: false };
      for (const tag of scanXmlTags(obj.body)) {
        if (tag.kind === "close" || tag.localName !== "triangle") continue;
        const value = tag.attrsText.includes("paint_color") ? readXmlAttr(tag.attrsText, "paint_color") : undefined;
        if (!value || !/^[0-9A-Fa-f]*$/.test(value)) { paint.ownFilament = true; continue; }
        for (const state of paintedStates(value)) {
          if (state === 0) paint.ownFilament = true;
          else paint.states.add(state);
        }
      }
      result.set(`${path}#${oid}`, paint);
    }
  }
  return { painting: result, unread };
}

interface ProjectFilaments { colours: string[]; materials: string[]; ids: string[]; config: Record<string, unknown> }

function projectFilaments(config: Record<string, unknown>): ProjectFilaments {
  const list = (key: string): string[] => Array.isArray(config[key]) ? (config[key] as unknown[]).map(String) : [];
  return { colours: list("filament_colour"), materials: list("filament_type"), ids: list("filament_ids"), config };
}

function describe(index: number, project: ProjectFilaments, name?: string): PlateFilament {
  const colour = /^#?([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(project.colours[index - 1]?.trim() ?? "");
  const material = project.materials[index - 1]?.trim().replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 64);
  const filamentId = project.ids[index - 1]?.trim().replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 64);
  return { index, ...(colour ? { colour: `#${colour[1].toUpperCase()}` } : {}), ...(material ? { material } : {}),
    ...(filamentId ? { filament_id: filamentId } : {}), ...(name ? { name } : {}) };
}

export interface PlateLayout {
  /** 1-based plate number. */
  number: number;
  /** model_settings.config object ids with an instance on this plate, in plate order. */
  objectIds: string[];
  /** Each copy on the plate: its object and that object's instance_id (model_settings.config <model_instance>). */
  instances?: { objectId: string; instanceId: number }[];
  /** Metadata/plate_N.json filament_ids (0-based) when the file holds this plate's slice. */
  slicedFilamentIds?: number[];
  /** The file has no plate metadata: this one plate holds every build item. */
  allItems?: boolean;
}

async function configText(zip: ArchiveReader, name: string) {
  if (!hasArchiveEntry(zip, name)) return "";
  const size = archiveEntrySize(zip, name);
  if (size !== undefined && size > MAX_TEXT_BYTES) throw new Error(`${name} is too large to read.`);
  const bytes = await readArchiveBytes(zip, name);
  if (!bytes) return "";
  if (bytes.length > MAX_TEXT_BYTES) throw new Error(`${name} is too large to read.`);
  return bytes.toString("utf8");
}

export async function studioSettings(zip: ArchiveReader, model: string) {
  let config: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await configText(zip, "Metadata/project_settings.config") || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
  } catch { /* a project without readable settings declares no filaments */ }
  // The Studio loader supplies filament 1 for an unassigned object. A simple project
  // without Studio settings can instead declare only project-wide feature colours.
  const studioProject = Array.isArray(config.filament_settings_id) ||
    scanXmlTags(model.slice(0, 65536)).some(
      tag => tag.kind !== "close" && tag.localName === "metadata" && readXmlAttr(tag.attrsText, "name") === "BambuStudio:3mfVersion",
    );
  return { config, studioProject };
}

/**
 * The filaments each plate prints with, keyed by plate number. `settings` is model_settings.config, `model` the root
 * 3D/3dmodel.model text.
 */
export async function plateFilaments(zip: ArchiveReader, settings: string, model: string, plates: PlateLayout[], limits: PaintLimits = PAINT_LIMITS)
  : Promise<{ plates: Map<number, PlateFilament[]>; incomplete: Set<number>; project: PlateFilament[]; buildItems: Map<number, number[]>; parts: Map<number, PlatePart[]>; partsTruncated: Map<number, number> }> {
  const { config, studioProject } = await studioSettings(zip, model);
  const project = projectFilaments(config);
  const declared = Math.min(MAX_FILAMENT, Math.max(project.colours.length, project.materials.length, project.ids.length));
  const valid = (index: number | undefined): index is number => index !== undefined && Number.isInteger(index) && index >= 1 && index <= MAX_FILAMENT && (!declared || index <= declared);

  const objects = new Map(readModelObjects(settings).map(object => [object.id, object]));
  // Root objects' components: which sub-object mesh in which file each part is (part id = component objectid).
  const components = new Map<string, Map<string, string>>();
  // Root objects that are meshes themselves (a plain 3MF): their own id is the part.
  const rootMeshes = new Set<string>();
  // How often each root object places each component mesh, and the root model's own object names (a plain 3MF's).
  const componentCounts = new Map<string, Map<string, number>>();
  const modelNames = new Map<string, string>();
  // An <object .../> closes itself: its (empty) body never runs on into the next object's.
  for (const obj of extractXmlElements(model, "object")) {
    const objAttrs = parseXmlAttrs(obj.attrsText);
    const objectId = objAttrs.get("id");
    if (!objectId || !/^\d+$/.test(objectId)) continue;
    const named = objAttrs.get("name");
    if (named) modelNames.set(objectId, words(named));
    const parts = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const tag of scanXmlTags(obj.body)) {
      if (tag.kind === "close") continue;
      if (tag.localName === "mesh") rootMeshes.add(objectId);
      else if (tag.localName === "component") {
        const compAttrs = parseXmlAttrs(tag.attrsText, { namespaceFallback: ["path"] });
        const compPath = compAttrs.get("path")?.replace(/^\/+/, "");
        const id = compAttrs.get("objectid");
        // Studio keys a component by (path, objectid); one without p:path names a mesh object in the root model
        // itself, keyed by the root's empty path (bbs_3mf.cpp:4131-4148, 3891).
        if (id && /^\d+$/.test(id)) { parts.set(id, compPath || "3D/3dmodel.model"); counts.set(id, (counts.get(id) ?? 0) + 1); }
      }
    }
    if (parts.size) { components.set(objectId, parts); componentCounts.set(objectId, counts); }
  }
  // Model object order (1-based in layer_config_ranges.xml): the build items' order, as Studio creates the objects.
  const buildEls = extractXmlElements(model, "build");
  const buildBody = buildEls.length ? buildEls[buildEls.length - 1].body : "";
  const buildItems = scanXmlTags(buildBody)
    .filter(tag => tag.kind !== "close" && tag.localName === "item")
    .map(tag => parseXmlAttrs(tag.attrsText));
  const order = [...new Set(buildItems.flatMap(attrs => { const id = attrs.get("objectid"); return id && /^\d+$/.test(id) ? [id] : []; }))];
  // Each build item adds its object's next instance, with its own printable flag (bbs_3mf.cpp:4183-4185, 4375-4380);
  // a plate names its copies by object_id and instance_id (bbs_3mf.cpp:4717-4719), and the CLI skips each copy that
  // isn't printable (PartPlate.cpp:1311-1322).
  const printableItems = new Map<string, boolean[]>();
  for (const item of buildItems) {
    const id = item.get("objectid");
    const printableRaw = item.get("printable")?.toLowerCase();
    if (id && /^\d+$/.test(id)) printableItems.set(id, [...(printableItems.get(id) ?? []), printableRaw !== "0" && printableRaw !== "false"]);
  }
  const printableCopy = (objectId: string, instanceId?: number) => {
    const flags = printableItems.get(objectId);
    if (!flags) return true;
    return instanceId === undefined ? flags.some(Boolean) : flags[instanceId] !== false;
  };

  const rangeExtruders = new Map<string, number[]>();
  const ranges = await configText(zip, "Metadata/layer_config_ranges.xml");
  for (const obj of extractXmlElements(ranges, "object")) {
    const idxRaw = readXmlAttr(obj.attrsText, "id");
    if (!idxRaw || !/^\d+$/.test(idxRaw)) continue;
    const objectId = order[Number(idxRaw) - 1];
    if (!objectId) continue;
    // A range's extruder sets all three feature filaments; a range's own feature filament overrides one
    // (apply_to_print_region_config and resolve_filament_value, PrintObject.cpp:3069-3079, 3134-3137).
    rangeExtruders.set(objectId, extractXmlElements(obj.body, "option").flatMap(opt => {
      const key = readXmlAttr(opt.attrsText, "opt_key");
      if (!key || !["extruder", "wall_filament", "sparse_infill_filament", "solid_infill_filament"].includes(key)) return [];
      const n = Number(opt.body.trim());
      return Number.isInteger(n) && n > 0 ? [n] : [];
    }));
  }
  const toolChanges = new Map<number, number[]>();
  const custom = await configText(zip, "Metadata/custom_gcode_per_layer.xml");
  for (const plateEl of extractXmlElements(custom, "plate")) {
    const plateTags = scanXmlTags(plateEl.body);
    const infoTag = plateTags.find(tag => tag.kind !== "close" && tag.localName === "plate_info");
    const id = Number(infoTag ? readXmlAttr(infoTag.attrsText, "id") : NaN);
    if (!Number.isInteger(id)) continue;
    toolChanges.set(id, plateTags
      .filter(tag => tag.kind !== "close" && tag.localName === "layer" && readXmlAttr(tag.attrsText, "type") === "2")
      .map(tag => Number(readXmlAttr(tag.attrsText, "extruder"))));
  }

  // Painting decides an unsliced plate's filaments, and marks painted parts on every plate. Unsliced plates' meshes
  // come first, so the read budget goes to the filament lists before the painted marks.
  const paintPaths = new Set<string>();
  for (const sliced of [false, true]) for (const plate of plates) if (!!plate.slicedFilamentIds === sliced) for (const objectId of plate.objectIds)
    for (const path of components.get(objectId)?.values() ?? []) paintPaths.add(path);
  // A build item whose object is itself the mesh (a plain 3MF) keeps its painting in the root model.
  const ROOT_MODEL = "3D/3dmodel.model";
  if (buildItems.some(item => rootMeshes.has(item.get("objectid") ?? ""))) paintPaths.add(ROOT_MODEL);
  const { painting, unread } = await readPainting(zip, paintPaths, limits);
  // Plates with a part whose painting couldn't be read: they list every declared filament and say they're incomplete.
  const incomplete = new Set<number>();

  const global = (key: string) => intOf(config[key]) ?? 0;
  const FEATURES = ["wall_filament", "sparse_infill_filament", "solid_infill_filament"] as const;
  const noPart: Part = { id: "", subtype: "normal_part", name: "", settings: new Map() };

  function partFilaments(object: ObjectEntry, part: Part) {
    // bbs_3mf.cpp drops the volume extruder for a single volume. Count actual
    // components, since an assembly can place one mesh more than once.
    // Preserve part assignments in plain files without Studio project metadata.
    const counts = componentCounts.get(object.id);
    const single = counts ? counts.size === 1 && counts.get(part.id) === 1 : rootMeshes.has(object.id);
    const volume = studioProject && single ? undefined : intOf(part.settings.get("extruder"));
    const assigned = volume || intOf(object.settings.get("extruder")) || (studioProject ? 1 : 0);
    const base = valid(assigned) ? assigned : 0;
    // PrintObject::region_config_from_model_volume resolves each feature
    // separately. An explicit zero at part level cancels an object override.
    const overrides = FEATURES.map(key => intOf(part.settings.get(key)) ?? intOf(object.settings.get(key)));
    const effective = FEATURES.map((key, i) => {
      const choice = overrides[i];
      return valid(choice) ? choice : base || (valid(global(key)) ? global(key) : 1);
    });
    // A single swatch cannot describe multiple features. Preserve the assigned
    // colour if it prints, otherwise show the wall instead of an unused spool.
    return { effective, overrides, swatch: effective.includes(base) ? base : effective[0] };
  }

  const result = new Map<number, PlateFilament[]>();
  const plateItems = new Map<number, number[]>();
  const plateParts = new Map<number, PlatePart[]>();
  const partsTruncated = new Map<number, number>();
  const itemObject = buildItems.map(item => { const id = item.get("objectid"); return id && /^\d+$/.test(id) ? id : undefined; });
  // The plate's copies as root build items (0-based, in build order): a copy is its object's instance_id-th item.
  const plateItemsOf = (plate: PlateLayout) => {
    const items = new Set<number>();
    if (plate.instances?.length) for (const copy of plate.instances) {
      let seen = -1;
      const index = itemObject.findIndex(objectId => objectId === copy.objectId && ++seen === copy.instanceId);
      if (index >= 0) items.add(index);
    }
    else itemObject.forEach((objectId, index) => { if (objectId && (plate.allItems || plate.objectIds.includes(objectId))) items.add(index); });
    return items;
  };
  for (const plate of plates) {
    const items = plateItemsOf(plate);
    plateItems.set(plate.number, [...items].sort((a, b) => a - b));
    // Each model part of the plate's objects once, in its own filament: what a client colours when it draws the plate.
    const drawn: PlatePart[] = [];
    for (const objectId of [...new Set([...items].map(index => itemObject[index]!))]) {
      const object = objects.get(objectId);
      const meshes = components.get(objectId);
      const entry = (id: string, name: string, filament: number) => {
        const path = meshes?.get(id) ?? (id === objectId && rootMeshes.has(objectId) ? ROOT_MODEL : undefined);
        const paint = path ? painting.get(`${path}#${id}`) : undefined;
        const placed = componentCounts.get(objectId)?.get(id) ?? 1;
        drawn.push({ object_id: Number(id), build_object_id: Number(objectId), ...(path && path !== "3D/3dmodel.model" ? { path: `/${path}` } : {}),
          name: name || modelNames.get(id) || modelNames.get(objectId) || "",
          filament: valid(filament) ? filament : 1, ...(paint?.states.size ? { painted: true as const } : {}), ...(placed > 1 ? { components: placed } : {}) });
      };
      if (object?.parts.length) {
        for (const part of object.parts) if (part.subtype === "normal_part" && /^\d+$/.test(part.id))
          entry(part.id, part.name || object.name, partFilaments(object, part).swatch);
      } else {
        const swatch = object ? partFilaments(object, noPart).swatch : global("wall_filament") || 1;
        if (meshes) for (const id of meshes.keys()) entry(id, object?.name ?? "", swatch);
        else if (rootMeshes.has(objectId)) entry(objectId, object?.name ?? "", swatch);
      }
    }
    plateParts.set(plate.number, drawn.slice(0, 1000));
    if (drawn.length > 1000) partsTruncated.set(plate.number, drawn.length - 1000);

    const used = new Map<number, string | undefined>();
    const add = (index: number | undefined, name?: string) => {
      if (!valid(index)) return;
      if (!used.has(index) || (!used.get(index) && name)) used.set(index, name || undefined);
    };
    // An object counts once on a plate when any of its copies there prints.
    const printing = plate.instances?.length
      ? [...new Set(plate.instances.filter(copy => printableCopy(copy.objectId, copy.instanceId)).map(copy => copy.objectId))]
      : plate.objectIds.filter(objectId => printableCopy(objectId));
    for (const objectId of printing) {
      const object = objects.get(objectId);
      if (!object) continue;
      const parts = object.parts.length ? object.parts : [noPart];
      for (const part of parts) {
        if (["negative_part", "support_blocker", "support_enforcer"].includes(part.subtype)) continue;
        const { effective, overrides } = partFilaments(object, part);
        const label = part.name || object.name;
        const path = components.get(objectId)?.get(part.id);
        const paint = path ? painting.get(`${path}#${part.id}`) : undefined;
        // Its mesh is past the read limits: any declared filament may be painted on, so all of them are offered
        // (a spare row, never a missing one), and the plate is marked incomplete.
        // A sliced plate needs no painting: Studio's plate_N.json names its filaments, whatever another plate shares.
        if (path && unread.has(path) && part.subtype === "normal_part" && !plate.slicedFilamentIds) {
          incomplete.add(plate.number);
          for (let index = 1; index <= declared; index++) add(index);
        }
        for (const state of paint?.states ?? []) if (part.subtype === "normal_part") add(state, label);
        // Paint applies to model parts only. A completely painted part no
        // longer needs its underlying colour, but explicit features still count.
        const covered = part.subtype === "normal_part" && paint && !paint.ownFilament;
        for (const index of covered ? overrides : effective) add(index, label);
      }
      for (const extruder of rangeExtruders.get(objectId) ?? []) add(extruder, object.name);
      // Support and raft as the slice resolves them: each setting the object's own, else the project's, one key at a
      // time (PrintObject::object_config_from_model_object, PrintObject.cpp:3052-3063). Studio's plate list resolves
      // the pair together (PartPlate.cpp:1383-1393), which drops support an object with only a raft override prints.
      const setting = (key: string) => object.settings.has(key) ? object.settings.get(key) : config[key];
      const support = (boolOf(setting("enable_support")) ?? false) || (intOf(setting("raft_layers")) ?? 0) > 0;
      if (support) {
        // 0 is "default": the support prints with the object's own filament (Print.cpp:490-501).
        add(intOf(setting("support_interface_filament")) || undefined);
        add(intOf(setting("support_filament")) || undefined);
      }
    }
    for (const extruder of toolChanges.get(plate.number) ?? []) add(extruder);
    // Objects the settings don't describe (a plain 3MF) name no extruder: the project's feature filaments print them,
    // else filament 1 (ModelVolume::extruder_id's default).
    if (!used.size && (plate.objectIds.some(id => !objects.has(id)) || (!objects.size && buildItems.length)))
      for (const key of FEATURES) add(global(key) > 0 ? global(key) : 1);
    // Painting on such an object's own mesh prints its painted filaments.
    for (const index of items) {
      const objectId = itemObject[index];
      if (objectId && !objects.get(objectId)?.parts.length && rootMeshes.has(objectId))
        for (const state of painting.get(`${ROOT_MODEL}#${objectId}`)?.states ?? []) add(state, objects.get(objectId)?.name || undefined);
    }
    // A mixed filament slot prints as its component filaments (PartPlate.cpp:1437-1449, expand_mixed_filaments in
    // FilamentMixer.cpp:460-478; components are 1-based, comma-separated, FilamentMixer.cpp:165-180).
    const mixed = Array.isArray(config.filament_is_mixed) ? (config.filament_is_mixed as unknown[]).map(value => boolOf(value) === true) : [];
    const mixedComponents = Array.isArray(config.filament_mixed_components) ? (config.filament_mixed_components as unknown[]).map(String) : [];
    if (mixed.some(Boolean)) for (const [index, name] of [...used]) {
      if (!mixed[index - 1] || index - 1 >= mixedComponents.length) continue;
      used.delete(index);
      for (const part of mixedComponents[index - 1].split(",")) {
        const component = /^\s*\d+\s*$/.test(part) ? Number(part) : 0;
        if (component >= 1) add(component, name);
      }
    }
    if (plate.slicedFilamentIds) {
      // The slice is Studio's own answer: it replaces the derivation, keeping names the derivation found.
      const names = new Map(used);
      used.clear();
      for (const id of plate.slicedFilamentIds) add(id + 1, names.get(id + 1));
    }
    result.set(plate.number, [...used.entries()].sort((a, b) => a[0] - b[0]).map(([index, name]) => describe(index, project, name)));
  }
  // Every filament the project declares, used on a plate or not: slice_stl takes one profile per declared filament.
  return { plates: result, incomplete, project: Array.from({ length: declared }, (_, i) => describe(i + 1, project)), buildItems: plateItems, parts: plateParts, partsTruncated };
}
