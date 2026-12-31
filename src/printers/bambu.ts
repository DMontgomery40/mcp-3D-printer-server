import { assertNotStatusOnly, assertSupportedTarget, reportDisplayModel } from "../safety/status-only-models.js";
import { decodeToolRack } from "./tool-rack.js";
import { activeNozzleTemperature, nozzleTemperatures, packedTemperature } from "./extruders.js";
import { BambuConnections, CONNECT_TIMEOUT_MS, getPrinterKey, isStatusUpdate, requestStatusUpdate, subscribePrinterReports } from "./bambu-connections.js";
import { directPrintOptionReport, resolveStudioPrintOptions, type CallerPrintOptions } from "../studio-print-options.js";
import {flightKey,type PrintGeometry} from "../counterpart/flight-record.js";
import {geometryFromGcode,geometryFromFile} from "../counterpart/print-geometry.js";
import { PrinterRefusal, markPrintCommandSent } from "../refusal.js";
import { uploadBambuFile } from "./bambu-storage.js";
import { PrinterImplementation } from "../types.js";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client as FTPClient } from "basic-ftp";
import { acceptUnspecifiedPasvHost } from "./ftp-passive.js";
import { BambuClient } from "bambu-node";
import { MAX_PRINT_FILE_BYTES, inspectSafe3mfFile, type Safe3mfInspector } from "../safety/archive.js";
import { inspectPrintFile, type PrintFileInspection } from "../safety/print-file.js";
import { isDualNozzleModel, normalizeModel, validateTemperature } from "../safety/limits.js";
import { bridgeAmsMappingValue, bridgeAmsMapping2Entry, describeAmsTrayRange, externalTrayForNozzle, h3cUseAms, studioAmsMapping } from "../ams-mapping.js";
import { AMS_3H, h3cManualFeedNote, h3cRackSlot, h3cTrayLabel, isH3cExternal, isH3cFeed } from "../ams-rack.js";
import { checkRackSlot, h3cFeeds } from "../safety/h3c.js";
import type { ExpectedSpool } from "../safety/expected-spools.js";
import {
  assertSameTerminalJob,
  internalPrintingSupported,
  isCancelledJob,
  isFinishedIdleJob,
  manualHeatingRequirements,
  mqttSignatureRequired,
  publishBambuCommand,
  readFreshPrinterStatus,
  reportedExternalStorageState,
  MODEL_IDS,
  SERIAL_MODELS,
  validatePrinterState,
  type PrinterStateRequirements,
} from "../safety/printer-state.js";
import { AMS_SLOT_DECLARATION_NOTE, amsSlotDifferences, buildAmsSlotPayload, describeReportedSlot, reportedAmsSlot, type AmsSlotRequest, type ReportedFilament } from "../ams-slot.js";
import { beginSpoolDeclaration, observeSpoolReport, stampSpoolReport, type SpoolDeclaration } from "../counterpart/manual-spool.js";
import {
  cancelPendingPrinterOperations,
  normalizedRemotePath,
  uniquePrintName,
  withPrinterOperation,
  withPrintSnapshot,
} from "../safety/artifact.js";
import { requireHumanConfirmation, type ConfirmHardware } from "../safety/confirmation.js";
import { assertExpectedPeaks, validateExpectedPeaks, type ExpectedPeakTemperatures, type PrintSafetyOptions } from "../safety/expected-peaks.js";
import { controlReply, refusedControlMessage, type ControlReply } from "../control-reply.js";
import { jobIdentity, newJobResets } from "./report-merge.js";

/** Only documented H2 devices store direct FTPS files at the root; X2D keeps its existing route. */
function storesAtFtpRoot(model: unknown, serial: string): boolean {
  const normalized = normalizeModel(String(model ?? ""));
  return normalized !== "x2d" && !serial.startsWith("20P") &&
    (["h2s", "h2d", "h2c", "h2dpro", "h3c"].includes(normalized ?? "") || ["093", "094", "31B", "239", "32X"].some(prefix => serial.startsWith(prefix)));
}

/** A1 and A1 mini store print_3mf projects at the SD root (by model or 039/030 serial prefix). */
function isA1Series(model: unknown, serial: string): boolean {
  const normalized = normalizeModel(String(model ?? ""));
  return normalized === "a1" || normalized === "a1mini" ||
    (!normalized && (serial.startsWith("039") || serial.startsWith("030")));
}

/** Printers that place print_3mf or upload files at the FTP root, so listing and explicit /<name> lookups see them. */
function usesRootFileAddressing(model: unknown, serial: string): boolean {
  // A configured model fills in unknown prefixes only. A stale setting must
  // never redirect a known printer's file operations to a different folder.
  const identified = SERIAL_MODELS[serial.trim().toUpperCase().slice(0, 3)] ?? model;
  return storesAtFtpRoot(identified, serial) || isA1Series(identified, serial);
}

/** A listed /<name> denotes a root file on H2 and A1-series printers; bare names retain the cache/ alias. */
function printerFilePath(filename: string, model: unknown, serial: string): string {
  const normalized = normalizedRemotePath(filename);
  return /^\/[^/]+$/.test(filename) && usesRootFileAddressing(model, serial) ? filename.slice(1) : normalized;
}

export interface BambuPrintOptionsInternal extends CallerPrintOptions {
  /** Bytes sent to the printer so far over FTPS, and the file's size (LAN route). */
  onUploadProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
  projectName: string;
  filePath: string;
  bambuModel?: string;
  /** Requested nozzle diameters; compared with the sliced file when supplied. */
  nozzleDiameters?: number[];
  useAMS?: boolean;
  plateIndex?: number;
  bedType?: string;
  bedTypeSource?: string;
  bedLeveling?: boolean;
  flowCalibration?: boolean;
  vibrationCalibration?: boolean;
  layerInspect?: boolean;
  timelapse?: boolean;
  /** Positional mapping: project filament position -> absolute AMS tray (254 = external spool). */
  amsMapping?: number[];
  /** One absolute tray per used filament in plate order; expanded to the project-level mapping. */
  amsSlots?: number[];
  /** Selected spools to verify against the fresh preflight report (and mid-upload). */
  expectedSpools?: ExpectedSpool[];
  md5?: string;
  expectedPeaks?: ExpectedPeakTemperatures;
}

// H3C exposes its USB drive through FTPS. Studio's internal storage path is a
// different protocol (PrintJob.cpp, v02.09.02.65). Decide before any upload.
function h3cPrintStorage(raw: Record<string, any>): "usb" | "internal" | "unreported" {
  if (mqttSignatureRequired(raw) === true)
    throw new PrinterRefusal("printer-not-ready", "H3C authorization control is active. Direct LAN printing requires LAN Only and Developer Mode. No print was sent.");
  const storage = reportedExternalStorageState(raw);
  if (storage === undefined) {
    // Retain FTPS for older reports without storage fields. Never infer eMMC
    // support or a ready drive if the storage report disappears mid-flight.
    if (!("sdcard" in raw || "home_flag" in raw || "aux" in raw)) return "unreported";
    throw new PrinterRefusal("printer-not-ready", "Could not read the H3C USB storage state.");
  }
  if (storage === "normal") return "usb";
  if (storage !== "none")
    throw new PrinterRefusal("printer-not-ready", "H3C USB storage is read-only or abnormal. Check the drive before printing.");
  if (!internalPrintingSupported(raw))
    throw new PrinterRefusal("printer-not-ready", "H3C reports no ready USB drive and internal printing could not be verified.");
  return "internal";
}

// The plate can deliberately use a substitute for its project filament. Bind the
// actual selected trays by value before any confirmation or upload can yield.
export function rackSpools(raw: Record<string, any>, job: PrinterStateRequirements) {
  const spools = new Map<number, { filamentId: string; rgb?: string }>();
  for (const [index, { tray }] of h3cFeeds(raw, job)) {
    const rgb = typeof tray.tray_color === "string"
      ? /^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(tray.tray_color.trim())?.[1].toUpperCase()
      : undefined;
    spools.set(index, { filamentId: tray.tray_info_idx, rgb });
  }
  return spools;
}

export function checkRackSpools(fresh: ReturnType<typeof rackSpools>, expected: ReturnType<typeof rackSpools>) {
  for (const [index, spool] of expected) {
    const actual = fresh.get(index);
    if (!actual || actual.filamentId !== spool.filamentId || (spool.rgb !== undefined && actual.rgb !== spool.rgb)) {
      throw new Error(`The ${h3cTrayLabel(index)} spool changed or could not be verified. Check the loaded spools and choose again.`);
    }
  }
  if (fresh.size !== expected.size) throw new Error("The mapped H3C spools changed. Check the loaded spools and choose again.");
}

export function resolveTimelapse(arg: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (arg !== undefined) {
    if (typeof arg !== "boolean") throw new Error("timelapse must be a boolean.");
    return arg;
  }
  const raw = env.BAMBU_DEFAULT_TIMELAPSE?.trim();
  if (!raw) return false;
  const normalized = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`Invalid BAMBU_DEFAULT_TIMELAPSE "${raw}". Use true or false.`);
}

export type BambuSafetyOptions = PrintSafetyOptions;

interface ProjectFileMetadata {
  plateFileName: string;
  plateInternalPath: string;
  md5: string;
  /** Project filament count from the plate G-code header (filament_colour, else filament_ids). */
  projectFilamentCount: number;
  /** 0-based project filament positions the plate uses, from Metadata/plate_<n>.json filament_ids. */
  usedFilamentPositions: number[];
}

const COMMAND_SETTLE_MS = 300;
/** set_ams_slot read-back: how long to wait for the slot to show the new filament, and how often to ask. */
const AMS_SLOT_READBACK_MS = 10_000;
const AMS_SLOT_READBACK_INTERVAL_MS = 1_000;

function normalizeSequenceIdsObject(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    let changed = false;
    const out = value.map((item) => {
      const next = normalizeSequenceIdsObject(item, seen);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  const record = value as Record<string, unknown>;
  let changed = false;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === "sequence_id" && typeof entry === "number" && Number.isFinite(entry)) {
      copy[key] = String(entry);
      changed = true;
    } else {
      const next = normalizeSequenceIdsObject(entry, seen);
      if (next !== entry) changed = true;
      copy[key] = next;
    }
  }
  return changed ? copy : value;
}

/**
 * Ensure MQTT command `sequence_id` fields are serialized as strings even for
 * unpatched `bambu-node` command classes (such as `PushAllCommand` and
 * `GetVersionCommand` sent on connect and in `getStatus`). P2S firmware
 * 01.03.00.00 silently ignores numeric sequence IDs (bambu-printer-mcp#182).
 */
