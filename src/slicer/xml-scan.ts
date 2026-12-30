/**
 * Spec-compliant, namespace-aware, depth-bounded, streaming XML helpers for 3MF models and
 * Bambu Studio / OrcaSlicer metadata files, backed by `saxes` (W3C XML 1.0 + Namespaces in XML 1.0).
 *
 * Enforces root-namespace consistency (preventing `<build xmlns="">` resets inside namespaced 3MFs),
 * distinguishes declared `xmlns:p` bindings from undeclared legacy `p:path` prefixes, handles full
 * Unicode XML names, comments, CDATA, DTD internal subsets, >128 MiB streaming without truncation,
 * O(n) single-pass parsing with bounded nesting depth, and O(n) position-accurate ordered splicing.
 */
import { StringDecoder } from "node:string_decoder";
import { SaxesParser, type SaxesAttributeNS, type SaxesOptions, type SaxesTagNS } from "saxes";

export const CORE_3MF_NS = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
export const PRODUCTION_3MF_NS = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";

const STREAM_CHUNK_BYTES = 1024 * 1024;
const MAX_MODEL_META_CHARS = 4096;
/** Deepest valid 3MF / slicer metadata XML is <= 8 levels; bounding depth guarantees O(n) saxes namespace lookup. */
export const MAX_XML_DEPTH = 64;

export interface XmlSplice {
  start: number;
  end: number;
  text: string;
}

export interface Parsed3mfBuildItem {
  objectId: string;
  printable: boolean;
  transform?: string;
}

export interface Parsed3mfComponentRef {
  objectId: string;
  path: string;
  count: number;
}

export interface Parsed3mfModel {
  hasModel: boolean;
  hasMesh: boolean;
  hasComponent: boolean;
  hasBuildItem: boolean;
  /** First direct-child `<metadata name="...">text</metadata>` values under root `<model>`. */
  metadata: Map<string, string>;
  /** Root `<object>` `name` attributes under `<model>/<resources>`. */
  objectNames: Map<string, string>;
  /** Root `<object>` IDs containing a direct `<mesh>` under `<model>/<resources>`. */
  rootMeshes: Set<string>;
  /** `<object>` IDs whose direct `<mesh>` contains at least one core `<triangle>`. */
  nonEmptyMeshes: Set<string>;
  /** Per root `<object>` ID: component `objectid` -> normalized model path. */
  components: Map<string, Map<string, string>>;
  /** Per root `<object>` ID: distinct `(path, objectid)` component references with placement counts, preserving cross-file ID collisions. */
  componentRefs: Map<string, Parsed3mfComponentRef[]>;
  /** Per root `<object>` ID: component `objectid` -> occurrence count. */
  componentCounts: Map<string, Map<string, number>>;
  /** Direct `<item>` children from the last real direct-child core-3MF `<build>` under root `<model>`. */
  buildItems: Parsed3mfBuildItem[];
}

export interface Parsed3mfGeometry {
  /** Scale factor from the document's declared 3MF `unit` attribute to millimetres (`NaN` if unsupported). */
  unitScale: number;
  meshes: Map<string, number[]>;
  components: Map<string, Array<{ objectId: string; path?: string; transform?: string }>>;
  buildItems: Array<{ objectId: string; transform?: string }>;
}

export interface ParsedModelSettingsPart {
  id: string;
  subtype: string;
  settings: Map<string, string>;
}

export interface ParsedModelSettingsObject {
  id: string;
  settings: Map<string, string>;
  parts: ParsedModelSettingsPart[];
}

export interface ParsedModelSettingsPlate {
  metadata: Map<string, string>;
  instances: Map<string, string>[];
}

export interface ParsedModelSettings {
  objects: ParsedModelSettingsObject[];
  plates: ParsedModelSettingsPlate[];
}

export interface ParsedSliceInfoPlate {
  metadata: Map<string, string>;
  activeObjectCount: number;
}

export interface LocatedBuildItem {
  start: number;
  end: number;
  objectId?: string;
  transform?: string;
  hasTransform: boolean;
}

export interface LocatedPlateOrigin {
  platerId: number;
  key: "plate_origin_x" | "plate_origin_y";
  start: number;
  end: number;
}

function is3mfCoreNs(uri: string): boolean {
  return uri === "" || uri === CORE_3MF_NS;
}

function isWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function hasOwnNs(ns: Record<string, string> | undefined, prefix: string): boolean {
  return Boolean(ns && Object.prototype.hasOwnProperty.call(ns, prefix));
}

