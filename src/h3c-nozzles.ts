/** Studio 2.9.2 CLI and selected-plate metadata use one logical extruder
 * and a separate, ordered hotend choice for each project filament. */
export type FilamentNozzle = { diameter: number; flow: "standard" | "high_flow" | "tpu285" };
export type StudioFlow = "Standard" | "High Flow" | "TPU285";

/** Each flow's name in Studio's presets and its NozzleVolumeType value (v02.09.02.65, PrintConfig.hpp:383). */
const STUDIO_FLOWS: Record<FilamentNozzle["flow"], { name: StudioFlow; volume: number }> = {
  standard: { name: "Standard", volume: 0 }, high_flow: { name: "High Flow", volume: 1 }, tpu285: { name: "TPU285", volume: 4 },
};

/**
 * The nozzle a sliced file needs, in the file's words, and the tool a dock reports, in the printer's. `type` is there only
 * when the file declares one. An `empty` hotend prints only from a file that loads it (`autoFeed`).
 */
export type SlicedNozzle = { diameter: number; flow: string; type?: string; autoFeed?: boolean };
export type DockTool = { diameterMm: number; flow?: string; type?: string; empty?: boolean };
const key = (value = "") => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Without a sliced nozzle there is nothing to match. An unverified tool never fits one. */
export function dockFits(tool: DockTool | undefined, nozzle: SlicedNozzle | undefined): boolean {
  return !nozzle || (!!tool?.flow && Math.abs(tool.diameterMm - nozzle.diameter) <= 0.0001 && tool.flow === key(nozzle.flow)
    && (nozzle.type === undefined || tool.type === key(nozzle.type)) && (!tool.empty || !!nozzle.autoFeed));
}

/** Why a dock with the right tool still can't print this part: its hotend is empty and the file doesn't load it. */
export function unloadedDock(label: string | null, tool: DockTool | undefined, nozzle: SlicedNozzle | undefined): string | undefined {
  return tool?.empty && !dockFits(tool, nozzle) && dockFits({ ...tool, empty: false }, nozzle)
    ? `The hotend at ${label} is empty, and this sliced file doesn’t load it. Load its spool on the printer, then try again.` : undefined;
}

/** Which of two equal docks to use. A loaded hotend needs nothing from the AMS, so it goes first, unless a part the file doesn't load may need it. */
export function dockOrder(nozzles: (SlicedNozzle | undefined)[]): (a: DockTool | undefined, b: DockTool | undefined) => number {
  const first = nozzles.every(nozzle => nozzle?.autoFeed) ? 1 : -1;
  return (a, b) => first * (Number(!!a?.empty) - Number(!!b?.empty));
}

/** Place as many hotend groups as possible. Pairs arrive in preference order and held choices never move. */
export function matchDocks<T>(pairs: Array<{group: number; tray: T}>, docks = new Map<number, T>()): Map<number, T> {
  const groups = new Set(pairs.map(pair => pair.group));
  /** How many of the groups still waiting can each get a dock of their own once `taken` are placed (augmenting paths). */
  const placeable = (taken: Map<number, T>) => {
    const used = new Set(taken.values()), holder = new Map<T, number>();
    const place = (group: number, seen: Set<T>): boolean => pairs.some(({ group: other, tray }) => {
      if (other !== group || used.has(tray) || seen.has(tray)) return false;
      seen.add(tray);
      const holding = holder.get(tray);
      if (holding !== undefined && !place(holding, seen)) return false;
      holder.set(tray, group);
      return true;
    });
    return [...groups].filter(group => !taken.has(group) && place(group, new Set())).length;
  };
  // Counting groups, not requiring all of them: one that no dock fits must not cost the others theirs.
  let waiting = placeable(docks);
  for (const { group, tray } of pairs) {
    if (docks.has(group) || [...docks.values()].includes(tray) || placeable(new Map(docks).set(group, tray)) < waiting - 1) continue;
    docks.set(group, tray);
    waiting--;
  }
  return docks;
}

