/** Array position is not a printer address. Ignore placeholders with no canonical unit and tray IDs. */
export function trayIdNumber(id: unknown): number | undefined {
  return (typeof id === "string" || typeof id === "number") && /^(?:0|[1-9]\d{0,2})$/.test(String(id)) ? Number(id) : undefined;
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
  const units = (Array.isArray(ams?.ams) ? ams.ams : []).filter((item: any) => trayIdNumber(item?.id) === unit);
  if (units.length !== 1 || !Array.isArray(units[0].tray) ||
      units[0].tray.filter((item: any) => trayIdNumber(item?.id) === tray).length !== 1) return undefined;
  const ht = unit >= 128 && unit < 254 && tray === 0;
  const local = ht && units[0].tray_exist_bits !== undefined;
  const mask = presenceMask(local ? units[0].tray_exist_bits : ams.tray_exist_bits);
  const bit = local ? 0
    : unit >= 0 && unit <= 3 && tray <= 3 ? unit * 4 + tray
    : ht && unit <= 135 ? 16 + unit - 128
    : unit === 32 && tray <= 8 ? 28 + tray
    : undefined;
  if (mask === undefined || bit === undefined) return undefined;
  return (mask & (1n << BigInt(bit))) !== 0n;
}