function assertXmlDepth(depth: number): void {
  if (depth >= MAX_XML_DEPTH) {
    throw new Error(`XML nesting exceeds the maximum supported depth (${MAX_XML_DEPTH}).`);
  }
}

/** Reads ONLY an exact unprefixed XML attribute (never shadowed by `ns:*` or Unicode-prefixed names). */
export function exactAttr(
  attrs: Record<string, SaxesAttributeNS>,
  name: string,
  caseInsensitive = false,
): string | undefined {
  if (!caseInsensitive) {
    const a = attrs[name];
    return a && a.prefix === "" && a.uri === "" ? a.value : undefined;
  }
  const target = name.toLowerCase();
  for (const a of Object.values(attrs)) {
    if (a.prefix === "" && a.uri === "" && a.local.toLowerCase() === target) {
      return a.value;
    }
  }
  return undefined;
}

/**
 * Resolves a 3MF Production extension `<component>` `path` attribute strictly:
 * 1. Any attribute bound to the 3MF Production namespace (`http://schemas.microsoft.com/3dmanufacturing/production/2015/06`) with local name `path`.
 * 2. An exact unprefixed `path` attribute.
 * 3. Legacy unbound `p:path` ONLY when prefix `p` is genuinely undeclared in scope (`!pIsDeclared`),
 *    never `xmlns:path`, and never a declared foreign binding such as `xmlns:p="p"`.
 */
export function productionPathAttr(attrs: Record<string, SaxesAttributeNS>, pIsDeclared: boolean): string | undefined {
  let unprefixed: string | undefined;
  let unboundP: string | undefined;
  for (const a of Object.values(attrs)) {
    if (a.local !== "path") continue;
    if (a.uri === PRODUCTION_3MF_NS) return a.value;
    if (a.prefix === "" && a.uri === "") {
      unprefixed ??= a.value;
    } else if (!pIsDeclared && a.prefix === "p" && a.uri === "p") {
      unboundP ??= a.value;
    }
  }
  return unprefixed ?? unboundP;
}

function feedXml(parser: SaxesParser<SaxesOptions>, input: string | Buffer): void {
  if (typeof input === "string") {
    if (input.length) parser.write(input);
    parser.close();
    return;
  }
  if (!input.length) {
    parser.close();
    return;
  }
  const decoder = new StringDecoder("utf8");
  for (let offset = 0; offset < input.length; offset += STREAM_CHUNK_BYTES) {
    const chunk = decoder.write(input.subarray(offset, Math.min(offset + STREAM_CHUNK_BYTES, input.length)));
    if (chunk) parser.write(chunk);
  }
  const tail = decoder.end();
  if (tail) parser.write(tail);
  parser.close();
}

/** Applies non-overlapping string splices in O(n) time when already ordered, collecting retained spans and joining once. */
export function applyXmlSplices(xml: string, splices: readonly XmlSplice[]): string {
  if (!splices.length) return xml;
  let isSorted = true;
  for (let i = 1; i < splices.length; i++) {
    if (splices[i]!.start < splices[i - 1]!.start) {
      isSorted = false;
      break;
    }
  }
  const ordered = isSorted ? splices : [...splices].sort((a, b) => a.start - b.start);
  const chunks: string[] = [];
  let cursor = 0;
  for (const s of ordered) {
    if (s.start < cursor) continue;
    if (s.start > cursor) chunks.push(xml.slice(cursor, s.start));
    if (s.text) chunks.push(s.text);
    cursor = s.end;
  }
  if (cursor < xml.length) chunks.push(xml.slice(cursor));
  return chunks.join("");
}

/**
 * Replaces the quoted value of an exact unprefixed attribute inside an opening or self-closing XML tag,
 * preserving full Unicode attribute names, quote style, and tag structure (paired or self-closing).
 */
