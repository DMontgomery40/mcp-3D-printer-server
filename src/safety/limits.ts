/** Independent hardware ceilings. Editable slicer profiles never raise these limits.
 * Manufacturer references (verified 2026-09-27):
 * P1P: https://public-cdn.bambulab.com/store/bambulab-P1P-tech-specs.pdf
 * P1S: https://cdn1.bambulab.com/documentation/quick-start-59b0cefdc0fc4/P1S/English%20version-Quick%20Start%20Guide%20for%20P1S.pdf
 * A1: https://bambulab.com/en/a1/tech-specs
 * A1 mini: https://us.store.bambulab.com/products/a1-mini
 * X1/X1C: https://cdn1.bambulab.com/documentation/Quick%20Start%20Guide%20for%20X1%20Combo%26X1-Carbon%20Combo-v1.pdf
 * X1E: https://cdn1.bambulab.com/x1e/spec/Bambu%20Lab%20X1E%20Technical%20Specification.pdf
 * H2D: https://cdn1.bambulab.com/documentation/h2d/en/H2D_Laser_Full_Combo_20250305.pdf
 * H2D Pro: https://bambulab.com/en/h2d-pro/tech-specs
 * H2C: https://csm.bblcdn.com/hub/eca403f48aee405393afc97adbbf6422.pdf
 * H3C: Bambu Studio 211e4497, resources/printers/N10.json and BBL/machine/Bambu Lab H3C 0.4 nozzle.json
 * H2S: https://bambulab.com/it/support/buying-guide
 * P2S: https://blog.bambulab.com/the-icon-redefined-meet-the-p2s-a-completely-reengineered-version-of-the-ultra-productive-p1-series/
 * X2D: https://csm.bblcdn.com/hub/7c58718aaa2e40edab56efb87419a96a.pdf
 * X1-family bed caps use 110 C: 120 C requires verified 110 V supply, unavailable here.
 * A zero chamber cap means no supported active chamber heater, not ambient temperature.
 */
export const MACHINE_LIMITS: Readonly<Record<string, {nozzle: number; bed: number; chamber: number; volume: readonly number[]}>> = {
  p1p: {nozzle:300,bed:100,chamber:0,volume:[256,256,256]},
  p1s: {nozzle:300,bed:100,chamber:0,volume:[256,256,256]},
  p2s: {nozzle:300,bed:110,chamber:0,volume:[256,256,256]},
  a1: {nozzle:300,bed:100,chamber:0,volume:[256,256,256]},
  a1mini: {nozzle:300,bed:80,chamber:0,volume:[180,180,180]},
  x1: {nozzle:300,bed:110,chamber:0,volume:[256,256,256]},
  x1c: {nozzle:300,bed:110,chamber:0,volume:[256,256,256]},
  x1e: {nozzle:320,bed:110,chamber:60,volume:[256,256,256]},
  h2d: {nozzle:350,bed:120,chamber:65,volume:[350,320,325]},
  h2dpro: {nozzle:350,bed:120,chamber:65,volume:[350,320,325]},
  h2c: {nozzle:350,bed:120,chamber:65,volume:[330,320,325]},
  h3c: {nozzle:350,bed:120,chamber:65,volume:[330,320,325]},
  h2s: {nozzle:350,bed:120,chamber:65,volume:[340,320,340]},
  x2d: {nozzle:300,bed:120,chamber:65,volume:[256,256,260]},
};

/** Printers with two physical nozzles. Bambu Studio numbers the right/main nozzle 0
 * (MAIN_EXTRUDER_ID) and the left/deputy nozzle 1 (DEPUTY_EXTRUDER_ID), and reports one
 * virtual external-spool slot per nozzle: 255 (VIRTUAL_TRAY_MAIN_ID) and 254
 * (VIRTUAL_TRAY_DEPUTY_ID). The single-nozzle H2S is deliberately absent. */
