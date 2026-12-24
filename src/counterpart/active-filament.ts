import { AMS_3H, h3cRackSlot, h3cTrayLabel, isH3cExternal } from "../ams-rack.js";
import { activeExtruder, activeRackTray, unsigned32 } from "../printers/extruders.js";
import { isDualNozzleModel, modelSpelling, normalizeModel } from "../safety/limits.js";
import { bambuTrayLabel, NO_COLOUR_NAMES, spoolIdentity, type ColourNames, type SpoolIdentity } from "./spool-identity.js";
import { hasSpoolTag, trayIdNumber, trayPresent, trayReading } from "./tray-presence.js";

type Report = Record<string, any>;
export type ActiveFilament = { slot: string; label?: string; material?: string; color?: string } & Partial<SpoolIdentity>;

function one(items: unknown, id: number): Report | undefined {
  if (!Array.isArray(items)) return;
  const found = items.filter(item => trayIdNumber(item?.id) === id);
  return found.length === 1 ? found[0] : undefined;
}

export function usesAms3h(raw: Report, model: string | undefined): boolean {
  return modelSpelling(model ?? "") === "h3c" || one(raw.ams?.ams, AMS_3H) !== undefined;
}

/** Numeric slot for printer operations, Studio label for display. Never borrow a neighbouring tray. */
export function activeFeed(raw: Report, model = "") {
  const ams = raw.ams, rack = usesAms3h(raw, model);
  const dual = normalizeModel(model) ? isDualNozzleModel(model) : (Array.isArray(raw.device?.extruder?.info) && raw.device.extruder.info.length > 1);
  const active = activeExtruder(raw), snow = unsigned32(active?.snow);
  // A V2 update can contain only the parked extruder. The old tray_now may refer to its spool.
  if (!active && (dual || (rack && raw.device?.extruder !== undefined))) return;
  if (active && (snow === 0xffff || (snow === undefined && (dual || active.snow !== undefined)))) return;
  let unit: number, local: number, slot: number, external: boolean;
  if (rack) {
    const index = activeRackTray(raw);
    if (index === undefined) return;
    slot = index;
    ({ams_id: unit, slot_id: local} = h3cRackSlot(index));
    external = isH3cExternal(index);
  } else {
    if (snow !== undefined) {
      unit = (snow >> 8) & 255;
      local = snow & 255;
      if (local === 255) return;
    } else {
      const index = trayIdNumber(ams?.tray_now);
      if (index === undefined || index >= 255) return;
      unit = index >= 128 ? index : Math.floor(index / 4);
      local = index === 254 ? 0 : index % 4;
    }
    external = unit === 254 || unit === 255;
    if (external && local !== 0) return;
    if (!external && !(unit <= 3 && local <= 3) && !(unit >= 128 && unit <= 135)) return;
    slot = external && !dual ? 254 : unit >= 128 ? unit : unit * 4 + local;
  }
  return {slot, unit, local, external, dual, rack};
}

export function activeSpool(raw: Report, model: string, serial?: string, names: ColourNames = NO_COLOUR_NAMES): ActiveFilament | undefined {
  const location = activeFeed(raw, model);
  if (!location) return;
  const {slot, unit, external, dual, rack} = location, ams = raw.ams;
  let {local} = location;
  let tray: Report | undefined;
  if (external) {
    const virtual = Array.isArray(raw.vir_slot) ? raw.vir_slot : [];
    if (rack || dual) tray = one(virtual, unit);
    else if (virtual.length === 1 && [254, 255].includes(trayIdNumber(virtual[0]?.id) ?? -1)) tray = virtual[0];
    else if (!virtual.length) tray = raw.vt_tray;
  } else {
    const trays = one(ams?.ams, unit)?.tray;
    if (unit >= 128 && Array.isArray(trays) && trays.length === 1 && trayIdNumber(trays[0]?.id) === 0) local = 0;
    tray = one(trays, local);
  }
  const position = {slot: external && !rack && !dual ? "ext" : String(slot)};
  const identity = tray && spoolIdentity(tray, {serial, ams, unit, local, slot, external}, names);
  if (!tray || (!external && (trayPresent(ams, unit, local) === false || trayReading(ams, unit, local, hasSpoolTag(tray))))) return position;
  const material = typeof tray.tray_type === "string" ? tray.tray_type.trim().slice(0, 64) : "";
  if (!material) return position;
  const label = rack ? h3cTrayLabel(slot) : !external ? bambuTrayLabel(unit, local)
    : !dual ? "External" : slot === 255 ? "Right external" : "Left external";
  const color = typeof tray.tray_color === "string" && /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(tray.tray_color)
    ? "#" + tray.tray_color.replace(/^#/, "").slice(0, 6).toUpperCase() : undefined;
  return {...position, label, material, ...(color ? {color} : {}), ...identity};
}
