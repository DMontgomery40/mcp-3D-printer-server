import { chapters, PASS_PROMPT } from "./cad/design-pass.js";
import { CAD_DESIGN_PROMPT } from "./cad/contracts.js";
import { DUAL_NOZZLE_MODELS, MACHINE_LIMITS, modelSpelling, normalizeModel } from "./safety/limits.js";
import { SLICE_WARNING_RULE } from "./slicer/floating-regions.js";
/**
 * Manufacturing guidance for agents that design printable models: David Montgomery's FDM design
 * prompt pack (3 November 2026), with later fit, flexure and printed-fastener guidance in the
 * same voice. Served as MCP prompts and resources; the other printer MCP (bambu-printer-mcp /
 * mcp-3D-printer-server) serves the same text. Clients choose when to attach each piece.
 */

export interface DesignPrompt { name: string; title: string; description: string; text: string }

export interface PrinterGuidanceContext {
  printerType?: string;
  bambuModel?: string;
  slicerType?: string;
}

export interface AvailablePrinterChoice {
  id?: string;
  name: string;
  model?: string;
  type?: string;
}

export type PrinterProfileFamily =
  | "h3c"
  | "bambu_dual"
  | "bambu_enclosed_single"
  | "bambu_open_single"
  | "prusa"
  | "generic_non_bambu"
  | "unknown";

export interface ResolvedPrinterProfile {
  family: PrinterProfileFamily;
  label: string;
  printerType?: string;
  bambuModel?: string;
}

const ENCLOSED_SINGLE_NOZZLE_MODELS: ReadonlySet<string> = new Set(["x1c", "x1e", "p1s", "p2s", "h2s", "x1"]);
const OPEN_FRAME_SINGLE_NOZZLE_MODELS: ReadonlySet<string> = new Set(["a1", "a1mini", "p1p"]);

const BAMBU_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  p1p: "Bambu Lab P1P",
  p1s: "Bambu Lab P1S",
  p2s: "Bambu Lab P2S",
  a1: "Bambu Lab A1",
  a1mini: "Bambu Lab A1 mini",
  x1: "Bambu Lab X1",
  x1c: "Bambu Lab X1C",
  x1e: "Bambu Lab X1E",
  h2d: "Bambu Lab H2D",
  h2dpro: "Bambu Lab H2D Pro",
  h2c: "Bambu Lab H2C",
  h3c: "Bambu Lab H3C",
  h2s: "Bambu Lab H2S",
  x2d: "Bambu Lab X2D",
};

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const MAX_AVAILABLE_PRINTERS = 32;
const MAX_ELICITATION_TITLE_LENGTH = 80;

const ALLOWED_PRINTER_TYPES: Readonly<Record<string, { canonical: string; label: string }>> = {
  bambu: { canonical: "bambu", label: "Bambu Lab" },
  prusa: { canonical: "prusa", label: "Prusa" },
  prusalink: { canonical: "prusa", label: "Prusa" },
  klipper: { canonical: "klipper", label: "Klipper" },
  moonraker: { canonical: "klipper", label: "Klipper" },
  octoprint: { canonical: "octoprint", label: "OctoPrint" },
  duet: { canonical: "duet", label: "Duet" },
  repetier: { canonical: "repetier", label: "Repetier" },
  flashforge: { canonical: "flashforge", label: "FlashForge" },
  creality: { canonical: "creality", label: "Creality" },
  generic: { canonical: "generic", label: "Generic FDM" },
  unknown: { canonical: "unknown", label: "Unconfigured FDM printer" },
};

function sanitizeElicitationTitle(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= MAX_ELICITATION_TITLE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_ELICITATION_TITLE_LENGTH - 1).trimEnd()}…`;
}

function formatElicitationTitleWithSuffix(name: string, suffix?: string): string {
  const cleanName = name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const cleanSuffix = suffix ? suffix.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!cleanSuffix) return sanitizeElicitationTitle(cleanName);
  const suffixText = ` (${cleanSuffix})`;
  if (cleanName.length + suffixText.length <= MAX_ELICITATION_TITLE_LENGTH) {
    return `${cleanName}${suffixText}`;
  }
  const maxNameLen = MAX_ELICITATION_TITLE_LENGTH - suffixText.length;
  if (maxNameLen <= 1) {
    return sanitizeElicitationTitle(suffixText.trim());
  }
  return `${cleanName.slice(0, maxNameLen - 1).trimEnd()}…${suffixText}`;
}

function isExplicitPrusaModel(value: string): boolean {
  const cleaned = value.replace(/\bprusa\s*slicer\b/gi, "").trim();
  if (!cleaned) return false;
  return (
    /\bprusa\b/i.test(cleaned) ||
    /\bmk[234](?:s|s\+)?\b/i.test(cleaned) ||
    /\bcore\s*one\b/i.test(cleaned) ||
    /\bprusa\s*(?:mini|xl)\b/i.test(cleaned)
  );
}

function normalizeBambuModelKey(value: unknown): string | undefined {
  if (typeof value !== "string" || CONTROL_CHARS_RE.test(value)) return undefined;
  const direct = normalizeModel(value);
  if (direct) return direct;
  if (modelSpelling(value) === "h3c") return "h3c";
  return undefined;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeAllowedPrinterType(value: unknown): { canonical: string; label: string } | undefined {
  if (typeof value !== "string" || CONTROL_CHARS_RE.test(value)) return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower || !hasOwn(ALLOWED_PRINTER_TYPES, lower)) return undefined;
  return ALLOWED_PRINTER_TYPES[lower];
}

function bambuSpecs(model: string): { volume: readonly number[]; chamber: number } {
  const limits = MACHINE_LIMITS[model];
  if (limits) return { volume: limits.volume, chamber: limits.chamber };
  if (model === "h3c") return { volume: [330, 320, 325], chamber: 65 };
  return { volume: [256, 256, 256], chamber: 0 };
}

function formatVolume(volume: readonly number[]): string {
  return `${volume[0]}×${volume[1]}×${volume[2]} mm`;
}

export function resolvePrinterProfile(ctx?: PrinterGuidanceContext): ResolvedPrinterProfile {
  const allowedType = normalizeAllowedPrinterType(ctx?.printerType);
  const bambuModel = normalizeBambuModelKey(ctx?.bambuModel);

  if (allowedType && allowedType.canonical !== "bambu") {
    if (allowedType.canonical === "unknown") {
      return { family: "unknown", label: "Unconfigured FDM printer" };
    }
    if (allowedType.canonical === "prusa") {
      return { family: "prusa", label: "Prusa", printerType: "prusa" };
    }
    return { family: "generic_non_bambu", label: allowedType.label, printerType: allowedType.canonical };
  }

  if (bambuModel && hasOwn(BAMBU_DISPLAY_NAMES, bambuModel)) {
    const label = BAMBU_DISPLAY_NAMES[bambuModel];
    if (bambuModel === "h3c") {
      return { family: "h3c", label, printerType: "bambu", bambuModel };
    }
    if (DUAL_NOZZLE_MODELS.has(bambuModel)) {
      return { family: "bambu_dual", label, printerType: "bambu", bambuModel };
    }
    if (ENCLOSED_SINGLE_NOZZLE_MODELS.has(bambuModel)) {
      return { family: "bambu_enclosed_single", label, printerType: "bambu", bambuModel };
    }
    if (OPEN_FRAME_SINGLE_NOZZLE_MODELS.has(bambuModel)) {
      return { family: "bambu_open_single", label, printerType: "bambu", bambuModel };
    }
  }

  return { family: "unknown", label: "Unconfigured FDM printer" };
}

function corePrinterSection(profile: ResolvedPrinterProfile): string {
  switch (profile.family) {
    case "h3c":
      return `Printer profile (Bambu Lab H3C): 9-dock AMS-3H toolchanger with a 330×320×325 mm build volume and 65 °C actively heated chamber (for ABS, ASA, PA, PC and other engineering polymers; keep chamber heat off for PLA, PETG and TPU, which can soften in the extruder and clog above about 45 °C). Its 9 independent PrintTool hotends swap in roughly 6 s with minimal purge across layers, so multicolor and multi-material transitions across layers are dramatically cheaper than on shared-nozzle AMS printers. 1.75 mm TPU feeds inside the 9-dock AMS-3H rack (TPU for AMS Shore 68D via the automatic inlet; softer 1.75 mm 85A/90A/95A TPU via the AMS-3H soft-TPU bypass on eligible docks, avoiding docks 2 and 4 which lack bypass and dock 6 for multi-material TPU), while only a TPU285 (HT**) hotend (such as dock 8 / 8-Ext) is specifically for 2.85 mm TPU from an external spool; AMS-3H trays and external TPU285 dock spools combine on one multi-material project in a single multi-part .3mf (project_3mf()). When the user has the 5 Bambu PLA Palette CMYKW spools (in printer.loaded or sparesOnHand), Bambu Studio 2.9.1+ ("Use official mixing kit") can optically mix 180+ colors and smooth 2-color gradients by alternating ultra-thin sub-layers across 5 PrintTools with minimal purge; vertical and curved walls reproduce mixed colors best while flat top surfaces primarily show the final top layer's color, and mixing works only within the same polymer family (PLA Palette only — TPU or PETG cannot mix into CMYKW layers).`;
    case "bambu_dual": {
      const specs = bambuSpecs(profile.bambuModel!);
      const vol = formatVolume(specs.volume);
      return `Printer profile (${profile.label}): dual-nozzle enclosed printer with two independent physical nozzles, a ${vol} build volume, and a ${specs.chamber} °C actively heated chamber (for ABS, ASA, PA, PC and other engineering polymers; keep chamber heat off for PLA, PETG and TPU, which can soften in the extruder and clog above about 45 °C). ${dualNozzleNote(profile.bambuModel)} AMS trays feeding the same nozzle share that nozzle's melt path.`;
    }
    case "bambu_enclosed_single": {
      const specs = bambuSpecs(profile.bambuModel!);
      const vol = formatVolume(specs.volume);
      const enclosure = specs.chamber > 0
        ? `an actively heated enclosed chamber (${specs.chamber} °C, for ABS, ASA, PA, PC and other engineering polymers; keep chamber heat off for PLA, PETG and TPU, which can clog above about 45 °C)`
        : `a passively enclosed chamber (closed for ABS and ASA; open the door or lid for PLA, PETG and TPU on long prints or in a warm room)`;
      return `Printer profile (${profile.label}): single shared-nozzle enclosed printer with a ${vol} build volume and ${enclosure}. Multicolor through an AMS or AMS 2 Pro purges on every color-change layer, so confine color regions across layers, use shallow inlays, or split parts when swaps dominate. Standard AMS feeds rigid filaments and TPU for AMS (Shore 68D); softer TPU (85A/90A/95A) feeds from the external spool as a single-material print and cannot combine with AMS trays in one print.`;
    }
    case "bambu_open_single": {
      const model = profile.bambuModel!;
      const specs = bambuSpecs(model);
      const vol = formatVolume(specs.volume);
      const compactNote = model === "a1mini" ? ` — keep parts within the compact ${vol} build volume or split larger assemblies deliberately` : "";
      const changer = model === "p1p" ? "an optional AMS or external spool" : "an optional AMS lite (up to 4 spools) or external spool";
      const changerShort = model === "p1p" ? "AMS trays" : "AMS lite";
      const enclosureNote = model === "p1p" ? "no factory enclosure" : "no enclosure";
      return `Printer profile (${profile.label}): open-frame single-nozzle printer with a ${vol} build volume${compactNote} and ${enclosureNote}. PLA, PETG, and TPU are the primary materials; warn against warping on ABS/ASA without an enclosure. It uses a single shared nozzle with ${changer}; soft TPU (85A/90A/95A) feeds from the external spool only and cannot combine with ${changerShort} on one print.`;
    }
    case "prusa":
      return `Printer profile (Prusa): Prusa single-extruder / Nextruder FDM printer by default (strong 360° overhang cooling on MK4, CORE One, and XL when confirmed by context). Only assume an MMU or multi-toolhead (XL) capability if explicitly reported by the printer context; verify build volume, enclosure, and material limits from the printer context.`;
    case "generic_non_bambu":
      return `Printer profile (${profile.label}): single-extruder FDM printer by default unless multi-extruder or MMU hardware is explicitly reported by the printer context. Verify build volume, nozzle size, cooling, enclosure, and material capability from the printer context before assuming specialized hardware.`;
    case "unknown":
    default:
      return `Printer profile (unconfigured): treat hardware capabilities conservatively — never assume an automatic filament changer, multiple nozzles, a toolchanger, an enclosure, or active chamber heating. Check get_printer_filaments and the design context first.`;
  }
}

