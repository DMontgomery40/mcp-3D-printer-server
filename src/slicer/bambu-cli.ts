/**
 * Bambu-compatible CLI (BambuStudio, OrcaSlicer, FULU OrcaSlicer-bambulab)
 * profile preparation. Ported from bambu-printer-mcp's STLManipulator so both
 * servers share the same safety semantics:
 *
 * - The exact model/nozzle machine preset must exist in the selected
 *   installation's BBL tree; it is never borrowed from another tree.
 * - `inherits` and `include` are resolved recursively (profile-flatten.ts);
 *   missing references, cycles, and malformed profiles stop preparation.
 * - Custom process/filament overrides keep their own values on top of their
 *   resolved parents; filament slots keep their positional order.
 */

import { projectProcessForTarget } from "./project-process.js";
import fs from "node:fs";
import type { SliceProbe } from "./slice-cache.js";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { inspectProjectFilaments, readProjectTowerPosition, resolveProjectFilamentPaths } from "./project-filaments.js";
import { definedPlates, fittedPlateFootprints, occupiedPlates, slicedPlates } from "./prime-tower-placement.js";
import { flattenForCli, detectProfilesRoot, resolveBblMachineProfile, resolveFilamentColoursForBundle, stripMismatchedFlushVolumes } from "./profile-flatten.js";
import { h3cNozzleArgs, type FilamentNozzle, type StudioFlow } from "../h3c-nozzles.js";
import {opticalBase,throughOverhangCap,throughProfile} from "./clarity.js";
import { withMixture } from "./optical.js";
import { mergeProcessKeys } from "./print-quality.js";
import { bambuCliExitCode } from "./cli-exit-codes.js";

export type BambuCliSlicerType = "bambustudio" | "orcaslicer" | "orcaslicer-bambulab";

// curr_bed_type's enum keys (Bambu Studio 02.08.02.61 libslic3r/PrintConfig.cpp:437-445).
export const BAMBU_CLI_BED_TYPES: Record<string, string> = {
  textured_plate: "Textured PEI Plate",
  cool_plate: "Cool Plate",
  engineering_plate: "Engineering Plate",
  hot_plate: "High Temp Plate",
  supertack_plate: "Supertack Plate",
  "3d_effect_plate": "3D Effect Plate",
};

/** Bambu-compatible slicer CLI options exposed through slice_stl. */
export interface BambuSliceOptions {
  uptodate?: boolean;          // --uptodate: update 3MF configs to latest presets
  repetitions?: number;        // --repetitions N: print N copies
  orient?: boolean;            // --orient 1: auto-orient for printability
  arrange?: boolean;           // --arrange 1: auto-arrange objects on plate
  ensureOnBed?: boolean;       // --ensure-on-bed: lift floating models onto bed
  cloneObjects?: string;       // --clone-objects N: total copies of the loaded model
  skipObjects?: string;        // --skip-objects "3,5,10": skip specific objects
  loadFilaments?: string;      // "f1.json;f2.json": positional filament profiles
  loadFilamentIds?: string;    // --load-filament-ids "1,2,3,1": filament-to-object mapping
  filamentColours?: (string | undefined)[];  // positional #RRGGBB per loaded filament slot (undefined inherits project/default)
  bedType?: string;            // textured_plate, cool_plate, engineering_plate, hot_plate
  nozzleType?: string;         // installed hotend material written into the machine preset
  nozzleVolumeType?: StudioFlow;
  filamentNozzles?: FilamentNozzle[];
  enableTimelapse?: boolean;   // --enable-timelapse
  allowMixTemp?: boolean;      // --allow-mix-temp
  scale?: number;              // --scale factor
  rotate?: number;             // --rotate degrees (Z)
  rotateX?: number;            // --rotate-x degrees
  rotateY?: number;            // --rotate-y degrees
  minSave?: boolean;           // --min-save
  skipModifiedGcodes?: boolean;// --skip-modified-gcodes
  slicePlate?: number;         // --slice N (0 = all plates)
  /** Internal. One-based active finish slots, empty for a common process. */
  clearSlots?: number[];
  cacheOnly?:boolean;
  probe?: SliceProbe;
  insertMaps?: boolean;
  pauseAtLayers?: number[];    // pause before each 1-based layer, through the slicer's own custom G-code
  fixedInsertLayout?:boolean;
  /** The initial project still owns filament declarations if Studio reopens its native plate for a pause. */
  originalFilamentProject?: string;
  customGcodesFile?: string;   // internal --load-custom-gcodes file, prepared by sliceSTLWithResult
  /** Process keys written over the resolved process preset (layer_height, wall_loops, sparse_infill_density). */
  processOverrides?: Record<string, string>;
}

