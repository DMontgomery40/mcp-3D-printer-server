/** Reference data are pinned to a particular sheet. Studio IDs identify recipes, not proof of a loaded spool. */
import { coupling, couplingInput } from "./coupling.js";
import { architecture, architectureInput, type Problem } from "./architecture.js";
import { magnet, magnetInput } from "./magnets.js";
import { choosePalette, type PaletteRequest } from "./palette.js";
import {recordedBeam,sectionReading,type SectionSelection} from "./section-reading.js";
import {querySetup} from "./test-conditions.js";
import {screen,type Candidate,type ScreenRequest} from "./screen.js";
import {service,serviceInput,type ServiceRequest} from "./service.js";
import { expansion } from "./expansion.js";
import { tension } from "./tension.js";
import { sliding, contact } from "./contact.js";
import { processSchema, processAdvice, type Intent } from "../slicer/process-plan.js";
import { designDecision, type Decision } from "./decision.js";
import { stack, elastica, history, fractionAtTime } from "./response.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { stockFlexure, stockFlexureInput, type StockFlexureRequest } from "./flexure-stock.js";
import { jointEvidence, jointInput, type JointRequest } from "./interfaces.js";
import {gaugePrediction,type GaugeTarget} from "./fit-gauge.js";
import { materialLab, type LabRequest } from "./material-lab.js";
import { beam, coupon, curve, fit, friction, transfer } from "./mechanics.js";

type Estimate = { value: number; plus_minus?: number };
export type Axis = "xy" | "edge" | "z";
type Properties = { flexural_modulus_mpa?: Estimate; flexural_strength_mpa?: Estimate; tensile_modulus_mpa?: Estimate };
export type Sheet = Partial<Record<Axis, Properties>> & {
  url: string; sha256: string; version: string; conditioning: string;
  density_g_cm3?: number; caution?: string;
};
export type Grade = {
  grade: string; id: string; polymer: string; role: "standard" | "flexible" | "foam" | "filled" | "support";
  diameter_mm: number; nozzles_mm: number[]; profile_density_g_cm3: number;
  nominal_shore?: {scale:"A"|"D";value:number};
  reference?: Sheet; alternate_reference?: Sheet;
};
import { key, planning, exposureInput, methods as propertyMethods, product, printedStudies, type Treatment, type Property, type Exposure } from "./estimate.js";
import {stockIdentity,feedClasses,strandDiameter} from "./stock-identity.js";
import {study,stripGrade} from "./strip-data.js";
import {catalog} from "./grade-book.js";

export function resolveGrade(grade: string) {
  return product(grade,catalog());
}

type SavedResponse = {
  test:string;conditions:string;summary:string;partner?:string;position?:"A"|"B";source?:string;
  recordId?:string;setup?:Record<string,string>;geometry?:string;regime?:string;reusable?:boolean;
  trace?:number[][];referenceInput?:number;
  metrics?:import("./measurement-range.js").Metric[];errorSpec?:import("./measurement-range.js").ErrorSpec;
  otherRuns?:SavedResponse[];
};
type ToolEvidence={
  inventory?:string;model?:string;
  tools?:{diameterMm:number;slot?:number;flow?:string;dock?:number}[];configuredNozzleMm?:number;
  nozzleReport?:{diameterMm?:number;toolIndex?:number;mmu?:boolean};
  profileTools?:{nozzleDiametersMm?:number[];singleExtruderMultiMaterial?:boolean};
  slicing?:{mixedNozzleDiameters:boolean;sameFlowRequired?:boolean;mixedAmsAndExternal?:boolean};
};
type LibraryTool={diameterMm?:number;availability?:string;label?:string};
type Spool = {
  strandMm?:number; toolFlow?:string;
  material?: string; name?: string; vendor?: string; basePreset?: string; filamentId?: string; source?: string;
  nameSource?:"manual"|"rfid"; spoolTag?:string; colour?:string; colours?:string[]; slot?:number; opacity?:string; finish?:string;
  linked?:boolean; alsoLoaded?:number; reportedMaterial?:string; profileSource?:"rfid";
  observations?:SavedResponse[];
};
type Inventory = { loaded?: Spool[]; sparesOnHand?: Spool[] };

/** Return exactly the supplied spools. A compatible recipe is never a material identification. */
function inventory(input: Inventory) {
  const plans=new Map<string,ReturnType<typeof planning>>();
  function candidates(items: Spool[], location: "loaded" | "spare") {
    return items.map((item,index) => {
      const {grade:actual,role,family,inconsistent,independent,identified,r,recipe,tag,recipeDiffers,trayDiffers}=stockIdentity(item,location,catalog());
      const cacheKey=actual;
      const plan=plans.get(cacheKey)??planning(actual,"xy",catalog());
      plans.set(cacheKey,plan);
      const entry = { location, index, ...(family?{family}:{}),
        ...(item.alsoLoaded!==undefined?{alsoLoaded:item.alsoLoaded}:{}),
        ...(recipeDiffers?{recipe_differs:"The preset is a process starting point for a different material. Verify its settings."}:{}),
        ...(trayDiffers?{tray_differs:"Check the printer's reported class against the linked spool before printing."}:{}),
        ...(role?{role}:{}), ...(item.material ? {material: item.material} : {}),
        estimate: { basis:plan.basis, summary:plan.summary, flexural_mpa:plan.flexural_mpa } };
      if (inconsistent) return { ...entry, status: "conflict", next: "Confirm the spool identity. Keep the recipe separate." };
      if (independent) return {...entry,status:"reference",grade:independent,
        basis:printedStudies(independent).some(g=>g.undirected)?"Product identified, direction and specimen process unspecified":"Named independent printed specimen",...(recipe ? {recipe:recipe.id}:{})};
      if (!identified || !r) return { ...entry, status: "unverified", ...(r ? {recipe: r.id} : {}),
        next: "Use a labeled estimate. A recipe or loaded slot alone does not identify a spool." };
      return { ...entry, status: "reference", grade: r.grade, id: r.id, ...(recipe&&recipe.id!==r.id?{recipe:recipe.id}:{}), role: r.role, identity_source: tag?"rfid":"library",
        has_flexural_data: !!r.reference?.xy?.flexural_modulus_mpa, check_edition: !!r.alternate_reference };
    });
  }
  return { status: "inventory", loaded_reported: input.loaded !== undefined, spares_reported: input.sparesOnHand !== undefined,
    candidates: [...candidates(input.loaded ?? [],"loaded"), ...candidates(input.sparesOnHand ?? [],"spare")],
    limits: "Indices are zero-based within each list. A spare requires loading. An unknown grade remains a candidate. This does not verify feed or tool compatibility." };
}

const methods = {
  tensile: "ISO 527", flexural: "ISO 178", impact: "ISO 179, keep the separate notched row distinct",
  hdt: "ISO 75 at the stated stress. No continuous-use temperature follows from HDT.",
  density: "ISO 1183", plus_minus: "As published. Statistical coverage unspecified.",
  axes: "XY and Z as labeled in the source. Match the stressed direction to the build, not the direction of the applied force.",
};
const abrasive=(grade:string,polymer?:string,role?:string)=>role==="filled"||/-(?:CF|GF)$/.test(polymer??"")||
  /\b(?:cf|gf|carbon|glass|glow|galaxy|metal|wood|marble|sparkle|glitter|ceramic|stone)\d*\b/i.test(grade);