export function normalizeMqttSequenceIds<T>(payload: T): T {
  if (typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === "object") {
        const normalized = normalizeSequenceIdsObject(parsed);
        return (normalized === parsed ? payload : JSON.stringify(normalized)) as T;
      }
    } catch {
      return payload;
    }
    return payload;
  }
  if (payload && typeof payload === "object") {
    return normalizeSequenceIdsObject(payload) as T;
  }
  return payload;
}

/**
 * BambuClient subclass that coerces numeric `sequence_id` fields to strings
 * before MQTT publish so unpatched `bambu-node` commands work on P2S/H2 firmware.
 */
export class StringSequenceBambuClient extends BambuClient {
  // Some firmware streams reports without acknowledging get_version. Subscribe
  // once and request the version without the dependency's ACK wait or poll timer.
  protected override async onConnect(): Promise<void> {
    try {
      await subscribePrinterReports(this);
      await publishBambuCommand(this, "info", "get_version");
    } catch (error) {
      // The upstream async MQTT event handler has no rejection handler.
      // Fail our connection synchronously here. Its later client:connect
      // event is not a success signal for the store and cannot revive it.
      this.emit("client:error", error instanceof Error ? error : new Error("Printer subscription failed."));
    }
  }

  override publish(message: string | object): Promise<void> {
    return super.publish(normalizeMqttSequenceIds(message));
  }
}

/**
 * Pause, Resume or Stop exactly as Bambu Studio sends them (MachineObject::command_task_*), with this server's own
 * 32-bit sequence id, so the printer's answer to this one control can be told apart from any other report.
 */
function studioControl(command: "stop" | "pause" | "resume") {
  const sequenceId = String(20_000 + (Date.now() % 1_000_000));
  return { command, sequenceId, send: (printer: Pick<BambuClient, "publish">) => printer.publish({ print: { command, param: "", sequence_id: sequenceId } }) };
}

/** How long a control on the direct local network waits for the printer's answer (BAMBU_CONTROL_REPLY_MS, 0-30000). */
function controlReplyMs(): number {
  const configured = Number(process.env.BAMBU_CONTROL_REPLY_MS);
  return Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 30_000) : 5_000;
}

/**
 * The printer's answer to one control on its report topic (bambu-node re-emits every message as rawMessage).
 * Started before the publish so a fast answer is not missed; undefined when none arrives in time.
 */
function watchControlReply(printer: unknown, command: string, sequenceId: string, ms: number): Promise<ControlReply | undefined> {
  const emitter = printer as any;
  if (ms <= 0 || typeof emitter?.on !== "function" || typeof emitter?.off !== "function") return Promise.resolve(undefined);
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (_topic: string, payload: Buffer | string) => {
      const reply = controlReply(String(payload), command, sequenceId);
      if (reply) finish(reply);
    };
    const finish = (reply: ControlReply | undefined) => { clearTimeout(timer); emitter.off("rawMessage", onMessage); resolve(reply); };
    timer = setTimeout(() => finish(undefined), ms);
    emitter.on("rawMessage", onMessage);
  });
}

/** Send one direct control and judge it by the printer's answer; a printer not in Developer Mode refuses unsigned ones. */
async function sendDirectControl(printer: BambuClient, command: "stop" | "pause" | "resume"): Promise<ControlReply | undefined> {
  const control = studioControl(command);
  const answered = watchControlReply(printer, command, control.sequenceId, controlReplyMs());
  await control.send(printer);
  const reply = await answered;
  if (reply && !reply.accepted) throw new Error(refusedControlMessage(command, "the local network", reply.errCode, true));
  return reply;
}
/** HMS 0500-0500-0001-0007: firmware 01.08.05+ rejected an unsigned MQTT command. */
const COMMAND_VERIFICATION_HMS = { attr: 0x05000500, code: 0x00010007 };
const COMMAND_REJECTED_MESSAGE =
  "The printer rejected the print command (HMS 0500-0500-0001-0007, \"MQTT command verification failed\"). " +
  "Bambu firmware 01.08.05 and later only accept third-party LAN control with LAN Only Mode and Developer Mode " +
  "enabled (Settings > WLAN on the printer). The printer keeps this error until it is dismissed on its screen, and the " +
  "safety check refuses new prints while it is present. The checked file is on the printer's storage, but nothing is printing.";
const DISPATCH_CANCELLED_MESSAGE =
  "The print command was sent, then a stop or heater-off request cancelled it before the printer confirmed the start. " +
  "Check get_printer_status.";

/** How long to watch fresh reports after a print command (BAMBU_DISPATCH_CHECK_MS, 0 disables). */
function dispatchCheckMs(): number {
  const raw = process.env.BAMBU_DISPATCH_CHECK_MS?.trim();
  const value = raw ? Number(raw) : 15_000;
  return Number.isInteger(value) && value >= 0 && value <= 60_000 ? value : 15_000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class BambuClientStore extends BambuConnections {
  /** Sees every merged report, so a resume record notices a job ending even when nobody polls. */
  constructor(private readonly onReport?: (host: string, serial: string, report: Record<string, any>) => void) { super(); }

  /** The job each printer's last merged report described (report-merge.ts). */
  private jobIdentities: Map<string, Record<string, any>> = new Map();
  // Compare receipt objects, not clock values. Two pushes can land in the same millisecond.
  private readonly reports = new Map<string, { at: number }>();
  private readonly statusReads = new WeakMap<BambuClient, Promise<void>>();
  private readonly managedClients = new WeakSet<BambuClient>();
  private readonly refreshes = new Map<string, number>();
  private readonly reportWaiters = new Map<string, Set<() => void>>();

  private notifyReportWaiters(key: string): void {
    const waiters = this.reportWaiters.get(key);
    if (!waiters || waiters.size === 0) return;
    for (const wake of [...waiters]) wake();
  }

  private async waitForReportCondition(
    key: string,
    deadlineMs: number,
    predicate: () => boolean,
    pollFallback = false
  ): Promise<void> {
    if (predicate()) return;
    const remaining = deadlineMs - performance.now();
    if (remaining <= 0) return;
    await new Promise<void>((resolve) => {
      let waiters = this.reportWaiters.get(key);
      if (!waiters) {
        waiters = new Set();
        this.reportWaiters.set(key, waiters);
      }
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      const finish = () => {
        clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        waiters!.delete(onUpdate);
        if (waiters!.size === 0) this.reportWaiters.delete(key);
        resolve();
      };
      const onUpdate = () => {
        if (predicate() || performance.now() >= deadlineMs) finish();
      };
      const timer = setTimeout(finish, remaining);
      if (pollFallback) {
        pollTimer = setInterval(onUpdate, 50);
      }
      waiters.add(onUpdate);
    });
  }

  observedAt(key: string): number | undefined { return this.reports.get(key)?.at; }

  private hasState(printer: BambuClient): boolean {
    const state = printer.data?.gcode_state;
    return typeof state === "string" && !!state.trim();
  }

  /** Direct status reads and stale progress polls share one refresh on the same socket. */
  async readStatus(printer: BambuClient, key: string, preferStream: boolean): Promise<void> {
    const pending = this.statusReads.get(printer);
    if (pending) return pending;
    if (preferStream && this.hasState(printer) && !this.needsRefresh(key)) return;
    // All refreshes count toward the stream cooldown, including a direct
    // request that a simultaneous progress poll joined.
    this.refreshes.set(key, Date.now());
    const read = this.refreshStatus(printer, key);
    this.statusReads.set(printer, read);
    try { await read; }
    finally { this.statusReads.delete(printer); }
  }

  private async refreshStatus(printer: BambuClient, key: string): Promise<void> {
    const hadState = this.hasState(printer);
    const previous = this.reports.get(key);
    try {
      // PushAll replies on the report topic. executeCommand leaks a listener per call.
      await requestStatusUpdate(printer);
    } catch (error) {
      console.warn("PushAllCommand failed, continuing with cached status", error);
    }
    // Wait through sparse hello packets and a cached layer. Preserve the
    // original timestamp if no new status arrives before the deadline.
    const deadline = performance.now() + 1500;
    // The first transition from a sparse hello to a job state is itself
    // a fresh answer. Only an already populated state needs a new receipt.
    const ready = () => {
      try {
        this.assertCurrent(printer);
      } catch {
        return true;
      }
      return this.hasState(printer) && (!hadState || this.reports.get(key) !== previous);
    };
    await this.waitForReportCondition(key, deadline, ready, !this.managedClients.has(printer));
    this.assertCurrent(printer);
  }

  /** A P1 can lag under frequent pushall requests. Use the stream while it is current. */
  private needsRefresh(key: string): boolean {
    const last = this.observedAt(key);
    if (last === undefined) return true;
    return Date.now() - Math.max(last, this.refreshes.get(key) ?? 0) > 300_000;
  }

  /**
   * bambu-node has merged changed into data, its own report object (printer.data). A new job's first pushes can carry
   * its name and layer count before its layer number, so the previous job's progress is dropped here until the new job reports its own.
   */
  reportMerged(key: string, host: string, serial: string, data: Record<string, any>, changed?: Record<string, any>): void {
    if (!data || !isStatusUpdate(changed ?? data)) return;
    this.reports.set(key, { at: Date.now() });
    observeSpoolReport(serial, changed ?? data, data);
    if (changed && typeof changed === "object") {
      for (const field of newJobResets(this.jobIdentities.get(key), changed)) delete data[field];
      this.jobIdentities.set(key, jobIdentity(data));
    }
    if (!this.onReport) { this.notifyReportWaiters(key); return; }
    try { this.onReport(host, serial, data); } catch { /* an observer never breaks report handling */ }
    this.notifyReportWaiters(key);
  }

  protected clearReports(key: string): void {
    this.jobIdentities.delete(key);
    this.reports.delete(key);
    this.refreshes.delete(key);
    this.notifyReportWaiters(key);
  }

  async getPrinter(host: string, serial: string, token: string): Promise<BambuClient> {
    const key = getPrinterKey(host, serial, token);
    return this.connectOnce(key, () => new StringSequenceBambuClient({
      host, serialNumber: serial, accessToken: token, reconnectInterval: 0, connectTimeout: CONNECT_TIMEOUT_MS,
    }), (printer, current) => {
      this.managedClients.add(printer);
      printer.on("printer:dataUpdate", (data, changed) => {
        if (current()) this.reportMerged(key, host, serial, data, changed);
      });
    });
  }
}

/** The inspected bytes and limits of a started job, for the resume byte check and prompt. */
export type CheckedFile = {
  sha256: string;
  expected?: PrintGeometry;
  /** A project's printed plate: its number and the SHA-256 of its Metadata/plate_<index>.gcode. */
  plate?: { index: number; sha256: string };
  model: string;
  maxNozzleTemperature: number;
  maxBedTemperature: number;
  maxChamberTemperature: number;
  materials: string[];
};

/**
 * The last job this server inspected and started on a printer. seenRunning: a
 * report showed it preparing, printing or paused, so a later ended report, or
 * another job in its place, is about it rather than about the job before it.
 */
type CheckedJob = CheckedFile & {
  remotePath: string;
  requirements: PrinterStateRequirements;
  seenRunning: boolean;
  /** This server uploaded the bytes to remotePath over FTPS, so a failed re-read refuses the resume. */
  uploadedHere: boolean;
};

/** A route's own dispatch for a print control (FULU's BambuNetwork); undefined sends over LAN MQTT. */
export type ControlDispatch = () => Promise<any>;
export type ResumeDispatch = (assertActive: () => void, beforeDispatch: () => Promise<void>) => Promise<any>;

/**
 * Where each printer's resume record is kept so a restart of this server (a deploy, a crash, a reboot) during a
 * pause can still resume the job it started: BAMBU_RESUME_STATE_DIR, else mcp-3d-printer-server/resume in the
 * config home (bambu-printer-mcp keeps its own). Resume runs every check on a reloaded record: a fresh paused
 * report naming this exact job, the re-read bytes or its unique name, and a person for an unverified file.
 */
export function defaultResumeStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BAMBU_RESUME_STATE_DIR) return env.BAMBU_RESUME_STATE_DIR;
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
  return path.join(configHome, "mcp-3d-printer-server", "resume");
}

