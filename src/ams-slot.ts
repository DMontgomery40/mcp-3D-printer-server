/**
 * set_ams_slot: declare which filament an AMS slot or external spool holds, over the LAN MQTT
 * `ams_filament_setting` command, as Bambu Studio's "edit filament" dialog does for a slot
 * without RFID (MachineObject::command_ams_filament_settings, DeviceManager.cpp).
 *
 * This module is pure: it validates a request, builds the wire payload and compares the
 * printer's next report with what was sent. The printer path lives in BambuImplementation.setAmsSlot.
 *
 * A declaration only records what the caller said. It does not prove what is physically loaded.
 */
import { AMS_3H, h3cTrayIndex } from "./ams-rack.js";
import { isDualNozzleModel, normalizeModel, MACHINE_LIMITS, validateTemperature } from "./safety/limits.js";
import { reportedAt, trayIdNumber } from "./counterpart/tray-presence.js";

export const AMS_SLOT_DECLARATION_NOTE =
  "Manual declaration: the printer stores what was sent. Without RFID it does not prove which filament is physically loaded.";

/** Bambu Studio VIRTUAL_TRAY_MAIN_ID / VIRTUAL_TRAY_DEPUTY_ID. */
const EXTERNAL_MAIN = 255;
const EXTERNAL_DEPUTY = 254;

export type AmsSlotTarget =
  | { kind: "ams"; amsId: number; trayId: number }
  | { kind: "external"; nozzle?: "main" | "deputy" };

export interface AmsSlotFilament {
  trayInfoIdx: string;
  trayType: string;
  settingId: string;
  /** RRGGBBAA, upper case. */
  color: string;
  tempMin: number;
  tempMax: number;
}

/** Fields read from a resolved slicer filament profile. */
export interface FilamentProfileFields {
  filamentId?: string;
  filamentType?: string;
  settingId?: string;
  tempLow?: number;
  tempHigh?: number;
}

export interface AmsSlotRequest {
  target: AmsSlotTarget;
  clear: boolean;
  filament: AmsSlotFilament;
  /** A person's name for the spool, kept by this server (counterpart/manual-spool.ts). The printer never gets it. */
  spoolName?: string;
}

export interface AmsSlotPayload {
  print: {
    command: "ams_filament_setting";
    sequence_id: string;
    ams_id: number;
    slot_id: number;
    tray_id: number;
    tray_info_idx: string;
    setting_id: string;
    tray_color: string;
    nozzle_temp_min: number;
    nozzle_temp_max: number;
    tray_type: string;
  };
}

/** What Studio's reset sends (AMSMaterialsSetting::on_select_reset). */
const CLEARED: AmsSlotFilament = { trayInfoIdx: "", trayType: "", settingId: "", color: "FFFFFF00", tempMin: 0, tempMax: 0 };

