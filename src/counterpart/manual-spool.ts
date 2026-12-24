/**
 * The name a person gave a spool with set_ams_slot (spool_name). The printer has no field for it, so this server keeps
 * it: one private file per printer serial and reported tray, read again on every use because another server process may
 * have changed it. A name is shown only while the slot reports exactly the filament it was verified with.
 *
 * Every doubt forgets the name rather than hiding it, so a spool swapped away and back never gets an old name. A swap
 * between two untagged spools with the same settings is seen only through the AMS feed sensor (observeSpoolReport): with
 * no server connected, or on an external holder, which has no sensor, nothing in a report can show it.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { amsSlotWireIds, readSpoolName, reportedAmsSlot, type AmsSlotFilament, type AmsSlotRequest, type AmsSlotTarget } from "../ams-slot.js";
import { trayIdNumber, trayPresent, trayReading } from "./tray-presence.js";

/** This server's folder in the config home, beside its resume records. */
const CONFIG_FOLDER = "mcp-3d-printer-server";

type Tray = Record<string, any>;
type SpoolIdentity = Omit<AmsSlotFilament, "settingId">;
/** Without a name and identity, a declaration is under way: its command was sent, but no report has confirmed it. */
type SpoolRecord = {
  version: 1; id: string; serial: string; slot: number; at: number; target: AmsSlotTarget; model: string;
  spool?: { name: string; identity: SpoolIdentity };
};

const IDENTITY_FIELDS = [
  ["tray_info_idx", "trayInfoIdx"], ["tray_type", "trayType"], ["tray_color", "color"],
  ["nozzle_temp_min", "tempMin"], ["nozzle_temp_max", "tempMax"],
] as const;

/** When a report's trays were current: a read that started before a declaration can finish after it. */
const seenAt = new WeakMap<object, number>();
/** Forgotten records whose file could not be removed. */
const dead = new Set<string>();

const printerKey = (serial: unknown) => typeof serial === "string" ? serial.trim().toUpperCase() : "";
const validSlot = (slot: unknown): slot is number => typeof slot === "number" && Number.isInteger(slot) && slot >= 0 && slot <= 255;

function printerFolder(serial: string): string {
  const { BAMBU_RESUME_STATE_DIR, XDG_CONFIG_HOME, HOME } = process.env;
  const root = BAMBU_RESUME_STATE_DIR || path.join(XDG_CONFIG_HOME || path.join(HOME || os.homedir(), ".config"), CONFIG_FOLDER);
  return path.join(root, "manual-spools", createHash("sha256").update(serial).digest("hex").slice(0, 32));
}
const recordFile = (serial: string, slot: number) => path.join(printerFolder(serial), `${slot}.json`);

/** Whether one reported field is exactly the declared one. Only the colour's letter case may differ. */
function sameField(tray: Tray, [reported, declared]: typeof IDENTITY_FIELDS[number], identity: SpoolIdentity): boolean {
  const value = tray[reported];
  if (typeof value !== "string" && typeof value !== "number") return false;
  return (reported === "tray_color" ? String(value).toUpperCase() : String(value)) === String(identity[declared]);
}

function validRecord(value: any, serial: string, slot: number): value is SpoolRecord {
  try {
    if (value?.version !== 1 || typeof value.id !== "string" || value.serial !== serial || value.slot !== slot ||
        !Number.isFinite(value.at) || typeof value.model !== "string" ||
        amsSlotWireIds(value.target, value.model).report_tray !== slot) return false;
    if (value.spool === undefined) return true;
    const { name, identity } = value.spool;
    return readSpoolName(name) === name && [identity.trayInfoIdx, identity.trayType].every(text => typeof text === "string" && text !== "") &&
      /^[0-9A-F]{8}$/.test(identity.color) && [identity.tempMin, identity.tempMax].every(Number.isInteger);
  } catch { return false; }
}

function load(serial: string, slot: number): SpoolRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(recordFile(serial, slot), "utf8"));
    return validRecord(record, serial, slot) && !dead.has(record.id) ? record : undefined;
  } catch { return undefined; }
}

