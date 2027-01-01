import { designPrompts } from "../design-guidance.js";
import { checkedSpoolModel } from "./single-spool.js";
import {snapshotFrame} from "./fresh-frame.js";
import {physicalProblems} from "./visual-evidence.js";
import type {VisualSubmission} from "./visual-evidence.js";
import {flightKey,type ReadRecordOptions} from "./flight-record.js";
import {CAD_CAPABILITY,cadEnabled} from "../cad/contracts.js";
/**
 * counterpart/1 tools for every printer type this server drives. Generic
 * adapters supply firmware reads; this module turns them into the shared
 * results, detects capabilities, and fetches camera snapshots.
 */
import { sliceCapabilities, usesBambuCli } from "../slicer/capabilities.js";
import { supportsFilamentPresets } from "../slicer/filament-presets.js";
import { plateLayoutSupported } from "./make-3mf.js";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isAxiosError, type AxiosInstance } from "axios";
import type { PrinterImplementation } from "../types.js";
import { GenericPrinterImplementation, missingIdentityEndpoint, type SnapshotCandidate, type CameraCandidate } from "../printers/generic-base.js";
import {CameraStreams, cameraNativeAvailable, type FrameOptions} from "./camera-stream.js";
import {openHttpCameraSource} from "./camera-sources.js";
import {cameraNumber} from "./camera-tools.js";
import type { BambuImplementation } from "../printers/bambu.js";
import { octoPrintBaseUrl } from "../printers/octoprint-address.js";
import {
  COUNTERPART_CONTRACT,
  PRINTER_KINDS,
  compact,
  progressResult,
  type CameraSnapshotResult,
  type CounterpartCapabilities,
  type CounterpartPrinterInfo,
  type CounterpartProgress,
  type FilamentSlot,
  type PrinterIdentity,
  type PrinterKind,
} from "./contract.js";
import { studioMessage } from "../studio-hms-text.js";
import { mapBambu } from "./progress.js";
import { isDualNozzleModel, normalizeModel } from "../safety/limits.js";
import { feedFromBambuReport, UNKNOWN_FEED, type PrinterFeed } from "../slicer/filament-feed.js";
import { statusOnlyPrinterName } from "../safety/status-only-models.js";
import { SERIAL_MODELS } from "../safety/printer-state.js";
import { modelFromSerial } from "./discovery.js";
import { h3cManualFeedNote, isH3cExternal, isH3cFeed } from "../ams-rack.js";
import { studioFlow, supportedNozzle, type FilamentNozzle } from "../h3c-nozzles.js";
import type { RackTool } from "./sliced-plate.js";
import { detectProfilesRoot } from "../slicer/profile-flatten.js";
import { checkedH3cDock, externalSpoolIssue, h3cDockPrinting, h3cExternalSpool, h3cFeed, h3cZoneReady, is285Spool } from "../safety/h3c.js";
import { PrinterRefusal } from "../refusal.js";
import { decodeToolRack } from "../printers/tool-rack.js";
import { modelSpelling } from "../safety/limits.js";
import { configuredTools } from "./profile-tools.js";
import { bambuDesignContext, configuredHeaterLimits, genericDesignContext, h3cDockUsesExternal, reportedTools, type DesignContext } from "./design-context.js";
import { genericCeilings } from "../safety/gcode-thermal.js";
import {
  bambuColourNames, bambuFilamentProfiles,
  counterpartSlots,
  externalSpools,
  normalizePrinterFilamentInventory,
  resolveFilamentProfileCandidates,
  type FilamentProfileSource,
  type PrinterFilamentInventory,
} from "../printers/bambu-filaments.js";

/**
 * The Bambu print-control dispatch for the configured connection (FULU's
 * BambuNetwork); undefined keeps LAN MQTT. Resume's dispatch receives the
 * checks to repeat before it sends.
 */
export type BambuControlRoute = (command: "stop" | "pause" | "resume") =>
  ((assertActive?: () => void, beforeDispatch?: () => Promise<void>) => Promise<any>) | undefined;

/** Bambu inventory hints: the model and nozzle select model-specific filament profiles. */
export interface BambuFilamentOptions {
  /** get_printer_filaments can display an AMS-3H on a monitored printer. */
  inventoryOnly?: boolean;
  freshSpools?: boolean;
  bambuModel?: string;
  nozzleDiameter?: string;
  nozzleVolumeType?: "Standard" | "High Flow";
  perFilamentNozzles?: boolean;
}

export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 8_000;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export interface PrinterTarget {
  /** Scoped to this host and serial by the dispatcher. Never live identity. */
  bambuModel?: string;
  type: string;
  host: string;
  port: string;
  /** API key for generic printers, "serial:token" for Bambu. */
  apiKey: string;
}

export interface SnapshotOptions {
  capturedAfter?: string;
  savePath?: string;
  timeoutMs?: number;
}

/** No HTTP response at all (refused, timed out, unreachable): the printer is offline, not erroring. */
function unreachable(error: unknown): boolean {
  return isAxiosError(error) && !error.response;
}

