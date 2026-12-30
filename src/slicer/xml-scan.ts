/**
 * Lightweight, comment-aware, quote-aware XML lexical scanner for 3MF metadata files.
 * Avoids regex pitfalls such as `>` inside attribute values, single-quoted attributes,
 * commented-out elements (`<!-- </plate> -->`, `<!-- <build> -->`), and self-closing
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

export function stripXmlComments(xml: string): string {
  return xml.includes("<!--") ? xml.replace(/<!--[\s\S]*?-->/g, "") : xml;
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

/** Scans real XML open, self-closing, and close tags, skipping comments, CDATA, PIs, and declarations. */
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
      const end = xml.indexOf(">", lt + 2);
      i = end === -1 ? n : end + 1;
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

/** Lexically parses an XML attribute string into exact-name and local-name lookups (handles single/double quotes and `>` inside values). */
export function parseXmlAttrs(attrsText: string, caseInsensitive = false): Map<string, string> {
  const map = new Map<string, string>();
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
    if (!map.has(key)) map.set(key, val);
    const colon = key.indexOf(":");
    if (colon >= 0) {
      const local = key.slice(colon + 1);
      if (!map.has(local)) map.set(local, val);
    }
    i = valEnd + 1;
  }
  return map;
}

export function readXmlAttr(attrsText: string, name: string, caseInsensitive = false): string | undefined {
  return parseXmlAttrs(attrsText, caseInsensitive).get(caseInsensitive ? name.toLowerCase() : name);
}

/** Replaces the quoted value of an attribute in an opening or self-closing XML tag while preserving tag structure and quote style. */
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

/** Extracts top-level (non-nested) elements matching `localName`, handling both self-closing and paired forms while ignoring comments. */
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

/** Collects `<metadata key="..." value="..."/>` values inside an XML block, skipping comments and handling arbitrary attribute order and `>` in values. */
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

/** Extracts the last real (uncommented) `<build>...</build>` element from a 3MF model buffer, even when huge meshes precede it or comments follow it. */
export function extractBuildElementFromModelBytes(modelBytes: Buffer | undefined): XmlElement | undefined {
  if (!modelBytes || !modelBytes.length) return undefined;
  const trySlice = (buf: Buffer): XmlElement | undefined => {
    const builds = extractXmlElements(buf.toString("utf8"), "build");
    return builds.length ? builds[builds.length - 1] : undefined;
  };
  const resourcesEnd = modelBytes.lastIndexOf("</resources>");
  if (resourcesEnd >= 0) {
    const found = trySlice(modelBytes.subarray(resourcesEnd));
    if (found) return found;
  }
  const tailWindow = 4 * 1024 * 1024;
  if (modelBytes.length > tailWindow) {
    const found = trySlice(modelBytes.subarray(-tailWindow));
    if (found) return found;
  }
  if (modelBytes.length <= 128 * 1024 * 1024) {
    return trySlice(modelBytes);
  }
  return undefined;
}
