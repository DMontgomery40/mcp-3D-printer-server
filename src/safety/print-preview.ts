/**
 * A picture of what the printer will lay down, drawn from the exact sliced G-code (never from a
 * thumbnail: Bambu Studio's CLI copies a project's old plate PNGs into the sliced file unchanged).
 * Every extruding move on the selected plate is drawn in its filament's colour, except the slicer's
 * start-up purge and prime lines (feature "Custom") and Bambu's filament-change flushing (between
 * M620 and M621). Features are read from Bambu Studio/Orca "; FEATURE:" and PrusaSlicer/Cura ";TYPE:"
 * comments; G-code with neither is drawn whole. Two views: the top as it sits on the bed, and
 * the bed side as you see it after turning the part over toward you (top to bottom), so text on
 * that face reads as it will.
 * Deterministic: the same bytes always give the same pictures.
 */
import zlib, { deflateSync } from "zlib";

export interface PreviewView { name: "top" | "bed_side"; label: string; png_base64: string; width: number; height: number }
export interface PrintPreview {
  views: PreviewView[];
  /** Millimetres per pixel in both views. */
  mm_per_pixel: number;
  /** The drawn area on the bed, in millimetres: [minX, minY, maxX, maxY]. */
  extent_mm: [number, number, number, number];
  layers: number;
  /** Filament slots (0-based, as the G-code's T numbers) that extrude on this plate. */
  filaments_used: number[];
}

const BACKGROUND = [245, 245, 247];
const MAX_PIXELS = 1400;