export interface BambuSettingsBundle {
  settingsArg?: string;
  filamentPaths: string[];
  /** Positional slot colours declared by the input 3MF project. */
  filamentColours?: string[];
  /** True when a single profile was expanded to cover every slot of a multi-slot 3MF. */
  expandedFromSingle?: boolean;
  /** True when the caller explicitly supplied load_filaments (not a machine default). */
  explicitFilaments?: boolean;
  /** Saved per-plate tower coordinates must survive default process loading. */
  projectTowerPosition?: { wipe_tower_x?: unknown; wipe_tower_y?: unknown };
  /** Identity provenance before the process is merged into a generated file. */
  processSource?: { filePath: string; profile: Record<string, unknown> };
}

/**
 * User/system profile directories searched for custom process and filament
 * dependencies (never for machine presets). BAMBU_SLICER_PROFILE_DIRS
 * (path-delimiter separated) replaces the defaults; an empty value disables them.
 */
export function configuredBambuProfileDirs(): string[] {
  const override = process.env.BAMBU_SLICER_PROFILE_DIRS;
  if (override !== undefined) {
    return override.split(path.delimiter).filter(Boolean);
  }

  const home = os.homedir();
  const roots = [
    path.join(home, "Library", "Application Support"),
    path.join(home, ".config"),
    ...(process.env.APPDATA ? [process.env.APPDATA] : []),
    ...(process.env.LOCALAPPDATA ? [process.env.LOCALAPPDATA] : []),
  ];
  const appNames = ["BambuStudio", "Bambu Studio", "OrcaSlicer", "Orca Slicer", "OrcaStudio", "Orca Studio"];
  return roots.flatMap((root) => appNames.map((appName) => path.join(root, appName, "system", "BBL")));
}

export function resolveBambuCliBedType(bedType?: string): string | undefined {
  if (!bedType) return undefined;
  const normalized = bedType.trim().toLowerCase();
  return BAMBU_CLI_BED_TYPES[normalized] || bedType;
}

export class BambuCliProfilePreparer {
  constructor(private readonly tempDir: string) {}

  private readJsonFile(filePath: string): any {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  }

