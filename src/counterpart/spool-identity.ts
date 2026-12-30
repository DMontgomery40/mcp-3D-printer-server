import fs from "node:fs";
import path from "node:path";
import { h3cTrayIndex, h3cTrayLabel } from "../ams-rack.js";
import { manualSpoolName } from "./manual-spool.js";
import { hasSpoolTag, reportedAt, trayPresent, trayReading, spoolTag } from "./tray-presence.js";

export type ColourNames = {
  spool(filamentId: string, colour: string, sku?: string): string | undefined;
  colour(colour: string): string | undefined;
};
export const NO_COLOUR_NAMES: ColourNames = { spool: () => undefined, colour: () => undefined };
const hex = (s: string) => s.replace(/^#/, "").toUpperCase();
const clean = (s: unknown, max: number) => typeof s === "string" && s.trim().length <= max &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s) ? s.trim() || undefined : undefined;

/** A printer's full product ID and RGBA are distinct from the RGB swatch sent to older clients. */
function catalog(rows: unknown[]): ColourNames {
  const products = new Map<string, string | null>();
  const designColours = new Map<string, string | null>();
  function add(to: Map<string, string | null>, key: string, name: string) {
    if (!to.has(key)) to.set(key, name);
    else if (to.get(key) !== name) to.set(key, null);
  }
  for (const item of rows) {
    const entry = item as Record<string, any>;
    const colours = entry?.fila_color, id = clean(entry?.fila_id, 64)?.toUpperCase();
    const name = clean(entry?.fila_color_name?.en, 64);
    if (!id || !name || !Array.isArray(colours) || colours.length !== 1 ||
        typeof colours[0] !== "string" || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(colours[0])) continue;
    const rgba = (hex(colours[0]) + "FF").slice(0, 8);
    const code = clean(entry.color_code, 32)?.toUpperCase();
    add(products, id + "#" + rgba, name);
    if (code) add(products, id + "#" + rgba + "#" + id.replace(/^GF/, "") + "-" + code, name);
    if (rgba.endsWith("FF")) add(designColours, rgba.slice(0, 6), name);
  }
  return {
    spool(filamentId, colour, sku) {
      const raw = hex(colour), rgba = raw.length === 6 ? raw + "FF" : raw;
      return products.get(filamentId.toUpperCase() + "#" + rgba + (sku ? "#" + sku.toUpperCase() : "")) ?? undefined;
    },
    // Model swatches have no spool identity. Use the hex itself when the catalogue has more than one name.
    colour: colour => designColours.get(hex(colour)) ?? undefined,
  };
}

let cached: { key: string; names: ColourNames } | undefined;
/** Progress needs just the colour table. Never scan all slicer profiles during a live print. */
export function loadColourNames(filamentProfileDir: string | undefined): ColourNames {
  if (!filamentProfileDir) return NO_COLOUR_NAMES;
  try {
    const file = path.join(filamentProfileDir, "filaments_color_codes.json");
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return NO_COLOUR_NAMES;
    const key = [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    if (cached?.key === key) return cached.names;
    const data = JSON.parse(fs.readFileSync(file, "utf8"))?.data;
    if (!Array.isArray(data)) return NO_COLOUR_NAMES;
    const names = catalog(data);
    cached = {key, names};
    return names;
  } catch { return NO_COLOUR_NAMES; }
}

export function bambuTrayLabel(amsId: number, trayId: number): string {
  const dock = h3cTrayIndex(amsId, trayId);
  if (dock !== undefined) return h3cTrayLabel(dock);
  const letter = (n: number) => String.fromCharCode(65 + Math.max(0, Math.min(n, 25)));
  return amsId >= 128 ? 'AMS HT ' + letter(amsId - 128) : letter(amsId) + (trayId + 1);
}

export function spoolName(product: string, colourName: string | undefined): string {
  return (colourName ? colourName + " " + product : product).trim().slice(0, 128);
}

export type SpoolObservation = {
  serial?: string; ams?: any; unit: number; local: number; slot: number; external?: boolean;
};
export type SpoolIdentity = { name: string; nameSource: "manual" | "rfid" };
type Tray = Record<string, any>;

/** A tray being read can still carry every detail of the old spool, including its profile. */
export function inventorySpool(tray: Tray | undefined, {ams, unit, local, external}: SpoolObservation): Tray | undefined {
  if (!external && !reportedAt(reportedAt(ams?.ams, unit)?.tray, local)) return;
  if (external || !trayReading(ams, unit, local, hasSpoolTag(tray))) return tray;
  return undefined;
}

/** The printer can identify a tagged product even if Studio lacks a name
 * for this swatch (or it is a multicolour spool). A guessed name or colour,
 * a partial tag and the previous tray report during a read are insufficient. */
export function taggedProfile(tray: Tray | undefined, observation: SpoolObservation): "rfid" | undefined {
  const stable = inventorySpool(tray, observation);
  if (!stable || !spoolTag(stable) || !clean(stable.tray_type, 64)) return;
  const {external, ams, unit, local} = observation;
  if (!external && trayPresent(ams, unit, local) === false) return;
  const id = clean(stable.tray_info_idx, 32);
  if (id && /^[a-z0-9_-]+$/i.test(id)) return "rfid";
}

/** Report only the identity associated with this physical spool. Never resolve a manual spool by colour. */
export function spoolIdentity(tray: Tray | undefined, observation: SpoolObservation, names: ColourNames): SpoolIdentity | undefined {
  const { serial, ams, unit, local, slot, external } = observation;
  // Looking up a changed spool can forget a manual name. Only an unambiguous report can do that.
  if (!external && !reportedAt(reportedAt(ams?.ams, unit)?.tray, local)) return;
  const present = external ? undefined : trayPresent(ams, unit, local);
  const reading = !external && trayReading(ams, unit, local, hasSpoolTag(tray));
  const manual = manualSpoolName(serial, slot, tray, reading ? false : present);
  if (!tray || present === false || reading || !clean(tray.tray_type, 64)) return;
  if (!hasSpoolTag(tray)) return manual ? {name:manual, nameSource:"manual"} : undefined;
  const id = clean(tray.tray_info_idx, 64), rgba = clean(tray.tray_color, 9);
  const sku = clean(tray.tray_id_name, 64);
  if (!id || !rgba || !/^#?[a-f0-9]{8}$/i.test(rgba) || (tray.tray_id_name && !sku)) return;
  if (Array.isArray(tray.cols) && tray.cols.length && (tray.cols.length !== 1 ||
      typeof tray.cols[0] !== "string" || hex(tray.cols[0]) !== hex(rgba))) return;
  const colour = names.spool(id, rgba, sku);
  if (!colour) return;
  const material = tray.tray_type.trim(), product = clean(tray.tray_sub_brands, 64) ?? material;
  // Studio repeats the finish on some products, e.g. Translucent Pink / PETG Translucent.
  const finish = product.startsWith(material + " ") && product.slice(material.length + 1);
  return {name:spoolName(finish && colour.startsWith(finish + " ") ? material : product, colour), nameSource:"rfid"};
}
