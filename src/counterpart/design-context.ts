/**
 * counterpart_design_context (ported from bambu-printer-mcp): compact facts a design worker can use, such as build
 * volume, heater limits, installed nozzles, feed capacity and the spools a printer reported. A design hint, never
 * evidence for printing: print tools re-read the printer themselves. No serials, addresses, credentials, filesystem
 * paths, raw reports or job details are returned.
 */
import { MACHINE_LIMITS, isDualNozzleModel, normalizeModel } from "../safety/limits.js";
import { reportedNozzles } from "../safety/printer-state.js";
import { feedFromBambuReport } from "../slicer/filament-feed.js";
import { filamentOpacity, normalizeFilamentColour } from "../slicer/filament-presets.js";
import { COUNTERPART_CONTRACT, type FilamentSlot } from "./contract.js";

export type DesignInventory = "unknown" | "partial" | "reported";
export interface DesignTool { id: number; diameterMm: number; type?: string; flow?: string }
export interface DesignSpool { slot: number; feed: string; label?: string; name?: string; material?: string; colour?: string; opacity?: "opaque" | "translucent" | "clear" }
export interface DesignContext {
  contract: typeof COUNTERPART_CONTRACT;
  model?: string;
  inventory: DesignInventory;
  observedAt?: string;
  volumeMm?: [number, number, number];
  maxC?: { nozzle: number; bed: number; chamber: number };
  /** What this server's slicing route supports, not a hardware limit: every part of one slice uses one nozzle diameter. */
  slicing?: { mixedNozzleDiameters: boolean };
  amsSlots?: number;
  externalHolders?: number;
  tools?: DesignTool[];
  loaded?: DesignSpool[];
}

/** The tray fields a Bambu inventory supplies (PrinterFilamentTray). */
interface Tray {
  slot: number | null; ams_id: number | null; loaded: boolean; tray_type: string | null;
  label: string | null; tray_color: string | null; spool_name: string | null;
}

/** A printer-supplied string as one short line: control and format characters would reach a model prompt. */
export const boundedText = (value: unknown, max = 80): string | undefined =>
  typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max) || undefined : undefined;

const hexColour = (value: unknown): string | undefined =>
  typeof value === "string" ? normalizeFilamentColour(value) ?? undefined : undefined;

/** Installed nozzles from a Bambu report. Unreliable telemetry is unknown, never a guessed 0.4 mm. */
export function reportedTools(raw: Record<string, any>, model: string): DesignTool[] {
  try {
    return reportedNozzles(raw, model)
      .filter(({ index, diameter }) => diameter > 0 && diameter <= 2 && index < 16)
      .map(({ index, diameter, type, flow }) => ({ id: index, diameterMm: diameter, ...(type ? { type } : {}),
        ...(flow && /^[a-z0-9]{1,24}$/.test(flow) ? { flow } : {}) }))
      .sort((a, b) => a.id - b.id);
  } catch {
    return [];
  }
}

/**
 * A Bambu printer's design facts. `model` is returned as given (counterpart_printer_info's model), and its normalized
 * value chooses the machine limits. Without a fresh observation the inventory is unknown.
 */
export function bambuDesignContext(model: string | undefined, observation?: {
  raw: Record<string, any>; receivedAt: number; trays: Tray[];
}): DesignContext {
  const key = normalizeModel(model);
  const limits = key ? MACHINE_LIMITS[key] : undefined;
  const label = boundedText(model, 96);
  const base: DesignContext = {
    contract: COUNTERPART_CONTRACT,
    ...(label ? { model: label } : {}),
    inventory: "unknown",
    ...(limits ? { volumeMm: [...limits.volume] as [number, number, number],
      maxC: { nozzle: limits.nozzle, bed: limits.bed, chamber: limits.chamber },
      // slice_stl loads one machine preset for one nozzle_diameter, so nozzles of different diameters are never mixed.
      slicing: { mixedNozzleDiameters: false } } : {}),
  };
  if (!key || !limits || !observation) return base;
  const { raw, receivedAt, trays } = observation;
  const feed = feedFromBambuReport(raw, true, isDualNozzleModel(key));
  const tools = reportedTools(raw, key);
  const loaded = trays.flatMap((tray): DesignSpool[] => {
    if (tray.slot === null || !tray.loaded) return [];
    // An AMS HT unit (id 128 and up, one tray) is addressed by its unit id; external spools are 254 and 255.
    const slot = tray.ams_id !== null && tray.ams_id >= 128 ? tray.ams_id : tray.slot;
    const material = boundedText(tray.tray_type), name = boundedText(tray.spool_name), place = boundedText(tray.label);
    const colour = hexColour(tray.tray_color);
    const opacity = filamentOpacity(tray.tray_color, name ?? material);
    return [{ slot, feed: slot >= 254 ? "external" : "ams", ...(place ? { label: place } : {}),
      ...(material ? { material } : {}), ...(name && name !== material ? { name } : {}), ...(colour ? { colour } : {}),
      ...(opacity !== "opaque" ? { opacity } : {}) }];
  }).slice(0, 64);
  return {
    ...base, observedAt: new Date(receivedAt).toISOString(), inventory: feed.known ? "reported" : "partial",
    ...(feed.known ? { amsSlots: feed.ams_slots } : {}), externalHolders: feed.external,
    ...(tools.length ? { tools } : {}), loaded,
  };
}