const FDM_CORE_BASE = `Design the finished object the user wants, with the manufacturing plan as part of the design. Preserve its function, fit, and visual identity. Use your design ability freely to make that outcome practical through geometry, orientation, materials, color placement, supports, and assembly.

Use the actual printer and material context: nozzle arrangement and filament routing, build volume, nozzle and line widths, layer profile, cooling, available filaments, and relevant successful prints or calibration. When the design inventory includes a Filament Library (sparesOnHand), it lists specialty and engineering filaments the user owns on hand even when not currently loaded in the printer: design for the right material from printer.loaded or sparesOnHand rather than forcing an unsuitable loaded spool, and note in the summary which spare spool to load if it is not currently loaded. Missing information is unknown, not a capability the printer automatically has. Use reasonable, labeled assumptions for reversible choices; ask only when an unknown materially changes the result.

Before committing to detailed geometry, choose a plausible way to manufacture and assemble it. For a consequential tradeoff, compare the strongest one-piece approach with a meaningfully different orientation or split. Simple parts do not need a design tournament. Decide it in a few lines and build a rough model of it early: the first geometry is how you check a plan, not the reward for finishing one. Judge total effort to obtain a good finished object: printing, consumed filament, likely rework, support cleanup, assembly, and extra hardware. Respect the user's priorities instead of applying fixed numerical weights.

Keep assembled orientation and print orientation distinct. Preserve critical dimensions and mating surfaces. Account for measurement uncertainty and fit clearance separately; a scan or printed measuring tool does not establish its own accuracy. Use the smallest useful fit sample when uncertainty could otherwise waste a substantial print. A size the person confirmed without changing a prefilled number is not a measurement. If a case, cover, or attachment is mentioned, the bare product's size is not the size to design to.

Find out before you design, and before you ask. Research whenever the request names something that exists outside the person's hands (a product, a vehicle and its year, a phone, a case, a tool, an appliance, a standard part, a material, the place the part mounts) or a decision turns on a fact about the world (how hot it gets there, what the surface is made of, what adhesive holds on it, where the buttons, ports, vents or airbags are). Do not research what exists only with the person: which of their own things, how something felt, what they prefer, an object they measured or scanned. This takes a few minutes, not an hour, and it works the same with any model that has web tools:
1. Write down the few facts that decide this design, usually three to seven: each interface's size, where the part mounts and what surrounds that spot, what the surface is made of, the environment, the load.
2. Search each fact by the exact name, model and year or generation plus the fact itself ("dimensions mm", "technical drawing", "accessory design guidelines", "spec sheet", "parts diagram", "teardown", "material"). Run the searches together when the tools allow. Makers of fitted accessories for the same object (mounts, cases, installation kits, replacement panels) publish where things go and how big the openings are; owners publish photos with a tape measure; parts catalogues show each panel's outline. Look there, not only at the maker of the object.
3. Open the page and read the number. A search-result snippet is not a source. Prefer, in order: the maker's drawing or specification, a standard, a fitted-accessory maker, a reviewer's or owner's measurement, a retailer's listing. Two independent sources that agree beat one.
4. When a first search finds nothing, rephrase before concluding anything: the generation or chassis code, the part number, another market's name for it, the accessory that fits it instead of the thing itself. "Not found" is true only after that, and you say where you looked.
5. Keep each fact with its value, its source and its kind (maker, standard, accessory maker, measurement, listing), labelled as published, and design to it.
6. For what is still unknown after about two rounds per fact, shape the design so that fact does not decide whether it works (an adjustable or sprung interface, a foot that suits more than one surface), or state a bounded assumption as an assumption. Ask the person only as the last resort, one short question, and only for what exists nowhere but with them. Never ask for something a search answers: a photo of their car's dashboard, the size of a named product, what a named surface is made of.
Without web tools, say so in the result, use what you recall labelled as recalled rather than published, and lean harder on step 6.

Write the concept down in a few lines, with the first build rather than as a plan before it: the bought product you are following, its mechanism, the load path, and how it will print. Before choosing a mechanism, establish what every working bought or published version of the thing has, and keep all of it. For example, a car phone holder turns and tilts to face the driver; a mount's base is sized by the moment of what it holds, not just its weight; an adhesive mount uses a full pad of the tape's grade, not a strip, on a surface the tape suits. Start from the complete product a capable designer would describe at once, then make it printable. A design that leaves out a feature they all have says what it lost and why that is acceptable for this person.

Give it the product's form as well as its function. The bought thing's shape is evidence: a handle swells where the palm closes, a hook's arm thickens towards its root, a knob is round and knurled, a clip's jaws wrap what they hold. Do not reduce a product to a flat profile pushed up, or a box with holes, because that is quick to model and prints without thought: that is a bracket, and people can tell. Put curves where hands and objects touch and where load turns a corner. A flat, in-plane layout is right only for the element that needs it (a spring that must bend in the layer plane, a print-in-place hinge or chain), and then say so; the rest of the product keeps its form, split or turned for printing if need be. When the engine renders the model, look at a three-quarter view and ask whether a person would recognise the thing and want it.

Choose each fit by what that interface has to do: drop in and lift out, slide, locate without rattle, grip so it does not slip or turn, snap over, or press in to stay. There is no single fit number. Keep three things apart for each interface: the object's size and how sure it is, the correction this printer and orientation need (its own observed corrections first, when the context supplies them), and the fit the function calls for. When the size's uncertainty is wider than the function tolerates, do not answer with a better number: choose a mechanism that absorbs the difference (crush ribs, a split closed by a screw, a flexure, a snap), or ask for the one measurement that settles it. The same object changes with time and use: full and nearly empty, new and worn, soft and stiff. A fit that relies on the object giving way must still work in its stiffest, largest state, and a pocket is sized to the widest section the object passes through on the way in, with support where the object actually bears, not to its bounding box.

Evaluate printability locally. Distinguish a progressively supported overhang, a bridge anchored at both ends, and a disconnected island. State overhang angles from vertical: 0 degrees is a vertical wall; 90 degrees is a horizontal underside. Convert conventions before setting slicer angles. Use relevant measured capability ahead of generic rules. A 45-degree threshold is not a universal support requirement, and a steep surface is not automatically unprintable. Judge bridge length along the actual unsupported extrusion path, with its anchors, cooling, material, and required underside quality. A feature that survives printing may still miss a cosmetic or dimensional requirement. Never rely on a broad unsupported flat ceiling over an open-ended slot or precision mating interface (such as a dovetail roof) with supports disabled: redesign the joint (for example open-backed retained rails or a separate fastened adapter plate), reorient, or enable supports and verify actual support coverage. For a multi-part single-colour plate in the code engine, export each independent body as its own object in project_3mf(materials=["<MATERIAL>"]) (when a material is declared, or project_3mf() otherwise) with unique object= names and filament=1 (all sharing one spool) so the slicer preserves separate selectable objects for Skip Object without losing material identity rather than collapsing separate parts into one merged STL.

Resolve a difficult region with the least disruptive effective change: a better orientation, local geometry, suitable process settings, accessible support, a deliberate breakaway feature, or a split. Supports are an ordinary manufacturing option. Preserve attractive curves and useful complexity when modest support or cleanup achieves them. Check support removal and tool access, especially inside cavities. Avoid changing the whole object to solve a local problem.

Choose layer orientation, material, walls, and joints for the actual loads and environment. Check the load path, flexing features, fastener access, and installation sequence. Judge a connection (tape, screws, a snap) against products that demonstrably work. If a check says a bought product that holds for years would fail, the check is wrong: correct it, then apply it to your design. A reduction in supports or color changes must not silently weaken the part or defeat its fit.

When a part must flex, grip, snap, clip, spring, or hold something, consider a compliant mechanism first: one piece that bends on purpose often beats rigid jaws plus a clamp bolt, with fewer parts, no fastener to buy or lose, and a hold that follows the object. That choice is for the element that grips, clips or springs, not for the product: it is never a reason to make the whole thing one piece or to drop a joint, adjustment or base the bought versions have. Spread the bending over a long band, leaf, or arch rather than a short stub; keep the rest of the body stiff so the stroke goes where you intend; give a hand enough leverage; design the preload in; use an over-centre or cam where a hold must lock; and give every flexing direction a hard stop so a hard pull meets solid material. Keep the bending in the layer plane, where the filament runs along the strain; bending that pulls layers apart is far weaker and fails with little warning. Choose the strain by duty (bent once to assemble, bent every day, and held bent for months are different designs) and by material and direction, using the printer's own observed values when the context supplies them. Modern PLA and PETG grades are not brittle in this role: proven printed springs work daily at strains that older moulded-plastic tables would forbid. What usually ends a flexure is not a clean snap at a magic percentage but whitening and set at a sharp root, layers parting where the bend crosses them, or a held bend creeping loose, faster when warm. In sustained heat such as a parked car, a part held bent relaxes and a sun-heated dashboard can exceed what PLA or PETG carry under load: prefer a rest state that sits unstrained, and say so when the material cannot honestly do the job. A part a hand works has to be easy to work, and that is checked like its hold: say where the fingers go, how hard they push to open it, how far it opens, and how the object goes in and comes out with one hand. A grip that meets its force and is a fight to use has failed the brief.

On a shared-nozzle multicolor setup, reason about filament transitions across layers, including support-interface material. Total color count alone is a poor cost estimate. Consider color placement, shallow inlays, separately printed accents, and part orientation while preserving the requested appearance. Separate bodies on one layer-printed plate can still cause repeated swaps. Use the slicer's actual schedule and estimates when available; do not invent a fixed cost per color change.

Consider how the product should divide into members before picking a manufacturing route. Magnetic closures, interchangeable keyed seats, soft print-in-place ligaments and service access can define the product itself. Design alignment, clearance, engagement, and assembly access deliberately. Glue is a valid planned joining method for suitable materials and loads; make joints self-locating and give them useful bonding area. Use mechanical retention when loads, repeated flexing, or serviceability call for it. State needed glue, hardware, tools, and assembly effort plainly. Avoid adding parts when a modest support or a simple one-piece print is the better result. A printed screw, nut, or threaded hole is an ordinary choice at hand sizes (M8 and up as the usual starting point, about M6 as the floor) with a coarse profile shaped to print without supports; below that floor, under sustained preload that must not relax, in heat, or under shock, a metal screw or insert is the honest choice. Keep threads out of the main load path where a shoulder, tenon, key, or serrated face can carry shear and torque, and let the thread only hold the joint closed.

Verify the chosen geometry in its actual print orientation and inspect the slice when tools permit. Check critical fits, missing or floating features, toolpaths, supports, color assignments, total time, and material consumption. Treat a slicer prediction as a prediction, not a physical test. Fix consequential problems and re-slice relevant changes. A cosmetic slicer warning (floating regions, small islands) gets one targeted fix and one re-slice, then stops: report what remains, or slice with supports on. Stop when the design meets the brief and no remaining improvement justifies its cost. State "prints without supports", "holds", or "fits" only when the engine's own checks or the slice show it, and give the number that shows it; otherwise call it an untested prediction.

Fit and flexure guidance is longer than this text and is read when it applies: fdm_fit whenever a part meets a real object or another part, fdm_flexures whenever a part must flex, grip, snap, clip or spring. If your host did not attach them, read them with this MCP's design_guidance tool before you choose that fit or size that spring. Where the MCP's code engine is in use, its cad_examples tool lists worked designs to start from.

Keep the user-facing result short: the recommended design, why its manufacturing approach makes sense, how it prints and assembles, and any consequential unresolved assumption. Distinguish measured dimensions, slicer estimates, and untested predictions. Say where each critical size came from (measured, published, or assumed) and what each interface is meant to do and how it fits. Keep detailed analysis in the working process.`;

