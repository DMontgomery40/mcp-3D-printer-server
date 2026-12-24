/** Array position is not a printer address. Ignore placeholders with no canonical unit and tray IDs. */
export function trayIdNumber(id: unknown): number | undefined {
  return (typeof id === "string" || typeof id === "number") && /^(?:0|[1-9]\d{0,2})$/.test(String(id)) ? Number(id) : undefined;
}

/** Addressed units and trays are unique. A placeholder has no address, even for slot zero. */
export function reportedAt(items: unknown, id: number): Record<string, any> | undefined {
  if (!Array.isArray(items)) return;
  const found = items.filter(item => trayIdNumber(item?.id) === id);
  return found.length === 1 ? found[0] : undefined;
}

/** A printer mask is either an integer or hex text, including the high AMS-3H bits. */
function presenceMask(value: unknown): bigint | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^(?:0x)?[0-9a-f]{1,16}$/i.test(value))
    return BigInt(`0x${value.replace(/^0x/i, "")}`);
  return undefined;
}

/**
 * Bambu Studio DevAms::GetTrayId addresses the global tray sensor mask. AMS HT may also give its own single-slot
 * mask, which dispatch reads first. A slot can retain the previous product and state after removal. A report
 * without an unambiguous address and a sensor reading says nothing about presence.
 */
export function trayPresent(ams: any, unit: number | null, tray: number | null): boolean | undefined {
  if (unit === null || tray === null || !Number.isSafeInteger(unit) || !Number.isSafeInteger(tray) || tray < 0) return undefined;
  const addressed = reportedAt(ams?.ams, unit);
  if (!reportedAt(addressed?.tray, tray)) return undefined;
  const ht = unit >= 128 && unit < 254 && tray === 0;
  const local = ht && addressed?.tray_exist_bits !== undefined;
  const bit = local ? 0
    : unit >= 0 && unit <= 3 && tray <= 3 ? unit * 4 + tray
    : ht && unit <= 135 ? 16 + unit - 128
    : unit === 32 && tray <= 8 ? 28 + tray
    : undefined;
  if (bit === undefined) return undefined;
  const mask = presenceMask(local ? addressed?.tray_exist_bits : ams.tray_exist_bits);
  return mask === undefined ? undefined : (mask & (1n << BigInt(bit))) !== 0n;
}

/** Positive evidence of an RFID spool. Untagged spools report no tag, or one that is all zeros. */
export function hasSpoolTag(tray: Record<string, any> | undefined): boolean {
  return [tray?.tag_uid, tray?.tray_uuid].some(tag => typeof tag === "string" && /^[0-9a-f]*[1-9a-f][0-9a-f]*$/i.test(tag.trim()));
}

/** During a read the printer can still report the previous spool. */
export function trayReading(ams: any, unit: number, tray: number, tagged: boolean): boolean {
  const bit = unit === 32 && tray <= 8 ? 28 + tray
    : unit >= 128 && unit <= 135 ? 16 + unit - 128
    : unit >= 0 && unit <= 3 && tray <= 3 ? unit * 4 + tray : undefined;
  if (bit === undefined) return true;
  const mask = 1n << BigInt(bit);
  if (ams?.tray_exist_bits !== undefined && presenceMask(ams.tray_exist_bits) === undefined) return true;
  if (ams?.tray_reading_bits !== undefined && ((presenceMask(ams.tray_reading_bits) ?? mask) & mask) !== 0n) return true;
  return tagged && ams?.tray_read_done_bits !== undefined && ((presenceMask(ams.tray_read_done_bits) ?? 0n) & mask) === 0n;
}
