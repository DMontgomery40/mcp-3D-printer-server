/**
 * Lightweight, comment-aware, quote-aware, DTD-aware XML lexical scanner for 3MF metadata files.
 * Avoids regex pitfalls such as `>` inside attribute values, single-quoted attributes,
 * commented-out elements (`<!-- </plate> -->`, `<!-- </resources><build> -->`), DTD internal
 * subsets (`<!DOCTYPE ... [ <!ENTITY ...> ]>`), namespaced attribute shadowing, and self-closing
 * sibling tags (`<part/>` followed by `<part>...</part>`).
 */

export interface XmlTag {
  kind: "open" | "self-close" | "close";
  name: string;
  localName: string;
  attrsText: string;
  start: number;
  end: number;
}

export interface XmlElement {
  name: string;
  localName: string;
  attrsText: string;
  body: string;
  bodyStart: number;
  selfClosing: boolean;
  start: number;
  end: number;
}

export interface XmlSplice {
  start: number;
  end: number;
  text: string;
}

export interface ParseXmlAttrsOptions {
  caseInsensitive?: boolean;
  /**
   * Local attribute names allowed to fall back to a namespace-prefixed attribute (e.g. `p:path` -> `path`)
   * ONLY when no exact unprefixed attribute is present. Exact attributes always take precedence.
   */
  namespaceFallback?: readonly string[];
}

export interface ModelBufferScan {
  hasModel: boolean;
  hasMesh: boolean;
  hasComponent: boolean;
  hasBuildItem: boolean;
  /** The last real (uncommented) top-level `<build>` element in the model buffer. */
  lastBuild?: XmlElement;
}

export function stripXmlComments(xml: string): string {
  return xml.includes("<!--") ? xml.replace(/<!--[\s\S]*?-->/g, "") : xml;
}

/** Applies non-overlapping string splices in O(n) time by collecting retained spans and joining once. */
export function applyXmlSplices(xml: string, splices: readonly XmlSplice[]): string {
  if (!splices.length) return xml;
  const ordered = splices.length > 1 ? [...splices].sort((a, b) => a.start - b.start) : splices;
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

function isNameChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 || // _
    code === 45 || // -
    code === 46 || // .
    code === 58 // :
  );
}

function isNameStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 58
  );
}

function isWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * Skips an XML declaration (`<!DOCTYPE ...>`, `<!ENTITY ...>`, etc.) starting at `lt`,
 * honoring quoted strings, comments inside DTD subsets, and `[ ... ]` internal DTD subsets.
 */
function skipXmlDeclaration(xml: string, lt: number): number {
  const n = xml.length;
  let p = lt + 2;
  let bracketDepth = 0;
  let quote = 0;
  while (p < n) {
    const ch = xml.charCodeAt(p);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
      p++;
      continue;
    }
    if (ch === 60 && xml.startsWith("<!--", p)) {
      const end = xml.indexOf("-->", p + 4);
      if (end === -1) return n;
      p = end + 3;
      continue;
    }
    if (ch === 60 && xml.startsWith("<?", p)) {
      const end = xml.indexOf("?>", p + 2);
      if (end === -1) return n;
      p = end + 2;
      continue;
    }
    if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 91) {
      bracketDepth++;
    } else if (ch === 93) {
      if (bracketDepth > 0) bracketDepth--;
    } else if (ch === 62 && bracketDepth === 0) {
      return p + 1;
    }
    p++;
  }
  return n;
}

function skipXmlDeclarationBuf(buf: Buffer, lt: number): number {
  const n = buf.length;
  let p = lt + 2;
  let bracketDepth = 0;
  let quote = 0;
  while (p < n) {
    const ch = buf[p]!;
    if (quote !== 0) {
      if (ch === quote) quote = 0;
      p++;
      continue;
    }
    if (ch === 60 && p + 3 < n && buf[p + 1] === 33 && buf[p + 2] === 45 && buf[p + 3] === 45) {
      const end = buf.indexOf("-->", p + 4);
      if (end === -1) return n;
      p = end + 3;
      continue;
    }
    if (ch === 60 && p + 1 < n && buf[p + 1] === 63) {
      const end = buf.indexOf("?>", p + 2);
      if (end === -1) return n;
      p = end + 2;
      continue;
    }
    if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 91) {
      bracketDepth++;
    } else if (ch === 93) {
      if (bracketDepth > 0) bracketDepth--;
    } else if (ch === 62 && bracketDepth === 0) {
      return p + 1;
    }
    p++;
  }
  return n;
}