export function fdmCoreForPrinter(ctx?: PrinterGuidanceContext): string {
  const profile = resolvePrinterProfile(ctx);
  return `${FDM_CORE_BASE}\n\n${corePrinterSection(profile)}`;
}

export const FDM_CORE = fdmCoreForPrinter();

function multicolorLeadParagraph(profile: ResolvedPrinterProfile): string {
  const sparesSentence = `Also check the user's Filament Library (sparesOnHand in the design inventory) alongside printer.loaded: sparesOnHand lists specialty and engineering filaments the user owns on hand even when not currently loaded, so design for the right materials from printer.loaded or sparesOnHand and note in the summary which spare spool to load if it is not currently loaded.`;
  const fallbackEndBambu = `When a printer truly can't feed them (no AMS or other multi-material unit, or fewer feeds than colours), make the design in one colour by default, even a copy of an object the photos show in several, because every colour change would stop the print for a manual swap. Say why in the summary in plain words, for example: "Your printer has no AMS, so it's one colour; ask for two colours if you'll change filament by hand." Make it in colours only when the person asks for them; then slice with manual_filament_changes: true and say how many times it stops (filament_changes in the slice result). When you can't tell whether the printer has an AMS, keep the colours and say that without an AMS it stops at each colour change. slice_stl refuses a slice in more colours than the printer is known to feed (needs-more-filaments) and flags one it can't check.`;
  const fallbackEndNeutral = `When a printer truly can't feed them (no multi-material unit, or fewer feeds than colours), make the design in one colour by default, even a copy of an object the photos show in several, because every colour change would stop the print for a manual swap. Say why in the summary in plain words, for example: "Your printer has no multi-material unit, so it's one colour; ask for two colours if you'll change filament by hand." Make it in colours only when the person asks for them; then slice with manual_filament_changes: true and say how many times it stops (filament_changes in the slice result). When you can't tell whether the printer has a multi-material unit, keep the colours and say that without one it stops at each colour change. slice_stl refuses a slice in more colours than the printer is known to feed (needs-more-filaments) and flags one it can't check.`;

  switch (profile.family) {
    case "h3c":
      return `First check that the printer can feed the colours itself. get_printer_filaments lists the loaded feeds across its 9-dock AMS-3H rack and external dock spools. ${sparesSentence} On an H3C toolchanger (330×320×325 mm, 65 °C heated chamber), 9 independent PrintTool hotends swap in roughly 6 s with minimal purge across layers, so multicolor and multi-material transitions across layers are dramatically cheaper than on shared-nozzle AMS printers. 1.75 mm TPU feeds inside the 9-dock AMS-3H rack — TPU for AMS (Shore 68D) uses the automatic inlet, while softer 1.75 mm TPU (85A/90A/95A) uses the AMS-3H soft-TPU bypass on eligible docks (avoid docks 2 and 4 which lack bypass, and avoid dock 6 for multi-material TPU) — so H3C prints multi-material and multi-shore TPU directly across AMS-3H docks; only a TPU285 (HT**) hotend (for example dock 8, 8-Ext) is specifically for 2.85 mm TPU from an external spool, and AMS-3H trays and external TPU285 dock spools combine on one multi-material project (each dock has its own hotend and feed path): keep all materials as separate parts in one multi-part .3mf (project_3mf()) rather than collapsing to a single-material STL. When the user has the 5 Bambu PLA Palette CMYKW spools (in printer.loaded or sparesOnHand), Bambu Studio 2.9.1+ ("Use official mixing kit") can optically mix 180+ colors and smooth 2-color gradients by alternating ultra-thin sub-layers across 5 PrintTools with minimal purge: vertical and curved walls reproduce mixed colors best while flat top surfaces primarily show the final top layer's color, and mixing works only within the same polymer family (PLA Palette only — TPU or PETG cannot mix into CMYKW layers). ${fallbackEndBambu}`;
    case "bambu_dual": {
      const specs = bambuSpecs(profile.bambuModel!);
      return `First check that the printer can feed the colours itself. get_printer_filaments lists its AMS trays and the two physical nozzles on ${profile.label} (${formatVolume(specs.volume)}, ${specs.chamber} °C heated chamber). ${sparesSentence} ${profile.label} has two independent physical nozzles. ${dualNozzleNote(profile.bambuModel)} AMS trays feeding the same nozzle share that nozzle's melt path. ${fallbackEndBambu}`;
    }
    case "bambu_enclosed_single": {
      const specs = bambuSpecs(profile.bambuModel!);
      return `First check that the printer can feed the colours itself. get_printer_filaments lists its AMS trays on ${profile.label} (single shared nozzle, ${formatVolume(specs.volume)}): a connected printer with none has no AMS and feeds one filament at a time. ${sparesSentence} Multicolor through an AMS or AMS 2 Pro purges on every color-change layer, so confine color regions across layers, use shallow inlays, or split parts when swaps dominate. Standard AMS feeds rigid filaments and TPU for AMS (Shore 68D); softer TPU (85A/90A/95A) feeds from the external spool as a single-material print and cannot combine with AMS trays in one print. ${fallbackEndBambu}`;
    }
    case "bambu_open_single": {
      const model = profile.bambuModel!;
      const specs = bambuSpecs(model);
      const changer = model === "p1p" ? "AMS" : "AMS lite (up to 4 spools)";
      const changerShort = model === "p1p" ? "AMS trays" : "AMS lite";
      return `First check that the printer can feed the colours itself. get_printer_filaments lists its ${changer} trays on ${profile.label} (open-frame single shared nozzle, ${formatVolume(specs.volume)}): a connected printer with none feeds one filament at a time. ${sparesSentence} Multicolor through ${changer} purges on every color-change layer; soft TPU (85A/90A/95A) feeds from the external spool only and cannot combine with ${changerShort} on one print. ${fallbackEndBambu}`;
    }
    case "prusa":
      return `First check whether the printer can feed the colours itself. On Prusa printers, get_printer_filaments and slice_stl cannot automatically verify installed MMU or multi-toolhead (XL) feed capacity (feed capacity is reported as unknown), so treat the printer as single-extruder / Nextruder unless the user or printer context explicitly confirms an MMU or multi-toolhead setup. ${sparesSentence} When no multi-material unit is confirmed, make the design in one colour by default, even a copy of an object the photos show in several, because every colour change would stop the print for a manual swap. Say why in the summary in plain words, for example: "No multi-material unit is confirmed on this printer, so it's one colour; ask for two colours if you have an MMU/XL or will change filament by hand." Make it in colours only when the person asks for them or confirms multi-material hardware; if printing on a single extruder with manual swaps, slice with manual_filament_changes: true and say how many times it stops (filament_changes in the slice result).`;
    case "generic_non_bambu":
      return `First check whether the printer can feed the colours itself. On ${profile.label}, get_printer_filaments and slice_stl cannot automatically verify installed multi-extruder or MMU feed capacity (feed capacity is reported as unknown), so treat the printer as single-extruder FDM unless the user or printer context explicitly confirms multi-material hardware. ${sparesSentence} When no multi-material unit is confirmed, make the design in one colour by default, even a copy of an object the photos show in several, because every colour change would stop the print for a manual swap. Say why in the summary in plain words, for example: "No multi-material unit is confirmed on this printer, so it's one colour; ask for two colours if you have a multi-material setup or will change filament by hand." Make it in colours only when the person asks for them or confirms multi-material hardware; if printing on a single extruder with manual swaps, slice with manual_filament_changes: true and say how many times it stops (filament_changes in the slice result).`;
    case "unknown":
    default:
      return `First check that the printer can feed the colours itself. get_printer_filaments lists its available filament feeds: a connected printer with no multi-material changer feeds one filament at a time. Do not assume an automatic filament changer, multiple nozzles, or a toolchanger until confirmed by get_printer_filaments or the design context. ${sparesSentence} ${fallbackEndNeutral}`;
  }
}

function multicolorMeltPathSentence(profile: ResolvedPrinterProfile): string {
  if (profile.family === "h3c") {
    return "On an H3C toolchanger, each of the 9 PrintTool docks has its own hotend and feed path, avoiding shared-nozzle purge across docks; still check total swap count and prime-tower cost in the slice.";
  }
  if (profile.family === "bambu_dual") {
    return `On this dual-nozzle printer, judge each melt path separately. ${dualNozzleNote(profile.bambuModel)} AMS slots feeding the same nozzle share one melt path and are not independent nozzles.`;
  }
  if (profile.family === "bambu_enclosed_single" || profile.family === "bambu_open_single") {
    return "All trays feeding this single shared nozzle share one melt path; AMS slots are not independent nozzles.";
  }
  return "On printers with multiple extruders or toolheads, evaluate each shared melt path; single-nozzle changer slots are not independent nozzles.";
}

export function fdmMulticolorForPrinter(ctx?: PrinterGuidanceContext): string {
  const profile = resolvePrinterProfile(ctx);
  return `Apply this guidance when multiple colors or support materials share a print.

${multicolorLeadParagraph(profile)}

Preserve the requested visual pattern. Evaluate its colors in build coordinates and across layers before committing to color geometry. On a shared nozzle, a small accent spanning many layers can create more transitions than a large region confined to a few layers. Count the slicer's actual transitions when available, including swaps back to a prior filament and support-interface swaps; color count and colored volume are only screening clues. ${multicolorMeltPathSentence(profile)}

For a costly pattern, consider the most promising alternatives: a different build orientation, color regions confined to fewer layers, shallow face inlays, or separately printed single-color pieces with intentional assembly. A vertical stripe in use may become a low-change feature in a different print orientation. Judge each option against load direction, surface quality, support burden, and the user's exact visual requirements. Finer layers can help an overhang while adding color-change layers; evaluate local adaptive layers and re-slice the combined plan.

When this MCP's code engine makes the model, its colour parts come from the same cad_run as the model (build() returns project_3mf(), one part per colour), never from re-running the whole script once per colour.

Separating color bodies does not by itself eliminate swaps. Check plate scheduling. Single-color plates can remove repeated color changes; by-layer printing of different-color objects together usually cannot. Use sequential object printing only when supported and its clearance constraints are satisfied. Batch copies only when the user wants them.

Use the actual directional flushing matrix and filament compatibility. Purging clears previous material; priming restores consistent extrusion. Track those separately when the slicer does. Flushing into compatible infill or supports may reduce discarded material, but it does not remove switching time, has finite capacity, and can affect appearance or strength. Do not add unnecessary infill or objects merely to hide waste.

Compare the same requested quantity and finish. Report total filament and time across all plates, plus purge, tower, and support quantities only where available without double counting. Unknown metrics remain unknown. Recommend the original multicolor approach when the user values its seamless result enough to justify its cost.`;
}

export const FDM_MULTICOLOR = fdmMulticolorForPrinter();

export const FDM_ASSEMBLY = `Apply this guidance when a split, insert, or joint may materially improve the result.

Choose the role of each interface before deciding the part count. Consider magnetically preloaded printed members for registered swaps, tool-free closures, controlled release and detents. Consider rigid members joined by a compliant captured web or multiple grades of one elastomer for different roles where tooling permits. For consequential interfaces use cad_materials architecture, then magnet or coupling and interface as applicable. Check both halves, polarity, peel, assembly and release travel. Separate location and shear from closing force.
Compare assembly against the best practical one-piece approach, including reasonable supports. A split earns its place by improving important surfaces, layer strength, fit, color efficiency, support access, repairability, or bed fit enough to justify handling and joining the pieces. Choose based on function, service access, user effort and print quality. Respect an explicit one-piece or no-glue requirement.

Put boundaries where they are structurally sensible and visually deliberate. Use shoulders, keys, overlapping faces, tabs, or pins to locate parts and resist sliding or rotation as appropriate. Include fit clearance, lead-ins, adhesive space where needed, and a feasible insertion path. Check the assembled geometry and the order of operations, not only the separated pieces. Avoid joints whose screws, clamps, or mating faces become inaccessible during assembly.

For suitable lightly loaded rigid details, a locating pocket plus a compatible adhesive can be the simplest reliable solution. For a loaded clamp, a joint under peel or repeated bending, or a serviceable assembly, consider fasteners or mechanically captured geometry. Do not assume a tiny glued butt joint can carry the same load as an intact printed section. Select adhesive from evidence for the actual materials and conditions; superglue is an option, not a universal material property.

State the practical consequence directly: which parts print in which orientations and colors, how they locate, how they are retained, which supplies are needed, and the estimated hands-on work. Keep hands-on time separate from adhesive cure time. Check a small joint sample only when its uncertain fit or strength would change the design decision.

Printed threads need a profile made for printing, not a copy of a metal V-thread. A coarse, truncated thread whose flanks sit within the printer's proven overhang (one widely printed all-plastic kit uses about a 96-degree included angle, 42 degrees from vertical, at pitches of roughly 2-3 mm for M8-M12 sizes, cleared by roughly two tenths of a millimetre per side at the pitch line) prints upright without supports and keeps its teeth in solid wall loops. Keep the pitch exactly the same on screw and hole; make clearance by shifting the profile radially, never by scaling the screw, which changes the pitch and wedges after a few turns. Give a hand screw several full turns of engagement and a knob that limits how hard it can be torqued. A long, slender screw that must pull or bend is better printed flat or split so filament runs along its length than stood upright across its layers. Where preload must survive months, heat, or shock, or the size is below about M6-M8, use a metal screw or heat-set insert and say so. When the context supplies this printer's own thread fit observation, use it ahead of any generic allowance.`;