  writeTempJson(outputBase: string, suffix: string, value: unknown): string {
    const serialized = JSON.stringify(value, null, 2);
    const hash = crypto.createHash("sha256").update(serialized).digest("hex").slice(0, 16);
    fs.mkdirSync(this.tempDir, { recursive: true });
    const safeBase = outputBase.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64);
    const outPath = path.join(this.tempDir, `${safeBase}_${suffix}_${hash}.json`);
    // Concurrent slices can prepare the same content-addressed file; write a
    // private temp file and rename it so no reader ever sees a partial file.
    const staging = `${outPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(staging, serialized);
    fs.renameSync(staging, outPath);
    return outPath;
  }

  private findProfileFile(
    category: "machine" | "process" | "filament",
    profileName: string | undefined,
    roots: string[]
  ): string | undefined {
    if (!profileName) return undefined;
    // Names are looked up as files; never let a name escape the profile tree.
    if (profileName.includes("/") || profileName.includes("\\") || profileName.includes("\0")) return undefined;
    for (const root of roots) {
      const candidate = path.join(root, category, `${profileName}.json`);
      if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
  }

  private buildFilamentIdIndex(roots: string[]): Map<string, string> {
    const index = new Map<string, string>();
    for (const root of roots) {
      const filamentDir = path.join(root, "filament");
      if (!fs.existsSync(filamentDir)) continue;
      for (const entry of fs.readdirSync(filamentDir)) {
        if (!entry.endsWith(".json")) continue;
        const filePath = path.join(filamentDir, entry);
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
          const filamentId = typeof parsed?.filament_id === "string" ? parsed.filament_id.trim() : "";
          if (filamentId && !index.has(filamentId)) index.set(filamentId, filePath);
        } catch {
          // A malformed unrelated profile cannot satisfy an ID lookup; a
          // requested ID that stays unresolved is rejected by the caller.
        }
      }
    }
    return index;
  }

  private stripAbsoluteExtruderResets(value: unknown): unknown {
    if (typeof value === "string") {
      return value.split(/\r?\n/).filter((line) => line.trim().toUpperCase() !== "G92 E0").join("\n");
    }
    if (Array.isArray(value)) {
      return value.filter((line) => String(line).trim().toUpperCase() !== "G92 E0");
    }
    return value;
  }

  /** Orca's existing absolute-extrusion normalization for process G-code. */
  sanitizeProcessForOrca(processConfig: any, printerPreset?: string): any {
    const sanitized = { ...processConfig };
    sanitized.type = "process";
    if (!sanitized.from || sanitized.from === "project") sanitized.from = "User";
    if (printerPreset) sanitized.compatible_printers = [printerPreset];
    if (sanitized.prime_tower_brim_width !== undefined && Number(sanitized.prime_tower_brim_width) < 0) {
      sanitized.prime_tower_brim_width = "0";
    } else if (sanitized.prime_tower_brim_width !== undefined) {
      sanitized.prime_tower_brim_width = String(sanitized.prime_tower_brim_width);
    }
    sanitized.use_relative_e_distances = "0";
    sanitized.before_layer_change_gcode = this.stripAbsoluteExtruderResets(sanitized.before_layer_change_gcode);
    sanitized.layer_gcode = this.stripAbsoluteExtruderResets(sanitized.layer_gcode);
    sanitized.layer_change_gcode = this.stripAbsoluteExtruderResets(sanitized.layer_change_gcode);
    return sanitized;
  }

  /**
   * The same normalization for the machine file. Machine isolation drops these
   * keys from the process when the machine defines them, so the machine copy
   * must carry the absolute-extrusion values or Orca would pair absolute E with
   * the machine's G92 E0 resets.
   */
  sanitizeMachineForOrca(machineConfig: any): any {
    const sanitized = { ...machineConfig };
    if (sanitized.use_relative_e_distances !== undefined) sanitized.use_relative_e_distances = "0";
    for (const key of ["before_layer_change_gcode", "layer_gcode", "layer_change_gcode"]) {
      if (sanitized[key] !== undefined) sanitized[key] = this.stripAbsoluteExtruderResets(sanitized[key]);
    }
    return sanitized;
  }

  /**
   * Select the machine preset, process, and positional filament profiles
   * from the active installation. Throws before any slicer runs when the
   * exact machine preset or a named dependency is missing.
   */
  async resolveSettingsBundle(
    outputBase: string,
    slicerType: BambuCliSlicerType,
    activeProfilesRoot: string,
    printerPreset: string | undefined,
    slicerProfile: string | undefined,
    options: BambuSliceOptions = {}
  ): Promise<BambuSettingsBundle> {
    const roots = [path.join(activeProfilesRoot, "BBL")];
    const userRoots = configuredBambuProfileDirs();
    const findProfile = (kind: "machine" | "process" | "filament", name?: string) =>
      this.findProfileFile(kind, name, kind === "machine" ? roots : [...roots, ...userRoots]);

    if (!printerPreset) {
      throw new Error(
        "Printer preset is required for Bambu-compatible CLI slicing; select the exact bambu_model and nozzle_diameter."
      );
    }
    const machinePath = findProfile("machine", printerPreset);
    if (!machinePath) {
      throw new Error(
        `Printer profile "${printerPreset}" was not found in ${path.join(roots[0], "machine")}. ` +
        `Check bambu_model/nozzle_diameter against the installed ${slicerType} version, or set BAMBU_PROFILES_ROOT ` +
        `to the matching profile tree; refusing to use printer defaults or another installation's preset.`
      );
    }
    let machineConfig: any;
    try {
      machineConfig = this.readJsonFile(machinePath);
      if (!machineConfig || Array.isArray(machineConfig) || machineConfig.name !== printerPreset) {
        throw new Error("expected a JSON machine profile with the selected preset name");
      }
    } catch (error: any) {
      throw new Error(`Printer profile "${printerPreset}" is invalid: ${error?.message ?? error}`);
    }
    // Some FULU/Orca machine leaves inherit their default process/filaments.
    // Resolve those selections before building the positional CLI bundle.
    machineConfig = await resolveBblMachineProfile(activeProfilesRoot, printerPreset);

    const filamentPaths: string[] = [];
    let processPath: string | undefined;
    let processSource: BambuSettingsBundle["processSource"];

    if (slicerProfile) {
      if (!fs.existsSync(slicerProfile)) {
        throw new Error(
          `Slicer process profile not found: ${slicerProfile} (from slicer_profile, a template, or SLICER_PROFILE). ` +
          "Fix the path, or leave slicer_profile and SLICER_PROFILE empty to use the machine preset's default process."
        );
      }
      let parsedProfile: any = null;
      try {
        parsedProfile = this.readJsonFile(slicerProfile);
      } catch {
        parsedProfile = null;
      }

      if (parsedProfile && typeof parsedProfile === "object" && !Array.isArray(parsedProfile)) {
        if (slicerType === "bambustudio") parsedProfile = projectProcessForTarget(parsedProfile, machineConfig);
        processSource = { filePath: slicerProfile, profile: parsedProfile };
        const inheritedProcessName =
          (typeof parsedProfile.inherits === "string" && parsedProfile.inherits) ||
          (typeof parsedProfile.print_settings_id === "string" && parsedProfile.print_settings_id !== parsedProfile.name
            ? parsedProfile.print_settings_id
            : undefined) ||
          (typeof parsedProfile.default_print_profile === "string" ? parsedProfile.default_print_profile : undefined) ||
          (typeof machineConfig?.default_print_profile === "string" ? machineConfig.default_print_profile : undefined);

        const inheritedProcessPath = findProfile("process", inheritedProcessName);
        const inheritedProcess = inheritedProcessPath ? this.readJsonFile(inheritedProcessPath) : {};
        const mergedProcess = { ...inheritedProcess, ...parsedProfile, type: "process" };

        processPath = this.writeTempJson(
          outputBase,
          slicerType === "orcaslicer" ? "process_orca" : "process",
          slicerType === "orcaslicer" ? this.sanitizeProcessForOrca(mergedProcess, printerPreset) : mergedProcess
        );

        const defaultFilamentProfiles =
          !options.loadFilaments && Array.isArray(parsedProfile.default_filament_profile)
            ? parsedProfile.default_filament_profile
            : [];
        for (const profileName of defaultFilamentProfiles) {
          const filamentPath = findProfile("filament", String(profileName));
          if (!filamentPath) {
            throw new Error(`Filament profile "${String(profileName)}" was not found; refusing to omit its slot.`);
          }
          filamentPaths.push(filamentPath);
        }

        if (!options.loadFilaments && filamentPaths.length === 0 && Array.isArray(parsedProfile.filament_ids)) {
          const filamentIdIndex = this.buildFilamentIdIndex([...roots, ...userRoots]);
          for (const filamentId of parsedProfile.filament_ids) {
            const filamentPath = filamentIdIndex.get(String(filamentId));
            if (!filamentPath) {
              throw new Error(`Filament ID "${String(filamentId)}" could not be resolved; refusing to omit its slot.`);
            }
            filamentPaths.push(filamentPath);
          }
        }
      } else {
        // Non-JSON configs are read again during resolution and rejected there.
        processPath = slicerProfile;
      }
    }

    if (!processPath) {
      const defaultProcessName =
        typeof machineConfig?.default_print_profile === "string" ? machineConfig.default_print_profile : undefined;
      const defaultProcessPath = findProfile("process", defaultProcessName);
      if (!defaultProcessPath) {
        throw new Error(
          `Default process profile "${defaultProcessName ?? "(none declared)"}" for "${printerPreset}" was not found; ` +
          "pass slicer_profile with a process profile JSON."
        );
      }
      processPath =
        slicerType === "orcaslicer"
          ? this.writeTempJson(
              outputBase,
              "process_default_orca",
              this.sanitizeProcessForOrca(this.readJsonFile(defaultProcessPath), printerPreset)
            )
          : defaultProcessPath;
    }

    if (!options.loadFilaments && filamentPaths.length === 0 && Array.isArray(machineConfig?.default_filament_profile)) {
      for (const profileName of machineConfig.default_filament_profile) {
        const filamentPath = findProfile("filament", String(profileName));
        if (!filamentPath) {
          throw new Error(`Filament profile "${String(profileName)}" was not found; refusing to omit its slot.`);
        }
        filamentPaths.push(filamentPath);
      }
    }

    if (options.loadFilaments) {
      filamentPaths.length = 0;
      for (const filamentPath of options.loadFilaments.split(";")) {
        const trimmed = filamentPath.trim();
        if (!trimmed) continue;
        if (!fs.existsSync(trimmed)) {
          throw new Error(`Filament profile not found: ${trimmed}; refusing to omit its slot.`);
        }
        filamentPaths.push(trimmed);
      }
    }

    return {
      settingsArg: [machinePath, processPath].join(";"),
      filamentPaths,
      processSource,
      explicitFilaments: Boolean(options.loadFilaments),
    };
  }

  /** --load-filaments is positional; never silently multiply one profile across heterogeneous materials. */
  async expandProjectFilaments(
    inputPath: string,
    bundle: BambuSettingsBundle,
    options?: BambuSliceOptions,
    printerPreset?: string,
    activeProfilesRoot?: string,
  ): Promise<BambuSettingsBundle> {
    if (!inputPath.toLowerCase().endsWith(".3mf") || bundle.filamentPaths.length === 0) return bundle;
    const info = await inspectProjectFilaments(inputPath, options?.slicePlate);
    // Geometry-only or process-only 3MFs have no embedded filament slots, but may still embed saved tower coordinates.
    if (!info) {
      const projectTowerPosition = await readProjectTowerPosition(inputPath);
      return projectTowerPosition ? { ...bundle, projectTowerPosition } : bundle;
    }
    const profilesRoot = activeProfilesRoot ?? detectProfilesRoot(process.env.SLICER_PATH);
    const userRoots = configuredBambuProfileDirs();
    const resolved = resolveProjectFilamentPaths({
      info,
      filamentPaths: bundle.filamentPaths,
      explicitFilaments: Boolean(bundle.explicitFilaments || options?.loadFilaments),
      printerPreset,
      systemDirs: [path.join(profilesRoot, "BBL", "filament")],
      userDirs: [...userRoots.map((dir) => path.join(dir, "filament")), ...userRoots],
    });
    return {
      ...bundle,
      filamentPaths: resolved.filamentPaths,
      filamentColours: info.colours,
      expandedFromSingle: resolved.expandedFromSingle,
      projectTowerPosition: info.projectTowerPosition,
    };
  }

  /** Resolve BBL dependencies before invoking the CLI; failures stop the slice. */
  async flattenBundle(
    bundle: BambuSettingsBundle,
    options: BambuSliceOptions,
    activeProfilesRoot?: string,
    inputPath?: string
  ): Promise<BambuSettingsBundle> {
    const parts = bundle.settingsArg?.split(";").filter(Boolean) ?? [];
    const readProfile = (filePath: string): Record<string, unknown> => {
      try {
        const data: unknown = this.readJsonFile(filePath);
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new Error("expected a JSON profile object");
        }
        return data as Record<string, unknown>;
      } catch (err: any) {
        throw new Error(`Cannot read slicer profile "${filePath}": ${err?.message ?? err}`);
      }
    };
    const settings = parts.map(readProfile);
    // Read every slot: filtering unreadable names would change positional mapping.
    const filaments = bundle.filamentPaths.map(readProfile);
    const profilesRoot = activeProfilesRoot ?? detectProfilesRoot(process.env.SLICER_PATH);
    const profileRoots = [path.join(profilesRoot, "BBL")];
    const hasReferences = (profile: Record<string, unknown>) =>
      (typeof profile.inherits === "string" && profile.inherits.length > 0) ||
      (profile.include !== undefined && profile.include !== null);
    const isBundledFile = (filePath: string) =>
      profileRoots.some((root) => {
        const relative = path.relative(root, filePath);
        return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
      });
    const isBundled = (filePath: string, profile: Record<string, unknown>) =>
      String(profile.from).toLowerCase() === "system" || isBundledFile(filePath);
    const needsResolution = (filePath: string, profile: Record<string, unknown>) =>
      hasReferences(profile) || isBundled(filePath, profile);
    if (![...settings, ...filaments].some((profile, i) =>
      needsResolution([...parts, ...bundle.filamentPaths][i], profile))) return bundle;
    if (parts.length !== 2) {
      throw new Error("Resolving BBL profiles requires both a machine and process profile; refusing to slice with unresolved settings.");
    }

    const [machinePath, processPath] = parts;
    const [machine, processProfile] = settings;
    const leafName = (filePath: string, profile: Record<string, unknown>): string => {
      // A user preset inherits its system identity, while keeping its own values.
      const name = !isBundled(filePath, profile) && typeof profile.inherits === "string" && profile.inherits
        ? profile.inherits
        : profile.name;
      if (typeof name !== "string" || !name) {
        if (needsResolution(filePath, profile)) throw new Error(`Cannot determine the profile name for "${filePath}".`);
        return path.basename(filePath, ".json");
      }
      return name;
    };
    const fitToBed = options.arrange !== true && !options.orient;
    const plateFootprints = inputPath && filaments.length >= 2
      ? (area: unknown) => fittedPlateFootprints(inputPath, options.slicePlate, area, this.tempDir, fitToBed)
      : undefined;
    const flat = await flattenForCli({
      machineLeaf: leafName(machinePath, machine),
      // A generated path loses bundled provenance; inherited metadata can also
      // make a custom preset look like a system profile. Use the original source
      // only for identity and retain the prepared values in sourceProfiles below.
      processLeaf: bundle.processSource
        ? leafName(bundle.processSource.filePath, bundle.processSource.profile)
        : leafName(processPath, processProfile),
      filamentLeaves: filaments.map((profile, i) => leafName(bundle.filamentPaths[i], profile)),
      profilesRoot,
      userProfileRoots: configuredBambuProfileDirs(),
      tempDir: this.tempDir,
      nozzleVolumeType: options.nozzleVolumeType,
      filamentNozzles: options.filamentNozzles,
      bedType: resolveBambuCliBedType(options.bedType),
      filamentColours: resolveFilamentColoursForBundle(options.filamentColours, bundle.filamentColours, filaments.length, bundle.expandedFromSingle),
      projectTowerPosition: bundle.projectTowerPosition,
      ...(plateFootprints ? { plateFootprints } : {}),
      sourceProfiles: {
        machine: isBundledFile(machinePath) ? undefined : machine,
        process: isBundledFile(processPath) ? undefined : processProfile,
        filaments: filaments.map((profile, i) => (isBundledFile(bundle.filamentPaths[i]) ? undefined : profile)),
      },
    });
    // Standalone files retain their own identity and settings, but still need
    // the CLI colour/tower fields. Do not discard those required overlays when
    // choosing the original profile instead of the normalized BBL output.
    const withCliFields = (filePath: string, profile: Record<string, unknown>, flatPath: string, keys: string[]): string => {
      const flattened = readProfile(flatPath);
      const fields = Object.fromEntries(keys.filter((key) => flattened[key] !== undefined).map((key) => [key, flattened[key]]));
      if (Object.entries(fields).every(([key, value]) => JSON.stringify(profile[key]) === JSON.stringify(value))) return filePath;
      return this.writeTempJson(path.basename(filePath, ".json"), "cli", { ...profile, ...fields });
    };
    return {
      settingsArg: [
        needsResolution(machinePath, machine) ? flat.machinePath : machinePath,
        needsResolution(processPath, processProfile)
          ? flat.processPath
          : withCliFields(processPath, processProfile, flat.processPath, ["wipe_tower_x", "wipe_tower_y", "curr_bed_type"]),
      ].join(";"),
      filamentPaths: filaments.map((profile, i) =>
        needsResolution(bundle.filamentPaths[i], profile)
          ? flat.filamentPaths[i]
          : withCliFields(bundle.filamentPaths[i], profile, flat.filamentPaths[i], ["filament_colour"])),
    };
  }

  /**
   * Full preparation: select profiles, expand project slots, resolve every
   * BBL dependency, and apply Orca's post-resolution normalization.
   */
  async prepare(
    inputPath: string,
    outputBase: string,
    slicerType: BambuCliSlicerType,
    activeProfilesRoot: string,
    printerPreset: string | undefined,
    slicerProfile: string | undefined,
    options: BambuSliceOptions
  ): Promise<BambuSettingsBundle> {
    const rawBundle = await this.resolveSettingsBundle(
      outputBase, slicerType, activeProfilesRoot, printerPreset, slicerProfile, options);
    const bundle = await this.flattenBundle(
      await this.expandProjectFilaments(options.originalFilamentProject ?? inputPath, rawBundle, options, printerPreset, activeProfilesRoot), options, activeProfilesRoot, inputPath);
    if(options?.clearSlots){
      const selected=options.clearSlots;
      bundle.filamentPaths=bundle.filamentPaths.map((file,index)=>{
        if(selected.length&&!selected.includes(index+1))return file;
        const raw=this.readJsonFile(file);
        const tuned=throughProfile(raw);
        const final=throughOverhangCap(tuned??raw)??tuned;
        return final?this.writeTempJson(outputBase,"through_"+index,final):file;
      });
    }
    // The machine preset assumes the stock hotend; record the installed one so
    // the sliced job's nozzle_type matches what the printer reports.
    if (options.nozzleType && bundle.settingsArg) {
      const [machinePath, ...rest] = bundle.settingsArg.split(";");
      const machine = this.readJsonFile(machinePath);
      const current = machine.nozzle_type;
      machine.nozzle_type = Array.isArray(current) && current.length > 0 ? current.map(() => options.nozzleType) : [options.nozzleType];
      bundle.settingsArg = [this.writeTempJson(outputBase, `machine_${options.nozzleType}`, machine), ...rest].join(";");
    }
    // Inherited process G-code is now present; apply Orca's existing
    // absolute-extrusion normalization after resolving those ancestors.
    if (slicerType === "orcaslicer" && bundle.settingsArg) {
      const [machinePath, processPath] = bundle.settingsArg.split(";");
      bundle.settingsArg = [
        this.writeTempJson(outputBase, "machine_orca_resolved", this.sanitizeMachineForOrca(this.readJsonFile(machinePath))),
        this.writeTempJson(outputBase, "process_orca_resolved", this.sanitizeProcessForOrca(this.readJsonFile(processPath), printerPreset)),
      ].join(";");
    }
    // Print-sheet quality/strength choices win over the preset and any template.
    if ((options.clearSlots || options.processOverrides && Object.keys(options.processOverrides).length) && bundle.settingsArg) {
      const [machinePath, processPath, ...rest] = bundle.settingsArg.split(";");
      if (processPath) {
        bundle.settingsArg = [
          machinePath,
          this.writeTempJson(outputBase, "process_overrides", await withMixture(mergeProcessKeys(opticalBase(this.readJsonFile(processPath),options.clearSlots), options.processOverrides??{}, slicerType),
            inputPath, bundle.filamentPaths.length, options.processOverrides?.process_intent)),
          ...rest,
        ].join(";");
      }
    }
    return this.isolateMachineSettings(bundle);
  }

  /**
   * The CLI applies every key in every --load-settings/--load-filaments file,
   * so machine settings carried by a process or filament file (for example a
   * template 3MF's project_settings from another printer) would replace the
   * selected preset's start G-code, model, and bed geometry. The machine
   * preset owns those keys; drop them from the other profiles.
   */
  private isolateMachineSettings(bundle: BambuSettingsBundle): BambuSettingsBundle {
    const [machinePath, processPath] = bundle.settingsArg?.split(";") ?? [];
    if (!machinePath || !processPath) return bundle;
    const machineKeys = Object.keys(this.readJsonFile(machinePath)).filter((key) => !PROFILE_METADATA_KEYS.has(key));
    const isolate = (filePath: string, label: string): string => {
      const profile = this.readJsonFile(filePath);
      const foreign = machineKeys.filter((key) => Object.prototype.hasOwnProperty.call(profile, key));
      const isolated = { ...profile };
      for (const key of foreign) delete isolated[key];
      const flushStripped = label === "process" && stripMismatchedFlushVolumes(isolated, bundle.filamentPaths.length);
      if (foreign.length === 0 && !flushStripped) return filePath;
      if (foreign.length > 0) {
        console.error(
          `Ignoring ${foreign.length} machine setting(s) in ${label} profile ${filePath} ` +
          `(the selected machine preset owns them): ${foreign.slice(0, 8).join(", ")}${foreign.length > 8 ? ", ..." : ""}`
        );
      }
      return this.writeTempJson(path.basename(filePath, ".json"), `${label}_without_machine`, isolated);
    };
    return {
      ...bundle,
      settingsArg: [machinePath, isolate(processPath, "process")].join(";"),
      filamentPaths: bundle.filamentPaths.map((filePath) => isolate(filePath, "filament")),
    };
  }
}