export const DUAL_NOZZLE_MODELS: ReadonlySet<string> = new Set(['h2d','h2dpro','h2c','x2d']);
export function isDualNozzleModel(model: unknown): boolean {
  const normalized = normalizeModel(model);
  return normalized !== undefined && DUAL_NOZZLE_MODELS.has(normalized);
}
/** File models a printer accepts besides its own, keyed by the printer's observed model.
 * A P1P with the enclosure upgrade kit still reports itself as a P1P, while its jobs are sliced with the P1S
 * preset. Bambu Studio sends those jobs: resources/printers/C11.json (P1P) lists C12 (P1S) in compatible_machine.
 * The two models have identical MACHINE_LIMITS, and the file is still checked against the printer's own limits. */
export const ACCEPTED_FILE_MODELS: Readonly<Record<string, ReadonlySet<string>>> = {p1p: new Set(['p1s'])};
export function fileModelFitsPrinter(fileModel: string, printerModel: string): boolean {
  return fileModel === printerModel || ACCEPTED_FILE_MODELS[printerModel]?.has(fileModel) === true;
}
/** A model name as this server spells model values: case, a "Bambu Lab" prefix, spaces, underscores and hyphens don't count. */
export function modelSpelling(value: string): string {
  return value.trim().toLowerCase().replace(/^bambu\s*(?:lab\s*)?/, '').replace(/[\s_-]/g, '');
}
export function normalizeModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let model = modelSpelling(value);
  if (model === 'x1carbon') model = 'x1c';
  return Object.prototype.hasOwnProperty.call(MACHINE_LIMITS, model) ? model : undefined;
}

/** Policy ceilings, NOT manufacturer-recommended print temperatures or decomposition
 * thresholds. The normal PLA ceiling of 260 C includes Bambu PLA Aero's bundled
 * range_high=260 (other bundled PLA ranges are lower). A separate 290 C startup
 * allowance is only used by the inspector for the exact one-shot X1E common flush;
 * it must never authorize manual heating or sustained deposition at that target.
 * File/profile nozzle_temperature_range_high and RFID limits cannot raise this policy.
 */
const MATERIAL_LIMITS: Readonly<Record<string, number>> = {
  PLA:260, PETG:300, ABS:300, ASA:300, TPU:290, PVA:290, BVOH:290,
  HIPS:300, PP:300, POM:250, PET:350, PA:350, PC:350, PPA:350, PPS:350,
  // Reviewed independently of editable profiles. Studio BBL 02.09.00.89 Generic H3C
  // GFR99, GFG97, GFP99, GFP98 and GFR98. FL300PE also specifies up to 230 C.
  // Include reviewed commercial grades beyond the Generic Studio window.
  // Braskem FL600EVA-BIO PDS 220–250 C and https://www.3dfuel.com/pages/pctg
  // Pro PCTG 250–280 C. These are ceilings only, never process defaults.
  EVA:250, PCTG:280, PE:230, 'PE-CF':220, PHA:240,
  // Distinct process families (see docs/CAD.md). Spectrum HDPE has a different
  // print range from Braskem FL300PE. Do not extend that range to PE in general.
  // HDPE-CF is a separate high-density formulation. Pandit et al. (2023)
  // Table 2, doi:10.3390/ma16010180. Generic PE-CF stays on its Studio range.
  // TPEE/TPC copolyester elastomers (DSM Arnitel ID / Fillamentum Flexfill TPE)
  // specify up to 260 C; Polymaker PC-PBT TDS specifies 260-280 C (stricter
  // than neat PC at 350 C).
  HDPE:290, 'HDPE-CF':260, PVB:225, TPE:260, TPEE:260, PEBA:245, 'PC-PBT':280,
  'SUPPORT-PLA':290, 'SUPPORT-PA':350,
};
import { compound, expandedResin, marketed, qualifiedFamily } from "../cad/grade-labels.js";
import { printedStudies } from "../cad/estimate.js";
import { stripGrade } from "../cad/strip-data.js";