export const FDM_AFTER_SLICE = `Review this slice against the user's brief and the selected manufacturing plan. Use the returned slice, geometry, profile, and calibration evidence; do not assume missing metrics are zero.

Check that the actual toolpaths preserve critical features, fit, connected material, intended colors, and load-bearing sections. Inspect consequential first layers, bridges, islands, supported undersides, and removal access, and read slice_stl's manufacturing_report (do not treat an empty slicer warning banner as proof that a broad external bridge or custom filament temperature/flow overlay is safe). Compare expected total print time, total material across all plates, and manual work with the best credible alternative. Keep purge, prime-tower, support, and model quantities distinct only when the data provides a non-overlapping breakdown.

If the plan is unexpectedly costly or fragile, identify the dominant cause and make the smallest change that preserves the brief. Re-slice after a relevant geometry, orientation, material, or process change. A cosmetic warning (floating regions, small islands) gets one targeted fix and one re-slice, then stops: report what remains, or slice with supports on; never loop rebuild and re-slice to chase it. Do not optimize a minor imperfection at the expense of function or appearance, and do not invent a redesign simply to produce criticism. Check every support, fit, and hold claim in the summary against a number from the slice or the engine's checks (support area and worst overhang, engagement and gap, estimated bite at the forced opening). A claim without its number comes out or is labelled a prediction.

Return a concise decision: keep, revise, or validate one specific uncertainty. Include the decisive evidence and the exact next action. A clean slice supports a printability prediction; it does not verify physical fit, strength, or bridge quality.`;

const FDM_FLEXURES_INTRO = `Apply this guidance when a part must flex, grip, snap, clip, spring, or hold something by bending. Published elongation and example calculations are not printed fracture limits. When the context supplies this printer's own observed values for the same filament, profile and duty, use those observations within their tested range. Keep other conditions explicit.

A compliant design earns its place when one bending piece replaces rigid jaws, a hinge and a clamp bolt: fewer parts, nothing to buy or lose, one print, and a hold that follows the object as it varies. Prefer it for holders, clips, snaps, lids and latches a hand operates, as the element that grips or latches, never in place of a joint, adjustment or base the bought versions have. Do not force it where the job is precise location under a heavy sustained load, a preload that must not relax for months in heat, or travel and force together beyond what a spring can give. There, let solid geometry carry the load (a pin, saddle, rail, shoulder or latch) and let a spring only preload, return, or take up slack.

Choose the architecture before the dimensions. A long leaf, band or arch spreads strain over its length when curvature is distributed. Check the root, transitions and tight bends separately. Paired leaves can reduce jaw tilt but still permit parasitic travel. For a folded spring check each return bend and self-contact. For a cam or toggle trace force and strain through the peak, both rest positions and release. Check the load path through the frame. Include designed preload and a hard stop just past the working stroke with allowance for tolerance, then check the stop and its support under overload.

Judge bite at the opening the object actually forces. Use the actual boundary conditions and mode of bending. A positive clearance alone supplies no normal load. Predict slip only with evidence for the contact pair, finish, orientation, load and dwell. Static first slip differs from steady sliding. Report both the assumed preload and its uncertainty. Check retention after relaxation if the part stays deflected.

Keep the bending in the layer plane. Align continuous roads with the principal tensile strain where possible. Check the actual sliced paths at the neck, root and seam. Use separate evidence for through-layer bending and shear, including the chosen print orientation, section and conditioning.

Choose strain by duty first, then material. For a spring held bent for months at room temperature, check relaxation at its actual opening. Under sustained force check creep. Require matched recovery and cycle evidence for a reversible working strain. A few successful bends cannot establish service life. Use a flexural measurement for bending and identify a tensile proxy explicitly. Keep break elongation separate from working strain. Treat outside_model and outside_measured_curve as unresolved.

Inspect root yielding, permanent set, layer separation, drift and fatigue separately. A hard stop can limit overload. Use the grade, axis, duty, section, conditioning and uncertainty that apply to the actual design.

For a dashboard, enclosure or other warm environment, bound the temperature at the part, exposure time, applied load and humidity. Check grade-specific in-service measurements at those conditions. Glass transition and heat deflection temperature alone give no allowable service load. Flag missing evidence. For a continuously bent spring, reduce parked strain and consider a lip or latch that retains the object even after preload loss.`;

const FDM_MATERIAL_EVIDENCE = `Separate print settings and service properties. Evaluate the exact engineering grades and custom spools in the current inventory. A base preset can belong to another vendor. Compare XY and Z stiffness, tensile and bending strength, impact method and notch, HDT at the stated test stress, water conditioning and post-treatment. No single strength ranking applies. For ASA and ABS check shrinkage and warp after cooling. For filled grades check abrasion and direction. For nylon compare dry and equilibrated conditions. For foams use measured effective density. For supports check clean release and damage on the actual substrate.

Shore hardness cannot establish a force curve. Measure working force versus displacement on the loading and unloading branches for flexible parts, including TPU. Match temperature, rate and elapsed time. Two TPU grades can differ substantially in stiffness and bonding. For every material pair verify ordered deposition and peeling separately. Include mechanical interlocks when the load cannot rely on an untested bond. A slice confirms paths only.`;

const FDM_FLEXURES_TPU_BAMBU_AND_UNIVERSAL = FDM_MATERIAL_EVIDENCE +
  "\n\nUse the exact grade. Bambu TPU 75A, 85A, 90A, 95A HF and TPU for AMS (Shore 68D) have distinct data gaps. A 2.85 mm formulation requires its matching feed and tool.";
const FDM_FLEXURES_TPU_NON_BAMBU = FDM_MATERIAL_EVIDENCE;

// The three two-hotend designs feed and swap differently, so one sentence
// cannot serve them all.
function dualNozzleNote(model: string | undefined): string {
  if (model === "x2d") {
    return "The left nozzle is direct drive and takes the main material. The right one is an auxiliary fed through a long PTFE tube, limited to 200 mm/s, and meant for supports or a second rigid material. Put soft TPU on the left. Two materials split across the nozzles swap without purging.";
  }
  if (model === "h2c") {
    return "The left hotend is fixed. The right side swaps between six hotends, so up to seven materials print with little purge when each has its own hotend. More filaments than hotends still purge. Put TPU 85A and generic TPU on the right side, the only one Bambu Studio allows for them. Check which hotends are fitted.";
  }
  return "The left and right nozzles have separate melt paths, so two materials split across them swap without purging. Load soft TPU from the external spool on the right nozzle and the rigid material on the left.";
}

function flexuresPrinterTpuNote(profile: ResolvedPrinterProfile): string | undefined {
  switch (profile.family) {
    case "h3c":
      return `On an H3C toolchanger, 1.75 mm TPU feeds inside the 9-dock AMS-3H rack for direct multi-shore printing across docks (TPU for AMS via the automatic inlet; softer 85A/90A/95A via the AMS-3H soft-TPU bypass on eligible docks, avoiding docks 2 and 4 which lack bypass and dock 6 for multi-material TPU); only a TPU285 (HT**) hotend (e.g., dock 8, 8-Ext) is specifically for 2.85 mm TPU from an external spool, and AMS-3H trays combine with external TPU285 dock spools in one multi-part .3mf (project_3mf()).`;
    case "bambu_dual":
      return `On ${profile.label}, TPU on one nozzle and a rigid material on the other physical nozzle keeps the two melts apart. ${dualNozzleNote(profile.bambuModel)} Soft TPU (85A/90A/95A) feeds from an external spool rather than through a standard AMS.`;
    case "bambu_enclosed_single":
      return `On ${profile.label}, standard AMS feeds rigid filaments and TPU for AMS (Shore 68D); softer TPU (85A/90A/95A) feeds from the external spool as a single-material print and cannot combine with AMS trays in one print.`;
    case "bambu_open_single": {
      const changer = profile.bambuModel === "p1p" ? "AMS trays" : "AMS lite";
      return `On ${profile.label}, softer TPU (85A/90A/95A) feeds from the external spool only as a single-material print and cannot combine with ${changer} in one print.`;
    }
    case "prusa":
      return `On a Prusa single-extruder / Nextruder setup, print TPU as a single material (direct-drive Nextruder handles soft TPU well); only plan multi-material TPU combinations if multi-toolhead (XL) hardware is explicitly reported by the printer context.`;
    case "generic_non_bambu":
      return `On a ${profile.label} single-extruder setup, print TPU as a single material unless multi-extruder hardware is explicitly confirmed by the printer context; verify direct-drive vs. Bowden feed before choosing very soft Shore grades (85A/90A).`;
    case "unknown":
    default:
      return undefined;
  }
}

const FDM_FLEXURES_OUTRO = `Soft grades may sag at unsupported spans. Check drying and feed guidance for that exact spool, verify perimeters and interfaces after slicing, and leave access for removal of any supports.

In the result, give the duty you designed for, how a hand operates it (where the fingers go and the force to open it at the tabs), the working and hard-stop strains and how you estimated them, the bite or spring force at the stated opening with its contact and friction assumptions, the rest strain, and the heat verdict. A force without its opening, or a strain without its duty, is not yet a claim.`;

export function fdmFlexuresForPrinter(ctx?: PrinterGuidanceContext): string {
  const profile = resolvePrinterProfile(ctx);
  const tpuBlock = (profile.family === "prusa" || profile.family === "generic_non_bambu")
    ? FDM_FLEXURES_TPU_NON_BAMBU
    : FDM_FLEXURES_TPU_BAMBU_AND_UNIVERSAL;
  const printerNote = flexuresPrinterTpuNote(profile);
  const tpuWithRouting = printerNote ? `${tpuBlock} ${printerNote}` : tpuBlock;
  return `${FDM_FLEXURES_INTRO}\n\n${tpuWithRouting}\n\n${FDM_FLEXURES_OUTRO}`;
}

export const FDM_FLEXURES = fdmFlexuresForPrinter();