function isCheckedJob(value: any): value is CheckedJob {
  return Boolean(value) && typeof value === "object" && /^[a-f0-9]{64}$/.test(value.sha256 ?? "") &&
    typeof value.remotePath === "string" && value.remotePath !== "" && typeof value.model === "string" &&
    Boolean(value.requirements) && typeof value.requirements === "object" && Array.isArray(value.materials) &&
    typeof value.seenRunning === "boolean" && typeof value.uploadedHere === "boolean" &&
    [value.maxNozzleTemperature, value.maxBedTemperature, value.maxChamberTemperature].every(Number.isFinite);
}

/**
 * The resume record of each printer (keyed host and serial). With a folder, every change is written to that
 * printer's own file (private, replaced atomically) and the file is read the first time the printer is asked
 * about, so a new server process knows the job the previous one started. Without one it lives in memory only.
 */
class ResumeRecords {
  private readonly jobs = new Map<string, CheckedJob>();
  private readonly read = new Set<string>();
  constructor(private readonly dir?: string) {}

  get(key: string): CheckedJob | undefined {
    if (!this.read.has(key)) {
      this.read.add(key);
      const saved = this.dir ? this.readFile(key) : undefined;
      if (saved) this.jobs.set(key, saved);
    }
    return this.jobs.get(key);
  }

  set(key: string, job: CheckedJob): void {
    this.read.add(key);
    this.jobs.set(key, job);
    this.save(key);
  }

  delete(key: string): boolean {
    this.read.add(key);
    const had = this.jobs.delete(key);
    this.save(key);
    return had;
  }

  /** Write this printer's record as it is now (or remove its file). A failed write never stops a print or a control. */
  save(key: string): void {
    if (!this.dir) return;
    const file = this.file(key);
    const job = this.jobs.get(key);
    try {
      if (!job) { rmSync(file, { force: true }); return; }
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, key, job }), { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      console.error(`Could not save the resume record for ${key.replace("\n", " ")}: ${(error as Error).message}. Resume still works until this server restarts.`);
    }
  }

  private file(key: string): string {
    return path.join(this.dir!, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
  }

  private readFile(key: string): CheckedJob | undefined {
    try {
      const saved = JSON.parse(readFileSync(this.file(key), "utf8"));
      return saved?.version === 1 && saved.key === key && isCheckedJob(saved.job) ? saved.job : undefined;
    } catch { return undefined; }
  }
}

const ACTIVE_JOB_STATES = new Set(["PREPARE", "SLICING", "RUNNING", "PAUSE"]);
/** Reports after which a started job can no longer be resumed. */
const ENDED_JOB_STATES = new Set(["FINISH", "FAILED", "IDLE"]);

const jobStem = (value: string) => path.posix.basename(value.replace(/\\/g, "/")).replace(/(?:\.gcode)?\.3mf$|\.gcode$/i, "");
const reportedJobNames = (raw: Record<string, any>): string[] =>
  [raw.gcode_file, raw.subtask_name].filter((value): value is string => typeof value === "string" && value.trim() !== "");
/** Whether a report names the job stored at remotePath (subtask_name for projects, gcode_file for raw G-code). */
function reportsJob(raw: Record<string, any>, remotePath: string): boolean {
  return reportedJobNames(raw).some((value) => jobStem(value) === jobStem(remotePath));
}

/** What a resume needs to know about a started file (filePath, the inspected snapshot). */
export async function checkedFile(inspection: PrintFileInspection, filePath: string, preloadedArchive?: Safe3mfInspector): Promise<CheckedFile> {
  const used = inspection.usedFilamentPositions.map((position) => inspection.materials[position]).filter(Boolean);
  let plate: CheckedFile["plate"];
  let expected: PrintGeometry | undefined;
  const plateNumber = /^Metadata\/plate_(\d+)\.gcode$/i.exec(inspection.plateInternalPath ?? "");
  if (plateNumber && /\.3mf$/i.test(filePath)) {
    const archive = preloadedArchive ?? (await inspectSafe3mfFile(filePath)).archive;
    const bytes = await archive.read(inspection.plateInternalPath!);
    if (bytes) {
      plate = { index: Number(plateNumber[1]), sha256: createHash("sha256").update(bytes).digest("hex") };
      if (bytes.length <= 64 * 1024 * 1024) expected = geometryFromGcode(bytes.toString("utf8"));
    }
  } else if (!/\.3mf$/i.test(filePath)) {
    expected = await geometryFromFile(filePath);
  }

  return {
    sha256: inspection.sha256, ...(plate ? { plate } : {}), ...(expected ? { expected } : {}), model: inspection.model,
    maxNozzleTemperature: inspection.maxNozzleTemperature, maxBedTemperature: inspection.maxBedTemperature,
    maxChamberTemperature: inspection.maxChamberTemperature,
    materials: [...new Set(used.length ? used : inspection.materials)],
  };
}

/**
 * Where a printer keeps the plate G-code it extracted from a project to print
 * it: a P1S removes the uploaded 3MF once it starts and keeps
 * cache/<name>_plate_<n>.gcode, byte-identical to the 3MF's plate G-code.
 */
function extractedPlatePath(remotePath: string, index: number): string {
  const directory = path.posix.dirname(remotePath);
  const stem = path.posix.basename(remotePath).replace(/(?:\.gcode)?\.3mf$/i, "");
  return `${directory === "." ? "" : `${directory}/`}${stem}_plate_${index}.gcode`;
}

/** The job name the printer reports: subtask_name, else the G-code file's basename. */
function reportedJobName(raw: Record<string, any>): string | undefined {
  const subtask = typeof raw.subtask_name === "string" ? raw.subtask_name.trim() : "";
  if (subtask) return subtask;
  return typeof raw.gcode_file === "string" ? path.posix.basename(raw.gcode_file.replace(/\\/g, "/").replace(/^\d+:/, "")) || undefined : undefined;
}

export class BambuImplementation extends PrinterImplementation {
  private printerStore: BambuClientStore;
  /**
   * The job each printer may resume, keyed host and serial. Cancel, a report
   * that it ended after it was seen running, or another job seen in its place
   * retires it, so a later job that reuses the name is never resumed.
   */
  private readonly checkedJobs: ResumeRecords;

  /** confirm: a person (MCP elicitation), asked only to resume a job whose file could not be re-read. */
  constructor(apiClient: any, private readonly confirm?: ConfirmHardware, options: { resumeStateDir?: string } = {}) {
    super(apiClient);
    this.checkedJobs = new ResumeRecords(options.resumeStateDir);
    this.printerStore = new BambuClientStore((host, serial, report) => this.observeReport(host, serial, report));
  }

  /**
   * Internal handoff from a successful inspected transport; never an MCP tool.
   * uploadedHere is false for FULU's BambuNetwork routes, where Bambu's plug-in
   * put the file on the printer at a path this server has not verified: a
   * resume then re-reads it if it can and otherwise asks a person.
   */
  /** Record the authorized attempt before a lost reply can hide a potentially running job. */
  recordFlightDispatch(host:string,serial:string,remotePath:string,requirements:PrinterStateRequirements,file:CheckedFile):void {
    this.flightRecords.begin(flightKey(host,serial),{sha256:file.sha256,jobName:remotePath,mapping:requirements.amsMapping,materials:file.materials,plate:file.plate,expected:file.expected});
  }

  recordCheckedJob(host: string, serial: string, remotePath: string, requirements: PrinterStateRequirements, file: CheckedFile, uploadedHere = true): void {
    if (!/^[a-f0-9]{64}$/.test(file?.sha256 ?? "")) throw new Error("A started job needs the SHA-256 of its inspected bytes.");
    this.checkedJobs.set(`${host}\n${serial}`, {
      ...structuredClone(file), remotePath, requirements: structuredClone(requirements), seenRunning: false, uploadedHere,
    });
    if(!this.flightRecords.accept(flightKey(host,serial),remotePath)){
      this.recordFlightDispatch(host,serial,remotePath,requirements,file);
      this.flightRecords.accept(flightKey(host,serial),remotePath);
    }
  }

  /** Retire a record that never started (the dispatch was refused or failed). */
  forgetCheckedJob(host: string, serial: string, remotePath: string): void {
    const key = `${host}\n${serial}`;
    if (this.checkedJobs.get(key)?.remotePath === remotePath) this.checkedJobs.delete(key);
  }

  /** Feed one merged report to the resume record (the client store calls it for every report). */
  observeReport(host: string, serial: string, raw: Record<string, any> | undefined): void {
    if(raw)this.flightRecords.observe(flightKey(host,serial),raw);
    const key = `${host}\n${serial}`;
    const checked = this.checkedJobs.get(key);
    if (!checked || !raw || typeof raw.gcode_state !== "string") return;
    const state = raw.gcode_state.toUpperCase();
    if (ACTIVE_JOB_STATES.has(state) && reportsJob(raw, checked.remotePath)) {
      if (!checked.seenRunning) { checked.seenRunning = true; this.checkedJobs.save(key); }
      return;
    }
    if (checked.seenRunning && (ENDED_JOB_STATES.has(state) || (ACTIVE_JOB_STATES.has(state) && reportedJobNames(raw).length > 0))) {
      this.checkedJobs.delete(key);
    }
  }

