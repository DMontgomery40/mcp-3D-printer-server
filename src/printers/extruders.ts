/**
 * V2 extruder report decoding (H2D, H2D Pro, H2C, X2D, and single-nozzle V2
 * reports), as Bambu Studio v02.09.02.62 reads them in
 * DevExtruderSystem.cpp ParseV2_0. device.extruder.state holds the active
 * extruder's id in bits 4-7. Each device.extruder.info entry holds its id,
 * which DevDefs.h names MAIN_EXTRUDER_ID (0, the right nozzle) and
 * DEPUTY_EXTRUDER_ID (1, the left nozzle), and a packed temp: the current
 * temperature in the low 16 bits and the target in the high 16. Pure and
 * display only: never a safety decision.
 */
import { AMS_3H, h3cTrayIndex, isH3cExternal } from "../ams-rack.js";
import { finiteNumber } from "../safety/printer-state.js";

export type NozzleTemperature = {
  /** Bambu Studio's extruder id: 0 is the right/main nozzle, 1 the left/deputy nozzle. */
  id: 0 | 1;
  nozzle: "main" | "deputy";
  actual: number;
  target: number;
  /** The nozzle device.extruder.state names as the current one. */
  active: boolean;
};

export function unsigned32(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && Number.isInteger(number) && number >= 0 && number <= 0xffffffff ? number : undefined;
}

/** Packed uint32 temperature: current in the low 16 bits, target in the high 16. */
export function packedTemperature(value: unknown): { actual: number; target: number } | undefined {
  const temp = unsigned32(value);
  return temp !== undefined ? { actual: temp & 0xffff, target: temp >>> 16 } : undefined;
}

function extruderBlock(raw: Record<string, any> | undefined): { info: any[]; current: number } | undefined {
  const extruder = raw?.device?.extruder;
  const state = unsigned32(extruder?.state);
  if (!Array.isArray(extruder?.info) || state === undefined) return undefined;
  return { info: extruder.info, current: (state >>> 4) & 0xf };
}

/**
 * The active extruder of a V2 report: device.extruder.state bits 4-7 name its
 * id. Returns undefined when state is missing/invalid or when info does not
 * hold a unique entry for that id.
 */
export function activeExtruder(raw: Record<string, any> | undefined): Record<string, any> | undefined {
  const block = extruderBlock(raw);
  if (!block) return undefined;
  const matches = block.info.filter((entry: any) => finiteNumber(entry?.id) === block.current);
  return matches.length === 1 ? matches[0] : undefined;
}

/** The AMS-3H tray or external spool in use. H3C tray_now can lag behind a tool change. A reported unload also supersedes it. */
export function activeRackTray(raw: Record<string, any>): number | undefined {
  const snow = unsigned32(activeExtruder(raw)?.snow);
  if (snow !== undefined) {
    const unit = (snow >> 8) & 0xff, slot = snow & 0xff;
    // An external spool has the single slot 0. Slot 0xff is none, even with a spool's number above it.
    return isH3cExternal(unit) && slot === 0 ? unit : h3cTrayIndex(unit, slot);
  }
  const local = finiteNumber(raw.ams?.tray_now);
  return local === undefined ? undefined : h3cTrayIndex(AMS_3H, local);
}

/** Active extruder's packed current and target temperature, if reported cleanly. */
export function activeNozzleTemperature(raw: Record<string, any> | undefined): { actual: number; target: number } | undefined {
  return packedTemperature(activeExtruder(raw)?.temp);
}

/**
 * One entry per nozzle, main first, when the report describes exactly the two
 * nozzles Bambu Studio knows. Anything else returns undefined rather than a
 * partial or guessed list: a single-nozzle report (H2S, P2S) is already
 * covered by temperatures.nozzle, and an id other than 0 or 1 is a layout this
 * decoder has no source for.
 */
export function nozzleTemperatures(raw: Record<string, any> | undefined): NozzleTemperature[] | undefined {
  const block = extruderBlock(raw);
  if (!block || block.info.length !== 2) return undefined;
  const nozzles: NozzleTemperature[] = [];
  for (const entry of block.info) {
    const id = finiteNumber(entry?.id);
    const decoded = packedTemperature(entry?.temp);
    if ((id !== 0 && id !== 1) || decoded === undefined || nozzles.some(nozzle => nozzle.id === id)) return undefined;
    nozzles.push({
      id,
      nozzle: id === 0 ? "main" : "deputy",
      actual: decoded.actual,
      target: decoded.target,
      active: id === block.current,
    });
  }
  return nozzles.sort((a, b) => a.id - b.id);
}