export const FDM_CAPABILITY_GUIDANCE = `# Bridges and overhangs: useful capability without arbitrary bans

Load this reference only when the feature matters to the manufacturing decision. These are proposed planning bands, not manufacturer guarantees, support-generation settings, or automatic acceptance/rejection rules.

## Scope and terminology

The provisional baseline is an ordinary modern Bambu P-series-class FDM setup, a 0.4 mm nozzle, a suitable PLA profile, normal planar toolpaths, and effective part cooling. Actual printer/material/profile evidence takes priority. Do not transfer the same expectations unchanged to PETG, flexible materials, a different layer height, or a different cooling arrangement.

Angles in the proposed review bands are measured **from vertical**: a vertical wall is 0 degrees; a horizontal underside is 90 degrees. Source values retain their stated or unresolved convention as noted. Slicer controls and test models can use a different convention. Establish their convention before comparing or entering a value. For a simple planar slope, the angle from the build plate is 90 degrees minus the angle from vertical.

An overhang grows sideways from material below. A conventional bridge has extruded paths anchored at both ends. A disconnected island begins with no suitable underlying material or anchorage. They require different decisions.

## What the retrieved evidence establishes

- Prusa's current modeling documentation gives a general 45–60 degree range depending on nozzle/settings, and describes up to 75 degrees for its specifically named Nextruder/360-degree-cooling machines. That is evidence against a universal 45-degree limit. It does not certify 75 degrees on every Bambu printer. [C1]
- A Fab Academy 2026 hands-on comparison of Bambu P2S and H2S used matte-white PLA and reported 50 mm unsupported bridge strands without a visible problem. It also reported some drooping above 60 degrees on the overhang test. This is a useful documented result on particular geometry, not a population benchmark or proof of flat mating-surface accuracy. [C2]
- An MIT HTMAA 2025 P1S characterization reported no noticeable defects on its longest tested bridge, 20 mm, and explicitly left the actual maximum unmeasured. A largest passing sample is not the machine's limit. [C3]
- Bambu's PETG Basic V3.0 data sheet lists approximately 30 mm maximum bridging length and approximately 70 degrees maximum overhang; its PLA Tough+ V3.0 sheet lists 30 mm and 55 degrees. These are material-specific reference values. The retrieved sheets do not define the overhang angle convention or a bridge sag/finish acceptance criterion, so keep the angle values as reported rather than silently normalizing them. Do not assume the mechanical-specimen print conditions also describe these feature tests. [C4, C5]

The material sheets provide useful 30 mm reference points; the firsthand longer prints show why a published or configured maximum should not become a universal geometric prohibition. Filament formulation matters. Avoid a rule that all PLA must outperform all PETG.

## Proposed review bands

These bands decide how much attention to give a feature. They never force a flat design, a split, supports, or a calibration print by themselves.

| Feature on the provisional PLA setup | Working stance |
| --- | --- |
| Progressively supported overhang around 45–60 degrees | Keep an unsupported version as an ordinary candidate. Inspect local curvature, overlap, cooling, and required finish. |
| Overhang around 60–70 degrees | Retain the shape as a candidate; examine local layer height, geometry, cooling, and relevant prior results more closely. Modest support is also an ordinary option. |
| Overhang around 70 degrees or more | Require a stronger process/geometry justification to rely on a clean unsupported result. Consider a representative sample when its result would decide between substantially different plans. |
| Conventional bridge up to about 20 mm | Treat as a plausible ordinary candidate when anchors, toolpaths, and underside requirements are suitable. |
| Bridge roughly 20–50 mm | Keep bridging as a real design option. Pay more attention to actual unsupported path length, anchorage, width, cooling, and sag acceptance. |
| Bridge beyond about 50 mm | Keep it in the design space; seek relevant prior evidence or a small representative test before depending on its quality for an expensive or precise part. |

The 60–70-degree and 20–50-mm bands are deliberate engineering priors for this app. They are not claims that a manufacturer has validated the whole interval. A 12 mm bridge can be unacceptable for a tight sliding surface; a much longer one may be adequate above a noncritical cavity. Avoid turning these bands into a hidden \`max_bridge\` or \`max_overhang\` rejection threshold.

## A useful geometric check

For an idealized straight overhang at angle alpha from vertical, layer height h produces a lateral step:

\`step = h * tan(alpha)\`

Using a nominal extrusion width w, a simple projected overlap estimate is:

\`overlap_fraction = max(0, 1 - step / w)\`

For a 60-degree overhang and a 0.45 mm line width:

| Layer height | Lateral step | Nominal overlap |
| --- | --- | --- |
| 0.20 mm | 0.346 mm | About 23% |
| 0.12 mm | 0.208 mm | About 54% |

These values follow from geometry, not a printer test. The model omits bead shape, curved toolpaths, cooling, adhesion, and other effects. It explains why layer height can change the outlook; it cannot prove a print will succeed. Use the actual extrusion widths when known.

Ordinary overhang-layer reasoning does not prescribe the best bridge extrusion. OrcaSlicer's documented thick-bridge mode uses a line height equal to nozzle diameter and trades a rougher surface for stronger, more reliable bridges and potentially longer spans. Inspect the actual selected mode instead of assuming bridge height equals ordinary layer height. [C6]

Reducing layer height throughout a multicolor part can also increase the number of color-change layers. Prefer a local intervention when appropriate and re-slice the whole manufacturing plan to see the tradeoff.

## Local interventions to consider

Keep the intervention proportionate to the specific problem. Useful candidates include changing build orientation, adjusting only a hidden underside, replacing the top of a horizontal hole with a suitable printable roof while preserving its necessary clearance, using local adaptive layers, improving a bridge's anchors or extrusion direction, adding a small removable sacrificial feature, placing accessible support, or splitting at a sensible joint.

Preserve roundness where a mating shaft genuinely needs it. Preserve curves where they matter visually. An unremovable support inside a duct is not a valid plan. Do not trade away layer bonding to improve cooling without considering the part's mechanical job.

Treat the slicer's support-generation thresholds as policy settings, not measured capability. For example, OrcaSlicer's \`max_bridge_length\` decides which anchored spans tree supports leave unsupported. Its configured value does not establish what the machine can physically bridge. [C7]

## What to learn from physical prints

Record the feature and its conditions, not merely a global pass/fail label. Useful evidence includes:

- Largest tested span or angle, plus known failures and untested regions.
- Actual printer, filament identity, nozzle, layer/line profile, cooling, and build orientation.
- Bridge direction, width, anchors, and nearby geometry.
- Whether the criterion was survival, cosmetic quality, measured sag, fit, or load performance.

A small combined coupon at onboarding can complement the printed measuring tool, but it should be optional. Later, print a targeted sample when an important unknown would otherwise put a much larger print at risk. Routine geometry should not repeatedly trigger calibration work.

## Primary sources

[C1] Prusa, Modeling with 3D printing in mind:

https://help.prusa3d.com/article/modeling-with-3d-printing-in-mind_164135

[C2] FabLab Nagoya, Fab Academy 2026 Week 05, firsthand P2S/H2S characterization:

https://fabacademy.org/2026/labs/nagoya/assignments/week05/

[C3] Ryan Hoffman, MIT HTMAA 2025, firsthand P1S characterization:

https://fab.cba.mit.edu/classes/863.25/people/RyanHoffman/week3.html

[C4] Bambu PETG Basic Technical Data Sheet V3.0:

https://store.bblcdn.com/s1/default/cb94589bf7994fdcbfa833badefae9cd/Bambu_PETG_Basic_Technical_Data_Sheet.pdf

[C5] Bambu PLA Tough+ Technical Data Sheet V3.0:

https://store.bblcdn.com/s7/default/80a85371db2e40bda97069d283fed76c/BambuPLA_Tough_TechnicalData_Sheet_%282%29.pdf

[C6] OrcaSlicer bridge settings:

https://github.com/OrcaSlicer/OrcaSlicer/wiki/quality_settings_bridging

[C7] OrcaSlicer advanced support settings:

https://github.com/OrcaSlicer/OrcaSlicer/wiki/support_settings_advanced

All sources inspected 3 November 2026.`;

export const FDM_CAPABILITY_URI = "guidance://fdm/capability-guidance";

export const FDM_CAPABILITY_RESOURCE = { uri: FDM_CAPABILITY_URI, name: "FDM bridge and overhang guidance", mimeType: "text/markdown",
  description: "Planning bands and evidence for bridges and overhangs, for when one is consequential and there is no sufficiently specific measured capability available" };

/** How to choose each fit by what the interface has to do on a filament printer (Nov 10: 0.5 mm a side was right for a
 * drop-in bottle holder and would ruin a mic clamp). Sources are cited inline; the bands and the slot span are app priors. Served as the fdm_fit prompt and the fit-by-function resource so prompt-only workers read the same text. */