  private async getPrinter(host: string, serial: string, token: string): Promise<BambuClient> {
    return this.printerStore.getPrinter(host, serial, token);
  }

  /** A spool choice must reflect a new printer report even on a warm status connection. */
  async getFreshFilamentStatus(host: string, apiKey: string): Promise<any> {
    const [serial, token] = this.extractBambuCredentials(apiKey);
    return this.getSafetyStatus(host, serial, token);
  }

  /** Safety reads never use the display cache or configured-serial model inference. */
  async getSafetyStatus(host: string, serial: string, token: string): Promise<any> {
    const status = await readFreshPrinterStatus(await this.getPrinter(host, serial, token), serial);
    // Its trays may have arrived any time after the request, so that is the only time they are sure to follow.
    stampSpoolReport(status.raw, status.observation.requestedAt);
    return status;
  }

  /** Raw gcode_file printing cannot remap spools: verify the material already at the nozzle. */
  private validateLoadedGcodeState(status: any, inspection: PrintFileInspection): PrinterStateRequirements {
    const usedMaterials = inspection.usedFilamentPositions.map((position) => inspection.materials[position]);
    if (new Set(usedMaterials).size !== 1) {
      throw new Error("gcode_file printing cannot verify physical changes between different materials. Use a mapped .3mf project.");
    }
    const loaded = manualHeatingRequirements(status, inspection.model, inspection.nozzleDiameters[0], usedMaterials[0]);
    const mapping = Array<number>(inspection.materials.length).fill(-1);
    inspection.usedFilamentPositions.forEach((position) => { mapping[position] = loaded.amsMapping?.[0] ?? 254; });
    const requirements: PrinterStateRequirements = {
      ...inspection, useAMS: loaded.useAMS, amsMapping: mapping,
      usedNozzleIndices: loaded.usedNozzleIndices, requireLoadedFilament: true,
    };
    validatePrinterState(status, requirements);
    return requirements;
  }

  private async resolveProjectFileMetadata(
    localThreeMfPath: string,
    plateIndex: number | undefined,
    inspectedPlatePath?: string,
    preloadedArchive?: Safe3mfInspector
  ): Promise<ProjectFileMetadata> {
    const archive = preloadedArchive ?? (await inspectSafe3mfFile(localThreeMfPath)).archive;
    const expectedEntryName = `Metadata/plate_${(plateIndex ?? 0) + 1}.gcode`;
    if (inspectedPlatePath !== undefined && inspectedPlatePath !== expectedEntryName) {
      throw new Error("Inspected plate path does not match the requested print plate.");
    }
    const targetName = inspectedPlatePath ?? expectedEntryName;
    const gcodeBuffer = await archive.read(targetName);
    if (!gcodeBuffer) {
      throw new Error(`Selected inspected plate ${expectedEntryName} is not present in 3MF. Re-slice that plate.`);
    }
    // The slicer's project filament list length, from the G-code header
    // (`; filament_colour = #FFFFFF;#FF911A80;...`), scanning only its first 32 KB.
    let projectFilamentCount = 1;
    const head = gcodeBuffer.subarray(0, 32 * 1024).toString("utf8");
    const colourLine = head.match(/;\s*filament_colour\s*=\s*([^\n\r]+)/i);
    if (colourLine) {
      projectFilamentCount = colourLine[1].split(";").filter((entry) => entry.trim()).length;
    } else {
      const idsLine = head.match(/;\s*filament_ids\s*=\s*([^\n\r]+)/i);
      if (idsLine) projectFilamentCount = idsLine[1].split(";").filter((entry) => entry.trim()).length;
    }
    // The positions the selected plate consumes, from Metadata/plate_<n>.json filament_ids.
    let usedFilamentPositions: number[] = [];
    const plateJsonBytes = await archive.read(targetName.replace(/\.gcode$/i, ".json"));
    if (plateJsonBytes) {
      try {
        const json = JSON.parse(plateJsonBytes.toString("utf8"));
        if (Array.isArray(json.filament_ids)) {
          usedFilamentPositions = json.filament_ids.filter((n: unknown) => Number.isInteger(n));
        }
      } catch {
        // A malformed plate_N.json leaves ams_mapping as the way to map trays.
      }
    }
    if (usedFilamentPositions.length === 0) usedFilamentPositions = [0];
    return {
      plateFileName: path.posix.basename(targetName),
      plateInternalPath: targetName,
      md5: createHash("md5").update(gcodeBuffer).digest("hex"),
      projectFilamentCount,
      usedFilamentPositions,
    };
  }

  async getStatus(host: string, _port: string, apiKey: string, preferStream = false): Promise<any> {
    const [serial, token] = this.extractBambuCredentials(apiKey);

    try {
      const printer = await this.getPrinter(host, serial, token);

      const key = getPrinterKey(host, serial, token);
      await this.printerStore.readStatus(printer, key, preferStream);

      // The data-update callback records actual receipt time. Reading this cache
      // must not make an old report eligible for a new layer-bound camera frame.
      this.printerStore.assertCurrent(printer);
      const receivedAt = this.printerStore.observedAt(key);
      const data: Record<string, any> = printer.data;
      const nozzles = nozzleTemperatures(data);
      // The rack is display data. It cannot validate a printable model or a feed.
      const model = reportDisplayModel(data, serial, MODEL_IDS, SERIAL_MODELS);
      const toolRack = model === "H3C" ? decodeToolRack(data, "h3c") : model === "P3C" ? decodeToolRack(data, "p3c") : undefined;
      const chamber = packedTemperature(data.device?.ctc?.info?.temp);
      const signatureRequired = mqttSignatureRequired(data);

      return {
        status: typeof data.gcode_state === "string" && data.gcode_state.trim() || "UNKNOWN",
        ...(receivedAt !== undefined ? { observedAt: new Date(receivedAt).toISOString() } : {}),
        connected: true,
        temperatures: {
          nozzle: activeNozzleTemperature(data) ?? {
            actual: data.nozzle_temper || 0,
            target: data.nozzle_target_temper || 0,
          },
          ...(nozzles ? { nozzles } : {}),
          bed: {
            actual: data.bed_temper || 0,
            target: data.bed_target_temper || 0,
          },
          chamber: chamber?.actual ?? (data.chamber_temper || data.frame_temper || 0),
        },
        print: {
          filename: data.subtask_name || data.gcode_file || "None",
          progress: data.mc_percent || 0,
          timeRemaining: data.mc_remaining_time || 0,
          currentLayer: data.layer_num || 0,
          totalLayers: data.total_layer_num || 0,
        },
        ams: data.ams || null,
        model,
        ...(toolRack ? {toolRack} : {}),
        ...(signatureRequired !== undefined ? { mqttSignatureRequired: signatureRequired } : {}),
        serial,
        raw: data,
      };
    } catch (error) {
      console.error(`Failed to get Bambu status for ${serial}:`, error);
      const message = (error as Error).message;
      return {
        status: "error", connected: false, error: message,
        ...(/not authori[sz]ed|\b530\b|login incorrect/i.test(message)
          ? { hint: "The printer rejected its LAN access code. Read the current Access Code on the printer (Settings > Network/WLAN), update BAMBU_TOKEN, and check BAMBU_SERIAL." }
          : {}),
      };
    }
  }

  async print3mf(
    host: string,
    serial: string,
    token: string,
    options: BambuPrintOptionsInternal
  ): Promise<any> {
    if (!normalizeModel(options.bambuModel)) {
      throw new Error("A supported bambuModel is required before printing.");
    }
    if (!options.filePath.toLowerCase().endsWith(".3mf")) {
      throw new Error("print3mf requires a .3mf input file.");
    }
    validateExpectedPeaks(options.expectedPeaks);
    return withPrinterOperation(host, serial, (assertActive) => withPrintSnapshot(options.filePath, (filePath) =>
      this.print3mfPrepared(host, serial, token, { ...options, filePath }, assertActive)
    ));
  }

