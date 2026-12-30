import { createHash } from 'node:crypto';
import { readBoundedPrintFile, loadSafe3mfArchive } from './archive.js';
import { projectFilaments, type ProjectFilament } from "../ams-mapping.js";
import { MACHINE_LIMITS, isDualNozzleModel, normalizeMaterial, normalizeModel, validateStartupPurgeTemperature, validateTemperature } from './limits.js';
import { analyzeSlicedGcode, type ManufacturingReport } from '../slicer/manufacturing-check.js';

export interface PrintFileInspection {
  model: string;
  nozzleDiameters: number[];
  materials: string[];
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
/** Bambu Studio keeps filament options per variant in the project, but writes
 * one selected row per filament in the plate header (Print::full_print_config).
 * Match the declared 1-based self index and variant, never truncate the table
 * or borrow the slicer's row-zero fallback for a missing selection.
 */
function firstLayerTemperatures(project:Metadata, headers:Metadata[], count:number):number[] {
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
  const validVariant=(value:string)=>/^(Direct Drive|Bowden) (Standard|High Flow|Hybrid|TPU High Flow|E3D High Flow)$/.test(value);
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
    const flows:Record<string,string>={'0':'Standard','1':'High Flow','2':'Standard','3':'TPU High Flow','5':'E3D High Flow'};
    if(map.length!==count || volumes.length!==count || map.some(id=>!/^[1-9]\d*$/.test(id) || Number(id)>types.length) ||
       volumes.some(v=>!Object.prototype.hasOwnProperty.call(flows,v)) || types.some(v=>!['Direct Drive','Bowden'].includes(v)) ||
       selectedVariants.some((variant,i)=>variant!==`${types[Number(map[i])-1]} ${flows[volumes[i]]}`))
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
const STARTUP_M62010_MODELS = new Set(['x2d','h2d','h2dpro','h2c','h2s','p2s']);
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
export async function inspectPrintFile(filePath: string, options: {model:string; nozzleDiameters?:number[]; plateIndex?:number; bedType?:string; bedTypeSource?:string}): Promise<PrintFileInspection> {
  const model=normalizeModel(options.model);
  if(!model) return fail(`unknown or missing printer model '${options.model}'`);
  const dualNozzle=isDualNozzleModel(model);
  const plateIndex=options.plateIndex ?? 0;
  if(!Number.isInteger(plateIndex)||plateIndex<0) return fail('selected plate index must be a nonnegative integer');
  if(/\.md5$/i.test(filePath)) return fail('a checksum file is not a printable artifact');
  const bytes=await readBoundedPrintFile(filePath);const sha256=createHash('sha256').update(bytes).digest('hex');
  let source:string;let project:Metadata={};let plate:Metadata={};let sliceInfoXml:string|undefined;let plateInternalPath:string|undefined;
  if(/\.3mf$/i.test(filePath)) {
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
  if(declaredModel!==model) return fail(`file model ${declaredModel} contradicts requested model ${model}`);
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
      // Orca 2.5 repeats a singleton volume type for both physical nozzles.
      // Only the selected plate can corroborate this; project defaults and
      // the nozzle_flow alias must not supply missing physical selections.
      if(keys[0]==='nozzle_volume_type' && dualNozzle && nozzleDiameters.length===2 && entries.length===1) {
        const selected=(key:string)=>consistent(metadataValues(headers,[key]),value=>{
          const selection=normalizedEntries(value);
          return selection?.length===2?selection:undefined;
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
  const materials=consistent(metadataValues(metadata,['filament_type']),value=>{
    const values=list(value);return values.length && values.every(v=>!!normalizeMaterial(v))?values.map(v=>normalizeMaterial(v)!):undefined;
  },'filament material');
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
    if(args.size!==6 || [...args.keys()].some(key=>!'AFHTPS'.includes(key)) || args.get('S')!==1) return false;
    const feed=args.get('F')!,nozzle=args.get('H')!,flush=args.get('T')!,print=args.get('P')!;
    return Number.isFinite(feed) && feed>0 && Number.isFinite(nozzle) && nozzleDiameters.some(d=>Math.abs(d-nozzle)<=1e-6) &&
      Number.isFinite(flush) && flush>=0 && Number.isFinite(print) && print>=0;
  };
  // Bound the H2C vendor forms to its one explicit executable startup block.
  const h2cStartup=(index:number)=>model==='h2c' && !depositionStarted && startupStarts.length===1 && startupEnds.length===1 && index>startupStarts[0] && index<startupEnds[0];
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
       active!==undefined || pending!==undefined) return undefined;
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
        // Vendor SYNC T is a duration, not a heater target. X2D and P2S
        // startup templates additionally emit R0; no other R form is supported.
        const args=parameters(line.slice(4));
        if(args.has('R')) {
          if(!['x2d','p2s'].includes(model) || args.get('R')!==0) fail('unsupported SYNC reset parameters');
          args.delete('R');
        }
        if(args.size!==1 || !args.has('T') || !Number.isFinite(args.get('T')) || args.get('T')!<0) fail('unsupported SYNC duration parameters');
        commandCount++;continue;
      }
      const command=line.match(/^([GMT])(\d+(?:\.\d+)?)(?=$|\s|[A-Z+-])/i);
      if(!command) fail(`unsupported G-code command syntax '${line.slice(0,100)}'`);
      const [base,subcode]=command![2].split('.');
      const code=command![1].toUpperCase()+String(Number(base))+(subcode===undefined?'':'.'+subcode);const argumentsText=line.slice(command![0].length).trim();commandCount++;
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
      if(!objectMask && !['M117','M118','M1002','M1006','M900','M970','M983.1','G383'].includes(code) && /[GM]\s*\d/i.test(argumentsText)) fail('multiple commands on one line are unsupported');
      // Coordinated extrusion closes the startup-only allowance even when the
      // source omits layer comments. Retraction also closes it conservatively.
      if(['G0','G1','G2','G3'].includes(code) && /E/i.test(argumentsText) && /[XY]/i.test(argumentsText)) closeStartupWindow();
      if(/^M(?:3|4|452)(?:\.|$)/.test(code)) fail(`laser/cutter command ${code} is unsupported by the FFF print path`);
      if(/^T\d+$/.test(code)) {
        const position=Number(code.slice(1));
        if([254,255,1000,1001,1100,65279,65535].includes(position)) {active=undefined;}
        else {validateTemperature('nozzle',nozzleTarget,model,[materials[requirePosition(position)]]);selectsAms=true;active=position;}
        continue;
      }
      if(['M104','M109','M140','M190','M141','M191'].includes(code)) {
        const args=parameters(argumentsText,code==='M104'?(dualNozzle?'AMCW':'AMW'):'A');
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
        // wipe"). Accept only that exact form; T and the S target still pass
        // through the independent thermal checks below, and single-nozzle models
        // never accept C.
        const markers=code==='M104' ? (dualNozzle ? ['C','W'] : ['W']).filter(key=>args.has(key)) : [];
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
          const targets=firstLayerTemperatures(project,headers,materials.length);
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
      } else if((/^M620\./.test(code) && !['M620.3','M620.6','M620.11'].includes(code)) || /^M621\./.test(code)) {
        fail(`unsupported thermal-affecting filament command ${code}`);
      } else if(code==='M145') {
        // Airduct mode switch (P0 cooling, P1 heating) in the official H2-series,
        // X2D and P2S start/end G-code; it sets no heater target. Other forms and
        // models without a switchable airduct stay rejected.
        const args=parameters(argumentsText);
        if(args.size!==1 || !args.has('P') || ![0,1].includes(args.get('P')!) || !['h2d','h2dpro','h2c','h2s','x2d','p2s'].includes(model)) fail('unsupported thermal-affecting M145 parameters');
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
  const manufacturing_report = analyzeSlicedGcode(source, { plateIndex, artifactSha256: sha256, projectSettings: project, sliceInfoXml });
  return {model,nozzleDiameters,materials,usedFilamentPositions:[...used].sort((a,b)=>a-b),plateInternalPath,sha256,maxNozzleTemperature,maxBedTemperature,maxChamberTemperature,bedType,selectsAms,nozzleTypes,nozzleFlows,filamentNozzleIndices,...(Array.isArray(project.filament_type)?{projectFilaments:projectFilaments(project)}:{}),manufacturing_report};
}