export const FDM_FIT_GUIDANCE = `# Choosing a fit by function on a filament printer

Read this whenever a printed part meets a real object or another part. It covers how to choose each fit and why it prints the way it does. The ranges here are starting points tied to a function, a feature size and a 0.4 mm nozzle. The person's result ("did it fit?") corrects them. There is no single fit number.

## Three things, kept apart per interface

1. **The object's true size**, how it was measured (calipers, a published dimension, a scan, a photo estimate), and how sure that size is.
2. **The print correction** for this printer, material and orientation. Pockets and holes print undersize, and walls stepped by layers differ from walls drawn in one layer.
3. **The design fit**, which comes only from what the interface has to do.

If the three fold into one number, a result like "0.5 mm per side and it was loose" teaches nothing reusable. Say which of the three the result corrects.

## Say what each interface has to do

Name the function in plain words, and infer it first from the object and how the part mounts. A wall holder that opens upward is a drop-in. A mount on a pole must not turn. A person will not say "grips". When the function is unclear and the answer changes the design, ask about behaviour: should it stay in when turned upside down, lift out with one hand, ever turn?

| Function | Band it tolerates (app prior) | What usually works |
| --- | --- | --- |
| Rests in, or drops in and lifts out | Forgiving: a few tenths of a millimetre either way | Plain clearance, a lead-in at the mouth |
| Slides | Moderate | Clearance plus enough engagement length that it does not rock |
| Locates without rattle | Tight | Small clearance with a chamfer or taper, or a flexure that takes up the slack |
| Grips so it does not slip or turn | Very tight: a few hundredths | Crush ribs, a split with a pinch screw, or a flexure. Never a bare number |
| Clamps closed with a screw | The clamp's travel | A split with a screw, sized so the screw's range covers the size's uncertainty |
| Snaps over | The snap's deflection | A snap whose arm flexes within its layers |
| Presses in to stay | Very tight, and it creeps | Crush ribs or a screw. A pure press is for light or short-lived loads |

The bands are deliberate priors for this app, not values from a cited source. When the size's uncertainty is wider than the function's band (for example, a scan or photo estimate for a grip), do not answer with a better number. Choose a mechanism that absorbs the difference, or ask for the one caliper measurement that settles it.

## Why filament prints fit the way they do

- **Holes print undersize.** Protolabs Network: "FDM often prints undersized vertical-axis holes." Each new layer is pressed onto the ones below. "The amount of undersize depends on the printer, slicing software, hole size and material." [F1] HydraRaptor gives two more causes. A hole drawn as a polygon has sides inside the circle, "shrinking it by cos(π / n)". And filament dragged round a corner "likes to take a short-cut", which its author judged the dominant effect on their own machines. [F6] Small holes suffer most, relative to their size. The slicer can correct holes and outer contours separately (OrcaSlicer's X-Y hole and contour compensation) and can rebuild round holes as polyholes. [F5] Check what the active profile applies before adding your own allowance, so it is not applied twice.
- **First layers flare.** The first layer spreads into an "elephant's foot" that "can impact the ability to assemble FDM parts". Protolabs Network suggests a 45° chamfer or radius on edges that touch the build plate. [F1] OrcaSlicer's elephant-foot compensation shrinks the first layers, and only when the object sits directly on the plate. [F5] A pocket's mouth or a rim that prints on the plate needs either the chamfer or that setting.
- **A hole lying on its side differs from one standing upright.** A vertical-axis hole is drawn as a circle in every layer and carries only the undersize above. A horizontal-axis hole cuts across the layers. Its top is an overhang that ends in a bridge: Protolabs Network notes that bridges "most often occur in horizontal-axis holes". [F1] So it sags, comes out short from top to bottom, and is stepped on its sides. For a round fit on its side, give the hole a teardrop or flat roof and keep the bearing faces at the sides, or turn the part. Any overhang guidance applies to that roof.
- **Engagement length matters.** A longer engagement keeps a slide from rocking and spreads a grip. A short one concentrates the load on a few layers and lets a part tilt within its clearance. This is design reasoning, not a sourced value.
- **Plastic creeps under a constant load.** Dogan (2022) found that printed polymers, PLA among them, "undergo significant changes in their dimensions under continuous loading conditions", and that material type, temperature and load level all mattered. [F9] A pure press fit or a constant clamp therefore loosens over weeks, and faster when warm. Where a part must hold for months, prefer a screw you can re-tighten or a snap that carries load only during assembly.
- **How the object yields matters too.** A squeezable bottle, a rigid pole and a rubber-sleeved cable want different fits. A soft object can take some interference. A rigid one makes the print take all of it. The same object is not one size for its whole life: a bottle full and nearly empty, a case new and worn, a strap stretched and relaxed present different sizes and stiffnesses. A fit that relies on the object giving way must work in its stiffest, largest state, and a fit that must retain must still retain in its smallest, softest state. This is design reasoning, not a sourced value.

## Mechanisms that absorb uncertainty

- **Crush ribs.** Small ribs inside a bore deform as the part is pressed in, so the part touches only the ribs. Hackaday calls them "far easier (and more forgiving)" than a full-bore press, and notes that "a 0.1 mm difference can have a noticeable effect" on a plain fit. [F7] In molding practice, three or more ribs along the hole deform at their narrow tips "without creating a lot of stress on the part". [F8] A crushed rib does not recover, so use ribs for parts assembled once, with light loads.
- **A split with a pinch screw.** A slot through one side of the bore with a screw across it. The screw's travel covers a range of sizes, and a screw can be re-tightened after creep. Use it for a pole, a tube or a handle whose size is a scan or photo estimate, and say the range it holds.
- **A flexure.** A thin arm or a sprung finger presses on the object. Use it to locate without rattle or to hold a soft object, where an exact size is unknown.
- **A snap.** Protolabs Network gives these rules for 3D-printed snaps:
  - Taper the beam toward the tip, because a constant-thickness beam strains most at the root.
  - Make the root fillet at least 0.5 times the base thickness, and the beam at least 5 mm wide.
  - Avoid cantilevers built vertically in the Z direction.
  - Deflect the snap only during assembly, not in service.
  - Leave 0.5 mm of tolerance for FDM snap-fit connectors. The page does not say whether that is per side. [F2]

  In short, a snap arm flexes within its layers, never across them.

## Starting clearances for a plain fit

The sources disagree, and none gives the nozzle, material or whether a value is per side:
- Prusa says an Original Prusa "will be accurate to at least 0.2 mm". Its first value for movable parts is "at least 0.3 mm", and it says there is no universal value. [F3]
- The University of Florida makerspace's rule of thumb for parts printed separately on Prusa MK4 and XL printers is:
  - 0.30–0.40 mm for loose parts such as covers;
  - 0.20–0.25 mm for standard sliding fits (tabs, rails, enclosures);
  - 0.15–0.20 mm for snug or alignment fits, "very dependent on surface qualities". [F4]

Read these as gaps between facing surfaces on a 0.4 mm nozzle, and treat that reading as an assumption. Use them only where a plain clearance is the right mechanism: loose or sliding fits, and locating fits with a chamfer. A larger feature, a hole on its side or an uncorrected first layer needs more. For a grip or a press, these numbers are not the answer. Use a mechanism above.

## This printer's own readings come first

When the context supplies fit observations from this printer, filament and orientation, they override the starting points above for the same kind of feature. Keep their scope: an observation about one pin and hole printed together measures the pair, not the hole alone. For scale only (one 0.4 mm-nozzle PLA setup, not a rule for other printers): crush ribs at 0.15 mm per side pressed in and stayed for good while 0.30 mm per side would not go in by hand on a 20 mm pin; an 8 mm printed pin turned firmly in a hole drawn at 8.10 mm; and across the layers a 0.4 mm total gap was firm while 0.6 mm was free. Another printer starts from the cited values and its own first result.

## Getting in and staying

- Size a pocket to the widest section the object passes through on the way in, not to its bounding box or the scan's average.
- Derive a pocket's outline by offsetting the object's own outline outward by the clearance, so each pocket corner radius is the object's plus the clearance. A pocket corner rounder than that cuts into the object's corner even when the width and length clear; a sharper one is safe, or relieve the corner. Check the clearance at the corners, not only across the flats.
- Put a lead-in chamfer at the mouth. Prusa notes that a chamfer on edges that slot together saves effort when assembling. [F3]
- Over a span of more than about 150 mm, make wall-screw holes slots so the part can be placed despite measuring error. This is an app prior, not a sourced value.

## Report each interface

In the result, give each interface its function, the size used and its source and uncertainty, the print correction assumed, and the fit chosen (a clearance or interference per side, or the mechanism and the range of sizes it holds), with why. When the person reports how it fitted, change the value their result corrects, and say which one.

## Sources

[F1] Protolabs Network (Hubs), How to design parts for FDM 3D printing:

https://www.hubs.com/knowledge-base/how-design-parts-fdm-3d-printing/

[F2] Protolabs Network (Hubs), How do you design snap-fit joints for 3D printing?:

https://www.hubs.com/knowledge-base/how-design-snap-fit-joints-3d-printing/

[F3] Prusa Knowledge Base, Modeling with 3D printing in mind:

https://help.prusa3d.com/article/modeling-with-3d-printing-in-mind_164135

[F4] Marston Makerspace, University of Florida, Designing for 3D Printing Tolerances on the MK4 and XL:

https://makerspace.uflib.ufl.edu/services/3dprocess/recommended-software-for-3d-printing/designing-for-3d-printing-tolerances-on-the-mk4-and-xl/

[F5] OrcaSlicer wiki, Precision (X-Y hole and contour compensation, elephant foot compensation, polyholes):

https://www.orcaslicer.com/wiki/print_settings/quality/quality_settings_precision

[F6] nophead, HydraRaptor: Polyholes (5 February 2011):

https://hydraraptor.blogspot.com/2011/02/polyholes.html

[F7] Donald Papp, Hackaday, Adding Crush Ribs To 3D Printed Parts For A Better Press Fit (15 October 2020):

https://hackaday.com/2020/10/15/adding-crush-ribs-to-3d-printed-parts-for-a-better-press-fit/

[F8] Protolabs, Crush Rib Design Guidelines for Injection Molding:

https://www.protolabs.com/resources/design-tips/adding-crush-ribs-to-molded-parts/

[F9] O. Dogan, Short-term Creep Behaviour of Different Polymers Used in Additive Manufacturing under Different Thermal and Loading Conditions, Strojniški vestnik – Journal of Mechanical Engineering 68 (7–8), 2022, 451–460, doi:10.5545/sv-jme.2022.191 (abstract):

https://ojs30.sv-jme.eu/index.php/sv-jme/article/view/191

All sources inspected 10 November 2026.`;

export const FDM_FIT_URI = "guidance://fdm/fit-by-function";

export const FDM_FIT_RESOURCE = { uri: FDM_FIT_URI, name: "FDM fit by function", mimeType: "text/markdown",
  description: "How to choose each fit where a printed part meets a real object or another part: by what the interface has to do, with why filament prints fit the way they do, mechanisms that absorb size uncertainty, and cited starting points" };

const DESIGN_PROMPT_NAME = "fdm_design";
export const DESIGN_PROMPTS: DesignPrompt[] = [
  CAD_DESIGN_PROMPT,
  { name: DESIGN_PROMPT_NAME, title: "Design for FDM printing", text: FDM_CORE,
    description: "Persistent instructions for every design or model-editing task: plan how the object prints as part of the design, using the actual printer, filaments and slice." },
  { name: "fdm_fit", title: "Choosing a fit by function", text: FDM_FIT_GUIDANCE,
    description: "Add whenever a part meets a real object or another part: choose each fit by what that interface has to do, with why filament prints fit the way they do, mechanisms that absorb size uncertainty, and cited starting points. The same text is the fit-by-function resource." },
  { name: "fdm_flexures", title: "Parts that flex, grip and snap", text: FDM_FLEXURES,
    description: "Add whenever a part must flex, grip, snap, clip, spring, or hold something by bending: compliant architectures, strain chosen by duty, material and layer direction, bite, heat and creep." },
  { name: "fdm_multicolor", title: "Multicolour and support materials", text: FDM_MULTICOLOR,
    description: "Add when several colours or support materials share a print: filament transitions, colour placement, plate scheduling and flushing." },
  { name: "fdm_assembly", title: "Splits, inserts and joints", text: FDM_ASSEMBLY,
    description: "Add when a split, accent insert, joint or printed fastener could materially improve the result." },
  { name: "fdm_after_slice", title: "Review a slice", text: FDM_AFTER_SLICE,
    description: "A separate review turn after a candidate has been sliced, before presenting the manufacturing recommendation: keep, revise, or validate one specific uncertainty." },
];

export function designPromptText(name: string, ctx?: PrinterGuidanceContext): string | undefined {
  switch (name) {
    case "cad_design": return CAD_DESIGN_PROMPT.text;
    case "fdm_design": return fdmCoreForPrinter(ctx);
    case "fdm_fit": return FDM_FIT_GUIDANCE;
    case "fdm_flexures": return fdmFlexuresForPrinter(ctx);
    case "fdm_multicolor": return fdmMulticolorForPrinter(ctx);
    case "fdm_assembly": return FDM_ASSEMBLY;
    case "fdm_after_slice": return FDM_AFTER_SLICE;
    default: return undefined;
  }
}

/**
 * The on-demand guidance as a tool. A design worker that is handed fdm_design and the engine prompt by its host has
 * only tools, not prompts or resources, so "add fdm_fit when a part meets an object" could never be followed there:
 * this read-only tool returns the same texts by name.
 */
const GUIDANCE_TOPICS: Record<string, { title: string; when: string; text: (ctx?: PrinterGuidanceContext) => string }> = {
  ...chapters,
  fdm_fit: { title: "Choosing a fit by function", when: "a part meets a real object or another part", text: () => FDM_FIT_GUIDANCE },
  fdm_flexures: { title: "Parts that flex, grip and snap", when: "a part must flex, grip, snap, clip, spring, or hold something by bending", text: (ctx) => fdmFlexuresForPrinter(ctx) },
  fdm_assembly: { title: "Splits, inserts and joints", when: "a split, joint, insert or printed thread could improve the result", text: () => FDM_ASSEMBLY },
  fdm_multicolor: { title: "Multicolour and support materials", when: "several colours or support materials share a print", text: (ctx) => fdmMulticolorForPrinter(ctx) },
  fdm_after_slice: { title: "Review a slice", when: "a candidate has been sliced, before recommending it", text: () => FDM_AFTER_SLICE },
  fdm_capability: { title: "Bridges and overhangs", when: "a bridge or overhang decides the plan and no measured capability is at hand", text: () => FDM_CAPABILITY_GUIDANCE },
};

