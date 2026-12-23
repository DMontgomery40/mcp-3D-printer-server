/**
 * Printers this server recognises in printer status but cannot print, heat, resume or clear errors on yet.
 *
 * They are deliberately absent from MACHINE_LIMITS (limits.ts, so normalizeModel never returns them and no
 * temperature or file check can pass), from the bambu_model choices (VALID_BAMBU_MODELS), from printable setup and
 * discovery tables (SERIAL_MODELS, MODEL_IDS in printer-state.ts) and from every route set (dual-nozzle, H2 FTPS
 * root, cancelled-job, camera). Recognising one only names it: a fresh report that identifies one resolves to its
 * value here, and validatePrinterState and hardware-error clearing refuse it before anything is sent. Stop and
 * heater-off need no identity and stay available.
 *
 * Rechecked at v02.09.02.65, resources/printers/N10.json:89–91 and N11.json:87–89.
 * The -V2 strings are subseries labels. Neither is a separate model_id or serial prefix.
 *
 * H3C: Bambu Studio v02.09.01.70 (commit 56a57d00a591360cf41bf21383915ee5bf357be5), resources/printers/N10.json:
 * display_name "Bambu Lab H3C", model_id "N10", sn_prefix "32X". This is source-derived: no H3C report has been
 * captured here. Its tool rack is decoded for display only. Filament-to-nozzle mapping, G-code forms, upload storage and job
 * commands are not implemented, and it is not an H2C or H2D: never alias it to either.
 *
 * P3C: Bambu Studio v02.09.02.62 (commit 23a33758933e712c6041e1f8f135f7d6b50004aa), resources/printers/N11.json:
 * display_name "Bambu Lab P3C", model_id "N11", sn_prefix "331". Read-only tool-rack status fields are decoded
 * against a contributor-supplied sanitized live report, while its seven-nozzle print and control paths remain
 * unvalidated and blocked; recognising the name does not enable those workflows.
 */
import { modelSpelling } from "./limits.js";

type StatusOnlyPrinter = { model: string; display: string; modelIds: readonly string[]; serialPrefixes: readonly string[] };

const STATUS_ONLY_PRINTERS: readonly StatusOnlyPrinter[] = [
  { model: "h3c", display: "H3C", modelIds: ["N10"], serialPrefixes: ["32X"] },
  { model: "p3c", display: "P3C", modelIds: ["N11"], serialPrefixes: ["331"] },
];

/** Optional setup metadata. These values describe a monitor and never enter the printer model allowlist. */
export function statusOnlyChoices() {
  return STATUS_ONLY_PRINTERS.map(({model, display, serialPrefixes}) => ({
    value: model, label: `${display} (status only)`, prefixes: [...serialPrefixes],
  }));
}

function byIdentity(value: unknown): StatusOnlyPrinter | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const id = value.trim().toUpperCase();
  const name = modelSpelling(value);
  return STATUS_ONLY_PRINTERS.find(printer =>
    printer.modelIds.includes(id) || printer.model === name || modelSpelling(printer.display) === name);
}

function bySerial(serial: unknown): StatusOnlyPrinter | undefined {
  if (typeof serial !== "string") return undefined;
  const prefix = serial.trim().toUpperCase().slice(0, 3);
  return STATUS_ONLY_PRINTERS.find(printer => printer.serialPrefixes.includes(prefix));
}

/** The status-only model value ("h3c") a reported model id, model name or value names, if any. */
export function statusOnlyModel(value: unknown): string | undefined {
  return byIdentity(value)?.model;
}

/** The status-only model value a returned serial number's prefix names, if any. */
export function statusOnlyModelFromSerial(serial: unknown): string | undefined {
  return bySerial(serial)?.model;
}

/** Bambu's display name ("H3C") for a status-only model id, model name or value. */
export function statusOnlyDisplayName(value: unknown): string | undefined {
  return byIdentity(value)?.display;
}