/** Scans real XML open, self-closing, and close tags, skipping comments, CDATA, PIs, and declarations/DTD subsets. */
export function scanXmlTags(xml: string): XmlTag[] {
  const tags: XmlTag[] = [];
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      i = skipXmlDeclaration(xml, lt);
      continue;
    }
    if (xml.charCodeAt(lt + 1) === 47) {
      // Closing tag </name>
      const gt = xml.indexOf(">", lt + 2);
      if (gt === -1) break;
      const rawName = xml.slice(lt + 2, gt).trim();
      const colon = rawName.indexOf(":");
      tags.push({
        kind: "close",
        name: rawName,
        localName: colon >= 0 ? rawName.slice(colon + 1) : rawName,
        attrsText: "",
        start: lt,
        end: gt + 1,
      });
      i = gt + 1;
      continue;
    }
    if (lt + 1 >= n || !isNameStart(xml.charCodeAt(lt + 1))) {
      i = lt + 1;
      continue;
    }
    let nameEnd = lt + 2;
    while (nameEnd < n && isNameChar(xml.charCodeAt(nameEnd))) nameEnd++;
    const rawName = xml.slice(lt + 1, nameEnd);
    const colon = rawName.indexOf(":");
    const localName = colon >= 0 ? rawName.slice(colon + 1) : rawName;

    let p = nameEnd;
    let quote = 0;
    while (p < n) {
      const ch = xml.charCodeAt(p);
      if (quote === 0) {
        if (ch === 34 || ch === 39) quote = ch;
        else if (ch === 62) break;
      } else if (ch === quote) {
        quote = 0;
      }
      p++;
    }
    if (p >= n) break;
    let tail = p - 1;
    while (tail >= nameEnd && isWs(xml.charCodeAt(tail))) tail--;
    const selfClosing = tail >= nameEnd && xml.charCodeAt(tail) === 47;
    const attrsText = xml.slice(nameEnd, selfClosing ? tail : p);
    tags.push({
      kind: selfClosing ? "self-close" : "open",
      name: rawName,
      localName,
      attrsText,
      start: lt,
      end: p + 1,
    });
    i = p + 1;
  }
  return tags;
}

/**
 * Lexically parses an XML attribute string into exact-name lookups (handles single/double quotes,
 * arbitrary whitespace around `=`, and `>` inside values).
 * Exact attribute names ALWAYS take precedence over namespace-prefixed attributes, and local-name
 * namespace fallback is opt-in per attribute via `namespaceFallback` (e.g. `p:path` -> `path`).
 */
export function parseXmlAttrs(
  attrsText: string,
  options: boolean | ParseXmlAttrsOptions = false,
): Map<string, string> {
  const caseInsensitive = typeof options === "boolean" ? options : (options.caseInsensitive ?? false);
  const rawFallback = typeof options === "boolean" ? undefined : options.namespaceFallback;
  const fallbackSet = rawFallback?.length
    ? new Set(caseInsensitive ? rawFallback.map((k) => k.toLowerCase()) : rawFallback)
    : undefined;
  const exact = new Map<string, string>();
  const nsFallback = fallbackSet ? new Map<string, string>() : undefined;
  const n = attrsText.length;
  let i = 0;
  while (i < n) {
    while (i < n && isWs(attrsText.charCodeAt(i))) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && isNameChar(attrsText.charCodeAt(i))) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const rawName = attrsText.slice(nameStart, i);
    while (i < n && isWs(attrsText.charCodeAt(i))) i++;
    if (i >= n || attrsText.charCodeAt(i) !== 61) continue; // '='
    i++;
    while (i < n && isWs(attrsText.charCodeAt(i))) i++;
    if (i >= n) break;
    const q = attrsText.charCodeAt(i);
    if (q !== 34 && q !== 39) continue;
    const valStart = i + 1;
    const valEnd = attrsText.indexOf(String.fromCharCode(q), valStart);
    if (valEnd === -1) break;
    const val = attrsText.slice(valStart, valEnd);
    const key = caseInsensitive ? rawName.toLowerCase() : rawName;
    if (!exact.has(key)) exact.set(key, val);
    if (fallbackSet && nsFallback) {
      const colon = key.indexOf(":");
      if (colon >= 0) {
        const local = key.slice(colon + 1);
        if (fallbackSet.has(local) && !nsFallback.has(local)) nsFallback.set(local, val);
      }
    }
    i = valEnd + 1;
  }
  if (nsFallback) {
    for (const [local, val] of nsFallback) {
      if (!exact.has(local)) exact.set(local, val);
    }
  }
  return exact;
}

