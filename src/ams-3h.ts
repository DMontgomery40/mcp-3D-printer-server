import { AMS_3H, h3cTrayIndex } from "./ams-rack.js";

// Studio 211e4497: DevFilaSystem.h (DevAmsZone, DryStatus, DrySubStatus),
// DevFilaSystem.cpp (ParseAmsInfo) and DeviceManager.cpp (fun2 bit 5).
const STATES = ["off", "checking", "drying", "cooling", "stopping", "error", "uncontrolled-heat", "testing"];
const PHASES = ["off", "heating", "dehumidifying"];
type Report = Record<string, any>;

export interface RackZone {
  id: number;
  slots: number[];
  trays: number[];
  supportsDrying: boolean;
  temperature?: number;
  humidityPercent?: number;
  dryingState: string;
  dryingPhase: string;
  remainingMinutes?: number;
  blockedReasons?: number[];
  targetTemperature?: number;
  durationHours?: number;
  filament?: string;
}

function decimal(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function hex(value: unknown): bigint | undefined {
  return typeof value === "string" && /^[a-f0-9]{1,16}$/i.test(value) ? BigInt("0x" + value) : undefined;
}

export function remoteDrying(raw: Report): boolean {
  const flags = hex(raw.fun2);
  return flags !== undefined && (flags & 32n) !== 0n;
}

/** Never invent a dryable zone by filtering invalid slots out of a larger zone. */
export function rackZones(unit: Report): RackZone[] | undefined {
  if (!Array.isArray(unit.zone_info)) return undefined;
  const seen = new Set<number>();
  const zones: RackZone[] = [];
  for (const entry of unit.zone_info) {
    const id = entry?.zone_id;
    if (!Number.isSafeInteger(id) || id < 0 || zones.some(z => z.id === id) ||
        !Array.isArray(entry.zone_slots) || !entry.zone_slots.length) return undefined;
    const slots: number[] = [], trays: number[] = [];
    for (const value of entry.zone_slots) {
      const slot = decimal(value);
      if (slot === undefined || seen.has(slot)) return undefined;
      const tray = h3cTrayIndex(AMS_3H, slot);
      if (tray === undefined) return undefined;
      seen.add(slot);
      slots.push(slot);
      trays.push(tray);
    }
    const info = hex(entry.info);
    const humidity = decimal(entry.humidity_raw);
    const settings = entry.dry_setting;
    const reasons = entry.dry_sf_reason;
    zones.push({
      id, slots, trays, supportsDrying: slots.length === 2,
      temperature: decimal(entry.temp),
      humidityPercent: humidity !== undefined && humidity <= 100 ? humidity : undefined,
      dryingState: info === undefined ? "unreported" : STATES[Number((info >> 4n) & 15n)] ?? "unreported",
      dryingPhase: info === undefined ? "unreported" : PHASES[Number((info >> 22n) & 3n)] ?? "unreported",
      remainingMinutes: decimal(entry.dry_time),
      blockedReasons: Array.isArray(reasons) && reasons.every(Number.isSafeInteger) ? reasons : undefined,
      targetTemperature: decimal(settings?.dry_temperature),
      durationHours: decimal(settings?.dry_duration),
      filament: typeof settings?.dry_filament === "string" && settings.dry_filament ? settings.dry_filament : undefined,
    });
  }
  return zones;
}

export interface RackDryingOptions {
  zoneId?: number;
  temperature?: number;
  durationHours?: number;
}

/** Studio DevDryer.cpp:260-304. Stop targets the unit, without any zone or positive heat setting. */
export function rackDryingCommand(sequenceId: string, start?: Required<RackDryingOptions> & {filament: string; cooling: number}) {
  return { print: {
    command: "ams_filament_drying", sequence_id: sequenceId, ams_id: AMS_3H,
    ...(start ? {zone_id: start.zoneId} : {}),
    mode: start ? 1 : 0, filament: start?.filament ?? "", temp: start?.temperature ?? 0,
    duration: start?.durationHours ?? 0, humidity: 0, rotate_tray: false,
    cooling_temp: start?.cooling ?? 0, close_power_conflict: false,
  } };
}
