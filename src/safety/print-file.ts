import type { RegionalSetting } from "../slicer/section-settings.js";
import { createHash } from 'node:crypto';
import { filamentDiameter, is285Filament, studioVolume, supportedNozzle, type FilamentNozzle } from '../h3c-nozzles.js';
import { readBoundedPrintFile, loadSafe3mfArchive } from './archive.js';
import { projectFilaments, type ProjectFilament } from "../ams-mapping.js";
import { MACHINE_LIMITS, fileModelFitsPrinter, isDualNozzleModel, normalizeMaterial, normalizeModel, validateStartupPurgeTemperature, validateTemperature } from './limits.js';
import { inspectedRegions } from '../slicer/section-settings.js';
import { analyzeSlicedGcode, type ManufacturingReport } from '../slicer/manufacturing-check.js';

import { readAssembly } from '../slicer/insert-receipt.js';
import type { InsertPlan } from '../slicer/insert-check.js';

export interface PrintFileInspection {
  insert_plan?: InsertPlan;
  model: string;
  nozzleDiameters: number[];
  materials: string[];
  /** Full H3C material declarations from the selected plate, before temperature-family normalization. */
  filamentTypes?: string[];
  usedFilamentPositions: number[];
  plateInternalPath?: string;
  sha256: string;
  maxNozzleTemperature: number;
  maxBedTemperature: number;
  maxChamberTemperature: number;
  bedType?: string;
  selectsAms: boolean;
  nozzleTypes?: string[];
  nozzleFlows?: string[];
  /** Physical nozzle index for each declared filament, composed from the selected plate headers. */
  filamentNozzleIndices?: number[];
  /** H3C plate-local hotend groups, independent of its single extruder and physical rack addresses. */
  filamentNozzleGroups?: number[];
  /** H3C hotends in project filament order, independent of the primary machine preset. */
  filamentNozzles?: FilamentNozzle[];
  /** Verified AMS selections in this H3C project, starting with its initial tool. */
  rackAutoFeedPositions?: number[];
  /** Every project filament as project_settings.config declares it, for PrintParams.ams_mapping_info. */
  projectFilaments?: ProjectFilament[];
  /** Exact-artifact post-slice toolpath verification report for the selected plate. */
  manufacturing_report?: ManufacturingReport;
}
type Metadata = Record<string, unknown>;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const fail = (message: string): never => { throw new Error(`Print safety: ${message}`); };
function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map(s => s.trim().replace(/^"|"$/g,''));
  if (typeof value === 'string') return value.split(/[;,]/).map(s=>s.trim().replace(/^"|"$/g,''));
  return [];
}
/**
 * Every name a Bambu plate goes by, to the plate_N.json bed_type token Bambu Studio writes for it
 * (02.08.02.61 PrintConfig.hpp:437-456 bed_type_to_gcode_string). project_settings and the G-code header
 * carry curr_bed_type's enum key instead (PrintConfig.cpp:437-445); the GUI labels (:1307-1311) and this
 * server's own bed_type values name the same plates. Other names (another slicer's plates) stay as written,
 * so two copies of the same name still agree.
 */
const BED_NAMES: Record<string, string[]> = {
  cool_plate: ['cool plate'],
  eng_plate: ['engineering plate'],
  hot_plate: ['high temp plate', 'smooth pei plate', 'smooth pei plate / high temp plate', 'high temperature plate'],
  textured_plate: ['textured pei plate'],
  supertack_plate: ['supertack plate', 'bambu cool plate supertack', 'cool plate supertack'],
  '3d_effect_plate': ['3d effect plate', '3deffect'],
};
const BED_TOKENS = new Map(Object.entries(BED_NAMES).flatMap(([token, names]) =>
  [token, ...names].map(name => [name.replace(/[_-]/g,' '), token] as const)));
function normalizeBed(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const text = value.trim().toLowerCase().replace(/[_-]/g,' ').replace(/\s+/g,' ');
  return BED_TOKENS.get(text) ?? text;
}
function metadataValues(metadata: Metadata[], keys: string[]): unknown[] {
  return metadata.flatMap(data=>keys.filter(key=>data[key] !== undefined).map(key=>data[key]));
}
function consistent<T>(values: unknown[], convert: (v: unknown)=>T|undefined, field: string): T {
  if (!values.length) return fail(`missing ${field} metadata; export a fully sliced Bambu job with machine, nozzle and filament settings`);
  const converted = values.map(convert);
  if (converted.some(value=>value === undefined)) return fail(`unknown or malformed ${field} metadata`);
  if (converted.some(value=>JSON.stringify(value)!==JSON.stringify(converted[0]))) return fail(`contradictory ${field} metadata`);
  return converted[0]!;
}
// Studio uses the Standard filament variant for Hybrid (volume 2).
const filamentFlows:Record<string,string>={'0':'Standard','1':'High Flow','2':'Standard','3':'TPU High Flow','4':'TPU285','5':'E3D High Flow'};