function parseColour(value: unknown): [number, number, number] | undefined {
  const match = typeof value === "string" ? /^#?([0-9a-f]{6})/i.exec(value.trim()) : null;
  if (!match) return undefined;
  const n = parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const nativeCrc32 = typeof (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32 === "function"
  ? (zlib as unknown as { crc32: (data: Uint8Array) => number }).crc32
  : undefined;
let crcTable: Uint32Array | undefined;
function crc32(bytes: Uint8Array): number {
  if (nativeCrc32) return nativeCrc32(bytes) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
/** RGB pixels (row-major) as a PNG. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * width * 3, width * 3).copy(raw, y * (width * 3 + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 3 })), chunk("IEND", new Uint8Array())]);
}

export interface Segment { x0: number; y0: number; x1: number; y1: number; z: number; tool: number; width: number }

/** Extruding moves of one plate's G-code, start-up purge and filament-change flushing excluded. */
/** A streaming observer can check the native path without retaining a second
 * drawing of the print. It sees model, infill and support lines, including arcs. */
export function extrusionSegments(gcode: string, observe?:(segment:Segment,line:number,feature:string)=>void): { segments: Segment[]; layers: number } {
  const marked: Segment[] = [], unmarked: Segment[] = [];
  const nozzleMatch = /^;\s*nozzle_diameter\s*=\s*([\d.]+)/m.exec(gcode);
  const initialNozzle = nozzleMatch ? Number(nozzleMatch[1]) : NaN;
  let width = Number.isFinite(initialNozzle) && initialNozzle > 0.05 && initialNozzle < 5 ? initialNozzle * 1.05 : 0.42;
  let x = 0, y = 0, z = 0, e = 0, absoluteXY = true, relativeE = false, tool = 0, feature = "", layers = 0;
  let sawFeature = false, changingFilament = false;
  const lines = gcode.split(/\r\n|\n|\r/);
  for (let index=0;index<lines.length;index++) {
    const raw=lines[index];
    const comment = raw.indexOf(";");
    if (comment >= 0) {
      const note = raw.slice(comment + 1).trim();
      const featureMatch = /^(?:FEATURE|TYPE)\s*:\s*(.*)$/i.exec(note);
      if (featureMatch) { feature = featureMatch[1].trim().toLowerCase(); sawFeature = true; }
      else if (/^(CHANGE_LAYER|LAYER_CHANGE)$/i.test(note)) layers++;
      else { const w = /^(?:LINE_WIDTH|WIDTH)\s*:\s*([\d.]+)/i.exec(note); if (w && Number(w[1]) > 0 && Number(w[1]) < 5) width = Number(w[1]); }
    }
    // The syntax file inspection accepts (print-file.ts): optional line number and checksum, a command word that
    // may be zero-padded (G01) or touch its first parameter (G1X20), and parameters with or without spaces or a + sign.
    const line = (comment >= 0 ? raw.slice(0, comment) : raw).trim().toUpperCase().replace(/^N\d+\s*/, "").replace(/\*\d+\s*$/, "");
    if (!line) continue;
    const command = /^([GMT])(\d+(?:\.\d+)?)/.exec(line);
    if (!command) continue;
    const word = command[1] + String(Number(command[2].split(".")[0])) + (command[2].includes(".") ? "." + command[2].split(".")[1] : "");
    const words = parameterWords(line.slice(command[0].length));
    if (command[1] === "T") { const t = Number(command[2]); if (Number.isInteger(t) && t < 255) tool = t; continue; }
    // Bambu's AMS filament change (cut, retract, flush into the chute) runs from M620 S<slot> to M621 S<slot>: not
    // the part. Other M620 forms (the H2C start template's M620 O1) are setup, as file inspection reads them too.
    if (word === "M620") { if (words.has("S")) changingFilament = true; continue; }
    if (word === "M621") { if (words.has("S")) changingFilament = false; continue; }
    if (word === "G90") { absoluteXY = true; continue; }
    if (word === "G91") { absoluteXY = false; continue; }
    if (word === "M82") { relativeE = false; continue; }
    if (word === "M83") { relativeE = true; continue; }
    if (word === "G92") { if(observe){x=words.get("X")??x; y=words.get("Y")??y; z=words.get("Z")??z;} const reset = words.get("E"); if (reset !== undefined) e = reset; continue; }
    if (word !== "G0" && word !== "G1" && word !== "G2" && word !== "G3") continue;
    const value = (axis: string) => words.get(axis);
    const nx = value("X"), ny = value("Y"), nz = value("Z"), ne = value("E");
    const tx = nx === undefined ? x : absoluteXY ? nx : x + nx;
    const ty = ny === undefined ? y : absoluteXY ? ny : y + ny;
    if (nz !== undefined) z = absoluteXY ? nz : z + nz;
    let extruding = false;
    if (ne !== undefined) {
      const delta = relativeE ? ne : ne - e;
      e = relativeE ? e + ne : ne;
      extruding = delta > 0 && word !== "G0";
    }
    const arc = word === "G2" || word === "G3";
    const centre = arc ? arcCentre(x, y, tx, ty, word === "G2", value("I"), value("J"), value("R")) : undefined;
    const segments = feature ? marked : unmarked;
    const emit=(s:Segment)=>observe?observe(s,index,feature):segments.push(s);
    if (extruding && !changingFilament && feature !== "custom" && (tx !== x || ty !== y || centre)) {
      if (centre) {
        // Arc about its centre, swept clockwise (G2) or counter-clockwise (G3); the same end point is a full circle.
        const [cx, cy] = centre;
        const r = Math.hypot(x - cx, y - cy);
        let a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ty - cy, tx - cx);
        if (word === "G2") { while (a1 >= a0) a1 -= 2 * Math.PI; } else { while (a1 <= a0) a1 += 2 * Math.PI; }
        const steps = Math.max(2, Math.ceil(Math.abs(a1 - a0) * r / 0.2));
        if(observe && (!Number.isSafeInteger(steps)||steps>200000))throw new Error("The sliced arc is too large to verify insert placement.");
        let px = x, py = y;
        for (let i = 1; i <= steps; i++) {
          const a = a0 + (a1 - a0) * i / steps;
          const qx = i === steps ? tx : cx + r * Math.cos(a), qy = i === steps ? ty : cy + r * Math.sin(a);
          emit({ x0: px, y0: py, x1: qx, y1: qy, z, tool, width });
          px = qx; py = qy;
        }
      } else emit({ x0: x, y0: y, x1: tx, y1: ty, z, tool, width });
    }
    x = tx; y = ty;
  }
  // G-code that names no features at all is drawn whole rather than not at all.
  return { segments: sawFeature ? marked : unmarked, layers };
}

/** A command's parameters, as file inspection reads them: letter then number, spaces and a + sign optional. */
function parameterWords(text: string): Map<string, number> {
  const words = new Map<string, number>();
  let rest = text.trim();
  while (rest) {
    const token = /^([A-Z])\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))?/.exec(rest);
    if (!token) break;
    if (token[2] !== undefined && !words.has(token[1])) words.set(token[1], Number(token[2]));
    rest = rest.slice(token[0].length).trimStart();
  }
  return words;
}

/** An arc's centre from I/J (offsets from the start) or R (radius; negative takes the longer way round). */
export function arcCentre(x: number, y: number, tx: number, ty: number, clockwise: boolean, i?: number, j?: number, r?: number): [number, number] | undefined {
  if (i !== undefined || j !== undefined) return [x + (i ?? 0), y + (j ?? 0)];
  if (r === undefined || r === 0 || (tx === x && ty === y)) return undefined;
  const dx = tx - x, dy = ty - y, chord = Math.hypot(dx, dy);
  if (chord > 2 * Math.abs(r) + 1e-9) return undefined;
  const h = Math.sqrt(Math.max(0, r * r - (chord / 2) ** 2));
  const mx = (x + tx) / 2, my = (y + ty) / 2;
  // Which side of the chord the centre lies on: clockwise short arcs keep it to the right of the travel.
  const side = (clockwise ? -1 : 1) * (r > 0 ? 1 : -1);
  return [mx - side * h * dy / chord, my + side * h * dx / chord];
}