function save(record: SpoolRecord): boolean {
  const file = recordFile(record.serial, record.slot);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    renameSync(temporary, file);
    return true;
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* the folder is unusable, as reported below */ }
    console.error(`Could not save a spool name: ${(error as Error).message}`);
    return false;
  }
}

/** Remove this record, never one that has replaced it since it was read. */
function forget(record: SpoolRecord): void {
  if (load(record.serial, record.slot)?.id !== record.id) return;
  try { rmSync(recordFile(record.serial, record.slot), { force: true }); }
  catch (error) {
    dead.add(record.id);
    console.error(`Could not remove a saved spool name: ${(error as Error).message}. It is not used again by this process.`);
  }
}

/** A report from before the record says nothing about it. A record dated in the future (the clock moved) proves no such order. */
function predates(at: number | undefined, record: SpoolRecord): boolean {
  return at !== undefined && at < record.at && record.at <= Date.now();
}

/** Positive evidence of an RFID spool. Untagged spools report no tag, or one that is all zeros. */
export function hasSpoolTag(tray: Record<string, any> | undefined): boolean {
  return [tray?.tag_uid, tray?.tray_uuid].some(tag => typeof tag === "string" && /^[0-9a-f]*[1-9a-f][0-9a-f]*$/i.test(tag.trim()));
}

/**
 * The name a person gave the spool in this slot, or undefined. `slot` is the reported tray: 0-15, 28-36, 128-135, or
 * 254/255 (a single-nozzle printer's external spool is always 254). Pass the report's own tray object, not a copy: its
 * identity tells a read that started before the declaration from a current one. `present` is the feed sensor's answer.
 * A missing, removed, tagged or different tray forgets the name, so don't ask about a report that carries no trays.
 */
export function manualSpoolName(serial: string | undefined, slot: number, tray: Record<string, any> | undefined, present?: boolean): string | undefined {
  const key = printerKey(serial);
  if (!key || !validSlot(slot)) return undefined;
  const record = load(key, slot);
  if (!record) return undefined;
  const { spool } = record;
  if (spool && tray && present !== false && !hasSpoolTag(tray) && IDENTITY_FIELDS.every(field => sameField(tray, field, spool.identity))) return spool.name;
  // A delta can contain only a remaining percentage, or part of the identity. Withhold the name until
  // complete evidence returns. Only contradictory values, clear, or confirmed removal invalidate it.
  if (spool && tray && present !== false && !hasSpoolTag(tray)
      && Object.keys(tray).some(key => key !== "id" && key !== "state")
      && IDENTITY_FIELDS.every(field => tray[field[0]] === undefined || sameField(tray, field, spool.identity))) return;
  // While a declaration is under way the slot still reports its old filament. Only an empty slot ends it early.
  if ((spool || present === false) && !predates(tray && seenAt.get(tray), record)) forget(record);
  return undefined;
}

/** Note when a report's trays were current: the request time of a fresh read, or the arrival of a pushed report. */
export function stampSpoolReport(raw: Record<string, any> | undefined, at: number): void {
  const units = Array.isArray(raw?.ams?.ams) ? raw.ams.ams : [];
  const trays = [...units.flatMap((unit: any) => Array.isArray(unit?.tray) ? unit.tray : []), ...(Array.isArray(raw?.vir_slot) ? raw.vir_slot : []), raw?.vt_tray];
  for (const tray of trays) if (tray && typeof tray === "object") seenAt.set(tray, at);
}

/**
 * The feed sensor's answer for one slot, also when a partial report leaves out its unit. While the AMS reads a slot, the
 * details it reports can still be the previous spool's, so that counts as no spool (as in spool-identity.ts).
 */
function sensed(ams: any, target: AmsSlotTarget): boolean | undefined {
  if (target.kind !== "ams") return undefined;
  if (trayReading(ams, target.amsId, target.trayId, false)) return false;
  const unit = Array.isArray(ams?.ams) ? ams.ams.find((item: any) => trayIdNumber(item?.id) === target.amsId) : undefined;
  return trayPresent({ tray_exist_bits: ams?.tray_exist_bits, ams: [{ id: target.amsId, tray_exist_bits: unit?.tray_exist_bits, tray: [{ id: target.trayId }] }] },
    target.amsId, target.trayId);
}