  private async print3mfPrepared(
    host: string,
    serial: string,
    token: string,
    options: BambuPrintOptionsInternal,
    assertActive: () => void
  ): Promise<any> {
    const model = normalizeModel(options.bambuModel)!;
    // Inspect the private snapshot: these exact bytes are uploaded below.
    const inspection = await inspectPrintFile(options.filePath, {
      model, nozzleDiameters: options.nozzleDiameters, plateIndex: options.plateIndex ?? 0, bedType: options.bedType, bedTypeSource: options.bedTypeSource,
    });
    if (inspection.manufacturing_report?.verdict === "refused") {
      throw new Error(inspection.manufacturing_report.summary || "Refused to print: sliced file contains an isolated floating extrusion.");
    }
    assertExpectedPeaks(options.expectedPeaks, { nozzle: inspection.maxNozzleTemperature, bed: inspection.maxBedTemperature });
    const studio = resolveStudioPrintOptions(model, options, { plate: inspection });
    const { archive: snapshotArchive } = await inspectSafe3mfFile(options.filePath);
    const projectMetadata = await this.resolveProjectFileMetadata(options.filePath, options.plateIndex, inspection.plateInternalPath, snapshotArchive);
    const md5 = projectMetadata.md5;
    if (options.md5 !== undefined && options.md5 !== md5) {
      throw new Error("Provided checksum does not match the inspected plate G-code.");
    }

    const { baseMapping, amsMapping, useAMS } = this.checkedAmsMapping(model, options, inspection, projectMetadata);
    const checkedMapping = baseMapping;
    const rack = model === "h3c";

    const requirements: PrinterStateRequirements = {
      ...inspection,
      ...(options.expectedSpools ? { expectedSpools: options.expectedSpools } : {}),
      amsMapping: checkedMapping,
      useAMS: rack ? true : useAMS,
    };
    const resumeFile = await checkedFile(inspection, options.filePath, snapshotArchive);
    options.signal?.throwIfAborted();
    const initialStatus = await this.getSafetyStatus(host, serial, token);
    validatePrinterState(initialStatus, requirements);
    const initialRackSpools = rack ? rackSpools(initialStatus.raw, requirements) : undefined;
    const storage = rack ? h3cPrintStorage(initialStatus.raw) : undefined;
    if (storage === "internal") {
      throw new PrinterRefusal(
        "printer-upload-failed",
        "This H3C has no USB drive. Internal-storage printing requires Bambu Studio's native plug-in helper, which is not available on this server. Insert a USB drive or use bambu-printer-mcp / bambu_network.",
      );
    }
    const checkStorage = (raw: Record<string, any>) => {
      if (storage && h3cPrintStorage(raw) !== storage) {
        throw new PrinterRefusal("printer-not-ready", "H3C storage changed during preflight. Check the printer and start again.");
      }
    };
    // Recheck before the upload: the printer may have changed meanwhile.
    const recheckedStatus = await this.getSafetyStatus(host, serial, token);
    validatePrinterState(recheckedStatus, requirements);
    assertSameTerminalJob(initialStatus, recheckedStatus, model);
    checkStorage(recheckedStatus.raw);
    if (initialRackSpools) checkRackSpools(rackSpools(recheckedStatus.raw, requirements), initialRackSpools);
    assertActive();
    options.signal?.throwIfAborted();

    const remoteFileName = uniquePrintName(options.filePath);
    const atRoot = storesAtFtpRoot(model, serial);
    // A1 (firmware 01.08.01.00) and A1 mini (firmware 01.09.00.00, bambu-printer-mcp#209)
    // upload print_3mf jobs to SD root and reference them via file:///sdcard/<name>.
    const isA1 = model === "a1" || model === "a1mini";
    const remoteProjectPath = atRoot || isA1 ? remoteFileName : `cache/${remoteFileName}`;
    try {
      await this.ftpUpload(host, token, options.filePath, `/${remoteProjectPath}`, options.onUploadProgress);
    } catch (error) {
      // Nothing has been sent to the printer but (part of) a file, so the print certainly did not start.
      throw new PrinterRefusal("printer-upload-failed", `The print file did not reach the printer (${error instanceof Error ? error.message : String(error)}). No print was started.`);
    }
    // Uploads can be long. Recheck current state before the command is dispatched.
    options.signal?.throwIfAborted();
    const dispatchStatus = await this.getSafetyStatus(host, serial, token);
    validatePrinterState(dispatchStatus, requirements);
    assertSameTerminalJob(initialStatus, dispatchStatus, model);
    checkStorage(dispatchStatus.raw);
    if (initialRackSpools) checkRackSpools(rackSpools(dispatchStatus.raw, requirements), initialRackSpools);
    const manualFeedSlots = rack ? [...h3cFeeds(dispatchStatus.raw, requirements)].flatMap(([index, feed]) => feed.handFeed ? [index] : []) : [];
    const printer = await this.getPrinter(host, serial, token);
    assertActive();
    options.signal?.throwIfAborted();

    const subtaskName = remoteFileName.replace(/\.3mf$/i, "");
    const projectFileCmd: { print: Record<string, any> } = {
      print: {
        command: "project_file",
        param: projectMetadata.plateInternalPath,
        url: atRoot ? (rack ? `ftp://${remoteProjectPath}` : `ftp:///${remoteProjectPath}`) : `file:///sdcard/${remoteProjectPath}`,
        // The printer reports this back as subtask_name, which identifies the checked job for resume.
        subtask_name: subtaskName,
        md5,
        flow_cali: studio.task_flow_cali,
        layer_inspect: studio.task_layer_inspect,
        vibration_cali: studio.task_vibration_cali,
        // This packet has no verified integer auto-leveling field. Preserve
        // its enabled fallback rather than treating an unsupported auto as off.
        bed_leveling: studio.auto_bed_leveling === 2 ? (options.bedLeveling ?? true) : studio.task_bed_leveling,
        bed_type: options.bedType || "textured_plate",
        timelapse: options.timelapse ?? false,
        use_ams: useAMS,
        ams_mapping: amsMapping,
        profile_id: "0",
        project_id: "0",
        sequence_id: "0",
        subtask_id: "0",
        task_id: "0",
      },
    };

    if (atRoot) {
      // The documented H2/H3 packet uses full positional mappings and separate virtual-tray entries.
      const submissionId = String(Date.now() & 0x7fffffff);
      const dualNozzle = isDualNozzleModel(model);
      const virtualBridge = dualNozzle || rack;
      Object.assign(projectFileCmd.print, {
        file: remoteFileName, bed_type: options.bedType || "auto",
        use_ams: rack ? h3cUseAms(amsMapping, dispatchStatus.raw ?? {}) : useAMS,
        timelapse: rack ? Boolean(options.timelapse) : Number(Boolean(options.timelapse)),
        bed_leveling: Number(studio.task_bed_leveling),
        auto_bed_leveling: studio.auto_bed_leveling, flow_cali: Number(studio.task_flow_cali),
        vibration_cali: Number(studio.task_vibration_cali), layer_inspect: Number(studio.task_layer_inspect),
        cfg: "0", extrude_cali_flag: 0, extrude_cali_manual_mode: studio.extruder_cali_manual_mode,
        nozzle_offset_cali: studio.auto_offset_cali,
        project_id: submissionId, subtask_id: submissionId, task_id: submissionId,
        ams_mapping: amsMapping.map(value => bridgeAmsMappingValue(value, virtualBridge)),
        ams_mapping2: amsMapping.map(value => rack && value >= 0 ? h3cRackSlot(value) : bridgeAmsMapping2Entry(value, dualNozzle)),
      });
    }

    const calibration = directPrintOptionReport(options, studio, projectFileCmd.print);
    const watcher = this.watchDispatch(printer, host, serial, token, dispatchStatus, assertActive);
    this.recordFlightDispatch(host,serial,remoteProjectPath,requirements,resumeFile);
    markPrintCommandSent();
    try { await printer.publish(projectFileCmd); } catch (error) { watcher.dispose(); throw error; }
    this.recordCheckedJob(host, serial, remoteProjectPath, requirements, resumeFile);
    await sleep(COMMAND_SETTLE_MS);
    const dispatch = await this.settleRecorded(watcher, host, serial, remoteProjectPath);

    const handFeedNotes = manualFeedSlots.map(index => ` ${h3cManualFeedNote(index)}`).join("");
    return {
      status: "success",
      calibration,
      dispatch,
      message: (dispatch === "started"
        ? `The printer accepted and started the checked 3MF print: ${options.projectName}`
        : `Uploaded the checked 3MF and sent the print command for ${options.projectName}; the printer has not reported starting yet. ` +
          "Check get_printer_status before assuming it is printing.") + handFeedNotes,
      ...(manualFeedSlots.length ? { manualFeedSlots } : {}),
      remoteProjectPath,
      subtaskName,
      plateFile: projectMetadata.plateFileName,
      platePath: projectMetadata.plateInternalPath,
      md5,
      ...(inspection.insert_plan ? { insert_plan: inspection.insert_plan } : {}),
      sha256: inspection.sha256,
      amsMapping,
      timelapse: Boolean(options.timelapse),
      peakTemperatures: {
        nozzle: inspection.maxNozzleTemperature,
        bed: inspection.maxBedTemperature,
        chamber: inspection.maxChamberTemperature,
      },
    };
  }

  /**
   * The project-level tray mapping for a checked print, built as
   * bambu-printer-mcp builds it: position = project filament, value = absolute
   * tray (0-15 AMS, 128+ AMS-HT, 254 external; 255 the right/main external
   * spool on dual-nozzle printers, -1 unused). ams_mapping is taken as given;
   * ams_slots supplies one tray per used filament and is expanded against the
   * plate's filament_ids; use_ams:false maps every used filament to the
   * external spool of its nozzle. Every used position must end up mapped.
   * H2 wire mappings retain project length; legacy models pad to five entries.
   */
  private checkedAmsMapping(
    model: string,
    options: BambuPrintOptionsInternal,
    inspection: PrintFileInspection,
    projectMetadata: ProjectFileMetadata
  ): { baseMapping: number[]; amsMapping: number[]; useAMS: boolean } {
    const dualNozzle = isDualNozzleModel(model);
    const ams3h = model === "h3c";
    const externalTrays = dualNozzle ? [254, 255] : [254];
    const useAMS = options.useAMS !== false;
    const validate = (value: unknown, label: string): void => {
      if (
        !Number.isInteger(value) ||
        (ams3h
          ? (value as number) !== -1 && !isH3cFeed(value as number)
          : (value as number) < -1 || ((value as number) > 15 && (value as number) < 128) || (value as number) > (dualNozzle ? 255 : 254))
      ) {
        throw new Error(`${label} values must be integers in ${describeAmsTrayRange({ dualNozzle, ams3h })}; got ${String(value)}`);
      }
    };
    let baseMapping: number[];
    if (options.amsMapping && options.amsMapping.length > 0) {
      for (const value of options.amsMapping) validate(value, "ams_mapping");
      // Bambu Studio sends a tray only for the filaments the plate prints and -1 for every other project filament
      // (SelectMachineDialog::get_ams_mapping_result, SelectMachine.cpp:1463-1500): so does this route.
      baseMapping = studioAmsMapping(options.amsMapping, inspection.usedFilamentPositions);
    } else if (options.amsSlots && options.amsSlots.length > 0) {
      for (const value of options.amsSlots) validate(value, "ams_slots");
      const positions = projectMetadata.usedFilamentPositions;
      if (options.amsSlots.length !== positions.length) {
        throw new Error(
          `ams_slots length ${options.amsSlots.length} does not match used filament count ${positions.length} ` +
          `(plate uses positions ${JSON.stringify(positions)}). Provide one tray per used filament, or use ams_mapping for a raw project-level array.`
        );
      }
      baseMapping = Array<number>(Math.max(projectMetadata.projectFilamentCount, ...positions.map((p) => p + 1))).fill(-1);
      positions.forEach((position, index) => { baseMapping[position] = options.amsSlots![index]; });
    } else {
      if (ams3h) {
        throw new Error("H3C requires AMS-3H slots 28–36, or 247–255 for a dock external spool, in ams_slots or ams_mapping.");
      }
      if (useAMS) {
        throw new Error(
          "AMS printing requires ams_slots or ams_mapping for this sliced file. " +
          `Plate uses project filament positions ${JSON.stringify(inspection.usedFilamentPositions)}; pass one tray per used filament (for example ams_slots: [0]), or use_ams:false for the external spool.`
        );
      }
      const positions = inspection.usedFilamentPositions;
      baseMapping = Array<number>(Math.max(inspection.materials.length, projectMetadata.projectFilamentCount, ...positions.map((p) => p + 1), 1)).fill(-1);
      for (const position of positions) {
        baseMapping[position] = externalTrayForNozzle(inspection.filamentNozzleIndices?.[position], dualNozzle);
      }
    }
    for (const position of inspection.usedFilamentPositions) {
      if (baseMapping[position] === undefined || baseMapping[position] < 0) {
        throw new Error(
          `Missing physical filament mapping for project filament ${position}. ` +
          "Pass ams_slots (one tray per used filament) or ams_mapping with a tray for every used project filament, or use_ams:false for the external spool."
        );
      }
      if (!useAMS && (ams3h ? !isH3cExternal(baseMapping[position]) : !externalTrays.includes(baseMapping[position]))) {
        throw new Error(ams3h
          ? "This H3C plate maps an AMS-3H tray, so it can't be sent with use_ams: false. Leave use_ams out, or map only external spools (247–255)."
          : `External-spool printing requires external spool mapping (${externalTrays.join(" or ")}).`);
      }
    }
    const amsMapping = Array.from(
      { length: Math.max(storesAtFtpRoot(model, "") ? 1 : 5, baseMapping.length, projectMetadata.projectFilamentCount) },
      (_, index) => (index < baseMapping.length ? baseMapping[index] : -1)
    );
    return { baseMapping, amsMapping, useAMS };
  }