function lookup(grade: string, nozzle?: number) {
  const r = resolveGrade(grade);
  const strip=stripGrade(grade);
  if(!r && strip) {
    const {series:_,...metadata}=study();
    return {status:"independent",grade:strip.grade,studies:[{...metadata,...strip}],
      limits:"First loading curve of the printed strip under the stated conditions. Use tension within the reported strain range."};
  }
  const observations=printedStudies(grade);
  if (!r && observations.length) return {status:"independent",grade:observations[0].grade,studies:observations,
    ...(abrasive(observations[0].grade,observations[0].polymer,observations[0].role)?{warnings:["Abrasive or particle-filled. Use a hardened nozzle, 0.4 mm or larger unless the maker allows less."+
      (nozzle!==undefined&&nozzle<.4?" The "+nozzle+" mm nozzle asked about is likely to clog.":"")]}:{}),
    limits:"See specimen process and direction on each record. Check methods, print direction, moisture and post-processing before using their values."};
  if (!r) return { status: "unknown", grade, next: "Supply the exact brand and grade or use measurements for this spool. No family substitution." };
  const warnings: string[] = [];
  if (!r.reference) warnings.push("Generic recipe only. Identify the actual spool before assigning physical properties.");
  if (r.reference?.density_g_cm3 !== undefined && r.reference.density_g_cm3 !== r.profile_density_g_cm3)
    warnings.push("Studio and the sheet report different densities. Weigh a matched print when mass matters.");
  if (r.reference?.caution) warnings.push(r.reference.caution);
  if (r.alternate_reference?.caution) warnings.push(r.alternate_reference.caution);
  if (r.alternate_reference) warnings.push("Published records differ. Keep each source, condition and revision together.");
  if (r.role === "support") warnings.push("Support recipe. Check release, residue, removal access and dimensional damage with the actual substrate.");
  if (r.role === "filled") warnings.push("Check abrasion, nozzle, fiber alignment, layer separation and transverse response.");
  if (r.role !== "filled" && /\b(?:glow|galaxy|metal|wood|marble|sparkle|glitter|ceramic|stone)\b/i.test(r.grade))
    warnings.push("Particulate or abrasive additive. Use a hardened 0.4 mm or larger nozzle and check clog risk and wear.");
  if (r.role === "flexible") warnings.push("Shore hardness and elongation at break do not establish spring force, friction or recovery.");
  if (/^P(?:A|PA)/.test(r.polymer)) warnings.push("Check moisture conditioning. Dry values cannot be assumed after equilibration.");
  if (/^(ABS|ASA|PC|PP|PE$|PE-)/.test(r.polymer)) warnings.push("Check warp and shrinkage on representative spans after cooling.");
  if (r.diameter_mm === 2.85) warnings.push("Requires the dedicated 2.85 mm feed and nozzle variant.");
  return {
    status: r.reference ? "reference" : "profile_only", ...r, warnings, methods,
    ...(nozzle === undefined ? {} : { nozzle_in_profile: r.nozzles_mm.includes(nozzle) }),
    limits: "Profile availability is separate from current hardware, print permission, flow, adhesion and structural capacity.",
  };
}

// One operation per call. The same closed schemas validate direct calls and describe the MCP surface.
const text = { type: "string", minLength: 1, maxLength: 256, pattern: "\\S" };
const grade = { ...text, description: "Full catalog name or profile ID. For bench data use the actual grade and lot." };
const positive = { type: "number", minimum: 1e-9, maximum: 1e9 };
const signed = { type: "number", minimum: -1e9, maximum: 1e9 };
const zeroOrMore = { ...positive, minimum: 0 };
const axis = { type: "string", enum: ["xy", "edge", "z"],
  description: "Flat XY, on edge (XZ or YZ as labeled by the supplier), or upright Z. Keep the long load direction distinct from raster angle." };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object" as const, properties, required, additionalProperties: false });