export function replaceXmlAttrValue(tagText: string, attrName: string, newValue: string): string {
  const n = tagText.length;
  let i = 1;
  while (i < n && !isWs(tagText.charCodeAt(i)) && tagText.charCodeAt(i) !== 62 && tagText.charCodeAt(i) !== 47) {
    i++;
  }
  while (i < n) {
    while (i < n && isWs(tagText.charCodeAt(i))) i++;
    if (i >= n || tagText.charCodeAt(i) === 62 || tagText.charCodeAt(i) === 47) break;
    const nameStart = i;
    while (
      i < n &&
      !isWs(tagText.charCodeAt(i)) &&
      tagText.charCodeAt(i) !== 61 &&
      tagText.charCodeAt(i) !== 62 &&
      tagText.charCodeAt(i) !== 47
    ) {
      i++;
    }
    if (i === nameStart) {
      i++;
      continue;
    }
    const rawName = tagText.slice(nameStart, i);
    while (i < n && isWs(tagText.charCodeAt(i))) i++;
    if (i >= n || tagText.charCodeAt(i) !== 61) continue; // '='
    i++;
    while (i < n && isWs(tagText.charCodeAt(i))) i++;
    if (i >= n) break;
    const q = tagText.charCodeAt(i);
    if (q !== 34 && q !== 39) continue;
    const valStart = i + 1;
    const valEnd = tagText.indexOf(String.fromCharCode(q), valStart);
    if (valEnd === -1) break;
    if (rawName === attrName) {
      return tagText.slice(0, valStart) + newValue + tagText.slice(valEnd);
    }
    i = valEnd + 1;
  }
  return tagText;
}

/**
 * Streams a 3MF `3D/3dmodel.model` (Buffer of any size or string) through `SaxesParser({ xmlns: true })`
 * without truncation, extracting model metadata, resource objects/components, and direct-child core `<build>` items.
 * Descendants MUST match the root `<model>`'s namespace (rejecting `<build xmlns="">` resets inside namespaced 3MFs).
 */