  /**
   * A published print command is not proof the printer took it. Listen to the
   * reports the printer pushes anyway (no extra pushall polling on weak P1
   * boards): a new command-verification HMS means the firmware refused the
   * command; PREPARE/SLICING/RUNNING means it started. Attach before publishing.
   */
  private watchDispatch(printer: any, host: string, serial: string, token: string, before: any, assertActive: () => void): { settled: () => Promise<"started" | "unconfirmed">; dispose: () => void } {
    const windowMs = dispatchCheckMs();
    const stillActive = () => { try { assertActive(); } catch { throw new Error(DISPATCH_CANCELLED_MESSAGE); } };
    if (windowMs === 0 || typeof printer?.on !== "function") return { settled: async () => { stillActive(); return "unconfirmed"; }, dispose: () => {} };
    const key = (entry: any) => `${Number(entry?.attr)}:${Number(entry?.code)}:${entry?.timestamp ?? ""}`;
    const known = new Set((Array.isArray(before?.raw?.hms) ? before.raw.hms : []).map(key));
    const judge = (report: any): "started" | "rejected" | undefined => {
      const hms = Array.isArray(report?.hms) ? report.hms : [];
      if (hms.some((entry: any) => Number(entry?.attr) === COMMAND_VERIFICATION_HMS.attr &&
          Number(entry?.code) === COMMAND_VERIFICATION_HMS.code && !known.has(key(entry)))) return "rejected";
      if (["PREPARE", "SLICING", "RUNNING"].includes(String(report?.gcode_state ?? "").toUpperCase())) return "started";
      return undefined;
    };
    let resolveOutcome!: (value: "started" | "rejected" | "cancelled" | undefined) => void;
    const outcome = new Promise<"started" | "rejected" | "cancelled" | undefined>((resolve) => { resolveOutcome = resolve; });
    // cancel_print bumps a local generation; notice it without touching the printer.
    const cancelCheck = setInterval(() => { try { assertActive(); } catch { resolveOutcome("cancelled"); } }, 500);
    const onRaw = (topic: string, payload: Buffer) => {
      if (topic !== `device/${serial}/report`) return;
      let parsed: any;
      try { parsed = JSON.parse(payload.toString()); } catch { return; }
      const verdict = judge(parsed?.print);
      if (verdict) resolveOutcome(verdict);
    };
    printer.on("rawMessage", onRaw);
    const timer = setTimeout(() => resolveOutcome(undefined), windowMs);
    const dispose = () => {
      clearTimeout(timer);
      clearInterval(cancelCheck);
      printer.off?.("rawMessage", onRaw);
    };
    return {
      dispose,
      settled: async () => {
        let verdict: "started" | "rejected" | "cancelled" | undefined;
        try {
          verdict = await outcome;
        } finally {
          dispose();
        }
        if (verdict === "cancelled") throw new Error(DISPATCH_CANCELLED_MESSAGE);
        // Nothing pushed during the window: take one full report, not a polling loop.
        if (verdict === undefined) {
          try { verdict = judge((await this.getSafetyStatus(host, serial, token))?.raw); } catch { /* stays unconfirmed */ }
        }
        if (verdict === "rejected") throw new PrinterRefusal("printer-command-rejected", COMMAND_REJECTED_MESSAGE);
        stillActive();
        return verdict ?? "unconfirmed";
      },
    };
  }

  /** A refused or unconfirmed-then-failed dispatch leaves no job to resume. */
  private async settleRecorded(watcher: { settled: () => Promise<"started" | "unconfirmed"> }, host: string, serial: string, remotePath: string) {
    try {
      return await watcher.settled();
    } catch (error) {
      this.forgetCheckedJob(host, serial, remotePath);
      throw error;
    }
  }

  /**
   * Stop is never gated or queued behind pending checked operations, and it
   * retires the resume record. dispatch sends it over the route that printed
   * (FULU's BambuNetwork); without one it goes over LAN MQTT.
   */
  async cancelJob(host: string, _port: string, apiKey: string, dispatch?: ControlDispatch): Promise<any> {
    const [serial, token] = this.extractBambuCredentials(apiKey);
    cancelPendingPrinterOperations(host, serial);
    this.checkedJobs.delete(`${host}\n${serial}`);
    try {
      if (dispatch) return await dispatch();
      const printer = await this.getPrinter(host, serial, token);
      const reply = await sendDirectControl(printer, "stop");
      return { status: "success", confirmed: Boolean(reply), message: reply ? "The printer accepted Stop." : "Cancel command sent successfully." };
    } catch (error) {
      throw new Error(`Failed to cancel print: ${(error as Error).message}`);
    }
  }

  /** Pause is never gated. */
  async pauseJob(host: string, _port: string, apiKey: string, dispatch?: ControlDispatch): Promise<{ status: string; action: "pause"; message: string; [key: string]: unknown }> {
    const [serial, token] = this.extractBambuCredentials(apiKey);
    try {
      if (dispatch) {
        const result = await dispatch();
        return { status: "success", message: "Pause command sent successfully.", ...result, action: "pause" };
      }
      const printer = await this.getPrinter(host, serial, token);
      const reply = await sendDirectControl(printer, "pause");
      if (!reply) await sleep(COMMAND_SETTLE_MS);
      return { status: "success", action: "pause", confirmed: Boolean(reply), message: reply ? "The printer accepted Pause." : "Pause command sent successfully." };
    } catch (error) {
      throw new Error(`Failed to pause print: ${(error as Error).message}`);
    }
  }

  /**
   * Resume reheats and moves the printer, so it is gated like a print start:
   * only the job this server inspected and started, while a fresh report shows
   * it paused, with its bytes re-read over FTPS and compared. Only a file that
   * could not be re-read, and that this server did not upload itself, asks a
   * person. The record must still be current at every check.
   */
  async resumeJob(host: string, _port: string, apiKey: string, dispatch?: ResumeDispatch): Promise<{ status: string; action: "resume"; message: string; jobName: string; bytesVerified: boolean; [key: string]: unknown }> {
    const [serial, token] = this.extractBambuCredentials(apiKey);
    return withPrinterOperation(host, serial, async (assertActive) => {
      const key = `${host}\n${serial}`;
      const checked = this.checkedJobs.get(key);
      if (!checked) throw new Error("Resume requires a job inspected and started by this server instance. Verify other jobs on the printer before resuming them there.");
      let jobName = path.posix.basename(checked.remotePath);
      const pausedJob = async () => {
        assertActive();
        const status = await this.getSafetyStatus(host, serial, token);
        this.observeReport(host, serial, status.raw);
        if (this.checkedJobs.get(key) !== checked) {
          throw new Error(`${jobName} is no longer the job this server started: it was cancelled, it ended, or another job took its place. Nothing was sent; check the printer and resume it there.`);
        }
        validatePrinterState(status, { ...checked.requirements, requireIdle: false });
        if (status.raw.gcode_state !== "PAUSE") throw new Error("Resume requires a freshly reported paused job.");
        if (!reportsJob(status.raw, checked.remotePath)) throw new Error("Paused job identity does not match this server's inspected artifact.");
        jobName = reportedJobName(status.raw) ?? jobName;
        assertActive();
      };
      await pausedJob();
      const reread = await this.rereadJob(host, token, checked);
      if ("changed" in reread) {
        if (this.checkedJobs.get(key) === checked) this.checkedJobs.delete(key);
        throw new Error(`${jobName} on the printer is no longer the file this server inspected (SHA-256 of ${reread.changed} changed). Nothing was sent, and this job can no longer be resumed from here.`);
      }
      const unread = "unread" in reread ? reread.unread : undefined;
      if (unread !== undefined && checked.uploadedHere) {
        throw new Error(`Could not re-read ${jobName} from the printer over FTPS to confirm it is the inspected file (${unread}). Nothing was sent; resume it at the printer.`);
      }
      const bytesVerified = "verified" in reread;
      assertActive();
      if (!bytesVerified) {
        // Bambu's plug-in placed this file and it cannot be handed back, so only a person can tell it is still the inspected job.
        await requireHumanConfirmation(
          this.confirm,
          `Resume ${jobName} on ${checked.model.toUpperCase()} (${serial})? Bambu's plug-in placed the file and it could not be re-read over FTPS (${unread}), so it is matched by its unique name only. ` +
          `It reheats to its targets (peak nozzle ${checked.maxNozzleTemperature}°C, bed ${checked.maxBedTemperature}°C, chamber ${checked.maxChamberTemperature}°C) and moves. ` +
          `Materials: ${checked.materials.length ? checked.materials.join(", ") : "none declared"}. Inspected file SHA-256: ${checked.sha256}. ` +
          "Confirm the nozzle path is clear and the filament is still loaded."
        );
      }
      // The job may have been resumed, stopped or replaced at the printer during the re-read or the prompt.
      await pausedJob();
      if (dispatch) {
        const result = await dispatch(assertActive, pausedJob);
        return { status: "success", message: `Resume command sent for ${jobName}.`, ...result, action: "resume", jobName, bytesVerified };
      }
      const printer = await this.getPrinter(host, serial, token);
      assertActive();
      const reply = await sendDirectControl(printer, "resume");
      if (!reply) await sleep(COMMAND_SETTLE_MS);
      return { status: "success", action: "resume", confirmed: Boolean(reply), message: reply ? `The printer accepted Resume for ${jobName}.` : `Resume command sent for ${jobName}.`, jobName, bytesVerified };
    });
  }