export function readXmlAttr(
  attrsText: string,
  name: string,
  options: boolean | ParseXmlAttrsOptions = false,
): string | undefined {
  const caseInsensitive = typeof options === "boolean" ? options : (options.caseInsensitive ?? false);
  return parseXmlAttrs(attrsText, options).get(caseInsensitive ? name.toLowerCase() : name);
}

/** Replaces the quoted value of an exact attribute in an opening or self-closing XML tag while preserving tag structure and quote style. */
export function replaceXmlAttrValue(tagText: string, attrName: string, newValue: string): string {
  const n = tagText.length;
  let i = 1;
  while (i < n && isNameChar(tagText.charCodeAt(i))) i++;
  while (i < n) {
    while (i < n && isWs(tagText.charCodeAt(i))) i++;
    if (i >= n || tagText.charCodeAt(i) === 62 || tagText.charCodeAt(i) === 47) break;
    const nameStart = i;
    while (i < n && isNameChar(tagText.charCodeAt(i))) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const rawName = tagText.slice(nameStart, i);
    while (i < n && isWs(tagText.charCodeAt(i))) i++;
    if (i >= n || tagText.charCodeAt(i) !== 61) continue;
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

/** Extracts top-level (non-nested) elements matching `localName`, handling both self-closing and paired forms while ignoring comments and DTDs. */
export function extractXmlElements(xml: string, localName: string, caseInsensitive = false): XmlElement[] {
  const target = caseInsensitive ? localName.toLowerCase() : localName;
  const elements: XmlElement[] = [];
  const tags = scanXmlTags(xml);
  let openTag: XmlTag | undefined;
  let depth = 0;
  for (const tag of tags) {
    const tagLocal = caseInsensitive ? tag.localName.toLowerCase() : tag.localName;
    if (tagLocal !== target) continue;
    if (tag.kind === "self-close") {
      if (depth === 0) {
        elements.push({
          name: tag.name,
          localName: tag.localName,
          attrsText: tag.attrsText,
          body: "",
          bodyStart: tag.end,
          selfClosing: true,
          start: tag.start,
          end: tag.end,
        });
      }
    } else if (tag.kind === "open") {
      if (depth === 0) openTag = tag;
      depth++;
    } else if (tag.kind === "close" && depth > 0) {
      depth--;
      if (depth === 0 && openTag) {
        elements.push({
          name: openTag.name,
          localName: openTag.localName,
          attrsText: openTag.attrsText,
          body: xml.slice(openTag.end, tag.start),
          bodyStart: openTag.end,
          selfClosing: false,
          start: openTag.start,
          end: tag.end,
        });
        openTag = undefined;
      }
    }
  }
  return elements;
}

/** Collects `<metadata key="..." value="..."/>` values inside an XML block, skipping comments/DTDs and handling arbitrary attribute order and `>` in values. */
export function readMetadataMap(block: string, caseInsensitive = false): Map<string, string> {
  const map = new Map<string, string>();
  for (const tag of scanXmlTags(block)) {
    if (tag.kind === "close") continue;
    if ((caseInsensitive ? tag.localName.toLowerCase() : tag.localName) !== "metadata") continue;
    const attrs = parseXmlAttrs(tag.attrsText, caseInsensitive);
    const key = attrs.get("key");
    const val = attrs.get("value");
    if (key !== undefined && val !== undefined) {
      const k = caseInsensitive ? key.toLowerCase() : key;
      if (!map.has(k)) map.set(k, val);
    }
  }
  return map;
}

/** Collects all values for a repeated `<metadata key="..." value="..."/>` key inside an XML block. */
export function readMetadataValues(block: string, keyName: string, caseInsensitive = false): string[] {
  const target = caseInsensitive ? keyName.toLowerCase() : keyName;
  const out: string[] = [];
  for (const tag of scanXmlTags(block)) {
    if (tag.kind === "close") continue;
    if ((caseInsensitive ? tag.localName.toLowerCase() : tag.localName) !== "metadata") continue;
    const attrs = parseXmlAttrs(tag.attrsText, caseInsensitive);
    const key = attrs.get("key");
    const val = attrs.get("value");
    if (key !== undefined && val !== undefined && (caseInsensitive ? key.toLowerCase() : key) === target) {
      out.push(val);
    }
  }
  return out;
}

function bufAsciiEquals(buf: Buffer, start: number, end: number, expected: string): boolean {
  if (end - start !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (buf[start + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

const CDATA_OPEN = Buffer.from("<![CDATA[");

/**
 * Lexically scans a raw 3MF `3D/3dmodel.model` UTF-8 buffer from byte 0 in O(n) time without
 * converting huge meshes to JS strings, preserving exact comment, CDATA, and DTD lexical state.
 */
export function scan3mfModelBuffer(modelBytes: Buffer | undefined): ModelBufferScan {
  if (!modelBytes || !modelBytes.length) {
    return { hasModel: false, hasMesh: false, hasComponent: false, hasBuildItem: false };
  }
  const buf = modelBytes;
  const n = buf.length;
  let i = 0;
  let hasModel = false;
  let hasMesh = false;
  let hasComponent = false;
  let hasBuildItem = false;
  let buildDepth = 0;
  let openBuild:
    | { start: number; nameStart: number; nameEnd: number; attrsStart: number; attrsEnd: number; bodyStart: number }
    | undefined;
  let lastBuildRange:
    | {
        start: number;
        end: number;
        nameStart: number;
        nameEnd: number;
        attrsStart: number;
        attrsEnd: number;
        bodyStart: number;
        bodyEnd: number;
        selfClosing: boolean;
      }
    | undefined;

  while (i < n) {
    const lt = buf.indexOf(0x3c, i); // '<'
    if (lt === -1) break;
    const next = lt + 1 < n ? buf[lt + 1]! : 0;
    if (next === 33) {
      // '!' -> comment, CDATA, or DTD/declaration
      if (lt + 3 < n && buf[lt + 2] === 45 && buf[lt + 3] === 45) {
        const end = buf.indexOf("-->", lt + 4);
        i = end === -1 ? n : end + 3;
        continue;
      }
      if (lt + 8 < n && buf[lt + 2] === 91 && buf.subarray(lt, lt + 9).equals(CDATA_OPEN)) {
        const end = buf.indexOf("]]>", lt + 9);
        i = end === -1 ? n : end + 3;
        continue;
      }
      i = skipXmlDeclarationBuf(buf, lt);
      continue;
    }
    if (next === 63) {
      // '<?' processing instruction
      const end = buf.indexOf("?>", lt + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (next === 47) {
      // '</name>' closing tag
      const gt = buf.indexOf(0x3e, lt + 2); // '>'
      if (gt === -1) break;
      let ns = lt + 2;
      let ne = gt;
      while (ns < ne && isWs(buf[ns]!)) ns++;
      while (ne > ns && isWs(buf[ne - 1]!)) ne--;
      let localStart = ns;
      for (let k = ns; k < ne; k++) {
        if (buf[k] === 58) {
          localStart = k + 1;
          break;
        }
      }
      if (buildDepth > 0 && bufAsciiEquals(buf, localStart, ne, "build")) {
        buildDepth--;
        if (buildDepth === 0 && openBuild) {
          lastBuildRange = { ...openBuild, bodyEnd: lt, end: gt + 1, selfClosing: false };
          openBuild = undefined;
        }
      }
      i = gt + 1;
      continue;
    }
    if (lt + 1 >= n || !isNameStart(next)) {
      i = lt + 1;
      continue;
    }
    let nameEnd = lt + 2;
    let localStart = lt + 1;
    let seenColon = next === 58;
    if (seenColon) localStart = lt + 2;
    while (nameEnd < n && isNameChar(buf[nameEnd]!)) {
      if (!seenColon && buf[nameEnd] === 58) {
        seenColon = true;
        localStart = nameEnd + 1;
      }
      nameEnd++;
    }
    let p = nameEnd;
    let quote = 0;
    while (p < n) {
      const ch = buf[p]!;
      if (quote === 0) {
        if (ch === 34 || ch === 39) quote = ch;
        else if (ch === 62) break;
      } else if (ch === quote) {
        quote = 0;
      }
      p++;
    }
    if (p >= n) break;
    let tail = p - 1;
    while (tail >= nameEnd && isWs(buf[tail]!)) tail--;
    const selfClosing = tail >= nameEnd && buf[tail] === 47;

    const localLen = nameEnd - localStart;
    if (localLen === 5 && bufAsciiEquals(buf, localStart, nameEnd, "model")) {
      hasModel = true;
    } else if (localLen === 4 && bufAsciiEquals(buf, localStart, nameEnd, "mesh")) {
      hasMesh = true;
    } else if (localLen === 9 && bufAsciiEquals(buf, localStart, nameEnd, "component")) {
      hasComponent = true;
    } else if (localLen === 4 && buildDepth > 0 && bufAsciiEquals(buf, localStart, nameEnd, "item")) {
      hasBuildItem = true;
    } else if (localLen === 5 && bufAsciiEquals(buf, localStart, nameEnd, "build")) {
      if (selfClosing) {
        if (buildDepth === 0) {
          lastBuildRange = {
            start: lt,
            end: p + 1,
            nameStart: lt + 1,
            nameEnd,
            attrsStart: nameEnd,
            attrsEnd: tail,
            bodyStart: p + 1,
            bodyEnd: p + 1,
            selfClosing: true,
          };
        }
      } else {
        if (buildDepth === 0) {
          openBuild = {
            start: lt,
            nameStart: lt + 1,
            nameEnd,
            attrsStart: nameEnd,
            attrsEnd: p,
            bodyStart: p + 1,
          };
        }
        buildDepth++;
      }
    }
    i = p + 1;
  }

  let lastBuild: XmlElement | undefined;
  if (lastBuildRange) {
    const rawName = buf.subarray(lastBuildRange.nameStart, lastBuildRange.nameEnd).toString("utf8");
    const colon = rawName.indexOf(":");
    lastBuild = {
      name: rawName,
      localName: colon >= 0 ? rawName.slice(colon + 1) : rawName,
      attrsText: buf.subarray(lastBuildRange.attrsStart, lastBuildRange.attrsEnd).toString("utf8"),
      body: lastBuildRange.selfClosing ? "" : buf.subarray(lastBuildRange.bodyStart, lastBuildRange.bodyEnd).toString("utf8"),
      bodyStart: lastBuildRange.bodyStart,
      selfClosing: lastBuildRange.selfClosing,
      start: lastBuildRange.start,
      end: lastBuildRange.end,
    };
  }
  return { hasModel, hasMesh, hasComponent, hasBuildItem, lastBuild };
}

/** Extracts the last real (uncommented) `<build>...</build>` element from a 3MF model buffer while preserving full lexical context. */
export function extractBuildElementFromModelBytes(modelBytes: Buffer | undefined): XmlElement | undefined {
  return scan3mfModelBuffer(modelBytes).lastBuild;
}