/** The top and bed-side pictures of one plate's G-code. `colours` are the project's filament colours by slot. */
export function renderPrintPreview(gcode: string, colours: unknown[] = []): PrintPreview | undefined {
  const { segments, layers } = extrusionSegments(gcode);
  if (!segments.length) return undefined;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const s of segments) {
    minX = Math.min(minX, s.x0, s.x1); maxX = Math.max(maxX, s.x0, s.x1);
    minY = Math.min(minY, s.y0, s.y1); maxY = Math.max(maxY, s.y0, s.y1);
    minZ = Math.min(minZ, s.z); maxZ = Math.max(maxZ, s.z);
  }
  const margin = 2;
  minX -= margin; minY -= margin; maxX += margin; maxY += margin;
  const span = Math.max(maxX - minX, maxY - minY);
  // Fine enough for 0.3 mm ruler ticks (at least 4 px/mm) whenever the plate's drawn area allows.
  const ppm = Math.min(8, Math.max(1, MAX_PIXELS / span));
  const width = Math.max(1, Math.ceil((maxX - minX) * ppm)), height = Math.max(1, Math.ceil((maxY - minY) * ppm));
  const parsedPalette = new Map<number, [number, number, number]>();
  const palette = (tool: number): [number, number, number] => {
    let rgb = parsedPalette.get(tool);
    if (!rgb) {
      rgb = parseColour(colours[tool]) ?? [40, 40, 40];
      parsedPalette.set(tool, rgb);
    }
    return rgb;
  };
  const used = new Set<number>();
  const pixels = width * height;
  const topDepth = new Float32Array(pixels).fill(-Infinity);
  const bedDepth = new Float32Array(pixels).fill(Infinity);
  const topTool = new Int16Array(pixels).fill(-1);
  const bedTool = new Int16Array(pixels).fill(-1);
  for (const s of segments) {
    used.add(s.tool);
    const ax = (s.x0 - minX) * ppm, ay = (maxY - s.y0) * ppm, bx = (s.x1 - minX) * ppm, by = (maxY - s.y1) * ppm;
    // Each line at its extrusion width, so a surface's lines meet as they do on the part.
    const radius = Math.max(0.5, s.width * ppm / 2), r2 = radius * radius, reach = Math.ceil(radius);
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(0.5, radius / 2)));
    const sz = Math.fround(s.z);
    for (let i = 0; i <= steps; i++) {
      const cx = ax + (bx - ax) * i / steps, cy = ay + (by - ay) * i / steps;
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        if (dx * dx + dy * dy > r2) continue;
        const px = Math.floor(cx + dx), py = Math.floor(cy + dy);
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const k = py * width + px;
        if (sz >= topDepth[k]) { topDepth[k] = sz; topTool[k] = s.tool; }
        if (sz <= bedDepth[k]) { bedDepth[k] = sz; bedTool[k] = s.tool; }
      }
    }
  }
  const renderView = (top: boolean, depth: Float32Array, toolAt: Int16Array) => {
    const rgb = new Uint8Array(pixels * 3);
    const zRange = Math.max(1e-6, maxZ - minZ);
    for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) {
      // The bed side is the part turned over top to bottom, so its text reads as it will on the part.
      const sy = top ? py : height - 1 - py;
      const k = sy * width + px, o = (py * width + px) * 3, t = toolAt[k];
      if (t < 0) { rgb[o] = BACKGROUND[0]; rgb[o + 1] = BACKGROUND[1]; rgb[o + 2] = BACKGROUND[2]; continue; }
      const [r, g, b] = palette(t);
      // Height shading, toward white so it shows on dark filament too: on the top view the highest
      // lines (raised tabs, top surfaces) are lightest; on the bed side the face on the bed is.
      const h = (depth[k] - minZ) / zRange, lift = 0.4 * (top ? h : 1 - h);
      rgb[o] = Math.round(r + (255 - r) * lift);
      rgb[o + 1] = Math.round(g + (255 - g) * lift);
      rgb[o + 2] = Math.round(b + (255 - b) * lift);
    }
    return encodePng(width, height, rgb).toString("base64");
  };
  const top = renderView(true, topDepth, topTool), bed = renderView(false, bedDepth, bedTool);
  return {
    views: [
      { name: "top", label: "Top, as it sits on the bed", png_base64: top, width, height },
      { name: "bed_side", label: "Bed side, turned over toward you", png_base64: bed, width, height },
    ],
    mm_per_pixel: Math.round(1e6 / ppm) / 1e6,
    extent_mm: [minX, minY, maxX, maxY].map(v => Math.round(v * 100) / 100) as [number, number, number, number],
    layers,
    filaments_used: [...used].sort((a, b) => a - b),
  };
}

/** The preview of one plate of a sliced .3mf or a .gcode file, or undefined when it has no extruding moves. */
export async function previewPrintFile(source: { gcode: string; projectColours?: unknown[] }): Promise<PrintPreview | undefined> {
  let colours = source.projectColours;
  if (!colours?.length) {
    // A bare .gcode file carries its colours in its header: "; filament_colour = #000000;#FFFFFF".
    const header = /^\s*;\s*filament_colou?r\s*[=:]\s*(.+)$/im.exec(source.gcode);
    colours = header ? header[1].split(/[;,]/).map(v => v.trim()) : [];
  }
  return renderPrintPreview(source.gcode, colours);
}