export function parse3mfModel(input: Buffer | string | undefined, defaultPath = "3D/3dmodel.model"): Parsed3mfModel {
  const metadata = new Map<string, string>();
  const objectNames = new Map<string, string>();
  const rootMeshes = new Set<string>();
  const nonEmptyMeshes = new Set<string>();
  const components = new Map<string, Map<string, string>>();
  const componentRefs = new Map<string, Parsed3mfComponentRef[]>();
  const componentRefIndex = new Map<string, Map<string, Parsed3mfComponentRef>>();
  const componentCounts = new Map<string, Map<string, number>>();
  let hasModel = false;
  let hasMesh = false;
  let hasComponent = false;
  let hasBuildItem = false;
  let buildItems: Parsed3mfBuildItem[] = [];

  if (!input || (typeof input === "string" ? !input.length : !input.length)) {
    return { hasModel, hasMesh, hasComponent, hasBuildItem, metadata, objectNames, rootMeshes, nonEmptyMeshes, components, componentRefs, componentCounts, buildItems };
  }

  const stack: Array<{ local: string; core: boolean; declaresP: boolean }> = [];
  let rootNs: string | undefined;
  let pBoundCount = 0;
  let activeMetaName: string | undefined;
  let activeMetaText = "";
  let currentObjectId: string | undefined;
  let inRealBuild = false;

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on("error", () => {});
  parser.on("opentag", (tag: SaxesTagNS) => {
    const depth = stack.length;
    assertXmlDepth(depth);
    const declaresP = hasOwnNs(tag.ns, "p");
    if (declaresP) pBoundCount++;

    let core = false;
    if (depth === 0) {
      if (is3mfCoreNs(tag.uri) && tag.local === "model") {
        hasModel = true;
        rootNs = tag.uri;
        core = true;
      }
    } else {
      core = rootNs !== undefined && tag.uri === rootNs;
    }

    const rootIsModel = depth > 0 && stack[0]!.core && stack[0]!.local === "model";
    const parent = depth > 0 ? stack[depth - 1]! : undefined;

    if (depth === 1 && rootIsModel && core) {
      if (tag.local === "metadata") {
        const name = exactAttr(tag.attributes, "name");
        if (name !== undefined && !metadata.has(name)) {
          activeMetaName = name;
          activeMetaText = "";
        }
      } else if (tag.local === "build") {
        inRealBuild = true;
        hasBuildItem = false;
        buildItems = [];
      }
    } else if (depth === 2 && rootIsModel && core && parent?.core) {
      if (parent.local === "resources" && tag.local === "object") {
        const id = exactAttr(tag.attributes, "id");
        currentObjectId = id && /^\d+$/.test(id) ? id : undefined;
        if (currentObjectId) {
          const nm = exactAttr(tag.attributes, "name");
          if (nm) objectNames.set(currentObjectId, nm);
        }
      } else if (inRealBuild && parent.local === "build" && tag.local === "item") {
        hasBuildItem = true;
        const oid = exactAttr(tag.attributes, "objectid");
        if (oid) {
          const rawPrintable = exactAttr(tag.attributes, "printable")?.toLowerCase();
          const printable = rawPrintable !== "0" && rawPrintable !== "false";
          const transform = exactAttr(tag.attributes, "transform");
          buildItems.push({ objectId: oid, printable, ...(transform !== undefined ? { transform } : {}) });
        }
      }
    } else if (depth === 3 && currentObjectId && core && parent?.core && parent.local === "object") {
      if (tag.local === "mesh") {
        hasMesh = true;
        rootMeshes.add(currentObjectId);
      }
    } else if (
      depth === 4 &&
      currentObjectId &&
      core &&
      parent?.core &&
      parent.local === "components" &&
      stack[2]!.core &&
      stack[2]!.local === "object" &&
      tag.local === "component"
    ) {
      hasComponent = true;
      const cid = exactAttr(tag.attributes, "objectid");
      if (cid && /^\d+$/.test(cid)) {
        const cpath = productionPathAttr(tag.attributes, pBoundCount > 0)?.replace(/^\/+/, "") || defaultPath;
        let parts = components.get(currentObjectId);
        let refs = componentRefs.get(currentObjectId);
        let refIdx = componentRefIndex.get(currentObjectId);
        let counts = componentCounts.get(currentObjectId);
        if (!parts) {
          parts = new Map();
          refs = [];
          refIdx = new Map();
          counts = new Map();
          components.set(currentObjectId, parts);
          componentRefs.set(currentObjectId, refs);
          componentRefIndex.set(currentObjectId, refIdx);
          componentCounts.set(currentObjectId, counts);
        }
        parts.set(cid, cpath);
        const refKey = `${cpath}#${cid}`;
        const existingRef = refIdx!.get(refKey);
        if (existingRef) {
          existingRef.count += 1;
        } else {
          const entry: Parsed3mfComponentRef = { objectId: cid, path: cpath, count: 1 };
          refIdx!.set(refKey, entry);
          refs!.push(entry);
        }
        counts!.set(cid, (counts!.get(cid) ?? 0) + 1);
      }
    } else if (
      depth === 5 &&
      currentObjectId &&
      core &&
      tag.local === "triangle" &&
      parent?.core &&
      parent.local === "triangles" &&
      stack[3]!.core &&
      stack[3]!.local === "mesh" &&
      stack[2]!.core &&
      stack[2]!.local === "object"
    ) {
      nonEmptyMeshes.add(currentObjectId);
    }

    stack.push({ local: tag.local, core, declaresP });
  });

  const appendMeta = (chunk: string) => {
    if (activeMetaName !== undefined && stack.length === 2 && activeMetaText.length < MAX_MODEL_META_CHARS) {
      activeMetaText += chunk.slice(0, MAX_MODEL_META_CHARS - activeMetaText.length);
    }
  };
  parser.on("text", appendMeta);
  parser.on("cdata", appendMeta);

  parser.on("closetag", () => {
    if (stack.length === 2) {
      if (activeMetaName !== undefined) {
        metadata.set(activeMetaName, activeMetaText);
        activeMetaName = undefined;
        activeMetaText = "";
      }
      if (inRealBuild) inRealBuild = false;
    } else if (stack.length === 3) {
      currentObjectId = undefined;
    }
    const popped = stack.pop();
    if (popped?.declaresP) pBoundCount--;
  });

  feedXml(parser, input);
  return { hasModel, hasMesh, hasComponent, hasBuildItem, metadata, objectNames, rootMeshes, nonEmptyMeshes, components, componentRefs, componentCounts, buildItems };
}

const THREE_MF_UNIT_TO_MM: Record<string, number> = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

