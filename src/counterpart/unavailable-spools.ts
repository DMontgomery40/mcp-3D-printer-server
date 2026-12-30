/**
 * Loaded spools a request can't use, kept apart from the ones a person may choose. A client can then show every loaded
 * spool and say why one can't be picked, instead of dropping it as if the slot were empty. This module decides nothing
 * about hardware: a server that finds a spool's hardware unusable says why in nozzleIssue, in words for a person.
 */
type LoadedSpool = {
  slot: number; label: string; name: string; colour: string; opacity?: "opaque" | "translucent" | "clear"; material: string; filamentId: string; feed: string;
  nozzleIssue?: string;
};
/** What the printer reported about a loaded spool. A field it left out stays out: never a guess or an empty string. */
type ReportedSpool = Pick<LoadedSpool, "slot" | "label" | "feed"> & Partial<Pick<LoadedSpool, "name" | "colour" | "opacity" | "material" | "filamentId">>;
/** A loaded spool missing its material, colour or filament ID. It can only be listed, never matched or chosen. */
export type IncompleteSpool = ReportedSpool & {
  nozzleIssue?: string;
  /** Hardware hotend flow or strand gauge when known, so an incompatible dock (e.g. TPU285) is never blamed for a 1.75 mm request. */
  toolFlow?: "standard" | "high_flow" | "tpu285";
  strandMm?: number;
};
/** Where a spool is, what is known of it and why it can't be used. Never a profile, a nozzle or anything else that could reach a slice. */
export type UnavailableSpool = ReportedSpool & { reason: string };

export const UNAVAILABLE_SPOOLS_OUTPUT = {
  type: "array",
  description: "Loaded spools this request can't use, each with a reason to show. For display only: none can be chosen. name, colour, material and filamentId are there only when the printer reported them. Omitted when every loaded spool is in trays.",
  items: { type: "object", properties: {
    slot: { type: "integer" }, label: { type: "string" }, name: { type: "string" }, colour: { type: "string" },
    opacity: { type: "string", enum: ["opaque", "translucent", "clear"] }, material: { type: "string" },
    filamentId: { type: "string" }, feed: { type: "string" }, reason: { type: "string", minLength: 1 },
  }, required: ["slot", "label", "feed", "reason"] },
} as const;

function unavailableSpool(spool: ReportedSpool, reason: string): UnavailableSpool {
  const { slot, label, name, colour, opacity, material, filamentId, feed } = spool;
  return { slot, label, ...(name ? { name } : {}), ...(colour ? { colour } : {}), ...(opacity ? { opacity } : {}), ...(material ? { material } : {}),
    ...(filamentId ? { filamentId } : {}), feed, reason };
}

function missingDetails({ material, colour, filamentId }: ReportedSpool): string {
  const missing = [!material && "material", !colour && "colour", !filamentId && "filament ID"].filter(Boolean);
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} or ${missing.at(-1)}` : missing[0];
  return `The printer reports a spool here but not its ${list}. Let it finish reading the spool or set the filament in Bambu Studio, then refresh the spools.`;
}

/** Every loaded spool lands in exactly one list. `canSlice` is always true for a pre-sliced file, which needs no local profile. */
export function splitSpools<T extends LoadedSpool>(loaded: T[], canSlice: (spool: T) => boolean, incomplete: IncompleteSpool[] = []): { trays: T[]; unavailable: UnavailableSpool[] } {
  const trays: T[] = [], unavailable: UnavailableSpool[] = [];
  for (const spool of loaded) {
    const reason = spool.nozzleIssue
      || (canSlice(spool) ? undefined : `No slicing profile for ${spool.name} matches this printer and nozzle. Choose another spool or install its profile.`);
    if (reason) unavailable.push(unavailableSpool(spool, reason));
    else trays.push(spool);
  }
  for (const spool of incomplete)
    unavailable.push(unavailableSpool(spool, [spool.nozzleIssue, missingDetails(spool)].filter(Boolean).join(" ")));
  return { trays, unavailable };
}