/** Keys every profile kind carries; they describe the file, not machine hardware. */
const PROFILE_METADATA_KEYS = new Set([
  "name", "type", "from", "inherits", "instantiation", "setting_id", "version", "is_custom_defined",
  "compatible_printers", "compatible_printers_condition", "compatible_prints", "compatible_prints_condition",
]);

/** How the CLI receives the model: Orca STL transforms are applied to a mesh copy first. */
export interface BambuCliInput {
  slicerType: BambuCliSlicerType;
  is3mf: boolean;
  /** scale and rotations are already applied to the mesh passed to the CLI. */
  meshTransformed: boolean;
  /** How many plates a 3MF defines. */
  plates?: number;
}

/**
 * Decide how the CLI receives the model. OrcaSlicer's CLI (upstream and FULU)
 * crashes with SIGSEGV in PartPlate::check_outside, which needs the GUI's
 * Plater, when --scale or --rotate-x/-y move an object below the bed while it
 * arranges, the default for STL input. An Orca STL's transforms are therefore
 * applied to a mesh copy; combinations the CLI cannot handle are refused.
 */
export function planBambuCliInput(slicerType: BambuCliSlicerType, is3mf: boolean, options: BambuSliceOptions): BambuCliInput {
  const input = { slicerType, is3mf, meshTransformed: false };
  if (!is3mf && options.repetitions !== undefined && options.cloneObjects) {
    throw new Error("Use either repetitions or clone_objects for an STL, not both.");
  }
  if (slicerType === "bambustudio") return input;
  const tilts = !!options.rotateX || !!options.rotateY;
  if (is3mf) {
    if (options.arrange === true && ((options.scale ?? 1) > 1 || tilts)) {
      throw new Error(
        "OrcaSlicer's CLI crashes when scale above 1, rotate_x or rotate_y moves a 3MF object below the bed while arranging. " +
        "Set arrange to false, or apply the transform in the slicer and export the project."
      );
    }
    return input;
  }
  return { ...input, meshTransformed: options.scale !== undefined || tilts };
}