/** Parses mesh vertex coordinates, component references, and printable core `<build>` items from a 3MF model file. */
export function parse3mfModelGeometry(xml: string): Parsed3mfGeometry {
  const meshes = new Map<string, number[]>();
  const components = new Map<string, Array<{ objectId: string; path?: string; transform?: string }>>();
  let buildItems: Array<{ objectId: string; transform?: string }> = [];
  let unitScale = 1;
  if (!xml) return { unitScale, meshes, components, buildItems };

  const stack: Array<{ local: string; core: boolean; declaresP: boolean }> = [];
  let rootNs: string | undefined;
  let pBoundCount = 0;
  let currentObjectId: string | undefined;
  let currentCoords: number[] | undefined;
  let currentComps: Array<{ objectId: string; path?: string; transform?: string }> | undefined;
  let inRealBuild = false;

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on("error", () => {});
  parser.on("opentag", (tag: SaxesTagNS) => {
    const depth = stack.length;
    assertXmlDepth(depth);
    const declaresP = hasOwnNs(tag.ns, "p");
    if (declaresP) pBoundCount++;

    let core = false;
    if (depth === 0) {
      if (is3mfCoreNs(tag.uri) && tag.local === "model") {
        rootNs = tag.uri;
        core = true;
        const rawUnit = exactAttr(tag.attributes, "unit");
        if (rawUnit !== undefined) {
          const key = rawUnit.trim().toLowerCase();
          unitScale = Object.prototype.hasOwnProperty.call(THREE_MF_UNIT_TO_MM, key)
            ? THREE_MF_UNIT_TO_MM[key]!
            : Number.NaN;
        }
      }
    } else {
      core = rootNs !== undefined && tag.uri === rootNs;
    }

    const rootIsModel = depth > 0 && stack[0]!.core && stack[0]!.local === "model";
    const parent = depth > 0 ? stack[depth - 1]! : undefined;

    if (depth === 1 && rootIsModel && core && tag.local === "build") {
      inRealBuild = true;
      buildItems = [];
    } else if (depth === 2 && rootIsModel && core && parent?.core) {
      if (parent.local === "resources" && tag.local === "object") {
        currentObjectId = exactAttr(tag.attributes, "id");
        currentCoords = undefined;
        currentComps = undefined;
      } else if (inRealBuild && parent.local === "build" && tag.local === "item") {
        const rawPrintable = exactAttr(tag.attributes, "printable")?.toLowerCase();
        if (rawPrintable !== "0" && rawPrintable !== "false") {
          const oid = exactAttr(tag.attributes, "objectid");
          if (oid) {
            buildItems.push({ objectId: oid, transform: exactAttr(tag.attributes, "transform") });
          }
        }
      }
    } else if (
      depth === 4 &&
      currentObjectId &&
      core &&
      parent?.core &&
      parent.local === "components" &&
      stack[2]!.core &&
      stack[2]!.local === "object" &&
      tag.local === "component"
    ) {
      const cid = exactAttr(tag.attributes, "objectid");
      if (cid) {
        const cpath = productionPathAttr(tag.attributes, pBoundCount > 0)?.replace(/^\/+/, "");
        currentComps ??= [];
        currentComps.push({
          objectId: cid,
          ...(cpath ? { path: cpath } : {}),
          transform: exactAttr(tag.attributes, "transform"),
        });
      }
    } else if (
      depth === 5 &&
      currentObjectId &&
      core &&
      parent?.core &&
      parent.local === "vertices" &&
      stack[3]!.core &&
      stack[3]!.local === "mesh" &&
      tag.local === "vertex"
    ) {
      const x = Number(exactAttr(tag.attributes, "x"));
      const y = Number(exactAttr(tag.attributes, "y"));
      const z = Number(exactAttr(tag.attributes, "z"));
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        currentCoords ??= [];
        currentCoords.push(x, y, z);
      }
    }

    stack.push({ local: tag.local, core, declaresP });
  });

  parser.on("closetag", () => {
    if (stack.length === 2 && inRealBuild) {
      inRealBuild = false;
    } else if (stack.length === 3 && currentObjectId) {
      if (currentCoords?.length) meshes.set(currentObjectId, currentCoords);
      if (currentComps?.length) components.set(currentObjectId, currentComps);
      currentObjectId = undefined;
      currentCoords = undefined;
      currentComps = undefined;
    }
    const popped = stack.pop();
    if (popped?.declaresP) pBoundCount--;
  });

  feedXml(parser, xml);
  return { unitScale, meshes, components, buildItems };
}

/** Streams a 3MF mesh file and visits each `<triangle>` under `<model>/<resources>/<object>/<mesh>/<triangles>`. */
export function scan3mfMeshTriangles(
  input: Buffer | string,
  onTriangle: (objectId: string, paintColor: string | undefined) => void,
): void {
  const stack: Array<{ local: string; core: boolean }> = [];
  let rootNs: string | undefined;
  let currentObjectId: string | undefined;

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on("error", () => {});
  parser.on("opentag", (tag: SaxesTagNS) => {
    const depth = stack.length;
    assertXmlDepth(depth);

    let core = false;
    if (depth === 0) {
      if (is3mfCoreNs(tag.uri) && tag.local === "model") {
        rootNs = tag.uri;
        core = true;
      }
    } else {
      core = rootNs !== undefined && tag.uri === rootNs;
    }

    const rootIsModel = depth > 0 && stack[0]!.core && stack[0]!.local === "model";
    const parent = depth > 0 ? stack[depth - 1]! : undefined;

    if (depth === 2 && rootIsModel && core && parent?.core && parent.local === "resources" && tag.local === "object") {
      const oid = exactAttr(tag.attributes, "id");
      currentObjectId = oid && /^\d+$/.test(oid) ? oid : undefined;
    } else if (
      depth === 5 &&
      currentObjectId &&
      core &&
      parent?.core &&
      parent.local === "triangles" &&
      stack[3]!.core &&
      stack[3]!.local === "mesh" &&
      tag.local === "triangle"
    ) {
      onTriangle(currentObjectId, exactAttr(tag.attributes, "paint_color"));
    }

    stack.push({ local: tag.local, core });
  });
  parser.on("closetag", () => {
    if (stack.length === 3) currentObjectId = undefined;
    stack.pop();
  });

  feedXml(parser, input);
}