/** Parse `<plate>` corroboration for one 1-based plate from `Metadata/slice_info.config`. */
function parseSliceInfoPlate(xml: string | undefined, plateNumber: number): {
  meta: Map<string, string>;
  filaments: Map<number, { groupId: number; nozzle: FilamentNozzle; type?: string }>;
  nozzles: Map<number, FilamentNozzle>;
} | undefined {
  if (!xml) return undefined;
  const attrs = (tag: string) => {
    const out: Record<string, string> = {};
    for (const m of tag.matchAll(/\b([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g)) out[m[1]!] = m[2]!;
    return out;
  };
  const normalize = (v: string) => v.toLowerCase().replace(/[ _-]+/g, '_');
  const plates: { meta: Map<string, string>; body: string }[] = [];
  for (const pm of xml.matchAll(/<plate\b[^>]*>([\s\S]*?)<\/plate>/g)) {
    const meta = new Map<string, string>();
    for (const mm of pm[1]!.matchAll(/<metadata\b([^>]*?)\/?>/g)) {
      const a = attrs(mm[1]!);
      if (a.key !== undefined && a.value !== undefined) meta.set(a.key, a.value);
    }
    if (meta.get('index') === String(plateNumber)) plates.push({ meta, body: pm[1]! });
  }
  if (plates.length !== 1) return undefined;
  const { meta, body } = plates[0]!;
  const nozzles = new Map<number, FilamentNozzle>();
  for (const nm of body.matchAll(/<nozzle\b([^>]*?)\/?>/g)) {
    const a = attrs(nm[1]!);
    if (!a.id || !/^[0-8]$/.test(a.id) || a.extruder_id !== '1' || !a.nozzle_diameter || !NUMBER.test(a.nozzle_diameter) || !a.volume_type) return undefined;
    const id = Number(a.id);
    const nozzle = supportedNozzle(Number(a.nozzle_diameter), normalize(a.volume_type));
    if (!nozzle || nozzles.has(id)) return undefined;
    nozzles.set(id, nozzle);
  }
  const filaments = new Map<number, { groupId: number; nozzle: FilamentNozzle; type?: string }>();
  for (const fm of body.matchAll(/<filament\b([^>]*?)\/?>/g)) {
    const a = attrs(fm[1]!);
    if (!a.id || !/^[1-9]\d*$/.test(a.id) || !a.group_id || !/^[0-8]$/.test(a.group_id) ||
        !a.nozzle_diameter || !NUMBER.test(a.nozzle_diameter) || !a.volume_type) return undefined;
    const index = Number(a.id) - 1;
    const nozzle = supportedNozzle(Number(a.nozzle_diameter), normalize(a.volume_type));
    if (!nozzle || filaments.has(index)) return undefined;
    filaments.set(index, { groupId: Number(a.group_id), nozzle, ...(a.type ? { type: a.type } : {}) });
  }
  return { meta, filaments, nozzles };
}

/** Studio writes a dense virtual rack for Nozzle Manual jobs, and a physical
 * slot table for Auto For Flush jobs (where plate-local `filament_nozzle_map`
 * and `filament_volume_map` select each filament's head and `slice_info.config`
 * independently corroborates the plate's `<filament>` and `<nozzle>` bindings).
 * A filament's group indexes the rack, never the physical AMS dock. */
function inspectRack(
  project: Metadata,
  headers: Metadata[],
  groups: number[],
  primary: number,
  flow: string,
  materials: string[],
  plate: Metadata,
  plateIndex: number,
  sliceInfoXml?: string,
  corroboratedOut?: Set<number>,
): FilamentNozzle[] | undefined {
  const all = [project, ...headers];
  const values = (key:string) => metadataValues(all,[key]);
  const manual = values('filament_map_mode').some(v => v === 'Nozzle Manual');
  const mode = values('multi_nozzle_diameter_mode');
  const diameters = values('extruder_nozzle_diameter').map(list);
  const flows = values('extruder_nozzle_volume_type').map(list);
  const counts = values('extruder_nozzle_count');
  const normalize = (v:string) => v.toLowerCase().replace(/[ _-]+/g,'_');
  const field = (key:string, size:number) => {
    const selected = metadataValues(headers,[key]);
    if (!selected.length || !Array.isArray(project[key])) return fail(`missing H3C ${key} table`);
    return consistent([project[key], ...selected], v => {
      const items = list(v);
      return items.length === size && items.every(Boolean) ? items : undefined;
    }, 'H3C '+key);
  };
  if (!manual) {
    if (flow === 'tpu285' && !supportedNozzle(primary, flow)) fail('H3C TPU285 has an unsupported nozzle diameter');
    const uniform = flow !== 'hybrid' &&
      !mode.some(v => String(v) !== '0') && !counts.some(v => String(v) !== '9') &&
      !diameters.some(ds => ds.length !== 9 || ds.some(d => !NUMBER.test(d) || Number(d) !== primary)) &&
      !flows.some(fs => fs.length !== 9 || fs.some(f => normalize(f) !== flow)) &&
      !values('filament_diameter_map').some(v => list(v).some(d => d && (!NUMBER.test(d) || Number(d) !== primary)));
    if (uniform) return;

    // Auto For Flush preserves slot numbers when a head is missing, including
    // on racks where every installed head is Standard (MultiNozzleUtils.cpp:38-95).
    const n = groups.length;
    const plateUsed = Array.isArray(plate.filament_ids) && plate.filament_ids.length
      ? plate.filament_ids.filter((id): id is number => typeof id === 'number' && Number.isInteger(id))
      : groups.map((_, i) => i);
    if (!plateUsed.length || n > 64 || new Set(plateUsed.map(i => groups[i])).size > 9) {
      fail('incomplete H3C hotend group layout');
    }
    const plateUsedSet = new Set(plateUsed);
    const primaryNozzle = supportedNozzle(primary, flow);
    const volumeCode = flow === 'hybrid' ? '2' : primaryNozzle && String(studioVolume(primaryNozzle));
    if (flow !== 'tpu285' && flow !== 'hybrid') {
      const selected285 = metadataValues(headers, ['filament_diameter']).some(v => list(v).some((d, i) => {
        const parsed = filamentDiameter(d);
        return plateUsedSet.has(i) && parsed !== undefined && is285Filament(parsed);
      }));
      if (selected285) fail(`H3C 2.85 mm TPU requires a TPU285 or corroborated Hybrid hotend, not a ${flow} nozzle`);
    }
    const autoFlush = volumeCode !== undefined &&
      project.filament_map_mode === 'Auto For Flush' &&
      metadataValues(headers, ['filament_map_mode']).length > 0 &&
      values('filament_map_mode').every(v => v === 'Auto For Flush') &&
      mode.length > 0 && mode.every(v => String(v) === '0');
    if (!autoFlush) fail('H3C nonuniform nozzle diameters and flow types require a verified per-filament map');
    const count = field('extruder_nozzle_count', 1)[0];
    if (!/^[1-9]$/.test(count)) fail('H3C nonuniform nozzle diameters and flow types require a verified per-filament map');
    const slotCount = Number(count);
    const slots = field('extruder_nozzle_slot', slotCount);
    if (slots.some(s => !/^[0-8]$/.test(s)) || new Set(slots).size !== slotCount) {
      fail('unsupported H3C hotend group layout');
    }
    const ds = field('extruder_nozzle_diameter', slotCount);
    const fs = field('extruder_nozzle_volume_type', slotCount);
    const rack = new Map<number, FilamentNozzle>();
    let fallbackNozzle: FilamentNozzle | undefined;
    for (let i = 0; i < slotCount; i++) {
      const nozzle = NUMBER.test(ds[i]!) && supportedNozzle(Number(ds[i]), normalize(fs[i]!));
      if (!nozzle) return fail('unsupported H3C diameter or flow in rack table');
      if (flow !== 'hybrid' && nozzle.flow !== flow) {
        fail('H3C installed nozzle flow contradicts the declared rack flow');
      }
      const slot = Number(slots[i]);
      rack.set(slot, nozzle);
      fallbackNozzle ??= nozzle;
    }
    const selectedVolumes = metadataValues(headers, ['filament_volume_map']);
    if (!selectedVolumes.length) fail('missing H3C filament_volume_map table');
    const volumes = consistent(selectedVolumes, v => {
      const items = list(v);
      return items.length === n && items.every(Boolean) ? items : undefined;
    }, 'H3C filament_volume_map');
    if (project.filament_diameter_map !== undefined) {
      const projectDiameters = list(project.filament_diameter_map);
      if (!Array.isArray(project.filament_diameter_map) || projectDiameters.length !== n ||
          plateUsed.some(i => !NUMBER.test(projectDiameters[i] ?? '') || Number(projectDiameters[i]) !== primary)) {
        fail('missing or contradictory H3C filament diameter map');
      }
    }
    const selectedDiameters = metadataValues(headers, ['filament_diameter_map']);
    if (selectedDiameters.some(v => {
      const entries = list(v);
      return entries.length !== n || !(plateUsed.every(i => NUMBER.test(entries[i] ?? '') && Number(entries[i]) === primary) || entries.every(d => !d));
    })) {
      fail('missing or contradictory H3C filament diameter map');
    }
    const resolved = groups.map((group, i) => {
      const nozzle = rack.get(group);
      if (plateUsedSet.has(i)) {
        if (!nozzle || nozzle.diameter !== primary || volumes[i] !== String(studioVolume(nozzle))) {
          return fail(`H3C filament ${i+1} diameter or flow contradicts its hotend group`);
        }
        return nozzle;
      }
      // Unused project filaments keep project defaults in Studio (ToolOrdering.cpp:3709);
      // keep the array complete for downstream indexing while enforcing corroboration on used slots.
      return nozzle ?? fallbackNozzle!;
    });

    // Independently corroborate selected plate hotend/filament bindings in Metadata/slice_info.config.
    const plateInfo = parseSliceInfoPlate(sliceInfoXml, plateIndex + 1);
    if (!plateInfo || plateInfo.meta.get('nozzle_volume_type') !== volumeCode ||
        plateInfo.meta.get('multi_nozzle_diameter_mode') !== '0') {
      return fail('H3C Auto For Flush routing requires corroborated slice_info.config plate metadata');
    }
    const infoDiameters = list(plateInfo.meta.get('nozzle_diameters'));
    if (!infoDiameters.length || infoDiameters.some(d => !NUMBER.test(d) || Number(d) !== primary)) {
      fail('H3C slice_info.config nozzle diameters contradict the selected plate');
    }
    for (const [nozzleId, nozzle] of plateInfo.nozzles) {
      const expected = rack.get(nozzleId);
      if (!expected || expected.diameter !== nozzle.diameter || expected.flow !== nozzle.flow) {
        fail('H3C slice_info.config nozzle table contradicts the selected rack');
      }
    }
    for (const [idx, entry] of plateInfo.filaments) {
      if (idx < 0 || idx >= n || entry.groupId !== groups[idx] ||
          entry.nozzle.diameter !== resolved[idx]!.diameter || entry.nozzle.flow !== resolved[idx]!.flow ||
          (entry.type && normalizeMaterial(entry.type) !== materials[idx])) {
        fail(`H3C slice_info.config filament ${idx+1} contradicts the selected hotend group`);
      }
      if (plateInfo.nozzles.has(entry.groupId)) corroboratedOut?.add(idx);
    }
    for (const idx of plateUsed) {
      const fil = plateInfo.filaments.get(idx);
      const group = groups[idx];
      const noz = group !== undefined ? plateInfo.nozzles.get(group) : undefined;
      if (!fil || !noz || fil.groupId !== group ||
          noz.diameter !== resolved[idx]!.diameter || noz.flow !== resolved[idx]!.flow) {
        fail(`H3C slice_info.config missing corroborated hotend binding for filament ${idx+1}`);
      }
    }
    return resolved;
  }
  const count = field('extruder_nozzle_count',1)[0];
  if (!/^[1-9]$/.test(count) || values('filament_map_mode').some(v => v !== 'Nozzle Manual') ||
      !metadataValues(headers,['filament_map_mode']).length || project.filament_map_mode !== 'Nozzle Manual' ||
      values('extruder_nozzle_slot').some(v => list(v).some(Boolean)))
    return fail('unsupported H3C hotend group layout');
  const ds = field('extruder_nozzle_diameter',Number(count));
  const fs = field('extruder_nozzle_volume_type',Number(count));
  const rack = ds.map((d,i) => {
    const nozzle = NUMBER.test(d) && supportedNozzle(Number(d),normalize(fs[i]));
    if (!nozzle) return fail('unsupported H3C diameter or flow in rack table');
    return nozzle;
  });
  const different = new Set(ds.map(Number)).size > 1;
  if (flow !== rack[0].flow) fail('H3C primary flow contradicts the selected rack');
  if (different ? (project.multi_nozzle_diameter_mode !== '1' || !metadataValues(headers,['multi_nozzle_diameter_mode']).length ||
      mode.some(v => v !== '1')) : mode.some(v => v !== '0') || rack[0].diameter !== primary)
    return fail('H3C multi-nozzle diameter mode contradicts the selected rack');
  const n = groups.length;
  if (n > 9 || new Set(groups).size !== rack.length) fail('incomplete H3C hotend group layout');
  const ids = field('filament_nozzle_map',n);
  const volumes = field('filament_volume_map',n);
  // A single-diameter plate can leave every selected diameter blank.
  const selected = metadataValues(headers,['filament_diameter_map']);
  const projectDiameters = list(project.filament_diameter_map);
  if (!Array.isArray(project.filament_diameter_map) || projectDiameters.length !== n ||
      (different && !selected.length) || selected.some(v => {
        const entries = list(v);
        return entries.length !== n || !(entries.every((d,i) => d === projectDiameters[i]) || (!different && entries.every(d => !d)));
      })) fail('missing or contradictory H3C filament diameter map');
  return groups.map((group,i) => {
    const nozzle = rack[group];
    if (!nozzle || ids[i] !== String(group) || !NUMBER.test(projectDiameters[i]) || Number(projectDiameters[i]) !== nozzle.diameter ||
        volumes[i] !== String(studioVolume(nozzle)))
      return fail(`H3C filament ${i+1} diameter or flow contradicts its hotend group`);
    return nozzle;
  });
}

/** Bambu Studio keeps filament options per variant in the project, but writes
 * one selected row per filament in the plate header (Print::full_print_config).
 * Match the declared 1-based self index and variant, never truncate the table
 * or borrow the slicer's row-zero fallback for a missing selection.
 */
function firstLayerTemperatures(project:Metadata, headers:Metadata[], count:number, model:string, usedIndices?:Set<number>):number[] {
  const key='nozzle_temperature_initial_layer';
  const field='first-layer nozzle temperature';
  const temperatures=(value:unknown):number[]|undefined=>{
    const entries=list(value);
    return entries.length && entries.every(v=>NUMBER.test(v) && Number.isFinite(Number(v)))?entries.map(Number):undefined;
  };
  const perFilament=(value:unknown)=>{
    const values=temperatures(value);return values?.length===count?values:undefined;
  };
  const selectedValues=metadataValues(headers,[key]);
  if(project[key]===undefined) return consistent(selectedValues,perFilament,field);
  if(project.filament_extruder_variant===undefined && project.filament_self_index===undefined)
    return consistent([project[key],...selectedValues],perFilament,field);

  const table=temperatures(project[key]);
  const variants=list(project.filament_extruder_variant);
  const ids=list(project.filament_self_index);
  const validVariant=(value:string)=>/^(Direct Drive|Bowden) (Standard|High Flow|Hybrid|TPU High Flow|E3D High Flow)$/.test(value)
    || (model==='h3c' && value==='Direct Drive TPU285');
  if(!table || variants.length!==table.length || ids.length!==table.length ||
     variants.some(v=>!validVariant(v)) || ids.some(id=>!/^[1-9]\d*$/.test(id) || Number(id)>count))
    return fail(`unknown or malformed ${field} variant table`);
  const selectedVariants=consistent(metadataValues(headers,['filament_extruder_variant']),value=>{
    const values=list(value);return values.length===count && values.every(validVariant)?values:undefined;
  },'selected filament extruder variant');
  const selectedIds=consistent(metadataValues(headers,['filament_self_index']),value=>{
    const values=list(value);return values.length===count && values.every((id,index)=>id===String(index+1))?values:undefined;
  },'selected filament self index');
  // These are logical extruders: physical_extruder_map is used for spool
  // routing, not this variant lookup. Hybrid selects the Standard variant.
  const mappingKeys=['filament_map','extruder_type','filament_volume_map'];
  if(mappingKeys.every(key=>metadataValues(headers,[key]).length)) {
    const selection=(key:string)=>consistent(metadataValues(headers,[key]),value=>{
      const entries=list(value);return entries.length?entries:undefined;
    },`selected ${key.replace(/_/g,' ')}`);
    const map=selection('filament_map');const types=selection('extruder_type');const volumes=selection('filament_volume_map');
    if(map.length!==count || volumes.length!==count || map.some(id=>!/^[1-9]\d*$/.test(id) || Number(id)>types.length) ||
       volumes.some(v=>!Object.prototype.hasOwnProperty.call(filamentFlows,v)) || types.some(v=>!['Direct Drive','Bowden'].includes(v)) ||
       selectedVariants.some((variant,i)=>(!usedIndices || usedIndices.has(i)) && variant!==`${types[Number(map[i])-1]} ${filamentFlows[volumes[i]]}`))
      return fail('contradictory selected filament extruder variant mapping');
  }
  const resolved=selectedIds.map((id,index)=>{
    const rows=ids.flatMap((candidate,row)=>candidate===id && variants[row]===selectedVariants[index]?[row]:[]);
    if(rows.length!==1) return fail(`ambiguous or missing ${field} variant for filament ${id}`);
    return table[rows[0]];
  });
  return consistent([resolved,...selectedValues],perFilament,field);
}
function stripComments(line: string): string {
  const open = line.indexOf('(');
  const close = line.indexOf(')');
  const semi = line.indexOf(';');
  if (open === -1 && close === -1) {
    return (semi === -1 ? line : line.slice(0, semi)).trim();
  }
  if (semi !== -1 && (open === -1 || semi < open) && (close === -1 || semi < close)) {
    return line.slice(0, semi).trim();
  }
  let clean=''; let depth=0;
  for(let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === ';' && depth === 0) break;
    if (char === '(') { if(depth) fail('unsupported nested comment syntax'); depth=1; }
    else if (char === ')') { if(!depth) fail('unbalanced comment syntax'); depth=0; clean+=' '; }
    else if (!depth) clean+=char;
  }
  if(depth) fail('unclosed comment syntax');
  return clean.trim();
}
const MULTI_CMD_EXEMPT = new Set(['M117','M118','M1002','M1006','M900','M970','M983.1','G383']);
const MOVE_CODES = new Set(['G0','G1','G2','G3']);
const HEATER_CODES = new Set(['M104','M109','M140','M190','M141','M191']);
const NON_FILAMENT_TOOLS = new Set([254,255,1000,1001,1100,65279,65535]);
const M620_ALLOWED_SUBCODES = new Set(['M620.3','M620.6','M620.11']);
const STARTUP_M62010_MODELS = new Set(['x2d','h2d','h2dpro','h2c','h2s','p2s','h3c']);
const RE_HEADER_LINE = /^\s*;\s*([a-z_][a-z0-9_]*(?:\s+used\s+\[(?:g|mm)\])?)\s*(?:=|:)\s*(.*?)\s*$/i;
const RE_EXEC_START = /^\s*;\s*EXECUTABLE_BLOCK_START\s*$/i;
const RE_START_END = /^\s*;\s*MACHINE_START_GCODE_END\s*$/i;
/** A deliberately narrow parameter lexer for commands affecting heat/material selection.
 * Unknown nonthermal vendor commands do not require a global G-code allowlist.
 */
/** True when the parameter is present, finite and within [low, high]. */
function inRange(args: Map<string,number>, key: string, low: number, high: number): boolean {
  const value=args.get(key);
  return value!==undefined && Number.isFinite(value) && value>=low && value<=high;
}
function parameters(text: string, flags = ''): Map<string,number> {
  const result=new Map<string,number>();let rest=text.trim();
  while(rest) {
    const token=rest.match(/^([A-Z])\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))?/i);
    if(!token) return fail(`unsupported temperature command parameter syntax '${rest}'`);
    const key=token[1].toUpperCase();
    if(result.has(key)) return fail(`duplicate ${key} temperature command parameter`);
    if(!token[2] && !flags.includes(key)) return fail(`missing numeric ${key} temperature target or parameter`);
    result.set(key,token[2] === undefined ? NaN : Number(token[2])); rest=rest.slice(token[0].length).trimStart();
  }
  return result;
}
// Layer comments only close a startup exception; they can never enable one.
const isLayerMarker=(line:string):boolean=>/^\s*;\s*(?:(?:LAYER_CHANGE|CHANGE_LAYER)(?:\s|$)|LAYER\s*:|layer num\/total_layer_count\s*:)/i.test(line);
function boundedX1ePurge(lines:string[],index:number):boolean {
  // Official X1E common flush: 50 mm at 200 mm/min, followed immediately by
  // lowering the target. No dwell, XY extrusion, repeated block or open-ended
  // high-temperature program receives this exception. This bounds command form,
  // not firmware heating time, which cannot be predicted from a file.
  const expected:[string,Record<string,number>][]=[['M106',{P:1,S:0}],['G92',{E:0}],['G1',{E:50,F:200}],['M400',{}],['M104',{}]];
  let next=0;
  for(let cursor=index+1;cursor<lines.length;cursor++) {
    if(isLayerMarker(lines[cursor])) return false;
    const line=stripComments(lines[cursor]).replace(/^N\d+\s*/i,'').replace(/\*\d+\s*$/,'');
    if(!line) continue;
    const match=line.match(/^([GM])(\d+)(?=$|\s|[A-Z+-])/i);
    if(!match || match[1].toUpperCase()+Number(match[2])!==expected[next][0]) return false;
    const args=parameters(line.slice(match[0].length));
    if(next===4) return args.size===1 && args.has('S') && args.get('S')!>=0 && args.get('S')!<=260;
    const entries=Object.entries(expected[next][1]);
    if(args.size!==entries.length || entries.some(([key,value])=>args.get(key)!==value)) return false;
    next++;
  }
  return false;
}
function validateFffJob(metadata:Metadata[]):void {
  for(const data of metadata) for(const [key,value] of Object.entries(data)) {
    if(key==='printer_technology' && (typeof value!=='string' || value.trim().toUpperCase()!=='FFF')) fail('only FFF printing is supported; non-FFF printer technology is not permitted');
    const text=typeof value==='string'?value.trim().toLowerCase():String(value);
    if((/(?:^|_)(?:type|mode|technology)$/.test(key) && /(?:^|[ _-])(?:laser|cutting|cutter|engraving|engrave|plotter)(?:$|[ _-])/.test(text)) ||
       (/^(?:laser|cutting|cutter|engraving)_(?:enabled|mode|power)$/.test(key) && !['','0','false','off','disabled','none'].includes(text))) {
      fail(`laser/cutting job metadata '${key}' is unsupported by the FFF print path`);
    }
  }
}
function validateBounds(headers: Metadata[], model: string, plate: Metadata): void {
  const volume=MACHINE_LIMITS[model].volume;
  const boxes:unknown[]=[];
  if(plate.bbox_all!==undefined) boxes.push(plate.bbox_all);
  if(plate.bbox_objects!==undefined) {
    if(!Array.isArray(plate.bbox_objects)) fail('malformed declared object bounds');
    for(const object of plate.bbox_objects as unknown[]) {
      if(!object || typeof object!=='object') fail('malformed declared object bounds');
      const box=(object as Metadata).bbox;if(box!==undefined) boxes.push(box);
    }
  }
  for(const box of boxes) {
    if(!Array.isArray(box) || box.length!==4 || box.some(value=>typeof value!=='number'||!Number.isFinite(value))) fail('malformed declared object bounds');
    const [minX,minY,maxX,maxY]=box as number[];
    if(minX<0 || minY<0 || maxX<minX || maxY<minY || maxX>volume[0] || maxY>volume[1]) fail(`declared object bounds exceed ${model} printable volume`);
  }
  for(let axis=0;axis<3;axis++) {
    const name='xyz'[axis];
    const minimum=metadataValues(headers,[`min${name}`]); const maximum=metadataValues(headers,[`max${name}`]);
    if(!minimum.length && !maximum.length) continue;
    const number=(v:unknown)=> typeof v==='string' && NUMBER.test(v) && Number.isFinite(Number(v)) ? Number(v):undefined;
    const low=consistent(minimum,number,`object bounds min${name}`);const high=consistent(maximum,number,`object bounds max${name}`);
    if(low<0 || high<low || high>volume[axis]) fail(`declared object bounds ${name}=${low}..${high} exceed ${model} printable volume 0..${volume[axis]} mm`);
  }
}