/**
 * Check remembered names against a pushed report, so a spool pulled out between two inventory reads is noticed.
 * `update` is what the printer sent and `merged` the report it was merged into. P1 and A1 printers send only what
 * changed, so a slot or field left out says nothing here.
 */
export function observeSpoolReport(serial: string, update: Record<string, any>, merged: Record<string, any> = update): void {
  if (!["ams", "vir_slot", "vt_tray"].some(field => update?.[field] !== undefined)) return;
  const key = printerKey(serial);
  stampSpoolReport(update, Date.now());
  let files: string[];
  try { files = readdirSync(printerFolder(key)); } catch { return; }
  for (const file of files) {
    const slot = /^(\d{1,3})\.json$/.exec(file);
    const record = slot ? load(key, Number(slot[1])) : undefined;
    if (!record || (record.target.kind === "ams" ? update.ams === undefined : update.vir_slot === undefined && update.vt_tray === undefined)) continue;
    const present = sensed(merged.ams, record.target);
    const tray = reportedAmsSlot(merged, record.target, record.model);
    // An empty AMS slot is reported as its ID alone, or with its state.
    const bare = record.target.kind === "ams" && present !== true && !!tray && Object.keys(tray).every(field => field === "id" || field === "state");
    const { spool } = record;
    const changed = spool && tray && (bare || hasSpoolTag(tray) ||
      IDENTITY_FIELDS.some(field => tray[field[0]] !== undefined && !sameField(tray, field, spool.identity)));
    if (present === false || changed) forget(record);
  }
}

/** A slot declaration from just before its command is sent until a report confirms it. */
export type SpoolDeclaration = {
  /** Save the requested name if this report proves the whole declaration. Returns why it was not saved. */
  remember(raw: Record<string, any> | undefined): string | undefined;
  /** Drop a declaration that was never confirmed. */
  end(): void;
};

/**
 * Forget the slot's earlier name, whatever comes of this command: it is for use after a spool swap, even when the new
 * spool has the same settings. Never throws, so a name can't stop or change what is sent to the printer.
 */
export function beginSpoolDeclaration(serial: string, request: AmsSlotRequest, model: string): SpoolDeclaration {
  const key = printerKey(serial);
  const slot = amsSlotWireIds(request.target, model).report_tray;
  const { spoolName: name, filament: { settingId: _settingId, ...identity } } = request;
  const earlier = load(key, slot);
  const pending: SpoolRecord = { version: 1, id: randomUUID(), serial: key, slot, at: Date.now(), target: request.target, model };
  // On disk, so of two servers declaring one slot only the later one can save its name.
  const started = Boolean(key) && !request.clear && name !== undefined && save(pending);
  if (!started && earlier) forget(earlier);
  const underWay = () => started && load(key, slot)?.id === pending.id;

  return {
    remember(raw) {
      if (!name || request.clear) return undefined;
      if (!started) return "It could not be saved on this computer.";
      const tray = raw && reportedAmsSlot(raw, request.target, model);
      if (!tray || !IDENTITY_FIELDS.every(field => sameField(tray, field, identity)) || ambiguous(raw, request.target))
        return "The printer did not report exactly the declared filament, including its full colour.";
      if (hasSpoolTag(tray)) return "The printer reads an RFID tag on this spool.";
      if (sensed(raw.ams, request.target) === false) return "The printer reports this slot as empty or still being read.";
      if (!underWay()) return "The slot changed again before the printer confirmed it.";
      return save({ ...pending, at: Date.now(), spool: { name, identity } }) ? undefined : "It could not be saved on this computer.";
    },
    end() {
      const current = started ? load(key, slot) : undefined;
      if (current?.id === pending.id && !current.spool) forget(current);
    },
  };
}

/** Two reported trays share this address, so neither one proves what the slot holds. */
function ambiguous(raw: Record<string, any>, target: AmsSlotTarget): boolean {
  if (target.kind !== "ams") return false;
  const units = raw.ams.ams.filter((unit: any) => Number(unit?.id) === target.amsId);
  return units.length !== 1 || units[0].tray.filter((tray: any) => Number(tray?.id) === target.trayId).length !== 1;
}