/** Single-pass O(n) parser for Bambu Studio / OrcaSlicer `Metadata/model_settings.config`. */
export function parseModelSettingsConfig(xml: string | undefined): ParsedModelSettings {
  const objects: ParsedModelSettingsObject[] = [];
  const plates: ParsedModelSettingsPlate[] = [];
  if (!xml) return { objects, plates };

  const stack: Array<{ local: string; plain: boolean }> = [];
  let currentObject: ParsedModelSettingsObject | undefined;
  let currentPart: ParsedModelSettingsPart | undefined;
  let currentPlate: ParsedModelSettingsPlate | undefined;
  let currentInstance: Map<string, string> | undefined;

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on("error", () => {});
  parser.on("opentag", (tag: SaxesTagNS) => {
    const depth = stack.length;
    assertXmlDepth(depth);
    const plain = tag.uri === "";
    const rootIsConfig = depth > 0 && stack[0]!.plain && stack[0]!.local === "config";

    if (depth === 1 && rootIsConfig && plain) {
      if (tag.local === "object") {
        currentObject = { id: exactAttr(tag.attributes, "id") ?? "", settings: new Map(), parts: [] };
        objects.push(currentObject);
      } else if (tag.local === "plate") {
        currentPlate = { metadata: new Map(), instances: [] };
        plates.push(currentPlate);
      }
    } else if (depth === 2 && plain) {
      if (currentObject) {
        if (tag.local === "metadata") {
          const k = exactAttr(tag.attributes, "key");
          const v = exactAttr(tag.attributes, "value");
          if (k !== undefined && v !== undefined && !currentObject.settings.has(k)) {
            currentObject.settings.set(k, v);
          }
        } else if (tag.local === "part") {
          currentPart = {
            id: exactAttr(tag.attributes, "id") ?? "",
            subtype: exactAttr(tag.attributes, "subtype") ?? "normal_part",
            settings: new Map(),
          };
          currentObject.parts.push(currentPart);
        }
      } else if (currentPlate) {
        if (tag.local === "metadata") {
          const k = exactAttr(tag.attributes, "key");
          const v = exactAttr(tag.attributes, "value");
          if (k !== undefined && v !== undefined && !currentPlate.metadata.has(k)) {
            currentPlate.metadata.set(k, v);
          }
        } else if (tag.local === "model_instance") {
          currentInstance = new Map();
          currentPlate.instances.push(currentInstance);
        }
      }
    } else if (depth === 3 && plain && tag.local === "metadata") {
      const k = exactAttr(tag.attributes, "key");
      const v = exactAttr(tag.attributes, "value");
      if (k !== undefined && v !== undefined) {
        if (currentPart && !currentPart.settings.has(k)) currentPart.settings.set(k, v);
        else if (currentInstance && !currentInstance.has(k)) currentInstance.set(k, v);
      }
    }

    stack.push({ local: tag.local, plain });
  });

  parser.on("closetag", () => {
    if (stack.length === 2) {
      currentObject = undefined;
      currentPlate = undefined;
    } else if (stack.length === 3) {
      currentPart = undefined;
      currentInstance = undefined;
    }
    stack.pop();
  });

  feedXml(parser, xml);
  return { objects, plates };
}

