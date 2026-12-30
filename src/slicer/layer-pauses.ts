import fs from "node:fs";
import type JSZip from "jszip";
import { inspectSafe3mfFile } from "../safety/archive.js";

let cachedJSZip: typeof JSZip | undefined;
async function loadJSZip(): Promise<typeof JSZip> {
  if (!cachedJSZip) cachedJSZip = (await import("jszip")).default;
  return cachedJSZip;
}

/**
 * Pause-at-layer for Bambu-compatible slicer CLIs ("Add pause" in Bambu Studio
 * and OrcaSlicer). The slicer writes the machine's own machine_pause_gcode
 * (M400 U1 on Bambu printers) before the chosen layer, so the printer pauses
 * by itself there and waits for Resume; no remote command is involved.
 *
 * The CLI takes these as --load-custom-gcodes <json> (CustomGCode::Info). A
 * project 3MF keeps its own pauses and colour changes in
 * Metadata/custom_gcode_per_layer.xml (Bambu Studio 02.08.02.61 bbs_3mf.cpp:184,
 * written at :8943-8990), which the CLI loads with the project. The JSON
 * replaces that whole map (BambuStudio.cpp:4005-4008), so the plate's own
 * entries are read here and merged in. A pause's print_z must be the exact top
 * of its layer: a height between layers lands on the layer below.
 */

/** CustomGCode::Type, in the order bbs_3mf.cpp writes it as an integer. */
const CUSTOM_GCODE_TYPES = ["ColorChange", "PausePrint", "ToolChange", "Template", "Custom", "Unknown"] as const;
export type CustomGcodeType = (typeof CUSTOM_GCODE_TYPES)[number];

export interface CustomGcodeItem {
  type: CustomGcodeType;
  print_z: number;
  color: string;
  extruder: number;
  extra: string;
}

export interface CustomGcodeInfo {
  mode: string;
  gcodes: CustomGcodeItem[];
}

/** 1-based layer numbers, as Bambu Studio's and OrcaSlicer's preview slider count them. */
export function parsePauseLayers(value: unknown): number[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(/[\s,;]+/).filter(Boolean);
  const layers = raw.map(entry => Number(entry));
  for (const layer of layers) {
    if (!Number.isInteger(layer) || layer < 2) {
      throw new Error(`pause_at_layers takes whole layer numbers of 2 or more (the printer cannot pause before layer 1), not ${JSON.stringify(value)}.`);
    }
  }
  const unique = [...new Set(layers)].sort((a, b) => a - b);
  return unique.length ? unique : undefined;
}

function xmlAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return match ? match[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : undefined;
}

/**
 * The custom G-codes (pauses, colour changes, ...) a project 3MF stores for
 * one plate (1-based), as Bambu Studio and OrcaSlicer save them.
 */
export async function readProjectCustomGcodes(threeMfPath: string, plate = 1): Promise<CustomGcodeInfo | undefined> {
  let zip: JSZip;
  try {
    const JSZip = await loadJSZip();
    zip = await JSZip.loadAsync(await fs.promises.readFile(threeMfPath));
  } catch {
    return undefined;
  }
  const file = zip.file(/^Metadata\/custom_gcode_per_layer\.xml$/i)[0];
  if (!file) return undefined;
  const xml = await file.async("string");
  for (const block of xml.match(/<plate>[\s\S]*?<\/plate>/g) ?? []) {
    const info = /<plate_info\b[^>]*>/.exec(block)?.[0];
    if (Number(info ? xmlAttr(info, "id") : NaN) !== plate) continue;
    const gcodes: CustomGcodeItem[] = [];
    for (const tag of block.match(/<layer\b[^>]*>/g) ?? []) {
      const type = CUSTOM_GCODE_TYPES[Number(xmlAttr(tag, "type"))] ?? "Unknown";
      const printZ = Number(xmlAttr(tag, "top_z"));
      if (!Number.isFinite(printZ)) continue;
      gcodes.push({
        type,
        print_z: printZ,
        color: xmlAttr(tag, "color") ?? "",
        extruder: Number(xmlAttr(tag, "extruder") ?? 1) || 1,
        // Template and Custom keep their G-code text in "extra" (CustomGCode.hpp).
        extra: xmlAttr(tag, "extra") ?? "",
      });
    }
    const modeTag = /<mode\b[^>]*>/.exec(block)?.[0];
    return { mode: (modeTag && xmlAttr(modeTag, "value")) || "SingleExtruder", gcodes };
  }
  return undefined;
}

/** The plate's G-code text inside a sliced 3MF. */
export async function readPlateGcode(threeMfPath: string, plate = 1, allowSinglePlateFallback = false): Promise<string | undefined> {
  const { archive } = await inspectSafe3mfFile(threeMfPath);
  const exact = `Metadata/plate_${plate}.gcode`;
  const plateNames = archive.names().filter(name => /^Metadata\/plate_\d+\.gcode$/.test(name));
  // Never silently return Plate 1 when a different plate was requested, unless the caller
  // explicitly sliced a single plate into a single-plate archive.
  const target = archive.has(exact)
    ? exact
    : (plateNames.length === 1 && (plate === 1 || allowSinglePlateFallback) ? plateNames[0] : undefined);
  const data = target ? await archive.read(target) : undefined;
  return data ? data.toString("utf8") : undefined;
}

/** Each layer's top Z in order, from Studio, Orca or Prusa layer markers. */
export function layerTops(gcode: string): number[] {
  const tops: number[] = [];
  for (const match of gcode.matchAll(/^;[ \t]*(?:Z_HEIGHT|Z):[ \t]*([0-9.]+)[ \t]*\r?$/gm)) tops.push(Number(match[1]));
  return tops;
}