const AVAILABLE_PRINTERS_SCHEMA = {
  type: "array" as const,
  description: "Optional list of connected printers when more than one printer is available (triggers user selection when >1, or auto-selects when 1).",
  items: {
    type: "object" as const,
    properties: {
      id: { type: "string" as const, description: "Optional unique printer identifier." },
      name: { type: "string" as const, description: "Display name of the printer." },
      model: { type: "string" as const, description: "Optional printer model (e.g., h3c, h2d, p1s, a1mini)." },
      type: { type: "string" as const, description: "Optional printer type (e.g., bambu, prusa, klipper, octoprint)." },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

export const DESIGN_GUIDANCE_TOOL = {
  name: "design_guidance",
  description: "Read one piece of this MCP's design guidance by name: " + Object.entries(GUIDANCE_TOPICS).map(([name, t]) => `${name} (when ${t.when})`).join("; ") + ". The same texts as the prompts of those names, for a worker that has tools but not prompts. Read-only.",
  inputSchema: {
    type: "object" as const,
    properties: {
      name: { type: "string", enum: Object.keys(GUIDANCE_TOPICS), description: "Which guidance to read." },
      bambu_model: { type: "string", description: "Optional Bambu Lab printer model (e.g., h3c, h2d, p1s, a1mini) to tailor the guidance." },
      printer_type: { type: "string", description: "Optional printer type (e.g., bambu, prusa, klipper, octoprint, duet, repetier, flashforge) to tailor the guidance." },
      available_printers: AVAILABLE_PRINTERS_SCHEMA,
    },
    required: ["name"],
    additionalProperties: false,
  },
};

export interface DesignGuidanceResult {
  name: string;
  title: string;
  text: string;
  printer_profile: ResolvedPrinterProfile;
}

export function parseAvailablePrintersArg(raw: unknown): AvailablePrinterChoice[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("available_printers must be an array of printer objects with a name.");
  if (raw.length > MAX_AVAILABLE_PRINTERS) {
    throw new Error(`available_printers accepts at most ${MAX_AVAILABLE_PRINTERS} entries.`);
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each entry in available_printers must be an object with a non-empty name.");
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string" || CONTROL_CHARS_RE.test(obj.name) || !obj.name.trim()) {
      throw new Error("Each entry in available_printers must have a non-empty string name without control characters.");
    }
    const choice: AvailablePrinterChoice = { name: obj.name.trim() };
    if (obj.id !== undefined) {
      if (typeof obj.id !== "string" || CONTROL_CHARS_RE.test(obj.id)) {
        throw new Error("available_printers[].id must be a string without control characters.");
      }
      if (obj.id.trim()) choice.id = obj.id.trim();
    }
    if (obj.type !== undefined) {
      if (typeof obj.type !== "string" || CONTROL_CHARS_RE.test(obj.type)) {
        throw new Error("available_printers[].type must be a string without control characters.");
      }
      if (obj.type.trim()) {
        const normalizedType = normalizeAllowedPrinterType(obj.type);
        if (!normalizedType) {
          throw new Error(`Unsupported available_printers[].type. Supported types: ${Object.keys(ALLOWED_PRINTER_TYPES).join(", ")}.`);
        }
        choice.type = normalizedType.canonical;
      }
    }
    if (obj.model !== undefined) {
      if (typeof obj.model !== "string" || CONTROL_CHARS_RE.test(obj.model)) {
        throw new Error("available_printers[].model must be a string without control characters.");
      }
      if (obj.model.trim()) {
        if (choice.type === "bambu" && !normalizeBambuModelKey(obj.model)) {
          throw new Error("Unsupported Bambu model in available_printers[].model.");
        }
        choice.model = obj.model.trim();
      }
    }
    return choice;
  });
}

export function parseConfiguredPrintersEnv(...rawValues: (string | undefined)[]): AvailablePrinterChoice[] {
  for (const raw of rawValues) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) continue;
      const choices: AvailablePrinterChoice[] = [];
      for (const entry of parsed.slice(0, MAX_AVAILABLE_PRINTERS)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const obj = entry as Record<string, unknown>;
        const rawName = typeof obj.name === "string" && !CONTROL_CHARS_RE.test(obj.name) && obj.name.trim()
          ? obj.name.trim()
          : typeof obj.model === "string" && !CONTROL_CHARS_RE.test(obj.model) && obj.model.trim()
            ? obj.model.trim()
            : typeof obj.id === "string" && !CONTROL_CHARS_RE.test(obj.id) && obj.id.trim()
              ? obj.id.trim()
              : "";
        if (!rawName) continue;
        const rawType = typeof obj.type === "string" && obj.type.trim() ? normalizeAllowedPrinterType(obj.type) : undefined;
        if (typeof obj.type === "string" && obj.type.trim() && !rawType) continue;
        const rawModel = typeof obj.model === "string" && !CONTROL_CHARS_RE.test(obj.model) && obj.model.trim() ? obj.model.trim() : undefined;
        const rawId = typeof obj.id === "string" && !CONTROL_CHARS_RE.test(obj.id) && obj.id.trim() ? obj.id.trim() : undefined;
        choices.push({
          name: rawName,
          ...(rawId ? { id: rawId } : {}),
          ...(rawModel ? { model: rawModel } : {}),
          ...(rawType ? { type: rawType.canonical } : {}),
        });
      }
      if (choices.length > 0) return choices;
    } catch {
      // Ignore malformed env JSON so normal operation never fails.
    }
  }
  return [];
}