/** Single-pass parser for Bambu Studio / OrcaSlicer `Metadata/slice_info.config`. */
export function parseSliceInfoPlates(xml: string | undefined): ParsedSliceInfoPlate[] {
  const plates: ParsedSliceInfoPlate[] = [];
  if (!xml) return plates;

  const stack: Array<{ local: string; plain: boolean }> = [];
  let currentPlate: ParsedSliceInfoPlate | undefined;

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on("error", () => {});
  parser.on("opentag", (tag: SaxesTagNS) => {
    const depth = stack.length;
    assertXmlDepth(depth);
    const plain = tag.uri === "";
    const local = tag.local.toLowerCase();
    const rootIsConfig = depth > 0 && stack[0]!.plain && stack[0]!.local === "config";

    if (depth === 1 && rootIsConfig && plain && local === "plate") {
      currentPlate = { metadata: new Map(), activeObjectCount: 0 };
      plates.push(currentPlate);
    } else if (depth === 2 && currentPlate && plain) {
      if (local === "metadata") {
        const k = exactAttr(tag.attributes, "key", true)?.toLowerCase();
        const v = exactAttr(tag.attributes, "value", true);
        if (k !== undefined && v !== undefined && !currentPlate.metadata.has(k)) {
          currentPlate.metadata.set(k, v);
        }
      } else if (local === "object") {
        if (exactAttr(tag.attributes, "skipped", true)?.toLowerCase() !== "true") {
          currentPlate.activeObjectCount++;
        }
      }
    }

    stack.push({ local, plain });
  });
  parser.on("closetag", () => {
    if (stack.length === 2) currentPlate = undefined;
    stack.pop();
  });

  feedXml(parser, xml);
  return plates;
}

/** Parses `Metadata/layer_config_ranges.xml` object range extruder options. */
export function parseLayerConfigRanges(xml: string): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (!xml) return out;
  const KEYS = new Set(["extruder", "wall_filament", "sparse_infill_filament", "solid_infill_filament"]);
  const stack: Array<{ local: string; plain: boolean }> = [];
  let currentObjIdx: number | undefined;
  let activeOption = false;
  let optionText = "";

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on("error", () => {});
  parser.on("opentag", (tag: SaxesTagNS) => {
    const depth = stack.length;
    assertXmlDepth(depth);
    const plain = tag.uri === "";
    const rootIsObjects = depth > 0 && stack[0]!.plain && stack[0]!.local === "objects";
    if (depth === 1 && rootIsObjects && plain && tag.local === "object") {
      const raw = exactAttr(tag.attributes, "id");
      currentObjIdx = raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
    } else if (currentObjIdx !== undefined && plain && tag.local === "option") {
      const key = exactAttr(tag.attributes, "opt_key");
      if (key && KEYS.has(key)) {
        activeOption = true;
        optionText = "";
      }
    }
    stack.push({ local: tag.local, plain });
  });
  const appendOpt = (chunk: string) => {
    if (activeOption) optionText += chunk;
  };
  parser.on("text", appendOpt);
  parser.on("cdata", appendOpt);
  parser.on("closetag", () => {
    if (activeOption) {
      const n = Number(optionText.trim());
      if (currentObjIdx !== undefined && Number.isInteger(n) && n > 0) {
        const list = out.get(currentObjIdx) ?? [];
        list.push(n);
        out.set(currentObjIdx, list);
      }
      activeOption = false;
      optionText = "";
    }
    if (stack.length === 2) currentObjIdx = undefined;
    stack.pop();
  });

  feedXml(parser, xml);
  return out;
}

/** Parses `Metadata/custom_gcode_per_layer.xml` per-plate tool changes (`type="2"`). */
export function parseCustomGcodePerLayer(xml: string): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (!xml) return out;
  const stack: Array<{ local: string; plain: boolean }> = [];
  let inPlate = false;
  let plateId: number | undefined;
  let extruders: number[] = [];

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on("error", () => {});
  parser.on("opentag", (tag: SaxesTagNS) => {
    const depth = stack.length;
    assertXmlDepth(depth);
    const plain = tag.uri === "";
    const rootOk = depth > 0 && stack[0]!.plain && stack[0]!.local === "custom_gcodes_per_layer";
    if (depth === 1 && rootOk && plain && tag.local === "plate") {
      inPlate = true;
      plateId = undefined;
      extruders = [];
    } else if (depth === 2 && inPlate && plain) {
      if (tag.local === "plate_info") {
        const n = Number(exactAttr(tag.attributes, "id"));
        if (Number.isInteger(n)) plateId = n;
      } else if (tag.local === "layer" && exactAttr(tag.attributes, "type") === "2") {
        extruders.push(Number(exactAttr(tag.attributes, "extruder")));
      }
    }
    stack.push({ local: tag.local, plain });
  });
  parser.on("closetag", () => {
    if (stack.length === 2 && inPlate) {
      if (plateId !== undefined) out.set(plateId, extruders);
      inPlate = false;
      plateId = undefined;
      extruders = [];
    }
    stack.pop();
  });

  feedXml(parser, xml);
  return out;
}