/** Inspect the exact selected plate. This does not simulate firmware or arbitrary motion:
 * only declared object bounds are checked, never purge/homing/wipe travel coordinates.
 * It also cannot authenticate self-declared metadata or the physical spool/nozzle.
 */
type InspectionOptions={insertMaps?:boolean;model:string; nozzleDiameters?:number[]; plateIndex?:number; bedType?:string; bedTypeSource?:string};
export async function inspectPrintFile(filePath:string, options:InspectionOptions):Promise<PrintFileInspection>{
  return inspect(filePath,options,true);
}

/** Check the actual machine, commands and per-filament tool mapping even on an
 * intermediate slice. The final artifact gets one full manufacturing analysis
 * in slice_stl with its source regions and material provenance, after any pauses. */
export async function verifySliceRouting(filePath:string, options:InspectionOptions){
  const {filamentNozzles}=await inspect(filePath,options,false);
  return {filamentNozzles};
}
async function inspect(filePath:string,options:InspectionOptions,report:boolean):Promise<PrintFileInspection>{
  const model=normalizeModel(options.model);
  if(!model) return fail(`unknown or missing printer model '${options.model}'`);
  const dualNozzle=isDualNozzleModel(model);
  const plateIndex=options.plateIndex ?? 0;
  if(!Number.isInteger(plateIndex)||plateIndex<0) return fail('selected plate index must be a nonnegative integer');
  if(/\.md5$/i.test(filePath)) return fail('a checksum file is not a printable artifact');
  const bytes=await readBoundedPrintFile(filePath);const sha256=createHash('sha256').update(bytes).digest('hex');
  let regionalSectionSettings:RegionalSetting[]|undefined;
  let source:string;let project:Metadata={};let plate:Metadata={};let sliceInfoXml:string|undefined;let plateInternalPath:string|undefined;
  if(/\.3mf$/i.test(filePath)) {
    if(report) regionalSectionSettings=await inspectedRegions(bytes);
    const zip=await loadSafe3mfArchive(bytes);plateInternalPath=`Metadata/plate_${plateIndex+1}.gcode`;
    const entry=zip.file(plateInternalPath);
    if(!entry) return fail(`selected plate ${plateIndex+1} has no printable ${plateInternalPath}; slice that plate first`);
    source=await entry.async('string');
    const sliceInfoEntry=zip.file("Metadata/slice_info.config");
    if(sliceInfoEntry) sliceInfoXml=await sliceInfoEntry.async('string').catch(()=>undefined);
    for(const [name,assign] of [["Metadata/project_settings.config",(data:Metadata)=>project=data],[`Metadata/plate_${plateIndex+1}.json`,(data:Metadata)=>plate=data]] as const) {
      const config=zip.file(name);if(!config) continue;
      try {const data=JSON.parse(await config.async('string'));if(!data || Array.isArray(data) || typeof data!=='object') throw new Error('expected object');assign(data);}
      catch {return fail(`malformed ${name} metadata`);}
    }
  } else if (/\.gcode$/i.test(filePath)) {
    if(plateIndex!==0) return fail('raw G-code has only plate index 0');source=bytes.toString('utf8');
  } else return fail('unsupported printable artifact; use a sliced .3mf or textual .gcode file');
  if(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(source)) return fail('binary or malformed G-code is not supported');
  const lines=source.split(/\r\n|\n|\r/);const headers:Metadata[]=[];
  const startupStarts:number[]=[];
  const startupEnds:number[]=[];
  for(let i=0;i<lines.length;i++) {
    const line=lines[i];
    if(line.indexOf(';')===-1) continue;
    if(RE_EXEC_START.test(line)) { startupStarts.push(i); continue; }
    if(RE_START_END.test(line)) { startupEnds.push(i); continue; }
    const match=RE_HEADER_LINE.exec(line);
    if(match) headers.push({[match[1].toLowerCase()]:match[2]});
  }
  const metadata:Metadata[]=[project,...headers];
  validateFffJob([...metadata,plate]);
  const declaredModel=consistent(metadataValues(metadata,['printer_model']),normalizeModel,'printer model');
  if(!fileModelFitsPrinter(declaredModel,model)) return fail(`file model ${declaredModel} contradicts requested model ${model}`);
  const nozzleDiameters=consistent(metadataValues(metadata,['nozzle_diameter']),value=>{
    const values=list(value);return values.length && values.every(v=>NUMBER.test(v) && [0.2,0.4,0.6,0.8].includes(Number(v)))?values.map(Number):undefined;
  },'nozzle diameter');
  if(options.nozzleDiameters && (options.nozzleDiameters.length===1 ? !nozzleDiameters.every(value=>value===options.nozzleDiameters![0]) : JSON.stringify(options.nozzleDiameters)!==JSON.stringify(nozzleDiameters))) return fail('file nozzle diameters contradict the requested nozzle diameters');
  if(plate.nozzle_diameter!==undefined) {
    const values=typeof plate.nozzle_diameter==='number' ? [String(plate.nozzle_diameter)] : list(plate.nozzle_diameter);
    if(!values.length || values.some(value=>!NUMBER.test(value) || !Number.isFinite(Number(value))) ||
       (values.length===1 ? nozzleDiameters.some(diameter=>Math.abs(diameter-Number(values[0]))>1e-6) :
        values.length!==nozzleDiameters.length || values.some((value,index)=>Math.abs(Number(value)-nozzleDiameters[index])>1e-6))) {
      fail('selected plate nozzle diameter metadata contradicts the sliced project nozzles');
    }
  }
  const normalizedEntries=(value:unknown):string[]|undefined=>{
    const entries=list(value).map(entry=>entry.toLowerCase().replace(/[\s_-]+/g,'_'));
    return entries.length && entries.every(Boolean)?entries:undefined;
  };
  // Bambu Studio writes printer_extruder_id/printer_extruder_variant to
  // project_settings.config as the full per-variant table, but to the plate
  // G-code header as the per-physical-extruder selection it sliced with (for
  // example ["1","1","1"] vs "1" on a single-nozzle P2S). Preserve the source:
  // a plate header can never substitute a full table for its selected values.
  const variantTable=<T>(key:string,rows:number,convert:(value:unknown)=>T[]|undefined):{table:T[];selected?:T[]}=>{
    const field=key.replace(/_/g,' ');const tableValues=metadataValues([project],[key]);const selectedValues=metadataValues(headers,[key]);
    if(tableValues.some(value=>list(value).length!==rows) || selectedValues.some(value=>list(value).length!==nozzleDiameters.length)) return fail(`unknown or malformed ${field} metadata`);
    const table=consistent(tableValues,convert,field);
    return {table,selected:selectedValues.length?consistent(selectedValues,convert,`selected ${field}`):undefined};
  };
  const nozzleMetadata=(keys:string[],variantRows=false):string[]|undefined=>{
    const values=metadataValues(metadata,keys);
    return values.length ? consistent(values,value=>{
      const entries=normalizedEntries(value);
      if(!entries) return undefined;
      if(entries.length===nozzleDiameters.length) return entries;
      // Orca 2.5 ConfigOptionVector::get_at repeats a singleton volume type.
      // Require the sliced plate's complete physical selection to corroborate
      // it; project defaults alone and the nozzle_flow alias cannot fill gaps.
      if(keys[0]==='nozzle_volume_type' && dualNozzle && nozzleDiameters.length===2 && entries.length===1) {
        const selected=(key:string)=>consistent(metadataValues(headers,[key]),value=>{
          const values=normalizedEntries(value);return values?.length===2?values:undefined;
        },`selected ${key.replace(/_/g,' ')}`);
        const ids=selected('printer_extruder_id');
        const variants=selected('printer_extruder_variant');
        const extruders=selected('extruder_type');
        if(ids.some((id,index)=>id!==String(index+1)) ||
           variants.some((variant,index)=>variant!==`${extruders[index]}_${entries[0]}`)) return undefined;
        return [entries[0],entries[0]];
      }
      if(!variantRows) return undefined;
      // Bambu GUI projects may store nozzle types per extruder variant, while
      // diameters and selected flow types are per physical extruder. Never truncate
      // that variant table or mistake its rows for filament/nozzle positions.
      const {table:ids,selected:selectedIds}=variantTable('printer_extruder_id',entries.length,value=>{
        const ids=list(value);return ids.length>0 && ids.every(id=>/^[1-9]\d*$/.test(id) && Number(id)<=nozzleDiameters.length)?ids.map(Number):undefined;
      });
      // The selected form names each physical extruder once, in order.
      if(selectedIds && selectedIds.some((id,index)=>id!==index+1)) return undefined;
      const variants=metadataValues(metadata,['printer_extruder_variant']).length
        ? variantTable('printer_extruder_variant',entries.length,normalizedEntries):undefined;
      const extruders=variants ? consistent(metadataValues(metadata,['extruder_type']),normalizedEntries,'extruder type'):undefined;
      const resolved:string[]=[];
      for(let index=0;index<nozzleDiameters.length;index++) {
        const rows=ids.flatMap((id,row)=>id===index+1?[row]:[]);
        if(!rows.length) return undefined;
        if(!variants) {
          if(!rows.every(row=>entries[row]===entries[rows[0]])) return undefined;
          resolved.push(entries[rows[0]]);continue;
        }
        // Validate declared variants even when all rows use the same material.
        if(!extruders || extruders.length!==nozzleDiameters.length || !nozzleFlows) return undefined;
        const variant=`${extruders[index]}_${nozzleFlows[index]}`;
        if(variants.selected && variants.selected[index]!==variant) return undefined;
        const selected=rows.filter(row=>variants.table[row]===variant);
        if(selected.length!==1) return undefined;
        resolved.push(entries[selected[0]]);
      }
      return resolved;
    },keys[0].replace(/_/g,' ')) : undefined;
  };
  const flowDeclarations=[nozzleMetadata(['nozzle_flow']),nozzleMetadata(['nozzle_volume_type'])].filter(value=>value!==undefined);
  const nozzleFlows=flowDeclarations.length?consistent(flowDeclarations,normalizedEntries,'nozzle flow'):undefined;
  const nozzleTypes=nozzleMetadata(['nozzle_type'],true);
  const materialValues = metadataValues(metadata, ['filament_type']);
  const materialNames = (value: unknown) => {
    const values = list(value);
    return values.length && values.every(v => !!normalizeMaterial(v)) ? values.map(v => v.toUpperCase()) : undefined;
  };
  // Temperature limits use material families. AMS mapping uses the specific type Studio wrote.
  const filamentTypes = model === 'h3c' ? consistent(materialValues, materialNames, 'filament material') : undefined;
  const materials = consistent(materialValues, value => materialNames(value)?.map(v => normalizeMaterial(v)!), 'filament material');
  // GCode.cpp uses 1-based filament_map logical extruders and then indexes
  // physical_extruder_map to select the physical nozzle. Only this selected
  // plate's headers establish that binding; unsliced project defaults do not.
  const headerMap=(key:string,count:number,low:number,high:number):number[]|undefined=>{
    const values=metadataValues(headers,[key]);
    if(!values.length) return undefined;
    return consistent(values,value=>{
      const entries=list(value);
      return entries.length===count && entries.every(v=>NUMBER.test(v) && Number.isInteger(Number(v)) && Number(v)>=low && Number(v)<=high)
        ? entries.map(Number):undefined;
    },key.replace(/_/g,' '));
  };
  const physicalExtruderMap=headerMap('physical_extruder_map',nozzleDiameters.length,0,dualNozzle?Math.min(nozzleDiameters.length,2)-1:nozzleDiameters.length-1);
  if(physicalExtruderMap && new Set(physicalExtruderMap).size!==physicalExtruderMap.length) fail('physical extruder map must be a complete permutation');
  const filamentMap=headerMap('filament_map',materials.length,1,nozzleDiameters.length);
  const filamentNozzleIndices=filamentMap && physicalExtruderMap ? filamentMap.map(logical=>physicalExtruderMap[logical-1]):undefined;
  // Studio writes project defaults (including a 1-based map) separately from the selected
  // plate's 0-based hotend groups. A group is not an AMS slot. Bind only the plate header.
  let filamentNozzleGroups:number[]|undefined;
  let filamentNozzles:FilamentNozzle[]|undefined;
  let rackCorroborated:Set<number>|undefined;
  if(model==='h3c') {
    filamentNozzleGroups=headerMap('filament_nozzle_map',materials.length,0,8);
    if(!filamentNozzleGroups || !filamentNozzleIndices || nozzleDiameters.length!==1 || nozzleFlows?.length!==1)
      fail('H3C requires selected filament and hotend maps for a single extruder');
    const corroborated=new Set<number>();
    filamentNozzles=inspectRack(project,headers,filamentNozzleGroups!,nozzleDiameters[0],nozzleFlows![0],materials,plate,plateIndex,sliceInfoXml,corroborated);
    if(corroborated.size) rackCorroborated=corroborated;
  }
  const bedValues=metadataValues([...metadata,plate],['curr_bed_type','bed_type']);
  const bedType=bedValues.length?consistent(bedValues,normalizeBed,'bed type'):undefined;
  if (options.bedType) {
    const expectedBed = normalizeBed(options.bedType);
    const source = options.bedTypeSource ? `${options.bedTypeSource} (${options.bedType})` : options.bedType;
    if (!bedType) {
      return fail(`selected bed type ${source} cannot be verified because the sliced file declares no bed type; re-slice with the intended bed`);
    }
    if (expectedBed !== bedType) {
      const suggestedBed = bedType === 'eng_plate' ? 'engineering_plate' : bedType;
      const supportedBed = Object.prototype.hasOwnProperty.call(BED_NAMES, bedType);
      const hint = supportedBed && options.bedTypeSource && options.bedTypeSource !== 'bed_type argument'
        ? `pass bed_type: "${suggestedBed}" if that plate is installed, or re-slice with the intended bed`
        : 're-slice with the intended bed';
      return fail(`selected bed type ${source} contradicts the sliced file (${suggestedBed}); ${hint}`);
    }
  }
  validateBounds(metadata,model,plate);
  const used=new Set<number>();
  const requirePosition=(position:number):number=>{
    if(!Number.isInteger(position)||position<0||position>=materials.length) return fail(`filament/tool position ${position} has no declared material`);
    used.add(position);return position;
  };
  if(plate.filament_ids !== undefined) {
    if(!Array.isArray(plate.filament_ids)||!plate.filament_ids.length) return fail('malformed selected plate filament_ids metadata');
    for(const value of plate.filament_ids) {if(typeof value!=='number' || !Number.isInteger(value)) return fail('malformed selected plate filament position');requirePosition(value);}
  }
  let active: number|undefined = materials.length===1 ? 0 : undefined;
  let nozzleTarget=0;let selectsAms=false;let pending: number|undefined;
  let maxNozzleTemperature=0,maxBedTemperature=0,maxChamberTemperature=0,commandCount=0;
  let depositionStarted=false,commonFlushUsed=false,startupM62010Used=false;
  let startupM62010Pair:{nextIndex:number;position:number;F:number;H:number;T:number;P:number}|undefined;
  const startupM62010Models=STARTUP_M62010_MODELS;
  const isStartupM62010Args=(args:Map<string,number>):boolean=>{
    const hasV=model==='h3c' && args.get('A')===1 && args.has('V');
    if(args.size!==(hasV?7:6) || [...args.keys()].some(key=>!(hasV?'AFHTPSV':'AFHTPS').includes(key)) || args.get('S')!==1) return false;
    const feed=args.get('F')!,nozzle=args.get('H')!,flush=args.get('T')!,print=args.get('P')!;
    const okVol=!hasV || (Number.isFinite(args.get('V')) && args.get('V')!>=0);
    return Number.isFinite(feed) && feed>0 && Number.isFinite(nozzle) && nozzleDiameters.some(d=>Math.abs(d-nozzle)<=1e-6) &&
      Number.isFinite(flush) && flush>=0 && Number.isFinite(print) && print>=0 && okVol;
  };
  // Bound model-specific vendor forms to one explicit executable startup block.
  const inStartup=(index:number)=>!depositionStarted && startupStarts.length===1 && startupEnds.length===1 && index>startupStarts[0] && index<startupEnds[0];
  const h2cStartup=(index:number)=>model==='h2c' && inStartup(index);
  let rackInitial:number|undefined;
  const rackAutoFeed = new Set<number>();
  const rackSelected = new Set<number>();
  let rackChange: {position: number; selected: boolean} | undefined;
  let rackFirstLayer:number[]|undefined;
  const rackStartupTarget=(position:number,offset:number):number=>{
    // Studio keeps each unused filament's own variant even on a uniform
    // rack. M650.1 has already added the initial material to used. A later
    // tool change still has to pass the final per-position flow check.
    const selected = rackCorroborated ?? (!filamentNozzles && plate.filament_ids !== undefined ? used : undefined);
    rackFirstLayer??=firstLayerTemperatures(project,headers,materials.length,model,selected);
    const first=rackFirstLayer[position];
    validateTemperature('nozzle',first,model,[materials[position]]);
    return first-offset;
  };
  const heat=(component:'nozzle'|'bed'|'chamber',value:number,position?:number,allMaterials=false,startupPurge=false)=>{
    const affected=allMaterials || position===undefined ? materials.map((_,index)=>index) : [requirePosition(position)];
    if(component==='nozzle' && startupPurge) validateStartupPurgeTemperature(value,model,affected.map(index=>materials[index]));
    else validateTemperature(component,value,model,affected.map(index=>materials[index]));
    // Candidate materials constrain heat, but only plate metadata and explicit
    // filament selections establish physical spool use. Heating a nozzle is not
    // evidence that every project filament must be mapped into the AMS.
    if(component==='nozzle') {nozzleTarget=value;maxNozzleTemperature=Math.max(maxNozzleTemperature,value);}
    else if(component==='bed') maxBedTemperature=Math.max(maxBedTemperature,value);
    else maxChamberTemperature=Math.max(maxChamberTemperature,value);
  };
  const startupM62010Position=(index:number,args:Map<string,number>):number|undefined=>{
    if(args.get('A')===1) {
      const pair=startupM62010Pair;
      startupM62010Pair=undefined;
      if(pair && pair.nextIndex===index && isStartupM62010Args(args) &&
         args.get('F')===pair.F && args.get('H')===pair.H && args.get('T')===pair.T && args.get('P')===pair.P) {
        return pair.position;
      }
      return undefined;
    }
    if(args.get('A')!==0 || !startupM62010Models.has(model) || depositionStarted || selectsAms || startupM62010Used ||
       active!==undefined || pending!==undefined || (model==='h3c' && !inStartup(index))) return undefined;
    startupM62010Used=true;
    if(!isStartupM62010Args(args)) return undefined;
    let a1Index:number|undefined;
    let inM628=false;
    const setupFilaments:number[]=[];
    for(let cursor=index+1;cursor<lines.length;cursor++) {
      if(isLayerMarker(lines[cursor]) || /^\s*;\s*MACHINE_START_GCODE_END\s*$/i.test(lines[cursor])) return undefined;
      let raw:string;
      try {raw=stripComments(lines[cursor]);} catch {return undefined;}
      if(!raw || raw==='%') continue;
      raw=raw.replace(/^N\d+\s*/i,'').replace(/\*\d+\s*$/,'');
      if(/[{}\[\]#]/.test(raw)) return undefined;
      const nextCommand=raw.match(/^([GMT])(\d+(?:\.\d+)?)(?=$|\s|[A-Z+-])/i);
      if(!nextCommand) return undefined;
      const [nextBase,nextSub]=nextCommand[2].split('.');
      const nextCode=nextCommand[1].toUpperCase()+String(Number(nextBase))+(nextSub===undefined?'':'.'+nextSub);
      const nextArgsText=raw.slice(nextCommand[0].length).trim();
      if(/[GM]\s*\d/i.test(nextArgsText)) return undefined;
      if(a1Index===undefined) {
        if(nextCode!=='M620.10') return undefined;
        let nextArgs:Map<string,number>;
        try {nextArgs=parameters(nextArgsText,'E');} catch {return undefined;}
        if(!isStartupM62010Args(nextArgs) || nextArgs.get('A')!==1 ||
           nextArgs.get('F')!==args.get('F') || nextArgs.get('H')!==args.get('H') ||
           nextArgs.get('T')!==args.get('T') || nextArgs.get('P')!==args.get('P')) return undefined;
        a1Index=cursor;continue;
      }
      if(nextCode==='M620.11') {
        let nextArgs:Map<string,number>;
        try {nextArgs=parameters(nextArgsText);} catch {return undefined;}
        const id=nextArgs.get('I');
        if([...nextArgs.keys()].some(key=>!'PLIBEKRFSD'.includes(key)) || id===undefined ||
           !Number.isInteger(id) || id<0 || id>=materials.length) return undefined;
        setupFilaments.push(id);continue;
      }
      if(nextCode==='M628') {
        let nextArgs:Map<string,number>;
        try {nextArgs=parameters(nextArgsText);} catch {return undefined;}
        if(inM628 || nextArgs.size!==1 || nextArgs.get('S')!==1) return undefined;
        inM628=true;continue;
      }
      if(nextCode==='M629') {
        if(!inM628 || nextArgsText) return undefined;
        inM628=false;continue;
      }
      if(model==='h3c' && !inM628 && nextCode==='M650.11') {
        if(/^E[01]$/.test(nextArgsText)) continue;
        let nextArgs:Map<string,number>;
        try {nextArgs=parameters(nextArgsText);} catch {return undefined;}
        if(nextArgs.size===2 && nextArgs.has('A') && nextArgs.has('B')) continue;
        return undefined;
      }
      if(model==='h3c' && !inM628 && nextCode==='M650.8') {
        if(/^C[12]$/.test(nextArgsText)) continue;
        return undefined;
      }
      if(nextCode==='M620') {
        if(inM628) return undefined;
        let nextArgs:Map<string,number>;
        try {nextArgs=parameters(nextArgsText,model==='x2d'?'MAB':model==='h2c'?'MAN':'MA');} catch {return undefined;}
        if(!nextArgs.has('S') || !nextArgs.has('A') || !Number.isNaN(nextArgs.get('A')!)) return undefined;
        for(const key of nextArgs.keys()) {
          if(key==='S' || key==='A') continue;
          if(key==='H' && dualNozzle && Number.isInteger(nextArgs.get('H'))) continue;
          if(key==='B' && model==='x2d' && Number.isNaN(nextArgs.get('B')!)) continue;
          return undefined;
        }
        const pos=nextArgs.get('S')!;
        if([254,255,65279,65535].includes(pos) || !Number.isInteger(pos) || pos<0 || pos>=materials.length) return undefined;
        if(model==='h3c' && rackInitial!==undefined && rackInitial!==pos) return undefined;
        if(setupFilaments.some(id=>id!==pos)) return undefined;
        startupM62010Pair={nextIndex:a1Index,position:pos,F:args.get('F')!,H:args.get('H')!,T:args.get('T')!,P:args.get('P')!};
        return pos;
      }
      return undefined;
    }
    return undefined;
  };
  const closeStartupWindow=()=>{
    depositionStarted=true;
    startupM62010Pair=undefined;
    const affected=active===undefined ? (used.size?[...used].map(position=>materials[position]):materials) : [materials[active]];
    validateTemperature('nozzle',nozzleTarget,model,affected);
  };
  for(let index=0;index<lines.length;index++) {
    try {
      if(isLayerMarker(lines[index]) || /^\s*;\s*MACHINE_START_GCODE_END\s*$/i.test(lines[index])) closeStartupWindow();
      let line=stripComments(lines[index]);if(!line||line==='%') continue;
      // Accept only the exact vendor banners in their documented model/scope.
      // X2D emits its filament-change banner throughout a print; H2C's record
      // separator stays inside its explicitly bounded startup block.
      if(line==='======== X2D filament_change gcode ==========' && model==='x2d') continue;
      if(line==='========== record data ==========' && h2cStartup(index)) continue;
      line=line.replace(/^N\d+\s*/i,'').replace(/\*\d+\s*$/,'');
      if(/[{}\[\]#]/.test(line)) fail('unresolved dynamic command syntax');
      if(/^SYNC(?=$|\s)/i.test(line)) {
        // Vendor SYNC T is a duration, not a heater target. X2D, P2S and H3C
        // startup templates additionally emit R0; no other R form is supported.
        const args=parameters(line.slice(4));
        if(args.has('R')) {
          if(!(['x2d','p2s'].includes(model) || (model==='h3c' && inStartup(index))) || args.get('R')!==0) fail('unsupported SYNC reset parameters');
          args.delete('R');
        }
        if(args.size!==1 || !args.has('T') || !Number.isFinite(args.get('T')) || args.get('T')!<0) fail('unsupported SYNC duration parameters');
        commandCount++;continue;
      }
      const command=line.match(/^([GMT])(\d+(?:\.\d+)?)(?=$|\s|[A-Z+-])/i);
      if(!command) fail(`unsupported G-code command syntax '${line.slice(0,100)}'`);
      const [base,subcode]=command![2].split('.');
      const code=command![1].toUpperCase()+String(Number(base))+(subcode===undefined?'':'.'+subcode);const argumentsText=line.slice(command![0].length).trim();commandCount++;
      if(model==='h3c') {
        // BBL H3C templates (Studio 2.9.2): M is a parameter in the brake and sensor
        // self-tests. Never exempt either command wholesale from the second-command check.
        if(code==='G34' && (argumentsText==='M4' || (inStartup(index) && argumentsText==='M6 F84000 D1'))) continue;
        if(inStartup(index) && ((code==='M1015.5' && argumentsText==='M0.65') ||
           (code==='M620.29' && argumentsText==='P') || (code==='M620.35' && /^S[01]$/.test(argumentsText)))) continue;
        // Turn off the rack or the second heater in Studio's shutdown sequence.
        // This does not authorize a positive T1 target on a single extruder.
        if(code==='M104' && (argumentsText==='S0 G' || argumentsText==='S0 T1')) continue;
        if(code==='M650.1') {
          if(argumentsText==='P' || (inStartup(index) && argumentsText==='A7')) continue;
          const args=parameters(argumentsText);
          if(!inStartup(index) || args.size!==1 || !args.has('S')) fail('unsupported H3C initial nozzle selection');
          const position=requirePosition(args.get('S')!);
          if(rackInitial!==undefined && rackInitial!==position) fail('contradictory H3C initial nozzle selection');
          rackInitial=position;
          continue;
        }
        if(code==='M650.11') {
          // Studio disables fin extrusion protection below 30 C. Otherwise
          // A is the initial/incoming filament's threshold and B is 5 C lower.
          if(/^E[01]$/.test(argumentsText)) continue;
          const position=inStartup(index)?rackInitial:pending;
          const args=parameters(argumentsText);
          const thresholds=headerMap('fins_extrude_safe_temp',materials.length,0,350);
          if(!thresholds || position===undefined || thresholds[position]<30 || args.size!==2 ||
             args.get('A')!==thresholds[position] || args.get('B')!==thresholds[position]-5)
            fail('unsupported H3C heatsink temperature thresholds');
          validateTemperature('nozzle',args.get('A')!,model,[materials[position!]]);
          continue;
        }
        if(code.startsWith('G37.')) {
          if(inStartup(index) && ((['G37.3','G37.5','G37.6'].includes(code) && !argumentsText) ||
             (code==='G37.2' && argumentsText==='R'))) continue;
          fail('unsupported H3C probing command');
        }
        if(code==='G37') {
          const args=parameters(argumentsText);
          if(!inStartup(index) || rackInitial===undefined ||
             [...args.keys()].some(k=>!'JOMTUHQ'.includes(k)) || (args.has('J') && args.get('J')!==1) ||
             args.get('O')!==2 || args.get('M')!==2 || args.get('Q')!==1 ||
             args.get('T')!==140 || args.get('U')!==140 || !args.has('H'))
            fail('unsupported H3C startup probing parameters');
          if(args.get('H')!==rackStartupTarget(rackInitial!,40)) fail('H3C probing heat contradicts first-layer temperature');
          heat('nozzle',140,undefined,true);
          heat('nozzle',args.get('H')!,rackInitial);
          continue;
        }
      }
      if(code==='M9711') {
        // Official X2D, H2D and H2C time-lapse capture (Bambu Studio and OrcaSlicer
        // templates), emitted on every layer: M is the time-lapse mode and E the
        // physical extruder, not a second command; T is a duration, not a heater.
        // It sets no temperature. Positions stay inside the machine volume.
        const invalid=()=>fail('unsupported M9711 time-lapse parameters');
        if(!['x2d','h2d','h2c'].includes(model)) invalid();
        let args:Map<string,number>;
        try {args=parameters(argumentsText);} catch {return invalid();}
        const [width,depth,height]=MACHINE_LIMITS[model].volume;
        const position=['X','Y','U','V'].filter(key=>args.has(key)).join('');
        const limit:Record<string,number>={X:width,U:width,Y:depth,V:depth};
        if([...args.keys()].some(key=>!'MEXYUVZSCOT'.includes(key)) ||
           // These models have two physical extruders, whatever the file declares.
           ![0,1].includes(args.get('M')!) || !Number.isInteger(args.get('E')) || !inRange(args,'E',0,Math.min(nozzleDiameters.length,2)-1) ||
           args.get('S')!==11 || args.get('C')!==10 || args.get('O')!==0 || !inRange(args,'T',0,600000) ||
           !inRange(args,'Z',0,height) ||
           !['','XY','UV'].includes(position) || [...position].some(key=>!inRange(args,key,0,limit[key]))) invalid();
        continue;
      }
      // Bambu Studio's skip-object start carries one base64 mask of the layer's objects (M624 /g8C/B8AAAA=), whose
      // letters and digits can read as a command; only that exact one-token form is exempt.
      const mask = argumentsText.trim();
      // A whole base64 value (length a multiple of 4) that doesn't itself start like a command (M104S300, G28, T1).
      const objectMask = code==='M624' && /^[A-Za-z0-9+/]+={0,2}$/.test(mask) && mask.length % 4 === 0 && !/^[GMT]\d/i.test(mask);
      if(!objectMask && !MULTI_CMD_EXEMPT.has(code) && /[GM]\s*\d/i.test(argumentsText)) fail('multiple commands on one line are unsupported');
      // Coordinated extrusion closes the startup-only allowance even when the
      // source omits layer comments. Retraction also closes it conservatively.
      if(MOVE_CODES.has(code) && /E/i.test(argumentsText) && /[XY]/i.test(argumentsText)) closeStartupWindow();
      if(/^M(?:3|4|452)(?:\.|$)/.test(code)) fail(`laser/cutter command ${code} is unsupported by the FFF print path`);
      if(/^T\d+$/.test(code)) {
        const position=Number(code.slice(1));
        if(rackChange) {
          if(position===rackChange.position && !argumentsText && !rackSelected.has(position)) rackChange.selected=true;
          else rackChange=undefined;
        }
        // An inlet must be ready on its first use. A later well-formed change
        // cannot establish that an earlier bare or interrupted T was fed.
        if(model==='h3c') rackSelected.add(position);
        if(NON_FILAMENT_TOOLS.has(position)) {active=undefined;}
        else {validateTemperature('nozzle',nozzleTarget,model,[materials[requirePosition(position)]]);selectsAms=true;active=position;}
        continue;
      }
      if(HEATER_CODES.has(code)) {
        const args=parameters(argumentsText,code==='M104'?(dualNozzle || model==='h3c'?'AMCW':'AMW'):'A');
        if(model==='h3c' && code==='M104' && (args.has('I') || args.has('L'))) {
          // Studio addresses the logical filament with I. The N0 W/C flags
          // mark preparation of that filament, not a change of active filament.
          const position=args.has('I')?requirePosition(args.get('I')!):rackInitial;
          const target=args.get('S');
          if(position===undefined || target===undefined) fail('missing H3C preheat filament or target');
          if(args.has('W') || args.has('C')) {
            if(args.size!==4 || !args.has('I') || args.get('N')!==0 || !/N0(?=$|\s|[A-Z])/i.test(argumentsText) || !Number.isNaN(args.get('W') ?? args.get('C')))
              fail('unsupported H3C hotend pre-heating or pre-cooling parameters');
          } else {
            const all=args.size===3 && Number.isNaN(args.get('A')) && args.get('L')===2;
            if(!inStartup(index) || position!==rackInitial || !(all || (args.size===2 && args.has('I'))))
              fail('unsupported H3C startup preheat parameters');
            if(target!==rackStartupTarget(position!,80)) fail('H3C preheat contradicts first-layer temperature');
          }
          heat('nozzle',target!,position,args.has('A'));
          continue;
        }
        if(model==='h3c' && code==='M109' && args.has('I')) {
          // Studio 2.9.2's WipeTower.cpp waits for the prime-tower interface
          // temperature with `M109 I<filament> S<target> N0` when neighbouring
          // layers differ in material. I is the filament already being printed,
          // never a heater, so it must be the selected one.
          const position=requirePosition(args.get('I')!);
          if(args.size!==3 || !args.has('S') || args.get('N')!==0 || !/N0(?=$|\s|[A-Z])/i.test(argumentsText) || position!==active)
            fail('unsupported H3C prime-tower wait parameters');
          heat('nozzle',args.get('S')!,position);
          continue;
        }
        // Studio 2.9's GCodeWriter marks layer-temperature changes with bare M.
        // Accept only its exact S-target / optional T form; targets and tool
        // selectors still pass through the independent thermal checks below.
        if(args.has('M')) {
          if(!Number.isNaN(args.get('M')!) || !args.has('S') || [...args.keys()].some(key=>!'MST'.includes(key))) fail('unsupported M104 layer-change temperature parameters');
          args.delete('M');
        }
        // Studio 2.9.1's GCodeProcessor ends each multi-extruder pre-heating and
        // pre-cooling line with a bare W (heating) or C (cooling) marker:
        // `M104 T<heater> S<target> N0 W|C`. Studio 2.9.2 also emits the exact W
        // form for single-nozzle prime-tower reheats ("Wipe tower reheat before
        // wipe"). The marker is never a heat target. Accept only that exact form;
        // T and the S target still pass through the independent thermal checks
        // below, single-nozzle models never accept the C form, and H3C keeps only
        // its `I<filament>` preparation syntax above.
        const markers=code==='M104' && model!=='h3c' ? (dualNozzle ? ['C','W'] : ['W']).filter(key=>args.has(key)) : [];
        if(markers.length) {
          if(markers.length!==1 || !Number.isNaN(args.get(markers[0])!) || args.size!==4 || args.get('N')!==0 || !/N0(?=$|\s|[A-Z])/i.test(argumentsText) || !args.has('T') || !args.has('S') || !args.has('N')) fail('unsupported M104 pre-heating or pre-cooling parameters');
          args.delete(markers[0]);
          args.delete('N');
        }
        // Official A1 and A1 mini start G-code waits with M109 S<target> H<limit>
        // (S25 H140, S100 H170, S220 H300). H is not a heater target: S stays the
        // checked target, so H is accepted only within those vendor bounds.
        if(args.has('O')) {
          // H2C's exact all-hotend preheat offset is relative to the declared
          // first-layer targets. Check every base and derived target, never use
          // editable maxima or an unchecked offset as thermal evidence.
          if(code!=='M104' || !h2cStartup(index) || args.size!==2 || args.get('O')!==-80 || !Number.isNaN(args.get('A')!)) fail('unsupported H2C startup offset parameters');
          const targets=firstLayerTemperatures(project,headers,materials.length,model,rackCorroborated);
          for(let position=0;position<targets.length;position++) {
            validateTemperature('nozzle',targets[position],model,[materials[position]]);
            const preheat=Math.max(0,targets[position]-80);
            validateTemperature('nozzle',preheat,model,[materials[position]]);
            nozzleTarget=Math.max(nozzleTarget,preheat);
            maxNozzleTemperature=Math.max(maxNozzleTemperature,preheat);
          }
          continue;
        }
        if(args.has('D')) {
          if(model==='h3c' && code==='M190' && inStartup(index) && args.size===1) {
            heat('bed',args.get('D')!,undefined,true);continue;
          }
          if(!['M140','M190'].includes(code) || !h2cStartup(index) || args.size!==1) fail('unsupported H2C startup bed parameters');
          heat('bed',args.get('D')!,undefined,true);continue;
        }
        const vendorWait=code==='M109' && ['a1','a1mini'].includes(model);
        // Bambu Studio addresses a physical nozzle on dual-nozzle machines with N<index>
        // (X2D `M104 T1 S25 N0` multi-extruder pre-cooling and wipe-tower reheats).
        // N selects a nozzle, never a target, so it is accepted only on those models,
        // only for nozzle heaters, and only within the declared nozzle count.
        const nozzleIndex=['M104','M109'].includes(code) && dualNozzle;
        for(const key of args.keys()) if(!'SRTA'.includes(key) && !(key==='H' && vendorWait) && !(key==='N' && nozzleIndex)) fail(`unsupported ${code} temperature parameter ${key}`);
        if(args.has('N') && (!Number.isInteger(args.get('N')) || args.get('N')!<0 || args.get('N')!>=Math.min(nozzleDiameters.length,2))) fail(`unsupported ${code} nozzle index N`);
        if(args.has('H') && (!Number.isFinite(args.get('H')) || args.get('H')!<0 || args.get('H')!>300)) fail(`unsupported ${code} wait parameter H`);
        if(!args.has('S')&&!args.has('R')) fail(`missing ${code} temperature target`);
        const component= ['M104','M109'].includes(code)?'nozzle': ['M140','M190'].includes(code)?'bed':'chamber';
        // Heater T is a physical nozzle, unlike standalone remapped T filament selection.
        // Without a verified per-filament nozzle map, apply all possible materials.
        if(args.has('T') && (!Number.isInteger(args.get('T')) || args.get('T')!<0 || args.get('T')!>=nozzleDiameters.length)) fail('physical heater target has no declared nozzle');
        const position= args.has('T') || args.has('N') ? undefined : active;
        const commonFlush=code==='M109' && args.size===1 && args.get('S')===290 && model==='x1e' && !depositionStarted && !commonFlushUsed && boundedX1ePurge(lines,index);
        if(commonFlush) commonFlushUsed=true;
        for(const key of ['S','R']) if(args.has(key)) heat(component,args.get(key)!,position,args.has('T') || args.has('N') || args.has('A'),commonFlush);
      } else if(code==='M620' || code==='M621') {
        const args=parameters(argumentsText,model==='x2d'?'MAB':model==='h2c'?'MAN':'MA');
        // A bare T command alone is not evidence that an empty inlet can be fed.
        // Studio brackets each Tn with M620 SnA / M621 SnA. The first selection
        // must agree with M650.1 inside the selected plate's executable startup.
        if(model==='h3c' && plateInternalPath) {
          const position=args.get('S');
          const mapped=position!==undefined && args.size===2 && Number.isNaN(args.get('A')) &&
            (rackAutoFeed.size>0 || (rackInitial===position && inStartup(index)));
          if(code==='M621' && mapped && rackChange?.selected && rackChange.position===position) {
            rackAutoFeed.add(position);
          }
          if(code==='M621' && position!==undefined) rackSelected.add(position);
          rackChange=code==='M620' && mapped ? {position,selected:false} : undefined;
        }
        if(args.has('N') && (code!=='M620' || !h2cStartup(index) || args.size!==1 || !Number.isNaN(args.get('N')!))) fail('unsupported H2C startup hotend-remap flag');
        // X2D templates use B as a bare material-switch flag, never a target.
        if(args.has('B') && (model!=='x2d' || !Number.isNaN(args.get('B')!))) fail('unsupported material-switch B flag');
        if(args.has('S')) {
          const position=args.get('S')!;
          if([254,255,65279,65535].includes(position)) {if(code==='M621') {active=undefined;}pending=undefined;}
          else {selectsAms=true;requirePosition(position);if(code==='M620') pending=position;else {validateTemperature('nozzle',nozzleTarget,model,[materials[position]]);active=position;pending=undefined;}}
        }
      } else if(code==='M620.22') {
        // Official X2D runout auto-purge enables the declared project filament.
        // It supplies no heater target; all explicit heat still uses the shared gate.
        const args=parameters(argumentsText);
        if(model!=='x2d' || args.size!==2 || !args.has('I') || args.get('P')!==1) fail('unsupported M620.22 runout purge parameters');
        requirePosition(args.get('I')!);
      } else if(code==='M620.1' || code==='M620.10') {
        const args=parameters(argumentsText,'E');
        // M620.10 A0 describes the outgoing filament and A1 the incoming one; T is that filament's flush_temperatures and P its print temperature.
        // Official X2D/H2D/H2D Pro/H2C/H2S/P2S start templates emit an identical A0/A1 startup pair for initial_no_support_filament_id
        // immediately before M620.11 setup and M620 S<id>A. Bind only that exact one-shot startup pair to that filament.
        const startup=code==='M620.10' && pending===undefined && active===undefined ? startupM62010Position(index,args) : undefined;
        const position=code==='M620.10' && args.get('A')===1 ? pending ?? active ?? startup : code==='M620.10' && args.get('A')===0 ? active ?? startup : undefined;
        if (filamentNozzles && code === 'M620.10' && args.has('A') && !args.has('H'))
          fail('missing H3C flush diameter');
        if(model==='h3c' && args.has('H')) {
          const selected = position ?? (inStartup(index) ? rackInitial : undefined);
          const diameter = filamentNozzles ? (selected === undefined ? undefined : filamentNozzles[selected]?.diameter) : nozzleDiameters[0];
          if (!diameter || args.get('H') !== diameter) fail('H3C flush diameter contradicts selected nozzle');
        }
        // Setup commands are thermal-affecting too. Startup placement or a P
        // target cannot establish a bounded purge, so no elevated PLA allowance.
        for(const key of code==='M620.10'?['T','P']:['T']) if(args.has(key)) heat('nozzle',args.get(key)!,position);
      } else if(code==='G150') {
        // Official H2D nozzle-wipe routine carries the temperature in T.
        const args=parameters(argumentsText);
        if(args.has('T')) heat('nozzle',args.get('T')!,active);
      } else if(/^G150\./.test(code) && /T/i.test(argumentsText)) {
        fail(`unsupported thermal-affecting wipe command ${code}`);
      } else if(code==='M620.14') {
        const args=parameters(argumentsText);
        // H2C uses these coordinates during startup and a selected filament change.
        // The rear wipe area extends outside object bounds (official fallback Y336).
        if(!(h2cStartup(index) || (model==='h2c' && pending!==undefined)) || args.size!==2 || !['X','Y'].every(key=>args.has(key) && Number.isFinite(args.get(key)) && args.get(key)!>=0 && args.get(key)!<=350)) fail('unsupported H2C tower parameters');
      } else if(model==='h2c' && ['G383','G383.3','G383.7'].includes(code) && /U/i.test(argumentsText)) {
        const args=parameters(argumentsText);
        const expected=code==='G383.7'?'UJ':code==='G383.3'?'UL':'OUL';
        if(!h2cStartup(index) || args.size!==expected.length || [...args.keys()].some(key=>!expected.includes(key)) || args.get('U')!==140 ||
           (code==='G383.7' && args.get('J')!==0) || (code==='G383' && args.get('O')!==2)) fail('unsupported H2C startup probing parameters');
        const position=args.has('L')?requirePosition(args.get('L')!):active;
        heat('nozzle',args.get('U')!,position);
      } else if(code==='G383' || code==='G383.3') {
        // Bambu probing routines carry nozzle temperature in T and optionally
        // the project filament position in L (including the H2D G383.3 form).
        const args=parameters(argumentsText);
        if(args.has('U')) fail('unsupported G383 temperature parameter U outside H2C startup');
        if(code==='G383.3' && (!args.has('T') || [...args.keys()].some(key=>!'TL'.includes(key)))) fail('unsupported G383.3 temperature parameters');
        const position=args.has('L')?requirePosition(args.get('L')!):active;
        if(args.has('T')) heat('nozzle',args.get('T')!,position);
      } else if(code==='G383.4' && !argumentsText) {
        // Official H2D startup: left-extruder load status detection, no target.
      } else if(/^G383\./.test(code)) {
        fail(`unsupported thermal-affecting probing command ${code}`);
      } else if(code==='M620.13') {
        // Verified H2D prime-tower interface form, after T[next_extruder]: L is
        // purge volume, T is the active filament's temperature, W/R are zero.
        const args=parameters(argumentsText);
        if(args.size!==4 || args.get('W')!==0 || args.get('R')!==0 || !args.has('T') ||
           !args.has('L') || !Number.isFinite(args.get('L')) || args.get('L')!<0) fail('unsupported M620.13 prime-tower temperature parameters');
        heat('nozzle',args.get('T')!,active);
      } else if(code==='M620.15') {
        // H2D change_filament_gcode supplies the incoming filament's cooling
        // temperature as C{new_filament_temp - filament_cooling_before_tower}.
        const args=parameters(argumentsText);
        // H2C also supplies P{filament_pre_cooling_temperature_nc[next_filament_id]}
        // before switching hotends. P and C both constrain the incoming material.
        const target=model==='h2c' && args.has('P')?'P':'C';
        if(args.size!==1 || !args.has(target)) fail('unsupported M620.15 cooling temperature parameters');
        heat('nozzle',args.get(target)!,pending ?? active);
      } else if(code==='M620.17') {
        const args=parameters(argumentsText);
        if(!args.has('S') || !args.has('L') || !args.has('T') || !Number.isInteger(args.get('T')) || args.get('T')!<0 || args.get('T')!>=nozzleDiameters.length) fail('unsupported M620.17 nozzle/material temperature mapping');
        for(const key of args.keys()) if(!'SLT'.includes(key)) fail(`unsupported M620.17 parameter ${key}`);
        const unassignedNozzleFallback = ['x2d','h2d','h2dpro'].includes(model) && (
          args.get('L')===-1 ||
          (args.get('L')===0 && !depositionStarted && Array.isArray(plate.filament_ids) && !plate.filament_ids.includes(0))
        );
        if(unassignedNozzleFallback) {
          // OrcaSlicer's X2D/H2D/H2D Pro start G-code preheats a nozzle with no assigned
          // filament (L-1) for toolhead-offset calibration; Bambu Studio falls back
          // to L0 there (first_filaments[n] != -1 ? ... : 0). No project filament is
          // selected (for L0, only during startup when plate_N.json filament_ids excludes
          // filament 0), so check the target against the hardware limit and every declared
          // material without adding filament 0 as a required spool. That is never looser
          // than an accepted L<position> form. Material left in the nozzle from an earlier
          // job is live state that no file can declare. T names one of the two physical
          // nozzles, whatever the file declares.
          if(args.get('T')!>1) fail('unsupported M620.17 nozzle/material temperature mapping');
          heat('nozzle',args.get('S')!,undefined,true);
        } else heat('nozzle',args.get('S')!,requirePosition(args.get('L')!));
      } else if((/^M620\./.test(code) && !M620_ALLOWED_SUBCODES.has(code)) || /^M621\./.test(code)) {
        fail(`unsupported thermal-affecting filament command ${code}`);
      } else if(code==='M145') {
        // Airduct mode switch (P0 cooling, P1 heating) in the official H2-series,
        // X2D and P2S start/end G-code; it sets no heater target. Other forms and
        // models without a switchable airduct stay rejected.
        const args=parameters(argumentsText);
        if(args.size!==1 || !args.has('P') || ![0,1].includes(args.get('P')!) || !['h2d','h2dpro','h2c','h3c','h2s','x2d','p2s'].includes(model)) fail('unsupported thermal-affecting M145 parameters');
      } else if(code==='M142') {
        // Bambu chamber fan regulation thresholds, not an active heater command.
        const args=parameters(argumentsText);for(const key of ['S','R']) if(args.has(key) && (!Number.isFinite(args.get(key)) || args.get(key)!<0 || args.get(key)!>65)) fail('unsupported chamber fan temperature threshold');
      } else if(/^(?:M(?:104|109|140|190|141|191)\.|M(?:143|144|145|149|301|302|303|304|306|307|568|570|950|98|32)$)/.test(code) || (code==='G10' && /[SR]/i.test(argumentsText))) {
        fail(`unsupported thermal-affecting or external program command ${code}; re-slice with standard Bambu heater commands`);
      }
    } catch(error) {throw new Error(`Print safety line ${index+1}: ${error instanceof Error?error.message:String(error)}`);}
  }
  if(!commandCount) return fail('selected G-code contains no printable commands');
  if(!used.size) materials.forEach((_,index)=>used.add(index));
  if(model==='h3c') {
    if(rackCorroborated && [...used].some(idx => !rackCorroborated!.has(idx)))
      fail('H3C slice_info.config missing corroborated hotend binding for a used filament');
    // Compare the selected rows with the actual nozzle flow even when the project
    // has no temperature table. Unused project variants may have other flows.
    const volumes=headerMap('filament_volume_map',materials.length,0,5);
    const variants=consistent(metadataValues(headers,['filament_extruder_variant']),value=>{
      const entries=list(value);return entries.length===materials.length?entries:undefined;
    },'H3C filament flow variants');
    // Old 1.75 mm files may omit strand diameter. A TPU285 group needs positive
    // evidence in the selected plate, and a project table can never contradict it.
    const diameterRows=metadataValues(metadata,['filament_diameter']);
    const strandSizes=diameterRows.length ? consistent(diameterRows,value=>{
      const sizes=list(value).map(filamentDiameter);
      return sizes.length===materials.length && sizes.every((d):d is number=>d!==undefined) ? sizes : undefined;
    },'H3C filament diameter') : undefined;
    const hasSelectedSizes=metadataValues(headers,['filament_diameter']).length>0;
    for(const index of rackCorroborated ? used : (filamentNozzles ? filamentNozzles.keys() : used)) {
      const flow=volumes && filamentFlows[volumes[index]];
      if(!flow || variants[index]!==`Direct Drive ${flow}` || flow.toLowerCase().replace(/ /g,'_')!==(filamentNozzles?.[index].flow ?? nozzleFlows![0]))
        fail('H3C selected filament flow contradicts the nozzle flow');
      if(flow==='TPU285' && (!hasSelectedSizes || materials[index]!=='TPU'))
        fail('H3C TPU285 hotend needs a declared 2.85 mm TPU filament');
      if(strandSizes && is285Filament(strandSizes[index])!==(flow==='TPU285'))
        fail('H3C filament diameter contradicts its hotend. Only the TPU285 hotend uses 2.85 mm filament');
    }
  }
  const insert_plan=await readAssembly(bytes,plateIndex+1,options.insertMaps);
  const manufacturing_report = report ? analyzeSlicedGcode(source, { regionalSectionSettings, plateIndex, artifactSha256: sha256, projectSettings: project, sliceInfoXml }) : undefined;
  return {model,nozzleDiameters,materials,usedFilamentPositions:[...used].sort((a,b)=>a-b),plateInternalPath,sha256,maxNozzleTemperature,maxBedTemperature,maxChamberTemperature,bedType,selectsAms,nozzleTypes,nozzleFlows,filamentNozzleIndices,
    ...(filamentTypes ? {filamentTypes} : {}),
    ...(filamentNozzleGroups?{filamentNozzleGroups}:{}),
    ...(filamentNozzles?{filamentNozzles}:{}),
    ...(rackAutoFeed.size?{rackAutoFeedPositions:[...rackAutoFeed]}:{}),
    ...(Array.isArray(project.filament_type)?{projectFilaments:projectFilaments(project)}:{}),
    ...(insert_plan?{insert_plan}:{}),manufacturing_report};
}