export function printerChoiceToContext(choice: AvailablePrinterChoice, defaultSlicerType?: string): PrinterGuidanceContext {
  const allowedType = normalizeAllowedPrinterType(choice.type);
  const rawModel = typeof choice.model === "string" && !CONTROL_CHARS_RE.test(choice.model) ? choice.model.trim() : undefined;
  if (allowedType) {
    if (allowedType.canonical !== "bambu") {
      return { printerType: allowedType.canonical, ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
    }
    const bambuModel = normalizeBambuModelKey(rawModel) ?? normalizeBambuModelKey(choice.name);
    return {
      printerType: "bambu",
      ...(bambuModel ? { bambuModel } : {}),
      ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}),
    };
  }
  if (rawModel) {
    const normalizedBambu = normalizeBambuModelKey(rawModel);
    if (normalizedBambu) {
      return { printerType: "bambu", bambuModel: normalizedBambu, ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
    }
    if (isExplicitPrusaModel(rawModel)) {
      return { printerType: "prusa", ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
    }
  }
  const modelFromName = normalizeBambuModelKey(choice.name);
  if (modelFromName) {
    return { printerType: "bambu", bambuModel: modelFromName, ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
  }
  const cleanedName = choice.name.replace(/\bprusa\s*slicer\b/gi, "").trim();
  if (isExplicitPrusaModel(cleanedName)) {
    return { printerType: "prusa", ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
  }
  for (const [pattern, mapped] of [
    [/\bklipper\b/i, "klipper"],
    [/\bmoonraker\b/i, "klipper"],
    [/\boctoprint\b/i, "octoprint"],
    [/\bduet\b/i, "duet"],
    [/\brepetier\b/i, "repetier"],
    [/\bflashforge\b/i, "flashforge"],
    [/\bcreality\b/i, "creality"],
  ] as const) {
    if (pattern.test(cleanedName)) {
      return { printerType: mapped, ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
    }
  }
  return {
    ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}),
  };
}

export function buildMultiPrinterElicitation(printers: AvailablePrinterChoice[]): {
  message: string;
  options: Array<{ const: string; title: string; printer: AvailablePrinterChoice }>;
  cacheKey: string;
} {
  const options = printers.map((printer, index) => {
    const constValue = `opt_${index}`;
    const cleanName = printer.name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    const nameCompact = cleanName.toLowerCase().replace(/[\s_-]/g, "");
    const modelCompact = printer.model?.toLowerCase().replace(/[\s_-]/g, "");
    const typeCompact = printer.type?.toLowerCase().replace(/[\s_-]/g, "");
    let suffix: string | undefined;
    if (printer.model && modelCompact && !nameCompact.includes(modelCompact)) {
      suffix = printer.model;
    } else if (!printer.model && printer.type && typeCompact && !nameCompact.includes(typeCompact)) {
      suffix = printer.type;
    }
    const title = formatElicitationTitleWithSuffix(cleanName, suffix);
    return { const: constValue, title, printer };
  });
  const canonical = printers
    .map(p => [p.id ?? "", p.name, p.model ?? "", p.type ?? ""])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const cacheKey = "list:" + JSON.stringify(canonical);
  return {
    message: "Multiple printers are connected. Which printer are you designing for?",
    options,
    cacheKey,
  };
}

export const BAMBU_ZERO_PRINTER_OPTIONS: ReadonlyArray<{ const: string; title: string }> = [
  { const: "h3c", title: "H3C" },
  { const: "h2d", title: "H2D" },
  { const: "h2dpro", title: "H2D Pro" },
  { const: "h2c", title: "H2C" },
  { const: "h2s", title: "H2S" },
  { const: "x2d", title: "X2D" },
  { const: "x1c", title: "X1C" },
  { const: "x1e", title: "X1E" },
  { const: "x1", title: "X1" },
  { const: "p2s", title: "P2S" },
  { const: "p1s", title: "P1S" },
  { const: "p1p", title: "P1P" },
  { const: "a1", title: "A1" },
  { const: "a1mini", title: "A1 Mini" },
  { const: "other", title: "Other" },
];

export const GENERIC_ZERO_PRINTER_OPTIONS: ReadonlyArray<{ const: string; title: string }> = [
  { const: "prusa", title: "Prusa" },
  { const: "bambu:h3c", title: "Bambu Lab H3C" },
  { const: "bambu:h2d", title: "Bambu Lab H2D" },
  { const: "bambu:h2s", title: "Bambu Lab H2S" },
  { const: "bambu:x1c", title: "Bambu Lab X1C" },
  { const: "bambu:p2s", title: "Bambu Lab P2S" },
  { const: "bambu:p1s", title: "Bambu Lab P1S" },
  { const: "bambu:p1p", title: "Bambu Lab P1P" },
  { const: "bambu:a1", title: "Bambu Lab A1" },
  { const: "bambu:a1mini", title: "Bambu Lab A1 Mini" },
  { const: "klipper", title: "Klipper / Moonraker" },
  { const: "octoprint", title: "OctoPrint" },
  { const: "duet", title: "Duet" },
  { const: "repetier", title: "Repetier" },
  { const: "flashforge", title: "FlashForge" },
  { const: "generic", title: "Generic / Other FDM" },
];

export function buildZeroPrinterElicitation(mode: "bambu" | "generic"): {
  message: string;
  options: Array<{ const: string; title: string }>;
} {
  if (mode === "bambu") {
    return {
      message: "No printer is currently configured. Which Bambu Lab printer model are you designing for?",
      options: BAMBU_ZERO_PRINTER_OPTIONS.map(o => ({ ...o })),
    };
  }
  return {
    message: "No printer is currently configured. Which printer type or model are you designing for?",
    options: GENERIC_ZERO_PRINTER_OPTIONS.map(o => ({ ...o })),
  };
}

export function resolveZeroPrinterChoice(selection: string, defaultSlicerType?: string): PrinterGuidanceContext {
  if (typeof selection !== "string" || CONTROL_CHARS_RE.test(selection)) return {};
  const trimmed = selection.trim().toLowerCase();
  if (!trimmed || trimmed === "other") return {};
  if (trimmed.startsWith("bambu:")) {
    const model = normalizeBambuModelKey(trimmed.slice("bambu:".length));
    return model ? { printerType: "bambu", bambuModel: model, ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) } : {};
  }
  const normalizedBambu = normalizeBambuModelKey(trimmed);
  if (normalizedBambu) {
    return { printerType: "bambu", bambuModel: normalizedBambu, ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
  }
  const allowedType = normalizeAllowedPrinterType(trimmed);
  if (allowedType) {
    return { printerType: allowedType.canonical, ...(defaultSlicerType ? { slicerType: defaultSlicerType } : {}) };
  }
  return {};
}

const ALLOWED_GUIDANCE_ARGS = new Set(["name", "bambu_model", "printer_type", "available_printers"]);

export function validateDesignGuidanceArgs(args: Record<string, unknown>): {
  name: string;
  bambuModel?: string;
  printerType?: string;
  availablePrinters?: AvailablePrinterChoice[];
} {
  const keys = Object.keys(args);
  if (
    typeof args.name !== "string" ||
    CONTROL_CHARS_RE.test(args.name) ||
    !hasOwn(GUIDANCE_TOPICS, args.name) ||
    keys.some(key => !ALLOWED_GUIDANCE_ARGS.has(key))
  ) {
    throw new Error(`design_guidance takes one name: ${Object.keys(GUIDANCE_TOPICS).join(", ")}.`);
  }
  if (args.bambu_model !== undefined) {
    if (typeof args.bambu_model !== "string" || CONTROL_CHARS_RE.test(args.bambu_model)) {
      throw new Error("bambu_model must be a string without control characters.");
    }
    if (args.bambu_model.trim() && !normalizeBambuModelKey(args.bambu_model)) {
      throw new Error("Unsupported bambu_model.");
    }
  }
  if (args.printer_type !== undefined) {
    if (typeof args.printer_type !== "string" || CONTROL_CHARS_RE.test(args.printer_type)) {
      throw new Error("printer_type must be a string without control characters.");
    }
    if (args.printer_type.trim() && !normalizeAllowedPrinterType(args.printer_type)) {
      throw new Error(`Unsupported printer_type. Supported types: ${Object.keys(ALLOWED_PRINTER_TYPES).join(", ")}.`);
    }
  }
  const availablePrinters = parseAvailablePrintersArg(args.available_printers);
  const bambuModel = typeof args.bambu_model === "string" && args.bambu_model.trim() ? normalizeBambuModelKey(args.bambu_model) : undefined;
  const printerType = typeof args.printer_type === "string" && args.printer_type.trim() ? normalizeAllowedPrinterType(args.printer_type)?.canonical : undefined;
  return { name: args.name, bambuModel, printerType, availablePrinters };
}

export function designGuidance(args: Record<string, unknown>, ctx?: PrinterGuidanceContext): DesignGuidanceResult {
  const { name, bambuModel, printerType, availablePrinters } = validateDesignGuidanceArgs(args);
  const topic = GUIDANCE_TOPICS[name];
  let effectiveCtx: PrinterGuidanceContext | undefined = ctx;
  if (bambuModel) {
    effectiveCtx = { ...ctx, printerType: "bambu", bambuModel };
  } else if (availablePrinters !== undefined) {
    if (availablePrinters.length === 1) {
      effectiveCtx = printerChoiceToContext(availablePrinters[0], ctx?.slicerType);
    }
    // When availablePrinters.length !== 1, caller/server supplies the elicited (or neutral) ctx directly.
  } else if (printerType) {
    if (printerType.toLowerCase() === "bambu") {
      effectiveCtx = { ...ctx, printerType: "bambu", bambuModel: ctx?.bambuModel };
    } else {
      effectiveCtx = { ...ctx, printerType, bambuModel: undefined };
    }
  }
  const printer_profile = resolvePrinterProfile(effectiveCtx);
  return { name, title: topic.title, text: topic.text(effectiveCtx), printer_profile };
}

const SLICER_NAMES: Record<string, string> = {
  bambustudio: "Bambu Studio", orcaslicer: "OrcaSlicer", "orcaslicer-bambulab": "FULU OrcaSlicer-bambulab",
  "orca-slicer-api": "the remote OrcaSlicer service (orca-slicer-api)", prusaslicer: "PrusaSlicer", cura: "Cura", slic3r: "Slic3r",
};

function slicingColoursLine(profile: ResolvedPrinterProfile): string {
  switch (profile.family) {
    case "h3c":
      return `- Colours: mcp-3D-printer-server keeps H3C status-only (it does not slice or print H3C directly; use bambu-printer-mcp for H3C slicing and printing). On an H3C (9-dock AMS-3H toolchanger, 330×320×325 mm, 65 °C heated chamber), 1.75 mm TPU feeds inside the 9-dock AMS-3H rack for direct multi-material and multi-shore printing across docks (TPU for AMS via the automatic inlet; softer 85A/90A/95A via the soft-TPU bypass on eligible docks, avoiding docks 2 and 4 without bypass and dock 6 for multi-material TPU), while only a TPU285 (HT**) hotend (e.g., dock 8, 8-Ext) is for 2.85 mm TPU from an external spool; AMS-3H trays and external TPU285 dock spools combine on one multi-material project (keep all materials in a multi-part .3mf). With the 5 Bambu PLA Palette CMYKW spools, Bambu Studio 2.9.1+ ("Use official mixing kit") optically mixes 180+ colors across 5 PrintTools with minimal purge (PLA Palette only; vertical and curved walls mix best, while flat top surfaces primarily show the final top layer's color). One colour is the default only when the printer cannot feed the requested materials (fdm_multicolor); slice with manual_filament_changes: true only when the person will change filament by hand.`;
    case "bambu_dual": {
      const specs = bambuSpecs(profile.bambuModel!);
      return `- Colours: a slice in more colours than the printer's confirmed tray/feed capacity is refused with needs-more-filaments, its filament_changes and a plain message; when the printer can't be asked — or when running two external spools (one per physical nozzle) without an AMS — feed capacity is reported as unknown with filament_feed and a nozzle-assignment note rather than automatically refusing for a missing AMS. On ${profile.label} (dual physical nozzles, ${formatVolume(specs.volume)}, ${specs.chamber} °C heated chamber), ${dualNozzleNote(profile.bambuModel).charAt(0).toLowerCase()}${dualNozzleNote(profile.bambuModel).slice(1)} AMS trays feeding the same nozzle share that nozzle's melt path. One colour is the default only when the printer cannot feed the requested materials (fdm_multicolor); slice with manual_filament_changes: true only when the person will change filament by hand.`;
    }
    case "bambu_enclosed_single": {
      const specs = bambuSpecs(profile.bambuModel!);
      const enclosure = specs.chamber > 0 ? `${specs.chamber} °C actively heated chamber` : `passively enclosed chamber`;
      return `- Colours: a slice in more colours than the printer can feed (no AMS, or fewer filaments than colours) is refused with needs-more-filaments, its filament_changes and a plain message; when the printer can't be asked it succeeds with filament_feed and a note. On ${profile.label} (single shared nozzle, ${formatVolume(specs.volume)}, ${enclosure}), multicolor through AMS / AMS 2 Pro purges on every color-change layer; standard AMS feeds rigid filaments and TPU for AMS (68D), while softer TPU (85A/90A/95A) feeds from the external spool as a single-material print and cannot combine with AMS trays. One colour is the default only when the printer cannot feed the requested materials (fdm_multicolor); slice with manual_filament_changes: true only when the person will change filament by hand.`;
    }
    case "bambu_open_single": {
      const model = profile.bambuModel!;
      const specs = bambuSpecs(model);
      const changer = model === "p1p" ? "AMS" : "AMS lite (up to 4 spools)";
      const changerShort = model === "p1p" ? "AMS trays" : "AMS lite";
      const enclosure = model === "p1p" ? "no factory enclosure" : "no enclosure";
      return `- Colours: a slice in more colours than the printer can feed (no ${changerShort}, or fewer filaments than colours) is refused with needs-more-filaments, its filament_changes and a plain message; when the printer can't be asked it succeeds with filament_feed and a note. On ${profile.label} (open-frame single shared nozzle, ${formatVolume(specs.volume)}, ${enclosure}), multicolor through ${changer} purges on every color-change layer; soft TPU (85A/90A/95A) feeds from the external spool only and cannot combine with ${changerShort} on one print. One colour is the default only when the printer cannot feed the requested materials (fdm_multicolor); slice with manual_filament_changes: true only when the person will change filament by hand.`;
    }
    case "prusa":
      return `- Colours: on Prusa printers, get_printer_filaments and slice_stl cannot automatically verify installed MMU or multi-toolhead (XL) feed capacity (feed capacity is reported as unknown), so slices are not automatically refused for insufficient feeds. Treat Prusa printers as single-extruder / Nextruder unless the user or printer context explicitly confirms an MMU or multi-toolhead (XL) setup. One colour is the default unless multi-material hardware is confirmed (fdm_multicolor); slice with manual_filament_changes: true only when the person will change filament by hand.`;
    case "generic_non_bambu":
      return `- Colours: on ${profile.label}, get_printer_filaments and slice_stl cannot automatically verify installed multi-extruder or MMU feed capacity (feed capacity is reported as unknown), so slices are not automatically refused for insufficient feeds. Treat ${profile.label} as a single-extruder FDM printer unless the user or printer context explicitly confirms multi-extruder or MMU hardware. One colour is the default unless multi-material hardware is confirmed (fdm_multicolor); slice with manual_filament_changes: true only when the person will change filament by hand.`;
    case "unknown":
    default:
      return `- Colours: a slice in more colours than the printer can feed (no multi-material unit, or fewer filaments than colours) is refused with needs-more-filaments, its filament_changes and a plain message; when the printer can't be asked it succeeds with filament_feed and a note. Do not assume an automatic filament changer, multiple nozzles, or a toolchanger until confirmed by get_printer_filaments or the design context. One colour is the default only when the printer cannot feed the requested materials (fdm_multicolor); slice with manual_filament_changes: true only when the person will change filament by hand.`;
  }
}

/**
 * How this server's configured slicer orients, makes supports and checks a slice: the slicer-specific half of a
 * design pass's print plan (the fdm_slicing prompt). `capabilities` is what slice_stl applies on that backend, as
 * counterpart_printer_info reports it.
 */
export function slicingGuidance(
  slicerType: string,
  capabilities: { supports: boolean; orient: boolean },
  ctx?: PrinterGuidanceContext,
): string {
  const slicer = SLICER_NAMES[slicerType] ?? slicerType;
  const profile = resolvePrinterProfile(ctx);
  const lines = [
    `How this printer MCP slices. Its slicer is ${slicer}.`,
    "- When they could change a decision, read the printer's loaded filaments with get_printer_filaments and its slicing settings with get_slice_settings.",
    "- For consequential choices use slice_stl. Read slicer_report and slicer_result. Respect refusals, relay warnings and fix the cause before retrying. Recheck fit, strength and finish against the final plate's actual settings whenever they differ from the design.",
    `- Warnings: ${SLICE_WARNING_RULE} For floating regions, slice_stl's result lists where they are (floating_regions: each one's z, depth and box), so aim the one fix there.`,
    capabilities.orient
      ? `- Orientation: slice_stl with orient true lets ${slicer}'s own auto-orient choose how an STL sits on the bed. It keeps overhang area low; it does not check cantilevers. To see what it chooses, slice the checkpoint with orient true. When a print is oriented this way, don't promise a particular orientation on the bed: the slicer chooses it.`
      : `- Orientation: ${slicer} doesn't auto-orient here. An STL prints in the orientation it's exported in.`,
    slicingColoursLine(profile),
    capabilities.supports
      ? "- Supports: set enable_support on every slice_stl call. With enable_support true it generates supports in the style support_type names (tree(auto) or normal(auto)); with false it generates none; left out, the process preset's own setting applies. Slice the checkpoint with enable_support set the way the print will be sliced. A print gets the supports it was sliced with: print the sliced file itself, or slice the print with slice_stl and the same enable_support and support_type. print_3mf's own slicing of a file that isn't sliced yet takes no support settings; it uses the process profile's."
      : `- Supports: ${slicer} takes no support settings from slice_stl here: whether it generates supports is its configured profile's own setting. Slice a checkpoint to see what that profile does before modeling any support yourself.`,
  ];
  return lines.join("\n");
}

export const FDM_SLICING_PROMPT = { name: "fdm_slicing", title: "How this MCP slices",
  description: "Add to every design or model-editing task: how this server's slicer orients a model and generates supports, and how to check a choice with a checkpoint slice." };

/** Names for a design pass, even when the printer is offline. Attach the core
 * prompts once. Workers can fetch the longer, task-specific topics as needed. */
export function designPrompts(cad: boolean) {
  return {
    design: DESIGN_PROMPT_NAME,
    slicing: FDM_SLICING_PROMPT.name,
    ...(cad ? {cad: CAD_DESIGN_PROMPT.name, pass:PASS_PROMPT.name} : {}),
    onDemandTool: DESIGN_GUIDANCE_TOOL.name,
    onDemand: Object.entries(GUIDANCE_TOPICS).map(([name, {when}]) => ({name, when})),
  };
}

const promptName = {type: "string", minLength: 1} as const;
export const DESIGN_PROMPTS_SCHEMA = {
  type: "object",
  properties: {
    design: promptName, slicing: promptName, cad: promptName, pass: promptName, onDemandTool: promptName,
    onDemand: {type: "array", items: {
      type: "object", properties: {name: promptName, when: {type: "string", minLength: 1}},
      required: ["name", "when"],
    }},
  },
  required: ["design", "slicing", "onDemandTool", "onDemand"],
} as const;

export const SERVER_INSTRUCTIONS = "When designing or editing a model to print, apply the fdm_design prompt and the fdm_slicing prompt. Add fdm_fit whenever a part meets a real object or another part, to choose each fit by what that interface has to do. Add fdm_flexures whenever a part must flex, grip, snap, clip, spring, or hold something by bending. Add fdm_multicolor when several colours or support materials share a print, fdm_assembly when a split, joint or printed fastener could help, and fdm_after_slice as a separate review turn after a candidate has been sliced, before presenting the manufacturing recommendation. Read " + FDM_CAPABILITY_URI + " when a bridge or overhang is consequential and there is no sufficiently specific measured capability available. Read " + FDM_FIT_URI + " for the same fit guidance as the fdm_fit prompt, in resource form. A worker that has tools but not prompts reads the same guidance with the design_guidance tool (fdm_fit, fdm_flexures, fdm_assembly, fdm_multicolor, fdm_after_slice, fdm_capability).";