/** Bambu's display name for a status-only printer's serial number. */
export function statusOnlyDisplayNameFromSerial(serial: unknown): string | undefined {
  return bySerial(serial)?.display;
}

/** Use only to restrict actions and describe a configured printer. Never evidence for starting a job. */
export function statusOnlyPrinterName(serial: unknown, model: unknown): string | undefined {
  return statusOnlyDisplayNameFromSerial(serial) ?? statusOnlyDisplayName(model);
}

/** A saved model or serial can restrict an operation, never authorize one. */
export function assertSupportedTarget(serial: unknown, model?: unknown, requested?: unknown): void {
  if (statusOnlyModel(requested)) throw new Error(statusOnlyModelValueMessage(requested));
  const name = statusOnlyPrinterName(serial, model);
  if (name) throw new Error(`The connection for Bambu Lab ${name} is status only. This operation is unavailable. Stop and heater-off still work.`);
}

/** Additional IDs from Bambu Studio device definitions for discovery and display only. */
export const ANNOUNCED_MODEL_IDS: Readonly<Record<string, string>> = { N1: "A1 Mini", N7: "P2S" };

/**
 * Display only. Firmware IDs take priority over a model inferred by the MQTT
 * library. A configured serial is the last resort, never live safety evidence.
 * N1 and N7 are the discovery IDs for A1 mini and P2S.
 */
export function reportDisplayModel(data: Record<string, any>, serial: string, modelIds: Readonly<Record<string, string>>): string {
  for (const value of [data.model_id, data.device?.devModel, data.device?.dev_model, data.model, data.printer_type]) {
    if (typeof value !== "string") continue;
    const id = value.trim().toUpperCase();
    if (Object.prototype.hasOwnProperty.call(modelIds, id)) return modelIds[id];
    if (Object.prototype.hasOwnProperty.call(ANNOUNCED_MODEL_IDS, id)) return ANNOUNCED_MODEL_IDS[id];
    const monitor = statusOnlyDisplayName(id);
    if (monitor) return monitor;
  }
  for (const value of [data.model, data.device?.devModel, data.device?.dev_model, data.printer_type]) {
    if (typeof value === "string" && value.trim() && value.trim().toLowerCase() !== "unknown") return value.trim();
  }
  for (const value of [data.serial, data.serial_number, data.sn, data.device?.sn, serial]) {
    const monitor = statusOnlyDisplayNameFromSerial(value);
    if (monitor) return monitor;
  }
  return "Unknown";
}

/** Whether a model id ("N10"), model name ("Bambu Lab H3C") or model value ("h3c") names a status-only printer. */
export function isStatusOnlyModel(value: unknown): boolean {
  return byIdentity(value) !== undefined;
}

const UNSUPPORTED = "printing, uploading a printable file, heating, resuming and clearing errors are not supported on it yet";

/** Why an operation on a printer that reported itself as status-only was refused before anything was sent to it. */
export function statusOnlyMessage(value: unknown): string {
  const display = statusOnlyDisplayName(value) ?? String(value);
  return `This printer identifies itself as a Bambu Lab ${display}. This server shows its status only: ` +
    `${UNSUPPORTED}, so nothing was sent. Stop and heater-off still work.`;
}

/** Refuses an operation on a printer whose fresh report identified it as status-only, before anything is sent. */
export function assertNotStatusOnly(observedModel: unknown): void {
  if (isStatusOnlyModel(observedModel)) throw new Error(statusOnlyMessage(observedModel));
}

/** Why a status-only model was refused as a bambu_model value. */
export function statusOnlyModelValueMessage(value: unknown): string {
  const display = statusOnlyDisplayName(value) ?? String(value);
  return `bambu_model "${String(value).trim()}": this server recognises the Bambu Lab ${display} in printer status only; ` +
    `${UNSUPPORTED}, so it is not a bambu_model value.`;
}