const interval = (items: object) => ({ type: "array", items, minItems: 2, maxItems: 2, description: "Ordered [low, high], including uncertainty." });
const readings = (items: object) => ({ type: "array", items, minItems: 2, maxItems: 128 });
const section = { span_mm: positive, width_mm: positive, thickness_mm: positive };
const stock = { grade, axis, exposure:exposureInput,
  treatment:{type:"string",enum:["as_printed","annealed"]}, sheet_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" } };
const measured = { source: text, conditions: { ...text, description: "Record the section, toolpath, axis, conditioning, temperature, rate, preload and dwell as applicable." } };
const thermal = object({delta_c:signed,opening_ppm_per_c:interval(signed),insert_ppm_per_c:interval(signed),source:text,shared_coefficient:{type:"boolean"}},
  ["delta_c","opening_ppm_per_c","insert_ppm_per_c","source"]);
const deflection = interval(positive);
const recordedState={...measured,exposure:stock.exposure,treatment:stock.treatment};
const completeSection={...object({...recordedState,axis,width_mm:positive,thickness_mm:positive,
  ei_n_mm2:interval(positive),kga_n:interval(positive),
  test:object({fixture:{type:"string",enum:["three_point"]},spans_mm:{type:"array",items:positive,minItems:1,maxItems:6},
    force_n:positive,dwell_s:zeroOrMore,record_id:text})},
  ["source","conditions","axis","width_mm","thickness_mm","ei_n_mm2"]),
  description:"Measured EI with optional kGA for this matching symmetric section, orientation and process. Preserve the tested load, span, rate and dwell range. Replaces printed, sheet and core."};
const setup = {type:"object",maxProperties:24,propertyNames:{pattern:"^[a-z][a-zA-Z0-9]{0,39}$"},
  additionalProperties:{type:"string",minLength:1,maxLength:128}};
const savedMetric=object({quantity:text,unit:{type:"string",maxLength:32},min:signed,max:signed,mean:signed,
  boundedMin:signed,boundedMax:signed,sampleSd:zeroOrMore},["quantity","unit","min","max","mean"]);
const selected={location:{type:"string",enum:["loaded","spare"]},index:{type:"integer",minimum:0,maximum:255},
  conditions:text,setup,regime:text,record_id:text};
const match={...object({...selected,test:text,hold_s:zeroOrMore},["test","conditions","setup"]),
  description:"Outside an app pass, select a test and setup from observations on the supplied spools. Use the exact regime for a section."};
const spool = object({ strandMm:{type:"number",minimum:1.5,maximum:3}, toolFlow:text, material: text, name: text, vendor: text, basePreset: text, filamentId: text, source: text,
  reportedMaterial:text,profileSource:{type:"string",enum:["rfid"]},linked:{type:"boolean"},alsoLoaded:{type:"integer",minimum:0},
  slot: zeroOrMore, label: text, feed: text, spoolTag:text, nameSource:{type:"string", enum:["rfid","manual"]}, colour: text, colours: {type:"array",items:text,maxItems:256},
  nozzleTemp: signed, softeningTemp: signed, finish: text, opacity: text,
  observations: {type:"array",maxItems:128,items:object({
    test:text, source:text, conditions:text, recordedAt:text, regime:text, limits:text, count:{type:"integer", minimum:1, maximum:128},
    summary:{...text,maxLength:1000}, partner:text,setup,reusable:{type:"boolean"},recordId:text,
    geometry:{...text,maxLength:512},scopeNote:text,columns:{type:"array",items:text,maxItems:16},referenceInput:positive,
    trace:readings({type:"array",minItems:2,maxItems:2,items:zeroOrMore}),
    metrics:{type:"array",items:savedMetric,maxItems:16},errorSpec:object({inputs:text,absolute:{type:"array",items:zeroOrMore,maxItems:10}}),
  }, ["test","source","conditions","recordedAt","count","summary"])},
}, []);
const axes = object({ along_mpa: positive, across_mpa: positive, shear_in_plane_mpa: positive,
  nu12: {type:"number", minimum:-5,maximum:5}, angle_deg:{type:"number",minimum:-360,maximum:360} });
const layer = object({grade, thickness_mm:positive, width_mm:positive, e_mpa:positive, axes, shear_mpa:positive,
  expansion_ppm_k:{type:"number",minimum:-5000,maximum:5000}, working_strain:positive},["grade","thickness_mm"]);
const fitInput=object({ opening_mm: positive, insert_mm: positive, opening_error_mm: interval(signed), insert_error_mm: interval(signed), source: text, thermal },
      ["opening_mm","insert_mm","opening_error_mm","insert_error_mm","source"]);
const expandingMember=object({grade,family:grade,length_mm:positive,
  direction:{type:"string",enum:["along","across","xy","z","unspecified"]},error_mm:interval(signed)},["grade","length_mm"]);
const gaugeTarget={...object({feature:{type:"string",enum:["outside","opening"]},drawing_mm:positive,target_mm:positive,allowed_error_mm:zeroOrMore},["feature"]),
  description:"Test gauge. Give drawing_mm for a finished estimate or target_mm plus optional allowed_error_mm for a drawing dimension. Use the recorded width axis. No diameter or Z compensation."};
const inventoryFields={loaded:{type:"array",items:spool,maxItems:64},sparesOnHand:{type:"array",items:spool,maxItems:256}};
const layerCount={type:"integer",minimum:0,maximum:100000};
const construction={...object({
  infill_percent:{type:"number",minimum:0,maximum:100},pattern:text,nozzle_mm:positive,
  wall_mm:zeroOrMore,top_mm:zeroOrMore,bottom_mm:zeroOrMore,
  wall_loops:layerCount,outer_line_width_mm:positive,inner_line_width_mm:positive,
  top_layers:layerCount,bottom_layers:layerCount,layer_height_mm:positive,first_layer_height_mm:positive,
  measured_core:{...object({...recordedState,fraction:{type:"number",exclusiveMinimum:0,exclusiveMaximum:1}},["source","conditions","fraction"]),
    description:"Optional sparse interior volume fraction (filled g − matched empty shell g) / (resin g/cm³ × available core cm³). Exclude walls, skins and ends. Keep infill_percent as sliced."},
  dense_control:{...object({...recordedState,modulus_mpa:interval(positive)},["source","conditions","modulus_mpa"]),
    description:"Directional flexural modulus of a matching dense build. Never enter the apparent modulus of the already infilled beam."},
  shear:{...object({...recordedState,rigidity_n:interval(positive)},["source","conditions","rigidity_n"]),
    description:"Optional measured effective kGA in N of this exact section, including webs and core."},
},["infill_percent"]),
  description:"Uniform single-material build. Plate defaults from manufacturing_report.resolved_process.construction.printed apply only to matching regions. Enter actual wall_mm per side, top_mm and bottom_mm, or wall_loops with outer/inner line widths and top/bottom layer counts and height. Use zero for absent surfaces. Missing paths use labelled starting assumptions scaled to nozzle_mm. Thickness is the dimension parallel to applied force. Axis defines build orientation. Pattern is recorded, not fitted."};
const operations = {
  compatibility:{...object({...inventoryFields,link:{type:"boolean"}},["loaded","sparesOnHand"]),
    description:"Each loaded feed maps to indices in sparesOnHand for compatible profile selection. Uses reported material classes. Set link to also check named products against RFID before transferring measurements."},
  screen:{...object({
    criteria:{type:"array",minItems:1,maxItems:4,items:object({
      property:{type:"string",enum:Object.keys(propertyMethods)},axis,prefer:{type:"string",enum:["higher","lower"]},
      minimum:signed,maximum:signed},["property"])},
    exposure:exposureInput,treatment:{type:"string",enum:["annealed","as_printed"]},
    location:{type:"string",enum:["loaded","spare"]},view:{type:"string",enum:["frontier","overlap","incomplete","outside","all"]},
    start:{type:"integer",minimum:0,maximum:320},...inventoryFields,
  },["criteria"]),
  description:"Compare all available spools at once across 1–4 criteria. Each needs axis (omit for HDT) and prefer or a bound. Prefer higher or lower only for a genuine design objective. Partial ordering of observed intervals, no weighted score. Uses current stock automatically in a design pass. Outside the app supply loaded and/or sparesOnHand."},
  architecture:{...architectureInput,properties:{...architectureInput.properties,...inventoryFields}},
  coupling:couplingInput,
  magnet:magnetInput,
  interface:jointInput,
  flexure:stockFlexureInput,
  service:serviceInput,
  expansion:{...object({part:expandingMember,insert:expandingMember,
    from_c:{type:"number",minimum:-273.15,maximum:2000},to_c:{type:"number",minimum:-273.15,maximum:2000},
    shared_coefficient:{type:"boolean"},source:text},["part","from_c","to_c"]),
    description:"Free thermal movement from measured printed data. Optional insert makes part the opening. Signed full dimension errors at from_c need a source. Share only for the same response. Along and across are in-plane raster directions."},
  stock:{...object({query:text,location:{type:"string",enum:["loaded","spare"]},
    index:{type:"integer",minimum:0,maximum:255},start:{type:"integer",minimum:0,maximum:320},
    test:text,conditions:text,setup,regime:text,record_id:text,hold_s:zeroOrMore,gauge:gaugeTarget,observations_start:{type:"integer",minimum:0,maximum:127},detail:{type:"boolean"}},[]),
    description:"Read selected printer and saved spools for this pass. Optional query or location/index. Detail lists available setups. For automatic reuse supply the actual conditions and setup, with string values for the exact recorded process and service variables. Use regime or record_id to select the load. hold_s evaluates the measured step at this load only. Never assume an unknown condition matches."},
  tension:{...object({grade,family:grade,axis,exposure:exposureInput,area_mm2:positive,strain_pct:positive,
    branch:object({...measured,points:readings(object({strain_pct:zeroOrMore,stress_mpa:zeroOrMore}))})},
    ["grade","axis","area_mm2","strain_pct"]),
    description:"Uniaxial tension. Input 10 for 10% engineering strain and the initial net area. Prefer a matching measured branch. Within 0.25% use the tensile slope if available. Named elastomer tests or explicit soft TPU scenarios beyond."},
  sliding:{...object({pin:grade,disc:grade,speed_mm_s:{type:"number",enum:[20,30,60,90]},
    fixture:{type:"string",enum:["original","revised"]}},[]),
    description:"Henrik Buse W1 pin-on-disc tests. Empty {} lists names. An ordered exact pair and speed returns measured kinetic coefficients for the experiment, never a holding coefficient."},
  contact:{...object({...measured, grade,counterface:text,fit:fitInput,left_n_per_mm:interval(positive),right_n_per_mm:interval(positive),
    demand_n:interval(zeroOrMore),static_mu:interval(zeroOrMore),residual_force_fraction:interval({type:"number",minimum:0,maximum:1}),travel_limit_mm:positive},
    [...Object.keys(measured),"grade","counterface","fit","left_n_per_mm","right_n_per_mm","demand_n"]),
    description:"Two opposed flexible faces gripping a centered body. Full signed dimensions via fit, jaw secant stiffness, optional measured first-slip bounds, remaining normal-force fraction at dwell and travel limit. Compares only axial friction with stated demand."},
  process: processSchema,
  palette: {...object({target:{type:"string",pattern:"^#[0-9a-fA-F]{6}$"}, top:{type:"string",pattern:"^#[0-9a-fA-F]{6}$"},
    mode:{type:"string",enum:["CMYKW","CMYW","RYBW"]}, spools:{type:"array",items:spool,maxItems:320}},["target"]),
    description:"Find stocked optical mixtures using Studio's color observations. For a two-color vertical gradient set target at the bottom and top at the upper end. Uses actual pass stock, or explicit spools outside a pass."},
  decision: { ...object({ question: { ...text, maxLength: 200 }, consequence: text,
    options: { type:"array", minItems:2, maxItems:5, uniqueItems:true, items:{...text,maxLength:120} },
    delivery: { type:"string",enum:["interactive","project"] } }, ["question","consequence","options"]),
    description:"Only for an unanswered preference that materially changes geometry, function, finish or cost. Name the consequence and give 2–5 concrete outcomes. Interactive clients use an MCP form. A headless Counterpart pass uses delivery project and returns the ask with needs_closeup." },
  section: { ...object({...measured, span_mm:positive, width_mm:positive, force_n:zeroOrMore,
    load:{type:"string",enum:["cantilever","three_point","tension"]},
    force_direction:{type:"string",enum:["toward_first_face","toward_last_face"],
      description:"Transverse loads only. Default toward the first layer. A downward tip force stretches the top of a cantilever. A downward centre force stretches the bottom on two supports."},
    load_line_mm:{...zeroOrMore,description:"Tension only. Distance of the pin load from the first face. Omit for the stiffness centroid."},
    layers:{type:"array",items:layer,minItems:1,maxItems:128}, delta_c:{type:"number",minimum:-400,maximum:400}},
    [...Object.keys(measured),"span_mm","width_mm","force_n","load","layers"]),
    description:"Bonded layers in order from first face. Each needs measured/estimated directional e_mpa or full plane-stress axes. Through-height shear_mpa on every layer enables the shear term. Include thermal expansion on each for free thermal curvature. Strains are fractions." },
  elastica: { ...object({grade,...measured,...section, modulus_mpa:interval(positive), force_n:positive,
    travel_mm:positive,working_strain:positive}, ["grade",...Object.keys(measured),...Object.keys(section),"modulus_mpa"]),
    description:"Large rotation, linear constitutive behavior. A free-ended strip, no tip couple. Supply force_n or travel_mm. Compare root strain with measured working strain, not elongation at break." },
  history: {...object({grade,...measured,kind:{type:"string",enum:["creep","relaxation"]},reference_input:positive,
    linear_superposition:{type:"boolean"},times_s:readings(zeroOrMore),response:readings(zeroOrMore),
    changes:{type:"array",minItems:1,maxItems:64,items:object({at_s:zeroOrMore,input:zeroOrMore})},
    evaluate_s:{type:"array",minItems:1,maxItems:128,items:zeroOrMore}},
    ["grade",...Object.keys(measured),"kind","reference_input","times_s","response","changes","evaluate_s"]),
    description:"From a timed step test. Creep is mm under N, relaxation is N under mm. Changes give absolute input levels at each step. Check first_tensile_check_s and unresolved_contact_from_s before using a reload for one-sided contact. No extrapolation. Only set linear_superposition with evidence across amplitudes." },
  lab: { ...object({
    action: { type: "string", enum: ["catalog","model","observe"] }, test: text,
    spools: {type:"array",items:spool,maxItems:256}, report_input_errors:{type:"boolean"},
    setup, gauge:gaugeTarget, readings: { type: "string", minLength: 1, maxLength: 8192 },
    materials: { type: "array", items: { ...text, maxLength: 48 }, minItems: 2, maxItems: 2 },
  }, ["action"]), description: "Optional laboratory. List tests, retrieve a fixed unsliced model, or summarize manual data in catalog column order." },
  inventory: { ...object({...inventoryFields,match}, []),
    description: "Use printer.loaded and sparesOnHand. Retain all entries, including engineering and custom spools. For standalone saved tests include observations and match." },
  catalog: { type: "boolean", const: true, description: "Explicit reference research only. Never an inventory." },
  lookup: { ...object({ grade, nozzle_mm: positive }, ["grade"]), description:"Exact catalog name or ID with optional nozzle diameter. Returns the source and raw directional data." },
  estimate: { ...object({grade, family:text, axis,exposure:exposureInput,treatment:{type:"string",enum:["as_printed","annealed"]},property:{type:"string",enum:Object.keys(propertyMethods)}}, ["grade"]), description: "Best available grade or polymer family estimate. Supply family for a custom spool. Use only spools in the current inventory." },
  beam: {
    ...object({ ...stock, ...section, force_n: positive, family:text, travel_limit_mm:positive,
      printed:construction,measured_section:completeSection,
      calibration:{...object(selected,["location","index","conditions","setup","regime"]),
        description:"Use the current printer's section record on this spool, with matching conditions, setup and regime. Uses all matching runs. Direct travel at the tested span and load, otherwise in-range EI and kGA interpolation."},
      fixture:{type:"string",enum:["cantilever","three_point"]},
      sustained_days:{type:'number',exclusiveMinimum:0,maximum:365000},
      core: object({ ...stock, family:text, thickness_mm: positive }, ["grade","axis","thickness_mm"]),
    }, ["grade","axis",...Object.keys(section)]),
    description: "Cantilever tip or simply supported centre load. Supply force_n and/or travel_limit_mm. Give both to size the section even without bending data. Use printed for hollow or sparse fill, core for dense sandwich, measured_section for same-build EI. Add sustained_days for separate creep scenarios.",
  },
  coupon: {
    ...object({ grade, ...measured, ...section, mass_g: positive, deflection_mm: deflection }),
    description: "One constant tip load, measured total suspended grams, displacement interval from the unloaded position. Gives apparent bending rigidity.",
  },
  transfer: {
    ...object({ ...measured, ...section, mass_g: positive, grade_a: grade, grade_b: grade,
      a_mm: deflection, b_mm: deflection, c_mm: deflection, d_mm: deflection },
      [...Object.keys(measured), ...Object.keys(section), "mass_g", "grade_a", "grade_b", "a_mm", "b_mm"]),
    description: "Matched section, layup process, span, load and dwell. A/B controls predict ideal half-thickness core C (B skins) and D (A skins). Optional blind observations.",
  },
  fit: {
    ...fitInput,
    description: "Total linear clearance. Errors are signed measured-minus-nominal ranges for the full dimensions, including common bias. Optional free thermal expansion.",
  },
  friction: {
    ...object({ grade, counterface: text, ...measured, normal_n: interval(zeroOrMore),
      static_tilt_deg: readings({ type: "number", minimum: 0, maximum: 89 }),
      kinetic_pull_n: readings(zeroOrMore), test_normal_n: positive, demand_n: zeroOrMore },
      ["grade","counterface","source","conditions","normal_n"]),
    description: "One surface pair at matched contact conditions. Supply either first-slip angles or steady horizontal pulls with the test normal load. A gap provides no preload.",
  },
  curve: {
    ...object({ grade, ...measured, kind: { type: "string", enum: ["creep","relaxation","loading","unloading"] },
      points: readings(object({ x: zeroOrMore, y: zeroOrMore })), at: zeroOrMore }),
    description: "Time interpolation is linear from zero, logarithmic between positive times. Linear in displacement on a single branch. Ascending x. Creep s→mm at fixed load, relaxation s→N at fixed opening, separate load and unload branches mm→N.",
  },
};
export const materialsInput = {
  type: "object" as const, properties: {...operations,
    help:{type:"string", enum:Object.keys(operations), description:"Read one operation's arguments."}},
  additionalProperties: false, maxProperties: 1,
  description: "Use inventory for design choices. Request one operation per call.",
};
type StockRequest = {query?:string;location?:"loaded"|"spare";index?:number;start?:number;test?:string;conditions?:string;setup?:Record<string,string>;regime?:string;record_id?:string;hold_s?:number;gauge?:GaugeTarget;observations_start?:number;detail?:boolean};
type Request = {
  architecture?: Problem & Inventory;
  coupling?:Parameters<typeof coupling>[0];
  magnet?:Parameters<typeof magnet>[0];
  interface?:JointRequest;
  flexure?:StockFlexureRequest;
  service?:ServiceRequest;
  screen?:ScreenRequest & Inventory;
  stock?:StockRequest; help?:keyof typeof operations;
  tension?:Parameters<typeof tension>[0];
  expansion?:Parameters<typeof expansion>[0];
  sliding?:Parameters<typeof sliding>[0]; contact?:Parameters<typeof contact>[0];
  decision?: Decision; process?: Intent; palette?:PaletteRequest;
  compatibility?: Required<Inventory> & {link?:boolean};
  lab?: LabRequest & { spools?: Spool[] };
  inventory?: Inventory & {match?:StockRequest}; catalog?: true;
  lookup?: {grade: string; nozzle_mm?: number};
  estimate?: { grade: string; family?: string; axis?: Axis; exposure?:Exposure; treatment?:Treatment; property?:Property };
  beam?: Parameters<typeof beam>[0] & {sustained_days?:number;calibration?:SectionSelection}; coupon?: Parameters<typeof coupon>[0];
  section?: Parameters<typeof stack>[0]; elastica?: Parameters<typeof elastica>[0]; history?: Parameters<typeof history>[0];
  transfer?: Parameters<typeof transfer>[0]; fit?: Parameters<typeof fit>[0];
  friction?: Parameters<typeof friction>[0]; curve?: Parameters<typeof curve>[0];
};
async function validator() {
  const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
  return new AjvJsonSchemaValidator().getValidator<Request>(materialsInput as JsonSchemaType);
}
function unknownInventory() {
  return { status: "unknown", next: "Provide inventory with loaded and sparesOnHand, or look up an explicit material." };
}
// This immutable launch snapshot is never populated from earlier projects or a model-supplied path.
function stockSnapshot() {
  const path=process.env.COUNTERPART_PASS_STOCK;
  if (!path || !process.env.COUNTERPART_DESIGN_PASS) return;
  const snapshot=JSON.parse(readFileSync(path,"utf8")) as {
    printer?:ToolEvidence & {loaded?:Spool[]}; sparesOnHand?:Spool[]; availableTools?:LibraryTool[]; version?:number;
  };
  return snapshot.version===1?snapshot:undefined;
}
function stockSnapshotTools(printer?:ToolEvidence) {
  if(!printer)return;
  const tools=printer.inventory==="unknown"?undefined:printer.tools?.map(t=>{
    // Dock reports identify the installed PrintTool's feed class. The
    // nozzle orifice, a spare nozzle or an AMS slot cannot establish this.
    const strandMm=t.flow==="tpu285"?2.85:
      t.dock!==undefined && (t.flow==="standard"||t.flow==="high_flow"||t.flow==="highflow")?1.75:undefined;
    return {...t,...(strandMm?{strandMm}:{})};
  });
  return {...printer,tools};
}
function planArchitecture(q:Problem & Inventory){
  const snapshot=stockSnapshot();
  const scoped=!!process.env.COUNTERPART_DESIGN_PASS;
  const loaded=scoped?snapshot?.printer?.loaded:q.loaded;
  const spares=scoped?snapshot?.sparesOnHand:q.sparesOnHand;
  if(!scoped&&!loaded&&!spares)return architecture(q);
  const available=stockSnapshotTools(snapshot?.printer);
  const items=(list:Spool[]|undefined,location:"loaded"|"spare")=>(list??[]).flatMap((s,index)=>{
    // Retain the original stock indices across filtering. A returned choice
    // must point to the very same spool in stock.detail and any observation.
    if(location==="spare" && s.alsoLoaded!==undefined &&
       loaded?.filter(l=>l.linked&&l.slot===s.alsoLoaded).length===1)return [];
    const {grade,family}=stockIdentity(s,location,catalog());
    const path=location==="loaded"&&s.slot!==undefined?available?.tools?.find(t=>t.slot===s.slot):undefined;
    const strandMm=strandDiameter(s,catalog())??path?.strandMm;
    return [{grade,location,index,slot:s.slot,family,strandMm}];
  });
  return architecture(q,{printer:scoped?available:undefined,stock:[...items(loaded,"loaded"),...items(spares,"spare")]},scoped);
}

function compareStock(request:ScreenRequest & Inventory) {
  const snapshot=stockSnapshot();
  const {loaded,sparesOnHand}=process.env.COUNTERPART_DESIGN_PASS?
    {loaded:snapshot?.printer?.loaded,sparesOnHand:snapshot?.sparesOnHand}:request;
  if(!loaded&&!sparesOnHand)return unknownInventory();
  const {candidates}=inventory({loaded,sparesOnHand});
  // The library keeps the alias so saved records remain addressable.
  // Count a single explicitly linked spool only once in a comparison.
  const items=candidates.filter(entry=>{
    if(entry.location!=="spare"||entry.alsoLoaded===undefined)return true;
    const aliases=loaded?.filter(l=>l.linked && l.slot===entry.alsoLoaded);
    return aliases?.length!==1;
  }).map((entry):Candidate=>{
    const item=(entry.location==="loaded"?loaded!:sparesOnHand!)[entry.index];
    const role=entry.role;
    return {location:entry.location,index:entry.index,material:entry.family??entry.material,status:entry.status,
      grade:"grade" in entry?entry.grade:undefined,name:item.name,role,
      local:[...new Set((item.observations??[]).map(o=>o.test))]};
  });
  return {...screen(request,items,catalog()),loaded_reported:!!loaded,spares_reported:!!sparesOnHand};
}
function palette(request:PaletteRequest) {
  if (process.env.COUNTERPART_DESIGN_PASS) {
    const snapshot=stockSnapshot();
    if (!snapshot) return unknownInventory();
    return choosePalette(request,{loaded:snapshot.printer?.loaded,sparesOnHand:snapshot.sparesOnHand});
  }
  if(!request.spools?.length)return unknownInventory();
  return choosePalette(request,{loaded:request.spools});
}
// Evaluate only a saved constant-input history, at its measured amplitude. Keep
// even an irregular or noisy trace available without manufacturing a smooth fit.
function projectObservation(o:SavedResponse,grade:string,seconds?:number) {
  if(seconds===undefined || !o.referenceInput || !o.trace || !o.recordId || !o.source ||
    (o.test!=="creep"&&o.test!=="relaxation"))return o;
  const args={grade,source:o.source,conditions:o.conditions,reference_input:o.referenceInput,
    times_s:o.trace.map(p=>p[0]),response:o.trace.map(p=>p[1]),changes:[{at_s:0,input:o.referenceInput}],evaluate_s:[seconds]};
  if(args.times_s[0]===0 && args.response[0]>0 && args.response.every((v,i)=>!i ||
    (o.test==="creep"?v>=args.response[i-1]:v<=args.response[i-1])))
    return {...o,hold:history({...args,kind:o.test})};
  // A shop trace need not start at 0 or be strictly monotonic. Local interpolation
  // needs no hypothesis of a transferable linear viscoelastic step response.
  const index=args.times_s.findIndex(t=>t>=seconds);
  if(index<0 || seconds<args.times_s[0])return {...o,hold:{status:"unavailable",reason:"Outside the recorded time interval."}};
  const t=args.times_s,values=args.response;
  const value=t[index]===seconds?values[index]:values[index-1]+(values[index]-values[index-1])*fractionAtTime(seconds,t[index-1],t[index]);
  return {...o,hold:{status:"within_trace",input_unit:o.test==="creep"?"N":"mm",response_unit:o.test==="creep"?"mm":"N",
    samples:[{time_s:seconds,input:o.referenceInput,response:value}],
    limits:"Measured points or local interpolation at the recorded amplitude only. Linear from zero time, logarithmic otherwise. No superposition or extrapolation."}};
}

function nozzleEvidence(printer:ToolEvidence|undefined,tools:LibraryTool[]=[],slot?:number) {
  const rack=printer?.tools??[],direct=slot===undefined?undefined:rack.find(t=>t.slot===slot);
  const live=printer?.nozzleReport?.diameterMm;
  const installed=tools.flatMap(t=>t.availability==="installed" && t.diameterMm?[t.diameterMm]:[]);
  const compatible=printer?.profileTools?.nozzleDiametersMm??[];
  const configured=printer?.configuredNozzleMm;
  // A per-feed tool is more specific than a head report. Owner-declared
  // spares describe what could be fitted, never what is currently mounted.
  if(direct)return {source:"reported feed",diameters:[direct.diameterMm]};
  if(rack.length)return {source:"reported tools",diameters:rack.map(t=>t.diameterMm)};
  if(live)return {source:"reported nozzle",diameters:[live]};
  if(installed.length)return {source:"declared installed",diameters:installed};
  if(compatible.length)return {source:"slicer tool profile",diameters:compatible};
  return {source:configured?"configuration":"unreported",diameters:configured?[configured]:[]};
}
function passStock(request:StockRequest,supplied?:Inventory,allRuns=false) {
  if(request.setup)request={...request,setup:querySetup(request.setup)};
  if(request.gauge && (!request.detail || request.test!=="gauge" || !request.conditions || !request.setup || request.hold_s!==undefined))
    throw new Error("For a gauge estimate choose detail, test gauge, conditions and the matching recorded setup.");
  const snapshot=supplied&&!process.env.COUNTERPART_DESIGN_PASS?
    {printer:{loaded:supplied.loaded},sparesOnHand:supplied.sparesOnHand,availableTools:undefined}:stockSnapshot();
  if(!snapshot)return unknownInventory();
  const loaded=snapshot.printer?.loaded, sparesOnHand=snapshot.sparesOnHand;
  const all=inventory({...(loaded?{loaded}:{}),...(sparesOnHand?{sparesOnHand}:{})});
  const pool=all.candidates.flatMap(entry=>{
    const item=(entry.location==="loaded"?loaded:sparesOnHand)?.[entry.index];
    if(!item || (request.location && entry.location!==request.location) ||
        (request.index!==undefined && entry.index!==request.index)) return [];
    const {observations=[],...identity}=item;
    const labels=[item.vendor,item.name,item.material,item.filamentId,item.finish,item.opacity,item.colour,...(item.colours??[])].filter(Boolean);
    if (request.query && !key(labels.join(" ")).includes(key(request.query))) return [];
    const nozzle=nozzleEvidence(snapshot.printer,snapshot.availableTools,entry.location==="loaded"?item.slot:undefined);
    const scoped=observations.flatMap(({otherRuns,...latest})=>[latest,...otherRuns??[]]).filter(o=>{
      if((request.record_id&&request.record_id!==o.recordId)||(request.regime&&request.regime!==o.regime))return false;
      if((request.test && request.test!==o.test)||(request.conditions && request.conditions!==o.conditions))return false;
      return !request.setup || (!!o.setup && Object.keys(o.setup).length===Object.keys(request.setup).length &&
        Object.entries(request.setup).every(([k,v])=>o.setup?.[k]===v));
    });
    if ((request.test || request.conditions || request.setup || request.regime || request.record_id || request.hold_s!==undefined) && !scoped.length) return [];
    const incompatible=(o:SavedResponse)=>!!o.setup?.nozzleMm && nozzle.diameters.length>0 && !nozzle.diameters.includes(Number(o.setup.nozzleMm));
    const mismatch=scoped.filter(incompatible);
    const readings=scoped.filter(o=>!incompatible(o));
    const usable=readings.filter(o=>o.reusable===true && o.recordId && request.setup && request.conditions && request.test &&
      (o.test!=="section" || !!o.regime && request.regime===o.regime));
    const show=readings.filter(o=>!o.recordId || usable.includes(o));
    const pageSize=allRuns?readings.length:show.some(o=>o.trace)?1:6;
    const pending=readings.filter(o=>o.recordId && !usable.includes(o)).map(o=>({
      recordId:o.recordId,test:o.test,position:o.position,partner:o.partner,conditions:o.conditions,setup:o.setup,regime:o.regime,
      geometry:o.geometry,reusable:o.reusable,
    }));
    const offset=request.observations_start??0;
    return [{location:entry.location,index:entry.index,material:item.material,name:item.name,vendor:item.vendor,
      slot:item.slot,colour:item.colour,colours:item.colours,finish:item.finish,opacity:item.opacity,
      ...(item.linked?{linked:true,reportedMaterial:item.reportedMaterial}:{}),
      ...(item.alsoLoaded!==undefined?{alsoLoaded:item.alsoLoaded}:{}),
      ...(entry.family && entry.family!==item.material?{family:entry.family}:{}),
      ...(entry.recipe_differs?{recipe_differs:entry.recipe_differs}:{}),
      ...(readings.length?{tests:[...new Set(readings.map(o=>o.test))]}:{}),
      ...(request.detail?{identity,estimate:entry.estimate,status:entry.status,
        ...("grade" in entry?{grade:entry.grade}:{}),
        ...(mismatch.length?{excluded:{reason:"Different nozzle",current:nozzle,tests:[...new Set(mismatch.map(o=>o.test))],count:mismatch.length}}:{}),
        observations:show.slice(offset,offset+pageSize).map(o=>request.gauge&&usable.includes(o)&&o.metrics?
          {...o,prediction:gaugePrediction(o.metrics,request.gauge)}:o.test==="section"&&usable.includes(o)?{...o,measured_section:sectionReading(o)?.measured_section}
          :projectObservation(o,item.name??item.material??"Library spool",request.hold_s)),matching:show.length,
        ...(pending.length?{setups:pending.slice(offset,offset+pageSize),instruction:"A setup is not a measurement. Match test, conditions, setup and the span/load regime for a printed beam. Earlier results and unverified matches must not supply values."}:{}),
        ...(offset+pageSize<readings.length?{next_observations_start:offset+pageSize}:{})}:{}),
    }];
  });
  const start=request.start??0, end=start+(request.detail?3:16);
  return {status:"stock",loaded_reported:all.loaded_reported,spares_reported:all.spares_reported,total:pool.length,
    ...(end<pool.length?{next:end}:{}),candidates:pool.slice(start,end),
    ...(request.detail?{availableTools:snapshot.availableTools,limits:"Treat measurements as local only under the recorded process, property, counterface and conditions. Query by test and conditions for a specific run. Spares require a swap."}:{})};
}

const DAMP_NYLON_STRENGTH=2.8;
// A beam that meets its travel limit can still snap. Compare the root stress
// with published bending strength for the same grade and direction.
function bendingStrength(q:Pick<NonNullable<Request["beam"]>,"grade"|"axis"|"family"|"exposure"|"treatment">,demand:number,core=false){
  const known=planning(q.grade,q.axis,catalog(),q.family,q.exposure,"flexural_strength_mpa",q.treatment);
  if(!known.range)return {status:"unknown" as const,root_stress_mpa:demand,
    reason:"No published bending strength for this "+(core?"core ":"")+"grade and direction. Travel alone does not show that it holds."};
  // Dried nylon overstates what a part at room humidity holds. The published
  // dry and wet pairs for PA6-CF20 and PA6-GF25 fall to about a third.
  const dried="room_humidity" in known&&known.room_humidity==="not_measured";
  const [low,high]=dried?[Number((known.range[0]/DAMP_NYLON_STRENGTH).toFixed(1)),known.range[1]]:known.range;
  const status=demand>high?"exceeds_published":demand>low?"within_published_spread":"below_published";
  const strength={status,root_stress_mpa:demand,published_mpa:known.range,basis:known.basis,
    ...(dried?{damp_low_mpa:low}:{}),
    limits:"Short-term test strength, not an allowable. Notches, layer defects, fatigue and long-held load all lower it."};
  const reason=status==="below_published"?undefined:(core?"Core bending stress at the root ":"Root bending stress ")+demand.toFixed(1)+" MPa reaches the "+(dried?"damp-to-dry ":"published ")+low+"–"+high+" MPa bending strength. The part can break before it meets the travel limit.";
  return {...strength,reason};
}

function withStrength(q:NonNullable<Request["beam"]>,out:ReturnType<typeof beam>){
  if(!("nominal_skin_stress_mpa" in out)||typeof out.nominal_skin_stress_mpa!=="number")return out;
  const range="nominal_skin_stress_range_mpa" in out?out.nominal_skin_stress_range_mpa:undefined;
  const strength=bendingStrength(q,Math.max(out.nominal_skin_stress_mpa,...(range??[])));
  const core=q.core;
  const core_strength=core && "core_stress_range_mpa" in out && out.core_stress_range_mpa ?
    bendingStrength({...core,exposure:core.exposure??q.exposure,treatment:core.treatment??q.treatment},out.core_stress_range_mpa[1],true):undefined;
  const reason=[strength,core_strength].filter(s=>s?.status!=="unknown").map(s=>s?.reason).filter(Boolean).join(" ");
  const comparison="comparison" in out?out.comparison as {relation:string}|undefined:undefined;
  return {...out,strength,...(core_strength?{core_strength}:{}),
    ...(comparison&&reason?{comparison:{...comparison,relation:/^exceeds/.test(comparison.relation)?comparison.relation:"check_conditions",reason}}:{})};
}

function loadedBeam(q:NonNullable<Request["beam"]>){
  if(q.calibration){
    if(q.measured_section || q.printed || q.core || q.sheet_sha256)
      throw new Error("Use the recorded section or a separate model of its construction.");
    if(q.force_n===undefined && q.travel_limit_mm===undefined)throw new Error("Supply force_n or travel_limit_mm.");
    const page=passStock({...q.calibration,test:"section",detail:true},undefined,true);
    const item="candidates" in page?page.candidates[0]:undefined;
    const same=item&&item.status!=="conflict"&&[item.name,item.grade].some(s=>s&&key(s)===key(q.grade));
    const readings=same?item.observations??[]:[];
    const measured=recordedBeam(q,readings);
    if(measured)return {...measured,...(q.sustained_days!==undefined?{sustained:{status:"unresolved",optional_test:"creep",
      reason:"A reading at one dwell does not identify creep."}}:{})};
    return {status:"unknown",next:"No matching section reading. Check printer, spool, setup, load, span and dwell. Use beam with printed for a separate estimate."};
  }
  const out=withStrength(q,beam(q,resolveGrade,(s,a,f,x,t,p)=>planning(s,a,catalog(),f,x,p??"flexural_modulus_mpa",t)));
  const days=q.sustained_days;
  if(days===undefined)return out;
  const excluded=q.measured_section||q.printed?.dense_control||q.printed?.shear||q.printed?.measured_core?"Measured section. Use a same-build creep trace.":
    q.force_n===undefined?"Use a constant load for creep. Fixed travel needs relaxation data.":
    q.core?"Layers can relax at different rates.":
    q.exposure && q.exposure!=="indoor"?"The tests lack a matched moisture state.":
    q.axis!=="xy"?"No matched directional creep ratio.":
    !("bending_only_mm" in out) || typeof out.bending_only_mm!=="number"?"No small-rotation starting displacement.":undefined;
  const first="evidence" in out?out.evidence?.[0]:undefined;
  const state=first?.status==="reference"?first.treatment:first?.status==="estimate"?first.evidence.representative_treatment:undefined;
  const origin=first?.status==="reference"?first.conditioning:first?.status==="estimate"?first.evidence.representative_conditioning:undefined;
  const treatment=q.treatment??(state==="annealed"?"annealed":"as_printed");
  const trial=excluded?undefined:service({kind:"creep",grade:q.grade,family:q.family,days,treatment,
    initial_travel_mm:"bending_only_mm" in out?out.bending_only_mm:undefined},catalog());
  const base={days,starting_treatment:state,starting_condition:origin,fixture_filter:treatment,
    ...(state==="annealed"?{condition_note:"Annealed reference only. Check both time and temperature against the specimen."}:
      state==="unreported"?{condition_note:"Sheet treatment unreported. Fixtures with no reported anneal are proxies."}:{}),
    limit:"Any travel comparison above is immediate only. The scenarios rescale immediate bending alone by C-bend ratios, assuming one linear viscoelastic response across the construction. No correction for shear, sparse path or clamp changes. No joint creep, environmental change or stress equivalence assumed."};
  if(!trial || !("sustained" in trial) || !trial.sustained)return {...out,sustained:{...base,status:"unresolved",
    reason:excluded??(state==="annealed"?"The starting modulus is from an annealed specimen. No usable annealed creep ratio at this time. Check service creep for absolute drift.":
      "No suitable ratio at this time. Check service creep for absolute drift and longer-term scenarios."),
    optional_test:"creep"}};
  const range=trial.sustained.sensitivity_travel_range_mm;
  const beyond=range && q.travel_limit_mm!==undefined && range[1]>q.travel_limit_mm;
  return {...out,sustained:{...base,status:"sensitivity",match:trial.sustained.ratio_match,...trial.sustained,sources:trial.sources,
    ...(beyond?{some_scenarios_exceed_limit:true,optional_test:"creep"}:{})}};
}

function estimate(q:NonNullable<Request["estimate"]>){
  const evidence=planning(q.grade,q.axis??"xy",catalog(),q.family,q.exposure,q.property,q.treatment);
  return {status:evidence.range?"estimate":"unknown",...evidence};
}

// Keep the relevant limitations next to the receipt. A successful immediate
// calculation says nothing about a second question (for instance, creep).
function answerLimits(result:Record<string,unknown>){
  const limits:string[]=[];
  const asRecord=(v:unknown)=>v && typeof v==="object" ? v as Record<string,unknown> : {};
  const strength=asRecord(result.strength);
  if(typeof strength.reason==="string")limits.push(strength.reason);
  const core=asRecord(result.core_strength);
  if(typeof core.reason==="string")limits.push(core.reason);
  const humidity=asRecord(result.comparison).humidity??result.humidity;
  if(typeof humidity==="string")limits.push(humidity);
  const comparison=asRecord(result.comparison).relation;
  if(comparison==="exceeds_inputs" || comparison==="exceeds_scenarios")
    limits.push("Predicted displacement exceeds the supplied limit.");
  if(comparison==="depends_on_inputs")limits.push("The travel check depends on the input range or unresolved cases.");
  if(comparison==="exceeds_observations")limits.push("All recorded travel exceeds the supplied limit.");
  if(comparison==="overlaps_observations")limits.push("The recorded travel range overlaps the supplied limit.");
  if(result.outcome==="insufficient")limits.push("Grip falls short of the load even at the high estimate.");
  if(result.outcome==="uncertain" || result.comparison==="overlap")limits.push("The inputs do not establish a positive friction margin.");
  if(result.comparison==="above_range")limits.push("The load exceeds the observed friction range.");
  if(result.regime==="indeterminate" || asRecord(asRecord(result.clearance).after).regime==="indeterminate")
    limits.push("Dimensional uncertainty leaves the fit indeterminate.");
  if(result.first_tensile_check_s!==undefined)
    limits.push("The history requires a tensile reaction. A contact that can only push opens, invalidating subsequent steps.");
  if(result.unresolved_contact_from_s!==undefined)
    limits.push("Continuous one-sided contact remains unresolved between steps. Test the full unloading and reloading path.");
  const prediction=asRecord(result.prediction);
  if(asRecord(prediction.decision).status==="no_common_window")
    limits.push("No drawing dimension meets the target across the measured tolerance range.");
  if(prediction.status==="outside" || prediction.status==="overlap")
    limits.push("The gauge does not resolve this target. Check the measured range and repeats.");
  if(result.prediction_status==="estimate")limits.push("Reference data supplied the material property. The response is a model estimate.");
  if(Array.isArray(result.condition_review) && result.condition_review.length)
    limits.push("Requested and measured conditions differ.");
  if(result.sustained && typeof result.sustained==="object"){
    const sustained=result.sustained as Record<string,unknown>;
    if(sustained.status==="unresolved")limits.push("Sustained response is unresolved. The immediate calculation does not cover the hold.");
    if(sustained.some_scenarios_exceed_limit===true)limits.push("Some sustained-load scenarios exceed the travel limit.");
  }
  if(result.open_end)limits.push("At least one construction scenario has no resolved upper travel.");
  if(result.status==="bending_only" || comparison==="shear_unresolved" || result.bending_stiffness_n_mm && !result.stiffness_n_mm)
    limits.push("Shear compliance is unresolved. Bending alone cannot establish the total force or travel.");
  const curve=asRecord(result.pure_moment).moment_angle_curve;
  if(Array.isArray(curve) && curve.some(p=>p.status==="outside_model" || p.status==="outside_measured_curve"))
    limits.push("Some sampled angles fall outside the model, reversible limit or measured curve. Read each angle separately.");
  if(result.status==="architecture"){
    // Only engine text and structured outcomes belong in the notice. Recipe
    // warnings and substitution details can contain user-entered spool labels.
    if(Array.isArray(result.gaps))for(const gap of result.gaps)
      if(typeof gap==="string" && gap.length<=512)limits.push(gap);
    const recipes=Array.isArray(result.recipes)?result.recipes.map(asRecord):[];
    if(recipes.some(r=>r.stock_status==="unmet_constraint"))
      limits.push("The requested joint exceeds the available feed or material-path capability.");
    if(recipes.some(r=>r.stock_status==="supported_not_on_hand"))
      limits.push("At least one required joint material is missing from the reported stock.");
    if(recipes.some(r=>Array.isArray(r.assignments) && r.assignments.some(a=>asRecord(a).status==="geometry_graded")))
      limits.push("One elastomer serves multiple regions. Their different sections need a stiffness test.");
    if(recipes.some(r=>Array.isArray(r.warnings) && r.warnings.length))
      limits.push("Check the joint recipe warnings before relying on the material and tool combination.");
  }
  if(result.status==="magnet"){
    const demand=asRecord(result.demand).result;
    if(demand==="shortfall")limits.push("The magnetic joint falls short of the specified load.");
    if(demand==="needs-friction")limits.push("Slip remains unresolved without the mating surfaces’ friction.");
  }
  if((result.status==="magnet" || result.status==="coupling" || result.status==="printed_evidence") && Array.isArray(result.limits)){
    for(const message of result.limits)if(typeof message==="string" && message.length<=512)limits.push(message);
  }
  if(result.status==="estimate" && result.basis==="family" || result.match==="family_reference")
    limits.push("Only a material family proxy was available for this property.");
  if(Array.isArray(result.candidates) && result.candidates.some(c=>Array.isArray(c?.observations)
    && c.observations.some((o:{hold?:{status?:string}})=>o.hold?.status==="unavailable")))
    limits.push("The requested hold falls outside at least one recorded trace.");
  return limits.length<=16 ? limits : [...limits.slice(0,15),"Read the full output for additional limitations."];
}

let validation: ReturnType<typeof validator> | undefined;
export async function cadMaterials(args: unknown, server?: Parameters<typeof designDecision>[1]) {
  const check = (await (validation ??= validator()))(args);
  if (!check.valid) throw new Error("cad_materials " + check.errorMessage.slice(0, 500));
  const q = check.data;
  if (process.env.COUNTERPART_DESIGN_PASS === "question" && q.lab?.action === "model")
    throw new Error("Use the test catalog to recommend a specimen. Question mode cannot export model files.");
  let result;
  try {
    result=await evaluate(q,server);
  } catch(error) {
    // A schema-valid request may still be physically inconsistent. Log the
    // refusal without copying internal exception text or local file paths.
    recordQuestion(q,{status:"refused",reason:"The engine could not resolve these inputs. No prediction was produced."});
    throw error;
  }
  recordQuestion(q,result);
  return {schema:"cad-materials/1",...result};
}

async function evaluate(q:Request,server?:Parameters<typeof designDecision>[1]){
  return q.help ? {status:"help",operation:q.help, input:operations[q.help]}
    : q.compatibility ? feedClasses(q.compatibility,catalog())
    : q.architecture ? planArchitecture(q.architecture)
    : q.coupling ? coupling(q.coupling)
    : q.magnet ? magnet(q.magnet)
    : q.interface ? jointEvidence(q.interface,catalog())
    : q.flexure ? stockFlexure(q.flexure,catalog())
    : q.service ? service(q.service,catalog())
    : q.screen ? compareStock(q.screen)
    : q.stock ? passStock(q.stock)
    : q.decision && process.env.COUNTERPART_DESIGN_PASS==="question" ?
      {status:"follow_up",followUp:q.decision.question,choices:q.decision.options,consequence:q.decision.consequence,
        next:"If this affects the result, return followUp and choices in the engineering answer. Otherwise state the assumption and proceed."}
    : q.decision ? await designDecision(q.decision, server)
    : q.expansion ? expansion(q.expansion,catalog())
    : q.tension ? tension(q.tension,catalog())
    : q.sliding ? sliding(q.sliding)
    : q.contact ? contact(q.contact)
    : q.palette ? palette(q.palette)
    : q.process ? processAdvice(q.process)
    : q.lab ? { ...await materialLab(q.lab),
      ...(q.lab.action === "catalog" && q.lab.spools ? { estimates:inventory({sparesOnHand:q.lab.spools}).candidates.map(c=>c.estimate.summary) } : {}) }
    : q.inventory?.match ? passStock({...q.inventory.match,detail:true},q.inventory)
    : q.inventory ? inventory(q.inventory)
    : q.lookup ? lookup(q.lookup.grade, q.lookup.nozzle_mm)
    : q.estimate ? estimate(q.estimate)
    : q.beam ? loadedBeam(q.beam)
    : q.coupon ? coupon(q.coupon)
    : q.section ? stack(q.section)
    : q.elastica ? elastica(q.elastica)
    : q.history ? history(q.history)
    : q.transfer ? transfer(q.transfer)
    : q.fit ? fit(q.fit)
    : q.friction ? friction(q.friction)
    : q.curve ? curve(q.curve)
    : !q.catalog ? unknownInventory()
    : { status: "catalog", grades: catalog().map(({ grade, id, role }) => ({grade, id, role})),
        scope: "H3C Studio BBL 02.09.00.89 snapshot. Generic entries are recipes. Use lookup for conditions and source documents." };
}

function recordQuestion(q:Request,result:Record<string,unknown>){
  // A worker cannot choose the file. Copy the actual result from the
  // handler so an answer can show its inputs and results independently of prose.
  const stock=process.env.COUNTERPART_PASS_STOCK;
  if (process.env.COUNTERPART_DESIGN_PASS === "question" && stock && !q.help && !q.catalog && !q.decision &&
      !q.inventory && (!q.lab || q.lab.action==="observe") && (!q.stock || q.stock.detail) && (q.sliding?.pin || !q.sliding)) {
    const file=join(dirname(stock),"evidence.ndjson");
    const operation=Object.keys(q)[0], size=statSync(file,{throwIfNoEntry:false})?.size;
    if (size!==undefined && size<512*1024) {
      const limits=answerLimits(result);
      const raw=JSON.stringify({operation,input:q,status:result.status,output:result,...(limits.length?{limits}:{})})+"\n";
      const bytes=Buffer.byteLength(raw);
      // Leave space for a final explicit omission. A short answer must not appear to
      // be the complete record of a run whose later checks exceeded the log budget.
      const full=size+bytes>512*1024-512;
      if (full || bytes>65536) {
        const reason=full?"Question record limit reached. Additional results may be missing.":"Individual result exceeds the question record limit.";
        const marker=JSON.stringify({operation,input:{},status:"omitted",output:{reason,engine_status:result.status}})+"\n";
        if (size+Buffer.byteLength(marker)<=512*1024) appendFileSync(file,marker);
      } else appendFileSync(file,raw);
    }
  }
}