function firstNonSpaceCode(text: string, start: number, end: number): number {
  let i = start;
  while (i < end && text.charCodeAt(i) <= 32) i++;
  return i < end ? text.charCodeAt(i) : -1;
}

function normalizePauseCommand(command: string): string {
  const semi = command.indexOf(";");
  let s = semi >= 0 ? command.slice(0, semi) : command;
  if (s.includes("(")) s = s.replace(/\([^)]*\)/g, " ");
  s = s.trim().toUpperCase();
  if (s.charCodeAt(0) === 78) s = s.replace(/^N\d+\s*/, "");
  if (s.includes("*")) s = s.replace(/\*\d+\s*$/, "").trimEnd();
  return s.replace(/\s+/g, " ");
}

/**
 * A comment can survive a missing printer pause command. Require a real command.
 */
export function isOperatorPause(command: string) {
  const c = firstNonSpaceCode(command, 0, command.length);
  // Empty, ';'-commented, or G-motion lines cannot be an operator pause.
  if (c < 0 || c === 59 || c === 71 || c === 103) return false;
  const code = normalizePauseCommand(command);
  if (!code) return false;
  // M0/M00 S... and P... are timed waits. The machine can start again
  // without an operator, including while a pocket is still being filled.
  if (/^M00?(?: |$)/.test(code)) return !/(?:^| )[PS]\s*[-+]?(?:\d|\.\d)/.test(code);
  return /^(?:M400 U1|M601|M25|PAUSE)(?: |$)/.test(code);
}

function isLayerZMarker(gcode: string, start: number, end: number): boolean {
  if (start >= end || gcode.charCodeAt(start) !== 59) return false;
  let i = start + 1;
  while (i < end && (gcode.charCodeAt(i) === 32 || gcode.charCodeAt(i) === 9)) i++;
  if (i >= end || gcode.charCodeAt(i) !== 90) return false; // 'Z'
  if (gcode.startsWith("Z:", i)) i += 2;
  else if (gcode.startsWith("Z_HEIGHT:", i)) i += 9;
  else return false;
  while (i < end && (gcode.charCodeAt(i) === 32 || gcode.charCodeAt(i) === 9)) i++;
  return i < end && gcode.charCodeAt(i) >= 48 && gcode.charCodeAt(i) <= 57;
}

export function pausedLayers(gcode: string, pauseGcode = "M400 U1"): number[] {
  const paused = new Set<number>();
  let layer = 0;
  const pauseLine = normalizePauseCommand(pauseGcode);
  const hasCustomPause = /^[A-Z_]*PAUSE[A-Z_]*(?: |$)/.test(pauseLine);
  const skipG = !hasCustomPause || pauseLine.charCodeAt(0) !== 71;
  const len = gcode.length;
  let pos = 0;
  while (pos < len) {
    let end = gcode.indexOf("\n", pos);
    const next = end < 0 ? len : end + 1;
    if (end < 0) end = len;
    if (end > pos && gcode.charCodeAt(end - 1) === 13) end--;
    if (gcode.charCodeAt(pos) === 59) {
      if (isLayerZMarker(gcode, pos, end)) layer += 1;
      pos = next;
      continue;
    }
    if (layer > 0) {
      const c = firstNonSpaceCode(gcode, pos, end);
      if (c >= 0 && c !== 59 && !(skipG && (c === 71 || c === 103))) {
        const trimmed = normalizePauseCommand(gcode.slice(pos, end));
        if (isOperatorPause(trimmed) || (hasCustomPause && trimmed === pauseLine)) paused.add(layer);
      }
    }
    pos = next;
  }
  return [...paused].sort((a, b) => a - b);
}

/** The machine_pause_gcode a sliced file was made with (its config block), else Bambu's M400 U1. */
export function machinePauseGcode(gcode: string): string {
  const match = /^; (?:machine_pause_gcode|pause_print_gcode) = (.*)$/m.exec(gcode);
  if (!match?.[1]) return "M400 U1";
  const lines = match[1].split("\\n").map(s => s.trim()).filter(Boolean);
  const operator = lines.find(l => isOperatorPause(l));
  if (operator) return operator;
  const cmd = lines.find(l => !l.startsWith(";"));
  return cmd || "M400 U1";
}

/** Project custom G-codes plus a pause before each requested layer, at that layer's exact top. */
export function customGcodesWithPauses(tops: number[], layers: number[], project?: CustomGcodeInfo): CustomGcodeInfo {
  const total = tops.length;
  const beyond = layers.filter(layer => layer > total);
  if (beyond.length) {
    throw new Error(`This print has ${total} layers, so it cannot pause before layer ${beyond.join(", ")}.`);
  }
  const pauses: CustomGcodeItem[] = layers.map(layer => ({ type: "PausePrint", print_z: tops[layer - 1], color: "", extruder: 1, extra: "" }));
  const conflict = (project?.gcodes ?? []).find(item => item.type !== "PausePrint" && pauses.some(p => Math.abs(p.print_z - item.print_z) < 1e-4));
  if (conflict) {
    throw new Error(`Layer at Z=${conflict.print_z} mm already has a ${conflict.type} custom G-code entry; Bambu Studio supports one custom G-code action per layer Z.`);
  }
  const kept = (project?.gcodes ?? []).filter(item => !(item.type === "PausePrint" && pauses.some(p => Math.abs(p.print_z - item.print_z) < 1e-4)));
  return {
    mode: project?.mode || "SingleExtruder",
    gcodes: [...kept, ...pauses].sort((a, b) => a.print_z - b.print_z),
  };
}