function integerIn(value: unknown, label: string, min: number, max: number): number {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}.`);
  }
  return number;
}

/** Parse the slot arguments: ams_id + tray_id, or slot "external" (+ nozzle on dual-nozzle printers). */
export function parseAmsSlotTarget(args: Record<string, unknown>): AmsSlotTarget {
  const external = args.slot === "external";
  if (args.slot !== undefined && !external) throw new Error('slot must be "external" when given; use ams_id and tray_id for AMS slots.');
  if (external) {
    if (args.ams_id !== undefined || args.tray_id !== undefined) throw new Error('Give either slot: "external" or ams_id with tray_id, not both.');
    if (args.nozzle !== undefined && args.nozzle !== "main" && args.nozzle !== "deputy") throw new Error('nozzle must be "main" or "deputy".');
    return { kind: "external", ...(args.nozzle ? { nozzle: args.nozzle as "main" | "deputy" } : {}) };
  }
  if (args.nozzle !== undefined) throw new Error('nozzle applies only to slot: "external" on dual-nozzle printers.');
  if (args.ams_id === undefined || args.tray_id === undefined) throw new Error('Missing slot: give ams_id and tray_id, or slot: "external".');
  const amsId = typeof args.ams_id === "string" && args.ams_id.trim() !== "" ? Number(args.ams_id) : args.ams_id;
  if (typeof amsId !== "number" || !Number.isInteger(amsId) || !((amsId >= 0 && amsId <= 3) || amsId === AMS_3H || (amsId >= 128 && amsId <= 135))) {
    throw new Error("ams_id must be an AMS unit from 0 to 3, AMS-3H unit 32, or an AMS-HT unit from 128 to 135.");
  }
  const trayId = integerIn(args.tray_id, "tray_id", 0, amsId === AMS_3H ? 8 : amsId >= 128 ? 0 : 3);
  return { kind: "ams", amsId, trayId };
}

/** "#RRGGBB", "RRGGBB" or with alpha -> "RRGGBBAA" (alpha FF when not given). */
export function normalizeTrayColor(value: unknown): string {
  if (typeof value !== "string") throw new Error("color must be a hex string like #808080.");
  const hex = value.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) throw new Error("color must be #RRGGBB or #RRGGBBAA.");
  return (hex.length === 6 ? `${hex}FF` : hex).toUpperCase();
}

/** A spool name as a person typed it: one line of 1 to 128 characters, without the space around it. */
export function readSpoolName(value: unknown): string {
  const name = typeof value === "string" && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffe\uffff]/.test(value) ? value.trim() : "";
  if (!name || name.length > 128) throw new Error("spool_name must be a single line of 1 to 128 characters.");
  return name;
}

/**
 * Build the filament fields from a resolved profile and/or explicit arguments. Explicit
 * arguments win over the profile. Use the identified machine ceiling. Without model evidence preserve the legacy 300 °C maximum.
 */
export function buildAmsSlotRequest(args: Record<string, unknown>, profile?: FilamentProfileFields, machine?: string): AmsSlotRequest {
  const target = parseAmsSlotTarget(args);
  if (args.clear !== undefined && typeof args.clear !== "boolean") throw new Error("clear must be a boolean.");
  if (args.clear === true) {
    for (const key of ["filament_profile", "tray_info_idx", "tray_type", "color", "nozzle_temp_min", "nozzle_temp_max", "spool_name"]) {
      if (args[key] !== undefined) throw new Error(`clear: true resets the slot; do not also pass ${key}.`);
    }
    return { target, clear: true, filament: { ...CLEARED } };
  }

  if (args.tray_info_idx !== undefined && typeof args.tray_info_idx !== "string") {
    throw new Error("tray_info_idx must be a filament id such as GFL00.");
  }
  if (args.tray_type !== undefined && typeof args.tray_type !== "string") {
    throw new Error("tray_type must be a filament type such as PLA or PETG.");
  }
  const trayInfoIdx = String(args.tray_info_idx ?? profile?.filamentId ?? "").trim();
  const trayType = String(args.tray_type ?? profile?.filamentType ?? "").trim();
  if (!trayInfoIdx || !trayType) {
    throw new Error("Give filament_profile (a Bambu filament profile name), or tray_info_idx with tray_type, or clear: true.");
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(trayInfoIdx)) throw new Error("tray_info_idx must be a filament id such as GFL00.");
  if (!/^[A-Za-z0-9+_ -]{1,32}$/.test(trayType)) throw new Error("tray_type must be a filament type such as PLA or PETG.");
  if (args.color === undefined) throw new Error("color is required (#RRGGBB): it is part of how slicers match a slot.");
  const color = normalizeTrayColor(args.color);

  const model = normalizeModel(machine);
  const limit = model ? MACHINE_LIMITS[model].nozzle : 300;
  const tempMin = integerIn(args.nozzle_temp_min ?? profile?.tempLow, "nozzle_temp_min", 1, limit);
  const tempMax = integerIn(args.nozzle_temp_max ?? profile?.tempHigh, "nozzle_temp_max", 1, limit);
  if (tempMax > 300) validateTemperature("nozzle",tempMax,model!,[trayType]);
  if (tempMin > tempMax) throw new Error("nozzle_temp_min must not be above nozzle_temp_max.");
  // A hand-given filament id carries the profile's setting id only when it is that profile's own filament id.
  const settingId = args.tray_info_idx === undefined || trayInfoIdx === profile?.filamentId ? String(profile?.settingId ?? "") : "";
  const spoolName = args.spool_name === undefined ? undefined : readSpoolName(args.spool_name);
  return { target, clear: false, filament: { trayInfoIdx, trayType, settingId, color, tempMin, tempMax }, ...(spoolName ? { spoolName } : {}) };
}

/** Wire ids for the target. External trays follow Studio: tray_id is always 254; ams_id picks the nozzle. */
export function amsSlotWireIds(target: AmsSlotTarget, model: string): { ams_id: number; slot_id: number; tray_id: number; report_tray: number } {
  if (normalizeModel(model) === "h3c" || (target.kind === "ams" && target.amsId === AMS_3H)) {
    const tray = target.kind === "ams" ? h3cTrayIndex(target.amsId, target.trayId) : undefined;
    if (normalizeModel(model) !== "h3c" || target.kind !== "ams" || tray === undefined)
      throw new Error("H3C requires AMS-3H unit 32 and a local tray from 0 to 8.");
    return {ams_id: AMS_3H, slot_id: target.trayId, tray_id: target.trayId, report_tray: tray};
  }
  if (target.kind === "ams") {
    const absolute = target.amsId >= 128 ? target.amsId : target.amsId * 4 + target.trayId;
    return { ams_id: target.amsId, slot_id: target.trayId, tray_id: target.trayId, report_tray: absolute };
  }
  if (isDualNozzleModel(model)) {
    if (!target.nozzle) throw new Error('This printer has two nozzles: pass nozzle "main" (right) or "deputy" (left) with slot: "external".');
    const amsId = target.nozzle === "main" ? EXTERNAL_MAIN : EXTERNAL_DEPUTY;
    return { ams_id: amsId, slot_id: 0, tray_id: EXTERNAL_DEPUTY, report_tray: amsId };
  }
  if (target.nozzle) throw new Error("nozzle applies only to dual-nozzle printers.");
  return { ams_id: EXTERNAL_MAIN, slot_id: 0, tray_id: EXTERNAL_DEPUTY, report_tray: EXTERNAL_DEPUTY };
}

export function buildAmsSlotPayload(request: AmsSlotRequest, model: string, sequenceId: string): AmsSlotPayload {
  const ids = amsSlotWireIds(request.target, model);
  const f = request.filament;
  // The observed machine, not only the configured serial, must support a high-temperature declaration.
  if (f.tempMax > 300) validateTemperature("nozzle", f.tempMax, model, [f.trayType]);
  return {
    print: {
      command: "ams_filament_setting",
      sequence_id: sequenceId,
      ams_id: ids.ams_id,
      slot_id: ids.slot_id,
      tray_id: ids.tray_id,
      tray_info_idx: f.trayInfoIdx,
      setting_id: f.settingId,
      tray_color: f.color,
      nozzle_temp_min: f.tempMin,
      nozzle_temp_max: f.tempMax,
      tray_type: f.trayType,
    },
  };
}

/** The tray as a report shows it, or undefined when the report does not carry it. Presence is not required. */
export function reportedAmsSlot(raw: Record<string, any>, target: AmsSlotTarget, model: string): Record<string, any> | undefined {
  if (target.kind === "ams") {
    const unit = reportedAt(raw?.ams?.ams, target.amsId);
    return reportedAt(unit?.tray, target.trayId);
  }
  const { report_tray } = amsSlotWireIds(target, model);
  const slots = raw?.vir_slot;
  if (Array.isArray(slots) && slots.length > 0) {
    if (isDualNozzleModel(model)) return reportedAt(slots, report_tray);
    // A single-nozzle printer can report its only external spool as 254 or 255.
    return slots.length === 1 && [254, 255].includes(trayIdNumber(slots[0]?.id) ?? -1) ? slots[0] : undefined;
  }
  if (isDualNozzleModel(model)) return undefined;
  return raw?.vt_tray && typeof raw.vt_tray === "object" ? raw.vt_tray : undefined;
}

export interface ReportedFilament {
  tray_info_idx: string;
  tray_type: string;
  tray_color: string;
  nozzle_temp_min: number;
  nozzle_temp_max: number;
}

export function describeReportedSlot(tray: Record<string, any>): ReportedFilament {
  return {
    tray_info_idx: String(tray.tray_info_idx ?? ""),
    tray_type: String(tray.tray_type ?? ""),
    tray_color: String(tray.tray_color ?? "").toUpperCase(),
    nozzle_temp_min: Number(tray.nozzle_temp_min ?? 0) || 0,
    nozzle_temp_max: Number(tray.nozzle_temp_max ?? 0) || 0,
  };
}

/** Field names whose reported value differs from what was sent. Empty means the printer took it. */
export function amsSlotDifferences(sent: AmsSlotFilament, reported: ReportedFilament, clear: boolean): string[] {
  const differences: string[] = [];
  if (reported.tray_info_idx !== sent.trayInfoIdx) differences.push("tray_info_idx");
  if (reported.tray_type !== sent.trayType) differences.push("tray_type");
  // A cleared slot reports no colour on some firmware; a set slot must echo the colour (alpha may be dropped).
  if (!clear && reported.tray_color.slice(0, 6) !== sent.color.slice(0, 6)) differences.push("tray_color");
  if (!clear || reported.nozzle_temp_min !== 0 || reported.nozzle_temp_max !== 0) {
    if (reported.nozzle_temp_min !== sent.tempMin) differences.push("nozzle_temp_min");
    if (reported.nozzle_temp_max !== sent.tempMax) differences.push("nozzle_temp_max");
  }
  return differences;
}

/** Read the fields set_ams_slot uses from a flattened slicer filament profile. */
export function filamentProfileFields(flat: Record<string, unknown>): FilamentProfileFields {
  const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
  const number = (value: unknown) => {
    const parsed = Number(first(value));
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const text = (value: unknown) => (typeof first(value) === "string" ? String(first(value)) : undefined);
  return {
    filamentId: text(flat.filament_id),
    filamentType: text(flat.filament_type),
    settingId: text(flat.setting_id),
    tempLow: number(flat.nozzle_temperature_range_low),
    tempHigh: number(flat.nozzle_temperature_range_high),
  };
}