const CEILINGS = { nozzle: "PRINTER_MAX_NOZZLE_TEMP", bed: "PRINTER_MAX_BED_TEMP", chamber: "PRINTER_MAX_CHAMBER_TEMP" } as const;

/**
 * Heater limits for another printer type, only when the operator configured all three ceilings. The built-in
 * defaults are this server's safety caps, not the printer's, so they are never presented as its limits.
 */
export function configuredHeaterLimits(env: NodeJS.ProcessEnv = process.env, ceilings: () => { nozzle: number; bed: number; chamber: number }): DesignContext["maxC"] {
  if (Object.values(CEILINGS).some(name => !env[name]?.trim())) return undefined;
  try {
    const { nozzle, bed, chamber } = ceilings();
    return { nozzle: Math.floor(nozzle), bed: Math.floor(bed), chamber: Math.floor(chamber) };
  } catch {
    return undefined; // an invalid ceiling refuses heating elsewhere; here it is simply unknown
  }
}

/** What a non-Bambu printer's own configuration reports about its machine (its printer profile or firmware config). */
export interface GenericDesignFacts { volumeMm?: [number, number, number]; nozzleDiameterMm?: number }

/** A single-extruder printer's design facts: identity and configuration it reported, and its active spool. */
export function genericDesignContext(input: {
  maxC?: DesignContext["maxC"];
  observedAt?: number;
  model?: string;
  facts?: GenericDesignFacts;
  slots?: FilamentSlot[];
}): DesignContext {
  const { maxC, observedAt, facts, slots } = input;
  const model = boundedText(input.model, 96);
  const volume = facts?.volumeMm?.every(value => Number.isFinite(value) && value > 0 && value <= 10_000) ? facts.volumeMm : undefined;
  const nozzle = facts?.nozzleDiameterMm;
  const known = (slots ?? []).filter(slot => slot.source !== "unknown" && boundedText(slot.material));
  const loaded = known.map((slot): DesignSpool => {
    const material = boundedText(slot.material), name = boundedText(slot.name), colour = hexColour(slot.color);
    const opacity = filamentOpacity(slot.color, name ?? material);
    // The one fixed feed of a single-extruder printer, numbered as a Bambu external spool.
    return { slot: 254, feed: "external", label: "Spool", ...(material ? { material } : {}),
      ...(name && name !== material ? { name } : {}), ...(colour ? { colour } : {}),
      ...(opacity !== "opaque" ? { opacity } : {}) };
  }).slice(0, 64);
  const inventory: DesignInventory = !slots?.length || !known.length ? "unknown"
    : known.length === slots.length && loaded.every(spool => spool.colour) ? "reported" : "partial";
  return {
    contract: COUNTERPART_CONTRACT,
    ...(model ? { model } : {}),
    inventory,
    ...(observedAt !== undefined && inventory !== "unknown" ? { observedAt: new Date(observedAt).toISOString() } : {}),
    ...(volume ? { volumeMm: [...volume] as [number, number, number] } : {}),
    ...(maxC ? { maxC } : {}),
    ...(nozzle !== undefined && Number.isFinite(nozzle) && nozzle > 0 && nozzle <= 2 ? { tools: [{ id: 0, diameterMm: nozzle }] } : {}),
    ...(inventory !== "unknown" ? { externalHolders: 1, loaded } : {}),
  };
}

const text = { type: "string" }, integer = { type: "integer", minimum: 0, maximum: 4095 };
export const DESIGN_CONTEXT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    contract: { type: "string", const: COUNTERPART_CONTRACT },
    model: text,
    inventory: { type: "string", enum: ["unknown", "partial", "reported"] },
    observedAt: { type: "string", description: "When the printer reported the inventory (ISO 8601). Older than 30 s is stale." },
    volumeMm: { type: "array", items: { type: "number", exclusiveMinimum: 0 }, minItems: 3, maxItems: 3 },
    maxC: { type: "object", properties: { nozzle: integer, bed: integer, chamber: integer }, required: ["nozzle", "bed", "chamber"] },
    slicing: { type: "object", properties: { mixedNozzleDiameters: { type: "boolean" } }, required: ["mixedNozzleDiameters"] },
    amsSlots: integer,
    externalHolders: integer,
    tools: { type: "array", items: { type: "object", properties: { id: integer, diameterMm: { type: "number" }, type: text, flow: text },
      required: ["id", "diameterMm"] } },
    loaded: { type: "array", maxItems: 64, items: { type: "object", properties: { slot: integer, feed: text, label: text, material: text, name: text,
      colour: { type: "string", pattern: "^#[0-9A-F]{6}([0-9A-F]{2})?$" },
      opacity: { type: "string", enum: ["opaque", "translucent", "clear"] } }, required: ["slot", "feed"] } },
  },
  required: ["contract", "inventory"],
} as const;