/** The printer's web base: PRINTER_HOST as a URL (HTTPS, a reverse proxy's sub-path), or http on host and port. */
function targetBase(target: PrinterTarget): string {
  if (/^https?:\/\//i.test(target.host.trim())) return octoPrintBaseUrl(target.host, target.port);
  const host = target.host.includes(":") && !target.host.startsWith("[") ? `[${target.host}]` : target.host;
  return `http://${host}:${target.port}`;
}

function kindOf(type: string): PrinterKind {
  const kind = type.trim().toLowerCase();
  if (!(PRINTER_KINDS as readonly string[]).includes(kind)) throw new Error(`Unsupported printer type: ${type}`);
  return kind as PrinterKind;
}

function overrideSnapshotUrl(): string | undefined {
  return process.env.PRINTER_CAMERA_SNAPSHOT_URL?.trim() || undefined;
}

/** Bambu's names for its models ("P1S", "A1 Mini", "H2D Pro"), keyed by normalized model. */
const BAMBU_MODEL_NAMES = new Map(Object.values(SERIAL_MODELS).map((name) => [normalizeModel(name), name]));

/**
 * The model with its maker, as Bambu names it ("Bambu Lab P1S"), so a client shows it as given. The serial's prefix
 * names the model first: bambu-node's own model reads the A1 and A1 mini prefixes the other way round.
 */
export function bambuDisplayName(model: string | undefined, serial: string | undefined): string | undefined {
  const name = statusOnlyPrinterName(serial, model) ?? BAMBU_MODEL_NAMES.get(modelFromSerial(serial) ?? normalizeModel(model));
  return name ? `Bambu Lab ${name}` : undefined;
}

/** A design pass reads the printer for at most this long (scan-to-make waits 3.5 s for the whole tool). */
function designLiveMs(): number {
  const raw = Number(process.env.DESIGN_CONTEXT_LIVE_MS?.trim() || 3000);
  return Number.isFinite(raw) && raw >= 0 && raw <= 60_000 ? raw : 3000;
}
/** A Bambu report older than this is no longer the printer's current inventory. */
const DESIGN_FRESH_MS = 30_000;

function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    // Cleared when the read settles, so it never holds the process open on its own.
    timer = setTimeout(() => reject(new Error("The printer did not answer in time.")), designLiveMs());
  });
  work.catch(() => undefined);
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export class CounterpartService {
  private readonly streams = new CameraStreams();
  private readonly generations = new Map<string, number>();
  private closed = false;
  constructor(
    private readonly implementation: (type: string) => PrinterImplementation | Promise<PrinterImplementation>,
    private readonly http: AxiosInstance,
    private readonly server: { name: string; version: string },
    /** The slicer filament profile for a slot's material (undefined: the configured default). */
    private readonly filamentProfile?: (material: string | undefined) => Promise<string | undefined>,
    /** The slicer whose BBL/filament profiles resolve Bambu trays by tray_info_idx. */
    private readonly bambuProfileSource: () => FilamentProfileSource = () => ({})
  ) {}

  private async generic(target: PrinterTarget): Promise<GenericPrinterImplementation | undefined> {
    const implementation = await this.implementation(target.type);
    return implementation instanceof GenericPrinterImplementation ? implementation : undefined;
  }

  /**
   * The filaments the printer can feed itself, for a multi-colour slice (src/slicer/filament-feed.ts): a Bambu
   * printer's AMS trays and external spools from a fresh report; unknown for other printers or without one.
   */
  async printerFeed(target: PrinterTarget, model: string | undefined): Promise<PrinterFeed> {
    const dual = isDualNozzleModel(model);
    const unknown = (source: string) => UNKNOWN_FEED(source, dual);
    if (await this.generic(target)) return unknown("this printer type doesn't report a multi-material unit");
    const [serial, token] = target.apiKey.split(":");
    if (!serial || !token) return unknown("no printer is configured to ask");
    try {
      const bambu = await this.bambu(target);
      let status = await bambu.getStatus(target.host, target.port, target.apiKey);
      const readFeed = () => {
        const name = statusOnlyPrinterName(serial, status?.model);
        return name ? unknown(`Bambu Lab ${name} feeds are unavailable for slicing`)
          : feedFromBambuReport(status?.raw, status?.connected === true, dual);
      };
      let feed = readFeed();
      // An idle printer's first push can carry only an empty vt_tray before the AMS block arrives.
      // Skip the 1.5 s wait when the report already has an AMS block or a populated external spool.
      const rawReport = status?.raw ?? {};
      const vtType = typeof rawReport.vt_tray?.tray_type === "string" ? rawReport.vt_tray.tray_type.trim() : "";
      const hasPopulatedExternal = vtType.length > 0 && vtType.toLowerCase() !== "none";
      const hasAmsBlock = Boolean(rawReport.ams && (Array.isArray(rawReport.ams.ams) || rawReport.ams.ams_exist_bits !== undefined));
      if (status?.connected === true && !statusOnlyPrinterName(serial, status.model) && (!feed.known || (feed.ams_slots === 0 && !hasAmsBlock && !hasPopulatedExternal))) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        status = await bambu.getStatus(target.host, target.port, target.apiKey);
        feed = readFeed();
      }
      return feed;
    } catch {
      return unknown("the printer could not be reached");
    }
  }

  private async bambu(target: PrinterTarget): Promise<BambuImplementation> {
    const implementation = await this.implementation(target.type);
    if (
      implementation instanceof GenericPrinterImplementation ||
      typeof (implementation as Partial<BambuImplementation>).getSafetyStatus !== "function"
    ) {
      throw new Error(`Unsupported printer type: ${target.type}`);
    }
    return implementation as BambuImplementation;
  }

  async printRecord(target:PrinterTarget,options:ReadRecordOptions={}) {
    const implementation=await this.implementation(target.type),generic=implementation instanceof GenericPrinterImplementation?implementation:undefined;
    const serial=target.apiKey.split(':')[0];
    return implementation.flightRecords.read(generic?generic.flightRecordKey(target.host,target.port):flightKey(target.host,serial),options);
  }

  async assessPrintRecord(target:PrinterTarget,input:VisualSubmission){
    const implementation=await this.implementation(target.type),generic=implementation instanceof GenericPrinterImplementation?implementation:undefined;
    const key=generic?generic.flightRecordKey(target.host,target.port):flightKey(target.host,target.apiKey.split(':')[0]);
    return implementation.flightRecords.submitVisual(key,input);
  }

  private physicalSample(target:PrinterTarget, implementation: PrinterImplementation) {
    const generic=implementation instanceof GenericPrinterImplementation?implementation:undefined;
    const key=generic?generic.flightRecordKey(target.host,target.port):flightKey(target.host,target.apiKey.split(':')[0]);
    void implementation.flightRecords.sample(key,after=>this.cameraSnapshot(target,{timeoutMs:8000,capturedAfter:after})).catch(()=>undefined);
  }

  async printProgress(target: PrinterTarget, options: { connectionMode?: string; obnSlicerCredentials?: boolean } = {}): Promise<CounterpartProgress> {
    const generic = await this.generic(target);
    if (!generic) {
      const bambu = await this.bambu(target);
      const status = await bambu.getStatus(target.host, target.port, target.apiKey, true);
      this.physicalSample(target, bambu);
      const serial = target.apiKey.split(":")[0];
      const model = status?.raw?.model?.trim?.() || modelFromSerial(serial);
      const isStatusOnly = Boolean(statusOnlyPrinterName(serial, target.bambuModel ?? model));
      const progress = mapBambu(status?.raw, status?.observedAt ?? new Date().toISOString(), {
        connected: status?.connected === true,
        // A status query can target a different printer from the default.
        // Use the report first. A serial prefix is a display hint only.
        model, serial, names: bambuColourNames(this.bambuProfileSource()),
        connectionMode: isStatusOnly ? undefined : options.connectionMode,
        obnSlicerCredentials: isStatusOnly ? undefined : options.obnSlicerCredentials,
        messageFor: (kind, code) => studioMessage(kind, code, serial),
      });
      const physical = bambu.flightRecords.physicalForReport(
        flightKey(target.host, serial), status?.connected === true ? status.raw : undefined,
      );
      return {...progress,physical,problems:[...physicalProblems(physical, progress.state === "finished"),...progress.problems]};
    }
    try {
      const progress=await generic.observedProgress(target.host,target.port,target.apiKey);
      this.physicalSample(target, generic);
      const physical=generic.flightRecords.physicalForReport(generic.flightRecordKey(target.host,target.port),{subtask_name:progress.job?.name,gcode_state:progress.state});
      return {...progress,physical,problems:[...physicalProblems(physical, progress.state === "finished"),...progress.problems]};
    } catch (error) {
      if (unreachable(error)) return progressResult(new Date().toISOString(), "offline", { problems: [] });
      throw error;
    }
  }

  /**
   * What this MCP can do for the configured printer (scan-to-make #815). The printer is asked for its identity and live
   * capabilities (layers, pause, camera) within PRINTER_INFO_LIVE_MS (default 10000 ms); when it doesn't answer in time
   * the answer comes from configuration alone, with live: false, instead of waiting on the printer's own timeouts.
   * A caller checking installed features (diagnostics or slicing) can opt out of all live requests.
   * Counterpart refreshes a configuration-only answer when it next checks printer readiness.
   */
  async printerInfo(target: PrinterTarget, configuredOnly = false): Promise<CounterpartPrinterInfo> {
    const raw = Number(process.env.PRINTER_INFO_LIVE_MS?.trim() || 10_000);
    const bound = Number.isFinite(raw) && raw >= 0 && raw <= 60_000 ? raw : 10_000;
    if (configuredOnly || bound === 0) return this.configuredPrinterInfo(target);
    const live = this.livePrinterInfo(target);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), bound); timer.unref?.(); });
    const answered = await Promise.race([live.then(info => ({ ...info, live: true }), () => undefined), late]);
    clearTimeout(timer);
    if (answered) return answered as CounterpartPrinterInfo;
    live.catch(() => undefined);
    return this.configuredPrinterInfo(target);
  }

  /**
   * counterpart_design_context: configured limits always, plus what the printer reports now when `configuredOnly` is
   * false. Each live read is bounded (DESIGN_CONTEXT_LIVE_MS), so a design pass never waits on an unreachable
   * printer; a failed, late, stale or mismatched read leaves the inventory unknown. Never authorizes printing.
   */
  async designContext(target: PrinterTarget, configuredOnly = false): Promise<DesignContext> {
    const generic = await this.generic(target);
    return generic ? this.genericDesignContext(generic, target, configuredOnly) : this.bambuDesignContext(target, configuredOnly);
  }

  /** Only advertise mixed-nozzle H3C slicing when Bambu Studio's installed profile tree includes H3C multi_nozzle_rules.json. */
  hasRackSlicing(): boolean {
    try {
      const source = this.bambuProfileSource();
      const slicerType = source.slicerType ?? "bambustudio";
      if (slicerType !== "bambustudio") return false;
      const root = detectProfilesRoot(source.slicerPath, slicerType);
      const file = path.resolve(root, "../info/multi_nozzle_rules.json");
      const rules = JSON.parse(readFileSync(file, "utf8")).printer_models?.["Bambu Lab H3C"];
      return !!rules && ["0.2", "0.4", "0.6", "0.8"].every(d => rules[d] && typeof rules[d] === "object");
    } catch { return false; }
  }

  private async bambuDesignContext(target: PrinterTarget, configuredOnly: boolean): Promise<DesignContext> {
    const [serial, token] = target.apiKey.split(":");
    const statusOnly = statusOnlyPrinterName(serial, target.bambuModel);
    // counterpart_printer_info's model, so a client can compare the two.
    const model = statusOnly ?? (target.bambuModel || modelFromSerial(serial) || undefined);
    const isH3c = normalizeModel(model) === "h3c";
    const rackSlicing = isH3c && this.hasRackSlicing();
    const configured = bambuDesignContext(model, undefined, rackSlicing);
    // Status-only printers (e.g. P3C) have no design feed path here: name them and stop.
    if (statusOnly || configuredOnly || !target.host || !serial || !token) return configured;
    try {
      const bambu = await this.bambu(target);
      const status = await bounded(bambu.getSafetyStatus(target.host, serial, token));
      const receivedAt = status?.observation?.receivedAt;
      const now = Date.now();
      if (status?.connected === false || status?.observation?.source !== "mqtt" || !Number.isSafeInteger(receivedAt) ||
          receivedAt > now || now - receivedAt > DESIGN_FRESH_MS) return configured;
      if (isH3c) {
        const reported = typeof status?.model === "string" ? modelSpelling(status.model) : undefined;
        if (reported && reported !== "h3c" && statusOnlyPrinterName(serial, status.model) !== "H3C") return configured;
        const raw = status.raw ?? {};
        const profiles = bambuFilamentProfiles(this.bambuProfileSource());
        const { trays } = normalizePrinterFilamentInventory(status, profiles, "h3c", undefined, serial);
        const rack = decodeToolRack(raw, "h3c")?.nozzles ?? [];
        const externalSlots = new Set(rack.flatMap(nozzle => {
          if (nozzle.present !== true || nozzle.addrId === undefined) return [];
          const ext = h3cDockUsesExternal(raw, nozzle);
          return ext !== undefined ? [ext] : [];
        }));
        const ext = externalSpools(status, profiles, "h3c", undefined, serial);
        trays.push(...(rack.length > 0 ? ext.filter(t => t.slot !== null && isH3cExternal(t.slot) && externalSlots.has(t.slot)) : ext));
        return bambuDesignContext("H3C", { raw, receivedAt, trays }, rackSlicing);
      }
      const seen = checkedSpoolModel(status, model);
      const profiles = bambuFilamentProfiles(this.bambuProfileSource());
      const { trays } = normalizePrinterFilamentInventory(status, profiles, seen, undefined, serial);
      trays.push(...externalSpools(status, profiles, seen, undefined, serial));
      return bambuDesignContext(model ?? seen, { raw: status.raw ?? {}, receivedAt, trays });
    } catch {
      return configured; // offline design keeps the configured limits and an unknown inventory
    }
  }

  private async genericDesignContext(generic: GenericPrinterImplementation, target: PrinterTarget, configuredOnly: boolean): Promise<DesignContext> {
    const maxC = configuredHeaterLimits(process.env, genericCeilings);
    const profileTools=await configuredTools(this.bambuProfileSource().slicerType ?? "prusaslicer");
    if (configuredOnly) return genericDesignContext({ maxC,profileTools });
    const { host, port, apiKey } = target;
    const [identity, facts, slots] = await Promise.allSettled([
      bounded(generic.counterpartIdentity(host, port, apiKey)),
      bounded(generic.counterpartDesignFacts(host, port, apiKey)),
      bounded(generic.counterpartFilaments(host, port, apiKey)),
    ]);
    const value = <T>(result: PromiseSettledResult<T>): T | undefined => result.status === "fulfilled" ? result.value : undefined;
    return genericDesignContext({
      maxC, profileTools, observedAt: Date.now(), model: value(identity)?.model, facts: value(facts), slots: value(slots),
    });
  }

  /** Keep offline and connected replies on the same capability contract. */
  private bambuInfo(model: string | undefined, serial: string | undefined): {identity: PrinterIdentity; capabilities: CounterpartCapabilities} {
    const statusOnly = statusOnlyPrinterName(serial, model);
    return {
      identity: {model: statusOnly ?? model, displayName: bambuDisplayName(model, serial), serial},
      capabilities: {
        progress: true, layers: true, camera: overrideSnapshotUrl() ? "http-snapshot" : "none",
        // The emergency pause tool remains ungated. Do not promise a tested
        // pause/resume workflow in clients for a monitor.
        filaments: statusOnly ? "none" : "ams", pause: !statusOnly, resume: !statusOnly, cancel: true,
        print3mf: !statusOnly, gcode: !statusOnly && normalizeModel(model) !== "h3c",
        slicing: statusOnly ? {supports: false, copies: false, orient: false}
          : sliceCapabilities(this.bambuProfileSource().slicerType ?? "bambustudio", true),
        // Only a printable model with a known plate area, sliced through the Bambu-compatible CLI.
        ...(!statusOnly && plateLayoutSupported(model) && usesBambuCli(this.bambuProfileSource().slicerType ?? "bambustudio", true)
          ? {plateLayout: true} : {}),
        ...(!statusOnly && supportsFilamentPresets(this.bambuProfileSource().slicerType ?? "bambustudio")
          ? {filamentPresets: true, customFilaments: true} : {}),
      },
    };
  }

  /** The answer from configuration alone: no printer traffic. */
  private async configuredPrinterInfo(target: PrinterTarget): Promise<CounterpartPrinterInfo> {
    const kind = kindOf(target.type);
    const generic = await this.generic(target);
    let identity: PrinterIdentity = {};
    let capabilities: CounterpartCapabilities;
    if (!generic) {
      const model = target.bambuModel || undefined;
      const serial = target.apiKey.split(":")[0] || undefined;
      ({identity, capabilities} = this.bambuInfo(model, serial));
    } else {
      // Unknown until the printer answers: reported as not available rather than guessed.
      const genericSlicer = this.bambuProfileSource().slicerType ?? "prusaslicer";
      capabilities = {
        progress: true, layers: false, camera: overrideSnapshotUrl() ? "http-snapshot" : "none", filaments: "single",
        pause: false, resume: false, cancel: true, print3mf: false, gcode: true,
        slicing: sliceCapabilities(genericSlicer, false),
        ...(supportsFilamentPresets(genericSlicer) ? {filamentPresets: true, customFilaments: true} : {}),
      };
    }
    if (cadEnabled()) capabilities.cad = CAD_CAPABILITY;
    capabilities.diagnostics = true;
    capabilities.partMeshes = true;
    // A configured HTTP camera still works when the printer is offline.
    // Never ask the printer to discover cameras on this path.
    capabilities.cameraStream = (await this.cameraCandidates(target, true)).length > 0 && await cameraNativeAvailable();
    return compact({
      contract: COUNTERPART_CONTRACT,
      server: this.server,
      designPrompts: designPrompts(cadEnabled()),
      printer: { kind, host: target.host, ...identity },
      capabilities,
      live: false,
    }) as CounterpartPrinterInfo;
  }

  private async livePrinterInfo(target: PrinterTarget): Promise<CounterpartPrinterInfo> {
    const kind = kindOf(target.type);
    const generic = await this.generic(target);
    let identity: PrinterIdentity = {};
    let capabilities: CounterpartCapabilities;
    if (!generic) {
      const status = await (await this.bambu(target)).getStatus(target.host, target.port, target.apiKey);
      if (status?.connected !== true || status.status === "UNKNOWN") throw new Error("No live Bambu report.");
      const model = typeof status?.model === "string" && status.model !== "Unknown" ? status.model : target.bambuModel;
      const serial = typeof status?.serial === "string" && status.serial ? status.serial : target.apiKey.split(":")[0] || undefined;
      ({identity, capabilities} = this.bambuInfo(model || undefined, serial));
    } else {
      const { host, port, apiKey } = target;
      identity = await generic.counterpartIdentity(host, port, apiKey).catch(error => {
        // A legacy endpoint can be missing on a reachable printer. Only a
        // response from the device counts as evidence of a live connection.
        if (!missingIdentityEndpoint(error)) throw error;
        return {};
      });
      const [layers, pauseResume, camera] = await Promise.all([
        generic.reportsLayers(host, port, apiKey).catch(() => false),
        generic.supportsPauseResume(host, port, apiKey).catch(() => false),
        this.cameraCapability(generic, target),
      ]);
      const genericSlicer = this.bambuProfileSource().slicerType ?? "prusaslicer";
      capabilities = {
        progress: true, layers, camera, filaments: "single",
        pause: pauseResume, resume: pauseResume, cancel: true, print3mf: false, gcode: true,
        slicing: sliceCapabilities(genericSlicer, false),
        ...(supportsFilamentPresets(genericSlicer) ? {filamentPresets: true, customFilaments: true} : {}),
      };
    }
    if (cadEnabled()) capabilities.cad = CAD_CAPABILITY;
    capabilities.diagnostics = true;
    capabilities.partMeshes = true;
    const streamCandidates = await this.cameraCandidates(target).catch(() => []);
    capabilities.cameraStream = await cameraNativeAvailable() && streamCandidates.length > 0 &&
      (capabilities.camera !== "none" || streamCandidates.some(candidate => candidate.configured));
    return compact({
      contract: COUNTERPART_CONTRACT,
      server: this.server,
      designPrompts: designPrompts(cadEnabled()),
      printer: { kind, host: target.host, ...identity },
      capabilities,
    }) as CounterpartPrinterInfo;
  }

  /** http-snapshot when the firmware names a snapshot URL, or a conventional fallback answers with a JPEG. */
  private async cameraCapability(generic: GenericPrinterImplementation, target: PrinterTarget): Promise<"http-snapshot" | "none"> {
    if (overrideSnapshotUrl()) return "http-snapshot";
    const candidates = await generic.snapshotCandidates(target.host, target.port, target.apiKey).catch(() => []);
    if (candidates.some((candidate) => candidate.configured)) return "http-snapshot";
    for (const candidate of candidates) {
      try {
        await this.fetchJpeg(this.resolve(candidate.url, target)[0], target, 3_000);
        return "http-snapshot";
      } catch {
        // Not a camera.
      }
    }
    return "none";
  }

  /**
   * bambu-printer-mcp's get_printer_filaments for Bambu: the live AMS inventory
   * from MQTT. The first push from an idle printer can be sparse (model and
   * modules); AMS data follows, so an empty live inventory is read once more.
   */
  async bambuFilaments(target: PrinterTarget, options: BambuFilamentOptions = {}): Promise<PrinterFilamentInventory & {
    slots: FilamentSlot[];
    verifiedModel?: string;
    /** Hardware faults (apply even to pre-sliced plates). */
    h3cHardwareIssues?: Record<number, string>;
    /** Profile/nozzle mismatches (apply to unsliced slices only; ignored when sliced:true). */
    h3cNozzleIssues?: Record<number, string>;
    /** Deprecated alias combining hardware + nozzle issues for callers that only check dock issues. */
    h3cDockIssues?: Record<number, string>;
    h3cTools?: Record<number, RackTool>;
    h3cNozzles?: Record<number, FilamentNozzle>;
    h3cManualFeedNotes?: Record<number, string>;
  }> {
    const bambu = await this.bambu(target);
    const source = this.bambuProfileSource();
    // Resolve the selected slicer's profiles once per inventory, so a changed profile tree is seen on the next read.
    const profiles = bambuFilamentProfiles(source);
    const read = async () => {
      const status = options.freshSpools
        ? await bambu.getFreshFilamentStatus(target.host, target.apiKey)
        : await bambu.getStatus(target.host, target.port, target.apiKey);
      if (status?.connected === false) throw new Error(`Could not read the printer's filament: ${status?.error ?? "not connected"}`);
      const name = statusOnlyPrinterName(target.apiKey.split(":")[0], status?.model ?? target.bambuModel);
      if (name) throw new Error(`Bambu Lab ${name} feeds are unavailable for slicing. Check get_printer_status for the printer's report.`);
      const model = options.freshSpools ? checkedSpoolModel(status, options.bambuModel) : options.bambuModel;
      return { status, model, inventory: normalizePrinterFilamentInventory(status, profiles, model, options.nozzleDiameter, target.apiKey.split(":")[0]) };
    };
    let { status, model, inventory } = await read();
    const rawReport = status?.raw ?? {};
    const vtType = typeof rawReport.vt_tray?.tray_type === "string" ? rawReport.vt_tray.tray_type.trim() : "";
    const hasPopulatedExternal = vtType.length > 0 && vtType.toLowerCase() !== "none";
    const hasAmsBlock = Boolean(rawReport.ams && (Array.isArray(rawReport.ams.ams) || rawReport.ams.ams_exist_bits !== undefined));
    if (inventory.trays.length === 0 && !hasAmsBlock && !hasPopulatedExternal) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      ({ status, model, inventory } = await read());
    }
    const external = externalSpools(status, profiles, model, options.nozzleDiameter, target.apiKey.split(":")[0]);
    const h3cHardwareIssues: Record<number, string> = {};
    const h3cNozzleIssues: Record<number, string> = {};
    const h3cTools: Record<number, RackTool> = {};
    const h3cNozzles: Record<number, FilamentNozzle> = {};
    const h3cManualFeedNotes: Record<number, string> = {};
    if (options.freshSpools && model === "h3c") {
      const raw = status.raw ?? {};
      const diameter = options.nozzleDiameter ? Number(options.nozzleDiameter) : NaN;
      const flow = options.nozzleVolumeType ?? "Standard";
      const expectedFlow = flow === "High Flow" ? "highflow" : "standard";
      const tools = reportedTools(raw, model);
      for (const tray of [...inventory.trays, ...external]) {
        if (tray.slot === null) continue;
        if (!isH3cFeed(tray.slot)) {
          h3cHardwareIssues[tray.slot] = "H3C needs a verified AMS-3H dock.";
          continue;
        }
        let dock: ReturnType<typeof checkedH3cDock>;
        try { dock = checkedH3cDock(raw, tray.slot); }
        catch (error) {
          if (!(error instanceof PrinterRefusal)) throw error;
          h3cHardwareIssues[tray.slot] = error.message;
          continue;
        }
        const tool = tools.find(t => t.dock === dock.slot_id + 1);
        if (!tool?.type || !tool.flow) {
          h3cHardwareIssues[tray.slot] = `Cannot verify the nozzle at ${tray.label}. Check its size and flow.`;
          continue;
        }
        const isExt = isH3cExternal(tray.slot);
        if (!isExt && !h3cZoneReady(raw, tray.slot)) {
          h3cHardwareIssues[tray.slot] = `The drying zone for ${tray.label} is busy or hasn't reported an idle state. Choose another zone or refresh the spools when drying is done.`;
          continue;
        }
        const feed = h3cFeed(raw, tray.slot, dock);
        if (!feed) {
          h3cHardwareIssues[tray.slot] = h3cDockPrinting(raw, dock.slot_id)
            ? `${tray.label} is currently feeding or printing.`
            : `The hotend at ${tray.label} is neither loaded with this spool nor empty and ready to load it. Load this spool into it on the printer, then refresh the spools.`;
          continue;
        }
        const spool = isExt ? h3cExternalSpool(raw, tray.slot) : undefined;
        if (spool && (!tray.loaded || (!dock.tpu285 && is285Spool(spool)))) {
          const issue = externalSpoolIssue(raw, tray.slot, undefined, dock.tpu285);
          if (issue) { h3cHardwareIssues[tray.slot] = issue; continue; }
        }
        h3cTools[tray.slot] = {
          diameterMm: tool.diameterMm,
          type: tool.type,
          flow: tool.flow,
          ...(feed === "empty" ? { empty: true } : {}),
          ...(spool && is285Spool(spool) ? { spool285: true } : {}),
        };
        if (isExt && feed === "empty") h3cManualFeedNotes[tray.slot] = h3cManualFeedNote(tray.slot);
        if (options.perFilamentNozzles) {
          const nozzle = supportedNozzle(tool.diameterMm, tool.flow === "highflow" ? "high_flow" : tool.flow);
          if (!nozzle) {
            h3cNozzleIssues[tray.slot] = `Cannot verify a supported H3C nozzle for ${tray.label}. Check its size and flow.`;
            continue;
          }
          const profile = resolveFilamentProfileCandidates(tray.tray_info_idx ?? "", profiles.index, model, String(nozzle.diameter), { flow: studioFlow(nozzle), perFilament: true });
          h3cNozzles[tray.slot] = nozzle;
          tray.label = `${tray.label} · ${nozzle.diameter} mm ${studioFlow(nozzle)}`;
          tray.resolved_profile_path = profile.resolution === "exact-model-nozzle" ? profile.paths[0] ?? null : null;
          if (!tray.resolved_profile_path) {
            h3cNozzleIssues[tray.slot] = `No compatible ${tray.spool_name ?? tray.tray_type} profile for ${tray.label}. ${dock.tpu285
              ? "It needs one for 2.85 mm filament." : "Choose another dock."}`;
          }
          continue;
        }
        const uniform = resolveFilamentProfileCandidates(tray.tray_info_idx ?? "", profiles.index, model, options.nozzleDiameter, { flow, perFilament: false });
        tray.resolved_profile_path = uniform.paths[0] ?? null;
        if (Number.isFinite(diameter) && Math.abs(tool.diameterMm - diameter) > 0.0001) {
          h3cNozzleIssues[tray.slot] = `${tray.label} has a ${tool.diameterMm} mm nozzle. This profile needs ${diameter} mm. Choose a matching dock or change the printer profile.`;
        } else if (tool.flow !== expectedFlow) {
          h3cNozzleIssues[tray.slot] = `${tray.label} has a different flow rating. This profile needs a ${flow} nozzle. Choose a matching dock or change the printer profile.`;
        }
      }
    }
    const h3cDockIssues: Record<number, string> = { ...h3cNozzleIssues, ...h3cHardwareIssues };
    const ams = options.freshSpools ? status.raw?.ams ?? status.ams : undefined;
    return {
      slots: counterpartSlots(inventory, external, ams),
      ...inventory,
      ...(options.freshSpools && { verifiedModel: model }),
      ...(Object.keys(h3cHardwareIssues).length ? { h3cHardwareIssues } : {}),
      ...(Object.keys(h3cNozzleIssues).length ? { h3cNozzleIssues } : {}),
      ...(Object.keys(h3cDockIssues).length ? { h3cDockIssues } : {}),
      ...(Object.keys(h3cTools).length ? { h3cTools } : {}),
      ...(Object.keys(h3cNozzles).length ? { h3cNozzles } : {}),
      ...(Object.keys(h3cManualFeedNotes).length ? { h3cManualFeedNotes } : {}),
    };
  }

  async filaments(target: PrinterTarget, options: BambuFilamentOptions = {}): Promise<{
    slots: FilamentSlot[];
    verifiedModel?: string;
    h3cHardwareIssues?: Record<number, string>;
    h3cNozzleIssues?: Record<number, string>;
    h3cDockIssues?: Record<number, string>;
    h3cTools?: Record<number, RackTool>;
    h3cNozzles?: Record<number, FilamentNozzle>;
    h3cManualFeedNotes?: Record<number, string>;
    current_slot?: number | null;
    current_source?: "ams" | "external" | null;
  }> {
    const generic = await this.generic(target);
    if (!generic) return this.bambuFilaments(target, options);
    const slots = await generic.counterpartFilaments(target.host, target.port, target.apiKey);
    const profiled = await Promise.all(slots.map(async (slot) => {
      const profile = await this.filamentProfile?.(slot.material).catch(() => undefined);
      // One spool feeds a single-extruder printer.
      const labelled = { label: "Spool", ...slot };
      return profile ? { ...labelled, profile } : labelled;
    }));
    return compact({ slots: profiled });
  }

  /** Bambu: over the route that printed (route), else LAN MQTT. */
  async pause(target: PrinterTarget, route?: BambuControlRoute) {
    const generic = await this.generic(target);
    if (!generic) return (await this.bambu(target)).pauseJob(target.host, target.port, target.apiKey, route?.("pause"));
    return generic.pauseJob(target.host, target.port, target.apiKey);
  }

  async resume(target: PrinterTarget, route?: BambuControlRoute) {
    const generic = await this.generic(target);
    if (!generic) {
      const dispatch = route?.("resume");
      return (await this.bambu(target)).resumeJob(target.host, target.port, target.apiKey, dispatch);
    }
    return generic.resumeJob(target.host, target.port, target.apiKey);
  }

  async cameraSnapshot(target: PrinterTarget, options: SnapshotOptions = {}): Promise<CameraSnapshotResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) throw new Error("Invalid timeout_ms: expected 100 to 120000.");
    if (options.savePath !== undefined && (!path.isAbsolute(options.savePath) || options.savePath.includes("\0"))) {
      throw new Error("Invalid save_path: expected an absolute file path.");
    }
    const active = this.streams.get(this.cameraKey(target));
    if (active && !active.stopped) {
      const frame=await snapshotFrame(active,timeoutMs,options.capturedAfter);
      const jpeg=frame.status==="frame"&&frame.base64?Buffer.from(frame.base64,"base64"):undefined;
      if (!jpeg) throw new Error("The active camera stream has not produced a frame.");
      if (options.savePath) await fs.writeFile(options.savePath, jpeg);
      return compact({status: "success", format: "image/jpeg", sizeBytes: jpeg.length, base64: jpeg.toString("base64"),
        savedTo: options.savePath, capturedAt: frame.capturedAt, source: active.transport}) as CameraSnapshotResult;
    }
    const deadline = Date.now() + timeoutMs;
    const override = overrideSnapshotUrl();
    let candidates: SnapshotCandidate[];
    if (override) {
      candidates = [{ url: override, source: "env-override", configured: true }];
    } else {
      const generic = await this.generic(target);
      if (!generic) throw new Error("Unsupported: this server has no Bambu camera path. Use bambu-printer-mcp's camera_snapshot, or set PRINTER_CAMERA_SNAPSHOT_URL.");
      candidates = await generic.snapshotCandidates(target.host, target.port, target.apiKey);
      if (!candidates.length) {
        throw new Error(`Unsupported: ${kindOf(target.type)} exposes no camera snapshot URL. Set PRINTER_CAMERA_SNAPSHOT_URL to a JPEG snapshot URL for this printer.`);
      }
    }
    const urls = [...new Set(candidates.flatMap((candidate) => this.resolve(candidate.url, target).map((url) => `${candidate.source}\n${url}`)))];
    const failures: string[] = [];
    for (const entry of urls) {
      const [source, url] = entry.split("\n");
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const jpeg = await this.fetchJpeg(url, target, remaining);
        const capturedAt = new Date().toISOString();
        let savedTo: string | undefined;
        if (options.savePath) {
          await fs.writeFile(options.savePath, jpeg);
          savedTo = options.savePath;
        }
        return compact({ status: "success", format: "image/jpeg", sizeBytes: jpeg.length, base64: jpeg.toString("base64"), savedTo, capturedAt, source }) as CameraSnapshotResult;
      } catch (error) {
        failures.push(`${new URL(url).origin}${new URL(url).pathname}: ${(error as Error).message}`);
      }
    }
    throw new Error(`No camera snapshot within ${timeoutMs} ms. Tried ${failures.length ? failures.join("; ") : "no URL before the deadline"}.`);
  }

  private cameraKey(target: PrinterTarget): string {
    return JSON.stringify([kindOf(target.type), target.host, target.port, target.type.toLowerCase() === "bambu" ? target.apiKey.split(":")[0] : ""]);
  }

  private async cameraCandidates(target: PrinterTarget, configuredOnly = false): Promise<CameraCandidate[]> {
    const override = overrideSnapshotUrl();
    if (configuredOnly && !override) return [];
    const candidates: CameraCandidate[] = override ? [{url: override, source: "env-override", configured: true, transport: "http-snapshot"}]
      : await (await this.generic(target))?.cameraCandidates(target.host, target.port, target.apiKey) ?? [];
    // Choose one configured camera; unsupported formats cannot select another camera.
    const candidate = candidates[0];
    if (!candidate) return [];
    try {
      let supportedURL = true;
      try { this.resolve(candidate.url, target); } catch { supportedURL = false; }
      if (!supportedURL || candidate.unsupportedStream || /\.m3u8(?:[?#]|$)/i.test(candidate.url)) {
        if (!candidate.snapshotUrl) return [];
        this.resolve(candidate.snapshotUrl, target);
        return [{...candidate, url: candidate.snapshotUrl, transport: "http-snapshot"}];
      }
      this.resolve(candidate.url, target);
      if (candidate.snapshotUrl) this.resolve(candidate.snapshotUrl, target);
      return [candidate];
    } catch { return []; }
  }

  async cameraStreamStart(target: PrinterTarget, options: {fps?: number; idleTimeoutMs?: number} = {}) {
    const fps = cameraNumber(options.fps, 1, 0.2, 2, "fps");
    const idleTimeoutMs = cameraNumber(options.idleTimeoutMs, 30000, 5000, 120000, "idle_timeout_ms", true);
    const key = this.cameraKey(target), generation = this.generations.get(key) ?? 0;
    if (!await cameraNativeAvailable()) return {status: "not-supported", reason: "runtime"};
    if (this.closed || generation !== (this.generations.get(key) ?? 0)) throw new Error("Camera stream start was cancelled.");
    const existing = this.streams.get(key);
    if (existing && !existing.stopped) {
      existing.touch(idleTimeoutMs);
      return {status: "running", transport: existing.transport, fps: existing.fps, startedAt: existing.startedAt};
    }
    const candidates = await this.cameraCandidates(target);
    if (this.closed || generation !== (this.generations.get(key) ?? 0)) throw new Error("Camera stream start was cancelled.");
    if (!candidates.length) throw new Error("No camera is configured for this printer. Existing snapshot configuration is used for streaming.");
    const candidate = candidates[0];
    const urls = (raw: string) => this.resolve(raw, target).map(url => ({url, headers: this.cameraHeaders(url, target)}));
    const plan = {urls: urls(candidate.url), snapshots: candidate.snapshotUrl ? urls(candidate.snapshotUrl) : undefined, mode: candidate.transport};
    const {stream, status} = this.streams.start(key, {transport: "http", fps, idleTimeoutMs, skipFirstFrame: false,
      open: handlers => openHttpCameraSource(this.http, plan, fps, handlers)});
    return {status, transport: stream.transport, fps: stream.fps, startedAt: stream.startedAt};
  }

  async cameraStreamFrame(target: PrinterTarget, options: FrameOptions = {}) {
    const sinceSeq = cameraNumber(options.sinceSeq, 0, 0, Number.MAX_SAFE_INTEGER, "since_seq", true);
    const waitMs = cameraNumber(options.waitMs, 0, 0, 10000, "wait_ms", true);
    const minChange = cameraNumber(options.minChange, 0.02, 0, 1, "min_change");
    const maxWidth = options.maxWidth === undefined ? undefined : cameraNumber(options.maxWidth, 300, 1, 4096, "max_width", true);
    const maxBytes = options.maxBytes === undefined ? undefined : cameraNumber(options.maxBytes, 42000, 4096, 5000000, "max_bytes", true);
    if (options.changedOnly !== undefined && typeof options.changedOnly !== "boolean") throw new Error("changed_only must be a boolean");
    return this.streams.get(this.cameraKey(target))?.frame({...options, sinceSeq, waitMs, minChange, maxWidth, maxBytes}) ?? {status: "stopped", seq: 0};
  }

  cameraStreamStop(target: PrinterTarget) {
    const key = this.cameraKey(target);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.streams.stop(key);
    return {status: "stopped"};
  }

  close(): void { this.closed = true; this.streams.stopAll(); }

  private cameraHeaders(url: string, target: PrinterTarget): Record<string, string> {
    const sameOrigin = new URL(url).origin === new URL(targetBase(target)).origin;
    return sameOrigin && target.apiKey && target.type.toLowerCase() !== "bambu" ? {"X-Api-Key": target.apiKey} : {};
  }

  /**
   * Snapshot URLs are written from the printer host's point of view: relative
   * paths and loopback hosts mean the printer itself.
   */
  resolve(raw: string, target: PrinterTarget): string[] {
    const hostIsUrl = /^https?:\/\//i.test(target.host.trim());
    const host = target.host.includes(":") && !target.host.startsWith("[") && !hostIsUrl ? `[${target.host}]` : target.host;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      // A printer reached by URL (HTTPS, a reverse proxy): resolved as OctoPrint's page resolves it in a browser,
      // "/webcam/…" against the web server's root and "webcam/…" against OctoPrint's own sub-path.
      if (hostIsUrl) return [new URL(raw, `${targetBase(target)}/`).toString()];
      const pathPart = raw.startsWith("/") ? raw : `/${raw}`;
      // Relative to the printer host: the web front end on port 80, then the API port.
      return [...new Set([`http://${host}${pathPart}`, `http://${host}:${target.port}${pathPart}`])];
    }
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error(`Unsupported snapshot URL scheme: ${parsed.protocol}`);
    const hostname = hostIsUrl ? new URL(targetBase(target)).hostname : target.host;
    if (LOOPBACK.has(parsed.hostname) && !LOOPBACK.has(hostname)) parsed.hostname = hostname;
    // "localhost" can resolve to ::1 first, and Node 18 has no IPv4 fallback for it: try both loopbacks.
    if (parsed.hostname === "localhost") {
      const v4 = new URL(parsed.toString()); v4.hostname = "127.0.0.1";
      const v6 = new URL(parsed.toString()); v6.hostname = "[::1]";
      return [v4.toString(), v6.toString()];
    }
    return [parsed.toString()];
  }

  private async fetchJpeg(url: string, target: PrinterTarget, timeout: number): Promise<Buffer> {
    // The API key goes only to the printer's own API origin, never to another host.
    const headers = this.cameraHeaders(url, target);
    const response = await this.http.get(url, {
      headers,
      responseType: "arraybuffer",
      timeout: Math.max(1, Math.round(timeout)),
      maxContentLength: MAX_SNAPSHOT_BYTES,
      maxRedirects: Object.keys(headers).length ? 0 : 3,
    });
    const bytes = Buffer.from(response.data as ArrayBuffer);
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      throw new Error(`not a JPEG (${String(response.headers?.["content-type"] ?? "unknown type")}, ${bytes.length} bytes)`);
    }
    return bytes;
  }
}