/**
 * The result.json in the run's fresh output directory, parsed verbatim. Bambu
 * Studio 02.08.02.61 writes it on macOS for successes and failures alike.
 */
export function readCliResult(outputDir: string): Record<string, unknown> | undefined {
  try {
    const result: unknown = JSON.parse(fs.readFileSync(path.join(outputDir, "result.json"), "utf8"));
    return result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** The CLI's own reason for a failed run: its result.json, else the exit-code table. */
export function bambuCliFailureReason(exitCode: number | null, outputDir: string): string | undefined {
  const result = readCliResult(outputDir);
  if (typeof result?.error_string === "string" && result.error_string.trim()) {
    return `${result.error_string.trim()}${result.return_code !== undefined ? ` [${result.return_code}]` : ""}`;
  }
  if (exitCode === null) return undefined;
  const known = bambuCliExitCode(exitCode);
  return known ? `${known.sentence} [${known.code}]` : undefined;
}

/** Whether a project's plates are kept where they are: several plates, and no request to arrange or orient. */
export function keepsPlateLayout(options: BambuSliceOptions, input: BambuCliInput): boolean {
  return input.is3mf && options.arrange !== true && !options.orient && (input.plates ?? 1) > 1;
}

/** CLI flags for the prepared bundle and caller options (input path appended by the caller). */
export function buildBambuCliArgs(
  bundle: BambuSettingsBundle,
  outputDir: string,
  exportName: string,
  options: BambuSliceOptions,
  input: BambuCliInput
): string[] {
  const args = [
    "--slice", String(options.slicePlate ?? 0),
    "--outputdir", outputDir,
    "--export-3mf", exportName,
  ];
  if (bundle.settingsArg) args.push("--load-settings", bundle.settingsArg);
  // Always allow newer-version 3MF files (the CLI rejects them by default).
  args.push("--allow-newer-file");
  if (options.uptodate) args.push("--uptodate");
  // Bambu Studio CLI scales and tilts around the model center without re-seating
  // Z=0, so scale < 1 fails with empty layers and scale > 1 or rotate-x/-y silently
  // truncates below the bed unless --ensure-on-bed is set. Default it on when omitted.
  const scales = options.scale !== undefined && options.scale !== 1;
  const tilts = !!options.rotateX || !!options.rotateY;
  const autoEnsureOnBed = input.slicerType === "bambustudio" && options.ensureOnBed === undefined && (scales || tilts);
  if (options.ensureOnBed || autoEnsureOnBed) args.push("--ensure-on-bed");
  if (options.enableTimelapse) args.push("--enable-timelapse");
  if (options.allowMixTemp) args.push("--allow-mix-temp");
  if (options.minSave) args.push("--min-save");
  if (options.skipModifiedGcodes) args.push("--skip-modified-gcodes");
  if (options.orient !== undefined) args.push("--orient", options.orient ? "1" : "0");
  // Left alone, Studio rearranges a project it did not write. That moves
  // parts and packs every plate onto the first, so a layout is kept.
  if (options.arrange !== undefined) args.push("--arrange", options.arrange ? "1" : "0");
  else if (keepsPlateLayout(options, input)) args.push("--arrange", "0");
  if (options.repetitions !== undefined) {
    // Both Bambu Studio and OrcaSlicer copy standalone STL objects with --clone-objects.
    if (!input.is3mf) args.push("--clone-objects", String(options.repetitions));
    else args.push("--repetitions", String(options.repetitions));
  }
  if (!input.meshTransformed) {
    if (options.scale !== undefined) args.push("--scale", String(options.scale));
    if (options.rotate !== undefined) args.push("--rotate", String(options.rotate));
    if (options.rotateX !== undefined) args.push("--rotate-x", String(options.rotateX));
    if (options.rotateY !== undefined) args.push("--rotate-y", String(options.rotateY));
  }
  if (options.cloneObjects) args.push("--clone-objects", options.cloneObjects);
  if (options.skipObjects) args.push("--skip-objects", options.skipObjects);
  if (options.filamentNozzles) args.push(...h3cNozzleArgs(options.filamentNozzles));
  if (bundle.filamentPaths.length > 0) {
    args.push("--load-filaments", bundle.filamentPaths.join(";"));
    args.push("--load-defaultfila");
  }
  if (options.loadFilamentIds) args.push("--load-filament-ids", options.loadFilamentIds);
  if (options.customGcodesFile) args.push("--load-custom-gcodes", path.resolve(options.customGcodesFile));
  return args;
}

/**
 * A sliced Bambu project must contain at least one nonempty
 * Metadata/plate_<n>.gcode entry. A .gcode.md5 checksum or the unsliced
 * input geometry is not printable output.
 */
export async function assertSlicedProjectOutput(
  outputPath: string,
  wanted?: number,
  expectedOccupiedPlates?: number[],
  skipObjects?: string,
): Promise<string[]> {
  const JSZip = (await import("jszip")).default;
  let zip: InstanceType<typeof JSZip>;
  try {
    zip = await JSZip.loadAsync(await fs.promises.readFile(outputPath));
  } catch (error: any) {
    throw new Error(`Slicer output ${outputPath} is not a readable 3MF archive: ${error?.message ?? error}`);
  }
  const plates: string[] = [];
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !/^Metadata\/plate_\d+\.gcode$/i.test(entry.name)) continue;
    const content = await entry.async("uint8array");
    if (content.length > 0) plates.push(entry.name);
  }
  const written = await slicedPlates(outputPath);
  if (!written.length || plates.length === 0) {
    if (await definedPlates(outputPath) > 0 || (wanted && wanted > 0)) {
      throw new Error(
        `The slicer wrote no G-code for ${wanted ? `plate ${wanted}` : "any plate"}. Check that the plate exists and that its objects lie inside this printer's bed.`
      );
    }
    throw new Error(
      `Slicer output ${outputPath} does not contain any nonempty Metadata/plate_<n>.gcode entry; it is not a printable sliced project.`
    );
  }
  if (wanted && wanted > 0 && !written.includes(wanted)) {
    throw new Error(`The slicer wrote no G-code for plate ${wanted}. Check that the plate exists and that its objects lie inside this printer's bed.`);
  }
  if (!wanted) {
    const required = expectedOccupiedPlates !== undefined ? expectedOccupiedPlates : await occupiedPlates(outputPath, skipObjects);
    const missing = required.filter(p => !written.includes(p));
    if (missing.length) {
      throw new Error(
        `The slicer wrote no G-code for plate${missing.length > 1 ? "s" : ""} ${missing.join(", ")}. Check that every plate's objects lie inside this printer's bed.`
      );
    }
  }
  return plates.sort();
}