function knownMaterialDirect(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const material = value.trim().toUpperCase().replace(/^BAMBU(?: LAB)?\s+/, '').replace(/^GENERIC\s+/, '');
  // Keep PE, PET, PETG, PCTG, PE-CF and PC-PBT distinct. Prefix matches would misclassify PEEK and blends.
  if (/^PC[ +_-]PBT(?=$|[\s+_/-])/.test(material)) return 'PC-PBT';
  if (/^(?:EVA|PCTG|PE|PE-CF|PHA|HDPE|PVB|TPE|TPEE|PEBA)$/.test(material)) return material;
  if (/^TPC(?:[ -]\d{2}[AD])?$/.test(material)) return 'TPEE';
  if (/^TPEE[ -]\d{2}[AD]$/.test(material)) return 'TPEE';
  if (/^PCTG[ +_-](?:CF|GF|ESD)(?:\d{1,2}%?)?$/.test(material)) return 'PCTG';
  if (/^(?:LDPE|PE[ +_-]GF(?:\d{1,2}%?)?)$/.test(material)) return 'PE';
  if (/^HDPE[ +_-]CF(?: ?\d{1,2}%?)?$/.test(material)) return 'HDPE-CF';
  if (/^PE[ +_-]CF(?:\d{1,2}%?)?$/.test(material)) return 'PE-CF';
  if (/^(?:NYLON|PA)(?:[ -]?(?:6|11|12|46|66|610|612|HT))?(?:[ +_-]?(?:CF|GF)(?:\d{1,2}%?)?)?$/.test(material)) return 'PA';
  if (/^PEBA[ -]\d{2}[AD]$/.test(material)) return 'PEBA';
  if (/^(?:SEBS|TPE)(?:[ -](?:SEBS|\d{2}[AD]))?$/.test(material)) return 'TPE';
  if (/^PLA\s*\/\s*PHA$/.test(material)) return 'PLA';
  if (material === 'SUPPORT FOR ABS') return 'ABS';
  if (material === 'TPU(2.85MM)' || material === 'TPU (2.85MM)') return 'TPU';
  if (material === 'SUPPORT-PLA' || material === 'SUPPORT-PA') return material;
  if (/^SUPPORT(?: FOR)? (?:PLA(?:\/PET[- ]?G)?|W)(?:\b|$)/.test(material)) return 'SUPPORT-PLA';
  if (/^SUPPORT(?: FOR)? (?:PA(?:\/PET)?|G)(?:\b|$)/.test(material)) return 'SUPPORT-PA';
  // Reject mixed/ambiguous multi-polymer strings (e.g. "PLA/ABS", "PETG+PC") before prefix matching.
  const polymers = distinctPolymerTokens(material);
  if (polymers.size > 1 && !(polymers.size === 2 && polymers.has('PC') && polymers.has('ABS'))) return undefined;
  const match = material.match(/^(PPA|PPS|PET[- ]?G|PLA|ABS|ASA|TPU|PVA|BVOH|HIPS|PP|POM|PET|PA(?:6|12|HT)?|PC)(?=$|[\s+_/-])/);
  return match ? match[1].replace(/^PET[- ]?G$/, 'PETG').replace(/^PA(?:6|12|HT)$/, 'PA') : undefined;
}
const MIXED_POLYMER_TOKEN = /\b(?:PEEK|PEKK|PEI|ULTEM|PPSU|PSU|PVDF|PPA|PPS|PETG|PCTG|EVA|PEBA|HDPE|LDPE|PHA|PLA|ABS|ASA|TPU|TPEE|TPC|TPE|PVB|PVA|BVOH|HIPS|PP|POM|PET|PBT|PE|PA(?:6|11|12|46|66|610|612|HT)?|PC|NYLON)\b/g;
function distinctPolymerTokens(raw: string): Set<string> {
  const tokens = raw.toUpperCase().replace(/\bPET[- ]G\b/g, 'PETG').replace(/[^A-Z0-9]+/g, ' ').match(MIXED_POLYMER_TOKEN) ?? [];
  return new Set(tokens.map(t => (t === 'NYLON' || /^PA(?:6|11|12|46|66|610|612|HT)$/.test(t)) ? 'PA' : t));
}
function knownMaterial(value: unknown): string | undefined {
  const direct = knownMaterialDirect(value);
  if (direct) return direct;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[?*]/.test(trimmed)) return undefined;
  // Exact verified third-party comparator / strip study recognition (no permissive substrings).
  const study = printedStudies(trimmed)[0];
  if (study) return knownMaterialDirect(study.polymer);
  if (stripGrade(trimmed)) return 'TPU';
  // Guard against mixed/ambiguous multi-polymer strings (e.g. "EVA+PE", "PLA/ABS") except explicit PC-PBT/PC-ABS.
  const polymers = distinctPolymerTokens(trimmed);
  if (polymers.size === 2 && polymers.has('PC') && polymers.has('PBT') && /(?:^|[\s_-])PC[ +_-]PBT(?=$|[\s+_/-])/i.test(trimmed)) {
    return 'PC-PBT';
  }
  if (polymers.size > 1 && !(polymers.size === 2 && polymers.has('PC') && polymers.has('ABS'))) {
    return undefined;
  }
  const derived = expandedResin(trimmed) ?? compound(trimmed) ?? marketed(trimmed) ?? qualifiedFamily(trimmed);
  return derived ? knownMaterialDirect(derived) : undefined;
}

