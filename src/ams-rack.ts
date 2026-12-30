/**
 * Bambu Studio's DevFilaSystem (211e4497, DevFilaSystem.cpp:945) assigns
 * AMS-3H trays 28..36. Unit 32 is not an ordinary four-tray AMS and its
 * tray numbers are not hotend IDs. AMS-B and virtual feeds are separate.
 */
const FIRST_TRAY = 28;
export const AMS_3H = 32;
export const AMS_3H_DOCKS = 9;
/**
 * Each dock also has an external spool of its own, virtual tray 255 - addr_id with the single slot 0: 255 at dock 1 down
 * to 247 at dock 9 (7aff212e, DevNozzleSystem.cpp:1069 and DevFilaSystem.cpp get_nozzle_pos_id). Studio numbers AMS HT
 * units from 128 to 135, so no AMS has one of these ids.
 */
const FIRST_EXTERNAL = 255;

/** The high AMS-3H slots are above bit 31. Number bitwise operators truncate them. */
export function rackBits(value: unknown): bigint | undefined {
  return typeof value === "string" && /^[0-9a-f]{1,16}$/i.test(value) ? BigInt("0x" + value) : undefined;
}

export function h3cTrayIndex(unitId: number, slotId: number): number | undefined {
  if (unitId === AMS_3H && Number.isInteger(slotId) && slotId >= 0 && slotId < AMS_3H_DOCKS)
    return FIRST_TRAY + slotId;
  return undefined;
}

export function isH3cTray(value: number): boolean {
  return Number.isInteger(value) && value >= FIRST_TRAY && value < FIRST_TRAY + AMS_3H_DOCKS;
}

export function isH3cExternal(value: number): boolean {
  return Number.isInteger(value) && value <= FIRST_EXTERNAL && value > FIRST_EXTERNAL - AMS_3H_DOCKS;
}

/** Any tray an H3C job can name: an AMS-3H slot or a dock's external spool. */
export function isH3cFeed(value: number): boolean {
  return isH3cTray(value) || isH3cExternal(value);
}

/** The external spool of the dock at this address (0-8). */
export function h3cExternalTray(dock: number): number | undefined {
  return Number.isInteger(dock) && dock >= 0 && dock < AMS_3H_DOCKS ? FIRST_EXTERNAL - dock : undefined;
}

/** The address (0-8) of the only dock this AMS-3H or external tray feeds. */
export function h3cDock(value: number): number {
  if (isH3cTray(value)) return value - FIRST_TRAY;
  if (isH3cExternal(value)) return FIRST_EXTERNAL - value;
  throw new Error("H3C requires an AMS-3H tray from 28 to 36 or an external spool from 247 to 255.");
}

/** The tray's unit and slot, as a report's `snow` and ams_mapping2 carry them. An external spool is a unit with one slot. */
export function h3cRackSlot(value: number): {ams_id: number; slot_id: number} {
  const dock = h3cDock(value);
  return isH3cExternal(value) ? {ams_id: value, slot_id: 0} : {ams_id: AMS_3H, slot_id: dock};
}

/** What a person calls the tray. Studio labels external spools by dock too, "8-Ext" for 248 (DevFilaSystem.cpp get_slot_name). */
export function h3cTrayLabel(value: number): string {
  return isH3cExternal(value) ? `${h3cDock(value) + 1}-Ext` : `AMS-3H ${h3cDock(value) + 1}`;
}

/** Studio's warning for an external spool whose hotend is empty (SelectMachine.cpp CheckWarningSlotNotLoaded): it still sends the print. */
export function h3cManualFeedNote(value: number): string {
  return `The external spool ${h3cTrayLabel(value)} isn't in its hotend yet, so the printer may pause until you load it.`;
}

/** Why auto_match_ams doesn't print from that spool. Studio leaves it to a person too (DevMapping.h:80, allow_manual_feed). */
export function h3cManualFeedRefusal(value: number): string {
  return `${h3cManualFeedNote(value)} Load it first, or choose it yourself: slot ${value} in ams_slots or ams_mapping.`;
}