  /**
   * Re-read a started job's bytes over FTPS: the uploaded file, else the plate
   * G-code the printer extracted from the project to print it. The first file
   * that can be read decides; a mismatch is reported as changed.
   */
  private async rereadJob(host: string, token: string, checked: CheckedJob): Promise<{ verified: string } | { changed: string } | { unread: string }> {
    const candidates = [{ remote: checked.remotePath, sha256: checked.sha256 }];
    if (checked.plate) candidates.push({ remote: extractedPlatePath(checked.remotePath, checked.plate.index), sha256: checked.plate.sha256 });
    const failures: string[] = [];
    for (const candidate of candidates) {
      let sha256: string;
      try { sha256 = await this.remoteSha256(host, token, candidate.remote); }
      catch (error) { failures.push(`${candidate.remote}: ${(error as Error).message}`); continue; }
      return sha256 === candidate.sha256 ? { verified: candidate.remote } : { changed: candidate.remote };
    }
    return { unread: failures.join("; ") };
  }

  /** SHA-256 of a printer file, streamed from an FTPS download into a private directory. */
  private async remoteSha256(host: string, token: string, remotePath: string): Promise<string> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bambu-resume-check-"));
    try {
      const localPath = path.join(directory, "job");
      await this.ftpDownload(host, token, remotePath.replace(/^\/+/, ""), localPath);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(localPath)) hash.update(chunk as Buffer);
      return hash.digest("hex");
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async setTemperature(
    host: string,
    _port: string,
    apiKey: string,
    component: string,
    temperature: unknown,
    options: BambuSafetyOptions = {}
  ) {
    const normalizedComponent = String(component).toLowerCase();
    const heater = normalizedComponent === "bed" ? "bed" :
      ["extruder", "nozzle", "tool", "tool0"].includes(normalizedComponent) ? "nozzle" : undefined;
    if (!heater) {
      throw new Error(
        `Unsupported temperature component: ${component}. Use one of: bed, nozzle, extruder.`
      );
    }
    // Validate before any credential use or connection.
    if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0) {
      throw new Error("Temperature must be a finite, non-negative number in °C.");
    }
    const [serial, token] = this.extractBambuCredentials(apiKey);
    const model = normalizeModel(options.bambuModel);
    const material = options.material?.trim();
    const nozzleDiameter = options.nozzleDiameter ?? 0.4;
    if (temperature > 0 && !model) throw new Error("bambu_model is required before heating.");
    if (temperature > 0 && heater === "nozzle" && !material) {
      throw new Error("Declare material before nozzle heating, including non-RFID external spools.");
    }
    if (temperature > 0 && heater === "nozzle" && (!Number.isFinite(nozzleDiameter) || nozzleDiameter <= 0)) {
      throw new Error("nozzle_diameter must be a positive number for nozzle heating.");
    }
    const targetTemperature = temperature === 0
      ? 0
      : validateTemperature(heater, temperature, model!, material ? [material] : undefined);
    const gcode = `${heater === "bed" ? "M140" : "M104"}${heater === "nozzle" && targetTemperature > 0 ? " T0" : ""} S${targetTemperature}`;
    const send = async (assertActive: () => void) => {
      if (targetTemperature > 0) {
        const validateHeatingStatus = (current: any) => validatePrinterState(current, heater === "nozzle"
          ? manualHeatingRequirements(current, model!, nozzleDiameter, material!)
          : { model: model!, nozzleDiameters: [] });
        validateHeatingStatus(await this.getSafetyStatus(host, serial, token));
        assertActive();
        validateHeatingStatus(await this.getSafetyStatus(host, serial, token));
      }
      const printer = await this.getPrinter(host, serial, token);
      assertActive();
      await publishBambuCommand(printer, "print", "gcode_line", { param: `${gcode}\n` });
      return { status: "success", message: `Temperature command sent for ${normalizedComponent}.`, command: gcode };
    };
    if (targetTemperature === 0) {
      // Heater-off is never gated and cancels pending checked operations.
      cancelPendingPrinterOperations(host, serial);
      return send(() => undefined);
    }
    return withPrinterOperation(host, serial, send);
  }

  async getFiles(host: string, _port: string, apiKey: string, model?: string) {
    const [serial, token] = this.extractBambuCredentials(apiKey);
    const directories = ["cache", "timelapse", "logs"];
    const filesByDirectory: Record<string, string[]> = {};
    const missingDirectories: string[] = [];
    // bambu-js swallowed listing failures as empty folders. List read-only over
    // the shared FTPS options with absolute paths and surface real failures.
    const client = acceptUnspecifiedPasvHost(new FTPClient(15_000));
    try {
      await client.access(this.ftpsOptions(host, token));
      const root = await client.list("/");
      if (usesRootFileAddressing(model, serial)) filesByDirectory["/"] = root.filter(entry => !entry.isDirectory && !entry.isSymbolicLink).map(entry => entry.name);
      for (const directory of directories) {
        const match = root.find(entry => entry.name.toLowerCase() === directory && (entry.isDirectory || entry.isSymbolicLink));
        if (match) {
          filesByDirectory[directory] = (await client.list(`/${match.name}`)).map(entry => entry.name);
        } else {
          filesByDirectory[directory] = [];
          missingDirectories.push(directory);
        }
      }
    } finally {
      client.close();
    }

    const files = Object.entries(filesByDirectory).flatMap(([directory, names]) =>
      names.map((name) => directory === "/" ? `/${name}` : `${directory}/${name}`)
    );

    return {
      files,
      directories: filesByDirectory,
      ...(missingDirectories.length ? { missingDirectories } : {}),
    };
  }

  async getFile(host: string, _port: string, apiKey: string, filename: string, model?: string) {
    const [serial, token] = this.extractBambuCredentials(apiKey);

    const normalized = printerFilePath(filename, model, serial);
    const directory = path.posix.dirname(normalized) === "." ? "" : path.posix.dirname(normalized);
    const baseName = path.posix.basename(normalized);

    let exists = false;

    const client = acceptUnspecifiedPasvHost(new FTPClient(15_000));
    try {
      await client.access(this.ftpsOptions(host, token));
      const entries = await client.list(`/${directory}`);
      exists = entries.some(entry => entry.name === baseName);
    } finally {
      client.close();
    }

    return {
      name: `${directory}/${baseName}`,
      exists,
    };
  }

  async uploadFile(
    host: string,
    _port: string,
    apiKey: string,
    filePath: string,
    filename: string,
    print: boolean,
    options: BambuSafetyOptions = {}
  ) {
    await fs.access(filePath);

    const [serial, token] = this.extractBambuCredentials(apiKey);
    const remotePath = normalizedRemotePath(filename);
    assertSupportedTarget(serial, options.bambuModel);

    if (!print) {
      // A staging upload still writes to the printer. A supported model need not
      // be configured for upload only, but the live identity must allow writes.
      options.signal?.throwIfAborted();
      const status = await this.getSafetyStatus(host, serial, token);
      assertNotStatusOnly(status.model);
      options.signal?.throwIfAborted();
      // Use direct FTP upload (bypasses bambu-js double-path bug)
      const atRoot = !filename.replace(/^\/+/, "").includes("/") && storesAtFtpRoot(options.bambuModel, serial);
      const destination = atRoot ? uniquePrintName(remotePath) : remotePath;
      await this.ftpUpload(host, token, filePath, `/${destination}`);
      return {
        status: "success",
        uploaded: true,
        remotePath: atRoot ? `/${destination}` : destination,
        printRequested: false,
      };
    }

    if (!remotePath.toLowerCase().endsWith(".gcode") || !filePath.toLowerCase().endsWith(".gcode")) {
      throw new Error("Automatic print after upload requires .gcode. Use print_3mf for inspected .3mf project prints.");
    }
    const model = normalizeModel(options.bambuModel);
    if (!model) throw new Error("A supported bambuModel is required before printing.");
    if (model === "h3c") {
      throw new Error("H3C does not support raw .gcode printing; use print_3mf with a sliced .3mf project and explicit AMS-3H or dock external spool mappings.");
    }
    validateExpectedPeaks(options.expectedPeaks);
    return withPrinterOperation(host, serial, (assertActive) => withPrintSnapshot(filePath, (snapshot) =>
      this.printRawPrepared(host, serial, token, snapshot, remotePath, model, assertActive, options.expectedPeaks, options.signal)
    ));
  }

  private async printRawPrepared(
    host: string,
    serial: string,
    token: string,
    filePath: string,
    filename: string,
    model: string,
    assertActive: () => void,
    expectedPeaks?: ExpectedPeakTemperatures,
    signal?: AbortSignal
  ) {
    const inspection = await inspectPrintFile(filePath, { model });
    if (inspection.manufacturing_report?.verdict === "refused") {
      throw new Error(inspection.manufacturing_report.summary || "Refused to print: sliced file contains an isolated floating extrusion.");
    }
    assertExpectedPeaks(expectedPeaks, { nozzle: inspection.maxNozzleTemperature, bed: inspection.maxBedTemperature });
    if (inspection.selectsAms) {
      throw new Error("Raw G-code with AMS selection requires a .3mf project export with verified physical slot mappings.");
    }
    const resumeFile = await checkedFile(inspection, filePath);
    signal?.throwIfAborted();
    const initialStatus = await this.getSafetyStatus(host, serial, token);
    this.validateLoadedGcodeState(initialStatus, inspection);
    const recheckedStatus = await this.getSafetyStatus(host, serial, token);
    this.validateLoadedGcodeState(recheckedStatus, inspection);
    assertSameTerminalJob(initialStatus, recheckedStatus, model);
    assertActive();
    signal?.throwIfAborted();
    // Start a uniquely named copy of the inspected bytes, never a name that can change.
    const remotePath = path.posix.join(path.posix.dirname(filename), uniquePrintName(filename));
    await this.ftpUpload(host, token, filePath, `/${remotePath}`);
    signal?.throwIfAborted();
    const dispatchStatus = await this.getSafetyStatus(host, serial, token);
    const requirements = this.validateLoadedGcodeState(dispatchStatus, inspection);
    assertSameTerminalJob(initialStatus, dispatchStatus, model);
    const printer = await this.getPrinter(host, serial, token);
    assertActive();
    signal?.throwIfAborted();
    const watcher = this.watchDispatch(printer, host, serial, token, dispatchStatus, assertActive);
    this.recordFlightDispatch(host,serial,remotePath,requirements,resumeFile);
    markPrintCommandSent();
    try { await publishBambuCommand(printer, "print", "gcode_file", { param: remotePath }); } catch (error) { watcher.dispose(); throw error; }
    this.recordCheckedJob(host, serial, remotePath, requirements, resumeFile);
    const dispatch = await this.settleRecorded(watcher, host, serial, remotePath);
    return {
      status: "success",
      uploaded: true,
      printRequested: true,
      dispatch,
      remotePath,
      ...(inspection.insert_plan ? { insert_plan: inspection.insert_plan } : {}),
      sha256: inspection.sha256,
      message: dispatch === "started"
        ? `The printer accepted and started ${remotePath}.`
        : `Sent the print command for ${remotePath}; the printer has not reported starting yet. Check get_printer_status before assuming it is printing.`,
    };
  }

  async startJob(host: string, _port: string, apiKey: string, filename: string, options: BambuSafetyOptions = {}) {
    if (filename.toLowerCase().endsWith(".3mf")) {
      throw new Error("Use print_3mf for .3mf project files.");
    }

    const [serial, token] = this.extractBambuCredentials(apiKey);
    const model = normalizeModel(options.bambuModel);
    if (!model) throw new Error("A supported bambuModel is required before printing.");
    if (model === "h3c") {
      throw new Error("H3C does not support raw .gcode printing; use print_3mf with a sliced .3mf project and explicit AMS-3H or dock external spool mappings.");
    }
    const remotePath = printerFilePath(filename, model, serial);
    if (!remotePath.toLowerCase().endsWith(".gcode")) {
      throw new Error("Remote starts require inspectable .gcode. Use print_3mf with the local project for .3mf printing.");
    }
    validateExpectedPeaks(options.expectedPeaks);

    return withPrinterOperation(host, serial, async (assertActive) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bambu-remote-check-"));
      const localPath = path.join(directory, path.basename(remotePath));
      try {
        await this.ftpDownload(host, token, remotePath, localPath);
        // Send a unique copy of the downloaded, inspected bytes. Starting the
        // original remote name would allow it to change after inspection.
        return await withPrintSnapshot(localPath, (snapshot) =>
          this.printRawPrepared(host, serial, token, snapshot, remotePath, model, assertActive, options.expectedPeaks, options.signal)
        );
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });
  }

  private ftpsOptions(host: string, token: string) {
    return {
      host,
      port: 990,
      user: "bblp",
      password: token,
      secure: "implicit" as const,
      // basic-ftp passes getSession() to the data socket. Keep both channels
      // on TLS 1.2, where that session is available at handshake completion;
      // TLS 1.3 tickets arrive later and can break Bambu's required reuse.
      // Node also binds resumable sessions to the host identity. basic-ftp
      // retains these options for its wrapped data socket, so explicitly keep
      // the same host there (nodejs/node#64402 affects implicit FTPS).
      secureOptions: { host, rejectUnauthorized: false, minVersion: "TLSv1.2" as const, maxVersion: "TLSv1.2" as const },
    };
  }

  private async ftpDownload(host: string, token: string, remotePath: string, localPath: string): Promise<void> {
    const client = acceptUnspecifiedPasvHost(new FTPClient(15_000));
    try {
      await client.access(this.ftpsOptions(host, token));
      const size = await client.size(`/${remotePath}`);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_PRINT_FILE_BYTES) {
        throw new Error("Remote print file is empty or exceeds the 256 MiB inspection limit.");
      }
      await client.downloadTo(localPath, `/${remotePath}`);
    } finally {
      client.close();
    }
  }

  private async ftpUpload(
    host: string,
    token: string,
    localPath: string,
    remotePath: string,
    onProgress?: (sent: number, total: number) => void
  ): Promise<void> {
    const client = acceptUnspecifiedPasvHost(new FTPClient(15_000));
    try {
      await client.access(this.ftpsOptions(host, token));
      await uploadBambuFile(client, localPath, remotePath, onProgress);
    } finally {
      client.close();
    }
  }

  private extractBambuCredentials(apiKey: string): [string, string] {
    const separatorIndex = apiKey.indexOf(":");

    if (separatorIndex <= 0 || separatorIndex === apiKey.length - 1) {
      throw new Error("Invalid Bambu credentials format. Expected 'serial:token'.");
    }

    const serial = apiKey.slice(0, separatorIndex).trim();
    const token = apiKey.slice(separatorIndex + 1).trim();

    if (!serial || !token) {
      throw new Error("Invalid Bambu credentials format. Expected 'serial:token'.");
    }

    return [serial, token];
  }

  /**
   * Declare an AMS slot's or the external spool's filament (set_ams_slot). Reads a fresh report first and refuses
   * while a job is active, sends Studio's ams_filament_setting, then reads fresh reports until the slot shows what
   * was sent (applied), shows something else (mismatch), or the read-back window ends (unconfirmed). A spool name
   * stays on this server, and is saved only when the same read-back proves the whole declaration.
   */
  async setAmsSlot(host: string, serial: string, token: string, request: AmsSlotRequest, options: { readBackMs?: number; readBackIntervalMs?: number } = {}): Promise<any> {
    if (!serial.trim() || !token.trim()) {
      throw new Error("Bambu printer serial (bambu_serial) and LAN access code (bambu_token) are required. Configured environment credentials are only used with the configured default host.");
    }
    assertSupportedTarget(serial);
    const readBackMs = options.readBackMs ?? AMS_SLOT_READBACK_MS;
    const intervalMs = options.readBackIntervalMs ?? AMS_SLOT_READBACK_INTERVAL_MS;
    let declaration: SpoolDeclaration | undefined;
    return withPrinterOperation(host, serial, async assertActive => {
      const before = await this.getSafetyStatus(host, serial, token);
      const model = String(before?.model ?? "");
      assertNotStatusOnly(model);
      if (normalizeModel(model) === "h3c") {
        if (request.target?.kind !== "ams" || request.target.amsId !== AMS_3H)
          throw new Error("H3C requires AMS-3H unit 32 and a local tray from 0 to 8.");
        validatePrinterState(before, { model: "h3c", nozzleDiameters: [], verifyMaterials: false });
        checkRackSlot(before.raw, request.target.trayId);
      }
      // The fresh model decides too: a serial the X2D check did not recognise must not reach it over plain MQTT.
      if (normalizeModel(model) === "x2d") {
        throw new Error("set_ams_slot uses LAN MQTT and does not support the X2D.");
      }
      // Fail closed, with the same readiness print dispatch uses: IDLE, FINISH, or a FAILED report the repo
      // already treats as an ended job (isCancelledJob / isFinishedIdleJob). Anything else is refused.
      const raw = before?.raw ?? {};
      const state = String(raw.gcode_state ?? "").toUpperCase();
      if (!["IDLE", "FINISH"].includes(state) && !isCancelledJob(raw, model) && !isFinishedIdleJob(raw, model)) {
        throw new PrinterRefusal("printer-not-ready", `The printer reports ${state || "no state"}: AMS slots are only changed while it is idle or a job has ended. Try again once it reports IDLE or FINISH.`);
      }
      const payload = buildAmsSlotPayload(request, model, String(Date.now()));
      const sent = request.filament;
      const previousTray = reportedAmsSlot(before.raw, request.target, model);
      const previous = previousTray ? describeReportedSlot(previousTray) : undefined;
      const alreadySet = previous !== undefined && amsSlotDifferences(sent, previous, request.clear).length === 0;
      assertActive();
      const printer = await this.getPrinter(host, serial, token);
      declaration = beginSpoolDeclaration(serial, request, model);
      await printer.publish(payload);

      const deadline = Date.now() + readBackMs;
      let reported: ReportedFilament | undefined;
      let confirmed: Record<string, any> | undefined;
      let differences: string[] = ["no report"];
      const reportTopic = `device/${serial}/report`;
      const canListen = typeof (printer as any)?.on === "function" && typeof (printer as any)?.off === "function";
      const waitNextPoll = async (ms: number): Promise<void> => {
        if (!canListen) { await sleep(ms); return; }
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            (printer as any).off("rawMessage", onRaw);
            resolve();
          };
          const onRaw = (topic: string, payload: Buffer) => {
            if (topic !== reportTopic) return;
            try {
              const print = JSON.parse(payload.toString())?.print;
              if (print && (print.ams !== undefined || print.vt_tray !== undefined)) finish();
            } catch { /* ignore */ }
          };
          const timer = setTimeout(finish, ms);
          (printer as any).on("rawMessage", onRaw);
        });
      };
      // One read may still be in flight at the deadline (a fresh read is bounded by its own timeout).
      while (Date.now() + intervalMs <= deadline) {
        await waitNextPoll(intervalMs);
        assertActive();
        let nextRaw: Record<string, any> | undefined;
        try { nextRaw = (await this.getSafetyStatus(host, serial, token))?.raw; } catch { nextRaw = undefined; }
        const tray = nextRaw ? reportedAmsSlot(nextRaw, request.target, model) : undefined;
        if (tray) {
          reported = describeReportedSlot(tray);
          differences = amsSlotDifferences(sent, reported, request.clear);
          if (differences.length === 0) { confirmed = nextRaw; break; }
        }
      }
      const nameNotSaved = declaration.remember(confirmed);

      // "applied" means the slot was seen to change to what was sent; a slot that already said so is "unchanged",
      // since that report cannot show whether the printer took the command.
      const status = differences.length === 0 ? (alreadySet ? "unchanged" : "applied") : reported ? "mismatch" : "unconfirmed";
      const where = request.target.kind === "ams"
        ? `AMS ${request.target.amsId} tray ${request.target.trayId}`
        : `external spool${request.target.nozzle ? ` (${request.target.nozzle} nozzle)` : ""}`;
      const message =
        status === "applied" ? `${where} now reports ${request.clear ? "no filament (cleared)" : `${sent.trayType} ${sent.trayInfoIdx} #${sent.color.slice(0, 6)}`}.` :
        status === "unchanged" ? `${where} already reported these values before the command and still does; the command was sent, but this cannot confirm the printer took it.` :
        status === "mismatch" ? `${where} still reports different ${differences.join(", ")} after the command; the printer may have rejected or adjusted it.` :
        `${where} was not in a fresh report within ${Math.round(readBackMs / 1000)} s; the command was sent but not confirmed.`;
      return {
        status,
        message,
        model,
        slot: request.target,
        requested: payload.print,
        previous: previous ?? null,
        reported: reported ?? null,
        ...(status === "mismatch" ? { differences } : {}),
        ...(request.spoolName ? { spool_name: request.spoolName, spool_name_saved: !nameNotSaved, ...(nameNotSaved ? { spool_name_note: `The name was not saved. ${nameNotSaved}` } : {}) } : {}),
        declaration: "manual",
        note: AMS_SLOT_DECLARATION_NOTE,
      };
    }).finally(() => declaration?.end());
  }

  async disconnectPrinter(host: string, serial: string, token: string): Promise<void> {
    await this.printerStore.disconnectPrinter(host, serial, token);
  }

  async disconnectAll(): Promise<void> {
    await this.printerStore.disconnectAll();
  }
}