export function nozzleWords(diameter: number, flow?: string, type?: string): string {
  const words: Record<string, string> = { highflow: "high flow", tpuhighflow: "TPU high flow", tpu285: "TPU285", e3dhighflow: "E3D high flow",
    stainlesssteel: "stainless steel", hardenedsteel: "hardened steel", tungstencarbide: "tungsten carbide" };
  return [`${diameter} mm`, ...[flow, type].flatMap(value => value ? words[key(value)] ?? key(value) : [])].join(" ");
}

export const FILAMENT_NOZZLE_SCHEMA = {
  type: "object", additionalProperties: false, required: ["diameter", "flow"],
  properties: {
    diameter: {type:"number", enum:[0.2,0.4,0.6,0.8], description:"Nozzle diameter in mm."},
    flow: {type:"string", enum:["standard","high_flow","tpu285"], description:"Installed hotend flow variant. tpu285 is the 2.85 mm TPU hotend (0.4, 0.6 or 0.8 mm). Only 2.85 mm filament profiles use it, and they use no other."},
  },
} as const;

export function supportedNozzle(diameter: unknown, flow: unknown): FilamentNozzle | undefined {
  if (typeof diameter !== "number" || ![0.2,0.4,0.6,0.8].includes(diameter)) return;
  if (flow !== "standard" && flow !== "high_flow" && flow !== "tpu285") return;
  if (diameter === 0.2 && flow !== "standard") return;
  return {diameter, flow};
}

/** Studio's FilamentGroup.cpp:19 (`ENUM_MAX_FILAMENT_NUM = 64`) caps project filaments at 64,
 * while H3C carries at most 9 physical hotends. */
export const H3C_MAX_PROJECT_FILAMENTS = 64;

export function readFilamentNozzles(value:unknown, maxFilaments = H3C_MAX_PROJECT_FILAMENTS): FilamentNozzle[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxFilaments)
    throw new Error(`H3C needs one nozzle per project filament, up to ${maxFilaments}.`);
  return Array.from(value, (entry, i) => {
    const nozzle = entry && typeof entry === "object" && !Array.isArray(entry) &&
      Object.keys(entry).every(key => key === "diameter" || key === "flow") &&
      supportedNozzle(entry.diameter, entry.flow);
    if (!nozzle) throw new Error(`Unsupported H3C nozzle diameter or flow at filament ${i+1}. Use Standard for 0.2 mm.`);
    return nozzle;
  });
}

export function studioFlow(nozzle:FilamentNozzle): StudioFlow {
  return STUDIO_FLOWS[nozzle.flow].name;
}

export function studioVolume(nozzle:FilamentNozzle): number {
  return STUDIO_FLOWS[nozzle.flow].volume;
}

/** Read the profile's filament stock diameter, not the diameter of the nozzle. */
export function filamentDiameter(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value.trim()))) return;
  const diameter = Number(value);
  return Number.isFinite(diameter) && diameter > 0 ? diameter : undefined;
}

/** Studio groups filament above 2.5 mm with 2.85 mm TPU (v02.09.02.65, FilamentGroup.cpp:43). */
export function is285Filament(diameter: number): boolean {
  return diameter > 2.5;
}

/** The dense nozzle indices are logical groups. The physical AMS-3H
 * tray numbers only enter the job at print time. Studio parses strings
 * with semicolons but parses the enum and numeric vectors with commas. */
export function h3cNozzleArgs(nozzles:FilamentNozzle[]): string[] {
  if (nozzles.length > 9) throw new Error("H3C Nozzle Manual slicing supports at most 9 hotends.");
  const diameters = nozzles.map(n => n.diameter);
  const mixed = new Set(diameters).size > 1;
  return [
    ...(mixed ? ["--multi-nozzle-diameter-mode", "--filament-diameter-map", diameters.join(";")] : []),
    "--nozzle-volume-type", studioFlow(nozzles[0]),
    "--filament-map-mode", "Nozzle Manual",
    "--filament-map", nozzles.map(() => 1).join(","),
    "--filament-volume-map", nozzles.map(studioVolume).join(","),
    "--filament-nozzle-map", nozzles.map((_,i) => i).join(","),
    "--extruder-nozzle-count", String(nozzles.length),
    "--extruder-nozzle-volume-type", nozzles.map(studioFlow).join(","),
    "--extruder-nozzle-diameter", diameters.join(","),
  ];
}