const BUILTIN_OVERRIDE_GUARD = (name: string): string | undefined => {
  const direct = knownMaterial(name);
  if (direct) return direct;
  // Never let a host declaration bypass a built-in polymer ceiling via an arbitrary brand prefix (e.g. "Acme PLA").
  for (const token of distinctPolymerTokens(name)) {
    if (knownMaterialDirect(token)) return token;
  }
  return undefined;
};

import { isolatedDeclarations } from "./material-declarations.js";
function configuredLimits(){
  const {lookup, rejected} = isolatedDeclarations(process.env.COUNTERPART_MATERIAL_LIMITS, BUILTIN_OVERRIDE_GUARD);
  for (const msg of rejected) {
    // Invalid additions must not prevent cancellation or switching heaters off.
    console.error("COUNTERPART_MATERIAL_LIMITS: " + msg);
  }
  return lookup;
}
const declared=configuredLimits();
export function normalizeMaterial(value:unknown):string|undefined {
  return knownMaterial(value) ?? declared(value)?.material;
}
function maximumFor(material:string) {
  if(Object.prototype.hasOwnProperty.call(MATERIAL_LIMITS,material))return MATERIAL_LIMITS[material];
  const addition=declared(material);
  if(!addition)throw new Error("No independent nozzle limit for "+material);
  return addition.max_nozzle_c;
}

function validate(component: 'nozzle'|'bed'|'chamber', value: unknown, model: string, materials: string[]|undefined, startupPurge=false): number {
  if ((typeof value !== 'number' && (typeof value !== 'string' || !/^[+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()))) || !Number.isFinite(Number(value)) || Number(value) < 0)
    throw new Error(`${component} temperature must be a finite nonnegative number; received ${String(value)}`);
  const temperature = Number(value);
  // Switching a heater off needs no material or machine declaration.
  if (temperature === 0) return 0;
  const normalized = normalizeModel(model);
  if (!normalized) throw new Error(`Unknown printer model '${model}'; cannot establish temperature limits`);
  const maximum = MACHINE_LIMITS[normalized][component];
  if (maximum === undefined || temperature > maximum) throw new Error(`${normalized} ${component} temperature ${temperature} C exceeds the ${maximum ?? 0} C hardware limit`);
  if (component === 'nozzle') {
    if (!materials?.length) throw new Error('Nozzle heating requires a declared material for every affected filament');
    for (const declaration of materials) {
      const material = normalizeMaterial(declaration);
      if (!material) throw new Error(`Unknown material '${declaration}'; cannot authorize positive nozzle temperature. Configure the exact grade in COUNTERPART_MATERIAL_LIMITS on the MCP host`);
      const ceiling = startupPurge && material === 'PLA' ? 290 : maximumFor(material);
      if (temperature > ceiling) throw new Error(`${material} nozzle temperature ${temperature} C exceeds the independent ${ceiling} C material policy limit`);
    }
  }
  return temperature;
}

export function validateTemperature(component: 'nozzle'|'bed'|'chamber', value: unknown, model: string, materials?: string[]): number {
  return validate(component,value,model,materials);
}

/** Inspector-only exception: the caller must have verified the bounded startup
 * purge form and that no layer/deposition has begun. Never use for manual heat. */
export function validateStartupPurgeTemperature(value: unknown, model: string, materials: string[]): number {
  return validate('nozzle',value,model,materials,true);
}

/** Independent nozzle policy ceiling for a declared material, or undefined when unknown. */
export function materialNozzleCeiling(value: unknown): number | undefined {
  const material = normalizeMaterial(value);
  return material ? maximumFor(material) : undefined;
}