/** Locates exact UTF-16 tag spans for direct-child `<item>` elements inside the last real core-3MF `<build>` under `<model>`. */
export function locate3mfBuildItems(xml: string): LocatedBuildItem[] {
  let items: LocatedBuildItem[] = [];
  if (!xml) return items;

  const stack: Array<{ local: string; core: boolean }> = [];
  const startStack: number[] = [];
  let rootNs: string | undefined;
  let inRealBuild = false;

  const parser = new SaxesParser({ xmlns: true, position: true });
  parser.on("error", () => {});
  parser.on("opentagstart", (tag) => {
    const guess = parser.position - tag.name.length - 2;
    startStack.push(guess >= 0 && xml.charCodeAt(guess) === 60 ? guess : xml.lastIndexOf("<", parser.position - 1));
  });
  parser.on("opentag", (tag: SaxesTagNS) => {
    const start = startStack.pop() ?? 0;
    const end = parser.position;
    const depth = stack.length;
    assertXmlDepth(depth);

    let core = false;
    if (depth === 0) {
      if (is3mfCoreNs(tag.uri) && tag.local === "model") {
        rootNs = tag.uri;
        core = true;
      }
    } else {
      core = rootNs !== undefined && tag.uri === rootNs;
    }

    const rootIsModel = depth > 0 && stack[0]!.core && stack[0]!.local === "model";
    const parent = depth > 0 ? stack[depth - 1]! : undefined;

    if (depth === 1 && rootIsModel && core && tag.local === "build") {
      inRealBuild = true;
      items = [];
    } else if (depth === 2 && inRealBuild && core && parent?.core && parent.local === "build" && tag.local === "item") {
      const transform = exactAttr(tag.attributes, "transform");
      items.push({
        start,
        end,
        objectId: exactAttr(tag.attributes, "objectid"),
        transform,
        hasTransform: transform !== undefined,
      });
    }
    stack.push({ local: tag.local, core });
  });
  parser.on("closetag", () => {
    if (stack.length === 2 && inRealBuild) inRealBuild = false;
    stack.pop();
  });

  feedXml(parser, xml);
  return items;
}

/** Locates exact UTF-16 tag spans for direct-child `plate_origin_x` / `plate_origin_y` `<metadata>` tags inside `<config>/<plate>`. */
export function locateModelSettingsOrigins(xml: string): LocatedPlateOrigin[] {
  const out: LocatedPlateOrigin[] = [];
  if (!xml) return out;

  const stack: Array<{ local: string; plain: boolean }> = [];
  const startStack: number[] = [];
  let inPlate = false;
  let platerId: number | undefined;
  let plateOrigins: Array<{ key: "plate_origin_x" | "plate_origin_y"; start: number; end: number }> = [];

  const parser = new SaxesParser({ xmlns: true, position: true });
  parser.on("error", () => {});
  parser.on("opentagstart", (tag) => {
    const guess = parser.position - tag.name.length - 2;
    startStack.push(guess >= 0 && xml.charCodeAt(guess) === 60 ? guess : xml.lastIndexOf("<", parser.position - 1));
  });
  parser.on("opentag", (tag: SaxesTagNS) => {
    const start = startStack.pop() ?? 0;
    const end = parser.position;
    const depth = stack.length;
    assertXmlDepth(depth);
    const plain = tag.uri === "";
    const rootIsConfig = depth > 0 && stack[0]!.plain && stack[0]!.local === "config";

    if (depth === 1 && rootIsConfig && plain && tag.local === "plate") {
      inPlate = true;
      platerId = undefined;
      plateOrigins = [];
    } else if (depth === 2 && inPlate && plain && tag.local === "metadata") {
      const k = exactAttr(tag.attributes, "key");
      const v = exactAttr(tag.attributes, "value");
      if (k === "plater_id" && v !== undefined && platerId === undefined) {
        const n = Number(v);
        if (Number.isInteger(n) && n >= 1) platerId = n;
      } else if ((k === "plate_origin_x" || k === "plate_origin_y") && v !== undefined) {
        plateOrigins.push({ key: k, start, end });
      }
    }
    stack.push({ local: tag.local, plain });
  });
  parser.on("closetag", () => {
    if (stack.length === 2 && inPlate) {
      if (platerId !== undefined) {
        for (const o of plateOrigins) out.push({ platerId, ...o });
      }
      inPlate = false;
      platerId = undefined;
      plateOrigins = [];
    }
    stack.pop();
  });

  feedXml(parser, xml);
  return out;
}
