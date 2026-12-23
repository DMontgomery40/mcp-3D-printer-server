import { HMS_MESSAGES, PRINT_ERROR_MESSAGES } from "./safety/hms-messages.js";
/**
 * HMS and print-error text from the user's own Bambu Studio download.
 * For display only. Bambu Studio downloads hms_en_<serial prefix>.json and
 * hms_en.json into an hms folder next to BambuStudio.conf; this reads them
 * read-only and returns Bambu's text unchanged, with no advice added. The
 * files are Bambu's and are never copied or redistributed. A CLI-only
 * installation selected with SLICER_PATH can also supply its own bundled
 * tables before the GUI has ever been opened.
 */
import fs from "node:fs";
import path from "node:path";
import { studioConfigPath } from "./studio-print-options.js";
import { detectProfilesRoot } from "./slicer/profile-flatten.js";

type Table = { hms: Map<string, string>; error: Map<string, string> };
const cache = new Map<string, { mtimeMs: number; size: number; table: Table | undefined }>();

function entries(value: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(value)) return map;
  for (const entry of value) {
    const code = typeof entry?.ecode === "string" ? entry.ecode.trim().toUpperCase() : "";
    const text = typeof entry?.intro === "string" ? entry.intro.trim() : "";
    if (/^[0-9A-F]{8}([0-9A-F]{8})?$/.test(code) && text) map.set(code, text);
  }
  return map;
}

function load(file: string): Table | undefined {
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return undefined; }
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return undefined;
  const cached = cache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.table;
  let table: Table | undefined;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"))?.data;
    table = { hms: entries(data?.device_hms?.en), error: entries(data?.device_error?.en) };
  } catch { table = undefined; }
  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, table });
  return table;
}

/** Bambu Studio's downloaded text for a 16-hex HMS code or an 8-hex print_error code, by serial prefix, else from hms_en.json. */
export function studioDownloadedText(kind: "hms" | "error", code: string, serial: string): string | undefined {
  const config = studioConfigPath();
  const prefix = serial.trim().toUpperCase().slice(0, 3);
  const files = [...(/^[0-9A-Z]{3}$/.test(prefix) ? [`hms_en_${prefix}.json`] : []), "hms_en.json"];
  // Bambu Studio 2.9+ stores server-pushed tables under hms/cloud/ and bundled copies under
  // hms/local/, while earlier versions write directly into hms/. Prefer cloud, then local, then legacy hms/.
  const directories = config ? ["cloud", "local", ""].map(sub => path.join(path.dirname(config), "hms", sub)) : [];
  const bundled = selectedStudioHmsDirectory();
  if (bundled) directories.push(bundled);
  for (const name of files) {
    for (const directory of directories) {
      const text = load(path.join(directory, name))?.[kind].get(code.toUpperCase());
      if (text) return text;
    }
  }
  return undefined;
}

/**
 * The hms folder bundled with the Bambu Studio installation SLICER_PATH selects, beside its profiles. Look only in
 * that selected tree: a local table never decides severity, hides a code or authorizes an operation. The slicer type
 * follows the server's own default (Bambu Studio for a Bambu PRINTER_TYPE).
 */
function selectedStudioHmsDirectory(): string | undefined {
  const slicer = process.env.SLICER_PATH?.trim();
  if (!slicer) return undefined;
  const printerType = (process.env.PRINTER_TYPE || "octoprint").trim().toLowerCase();
  const slicerType = (process.env.SLICER_TYPE || (printerType === "bambu" ? "bambustudio" : "")).trim().toLowerCase();
  if (!BAMBU_STUDIO_TYPES.has(slicerType)) return undefined;
  try {
    return path.join(path.dirname(detectProfilesRoot(slicer, "bambustudio")), "hms");
  } catch {
    // Progress and status reads never fail because display text is unavailable.
    return undefined;
  }
}
const BAMBU_STUDIO_TYPES = new Set(["bambustudio", "bambu-studio", "bambu_studio"]);

/** Prefer the same versioned text as the dedicated server. Local text is for display only. */
export function studioMessage(kind: "hms" | "error", code: string, serial: string): string | undefined {
  const entry = (kind === "hms" ? HMS_MESSAGES : PRINT_ERROR_MESSAGES)[code.toUpperCase()];
  const pinned = typeof entry === "string" ? entry : entry?.[serial.trim().toUpperCase().slice(0, 3)] ?? entry?.["*"];
  return pinned ?? studioDownloadedText(kind, code, serial);
}
