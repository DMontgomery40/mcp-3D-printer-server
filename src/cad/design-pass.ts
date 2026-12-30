/** This is the worker surface. The normal MCP still offers the complete printer and lab APIs.
 * Expansion is a hint, never an eligibility test. The model can fetch any omitted chapter. */
import { CAD_SECTIONS as cad } from "./contracts.js";
import type { ResolvedPrinterProfile } from "../design-guidance.js";

export const PASS_PROMPT = {
  name: "fdm_pass", title: "Guidance for one design pass",
  description: "Work instructions for this task, printer and live equipment. JSON response. No stock labels in instructions.",
  arguments: [{name:"context", required:true, description:"JSON with brief, scan, copy, locate, revision and printer facts."}],
};

export const chapters = {
  cad_build: {title:"Parametric construction", when:"construction, edits or validation need detail", text:()=>[cad.start,cad.form,cad.parameters,cad.edits,cad.checks].join("\n")},
  cad_purpose: {title:"In-use checks", when:"loads, mechanisms, motion or a real object are involved", text:()=>[cad.purpose,cad.fit,cad.insertion,cad.connections].join("\n")},
  cad_scan: {title:"Scans and repair", when:"using a captured reference or repairing a mesh", text:()=>[cad.scan,cad.mesh,cad.touchup].join("\n")},
  cad_colour: {title:"Multi-body projects", when:"assigning distinct materials or colours", text:()=>cad.colour},
  cad_response: {title:"Mechanics and process selection", when:"planning a fit, material, finish or load", text:()=>[cad.materials,cad.finish,process.env.COUNTERPART_DESIGN_PASS==="question"?"If an uncertainty materially affects the answer, return one followUp with choices. Otherwise state the assumption.":cad.question].join("\n")},
};
type Facts = {
  model?: string; inventory?:string; amsSlots?: number;
  tools?: {id:number; diameterMm:number; dock?:number; flow?:string; type?:string}[];
  profileTools?:{model?:string;nozzleDiametersMm:number[];singleExtruderMultiMaterial?:boolean};
  nozzleReport?:{toolIndex:number;diameterMm?:number;mmu?:boolean};
  configuredNozzleMm?:number; loaded?:{feed?:string}[];
};
type Pass = {request?:string; question?:boolean; brief?: string; printer?:Facts; revision?:boolean; locate?:boolean; copy?:boolean; scan?:boolean; archive?:boolean};
const workflow = [
  "Design the finished product with its manufacturing plan. Preserve function, fit and visual identity. Find a good real product as a reference, verify decisive dimensions and material claims in original sources, keep sources with values, distinguish measured, published and assumed. Prefer documented practitioner results for matching print settings. Use reversible assumptions for ordinary unknowns.",
  "Before sketching, decide what must separate, move or flex. For each interface compare a magnetic joint between pieces, a positive mechanical joint and a compliant region where applicable. Assign location, shear, closure and release. Use cad_materials architecture when this changes the layout.",
  "Choose orientation, local overhang and bridge paths, contact faces, support access, walls, load paths and assembly before detailing. Distinguish progressive slopes from islands. Check in use and on plate. A nearby projected footprint or a clean roof screen does not prove first-layer support. Inspect actual slice paths. Change geometry or split for a real benefit. State important remaining limits.",
  "Use current printer and Filament Library data only. When tests exist, get stock detail. Reuse only a confirmed match of spool, test, regime, conditions and setup. Keep A/B roles. Coupon stiffness is geometry dependent. Every loaded or spare grade is eligible, including custom engineering grades. A preset is a recipe. An unknown is not a prohibition. Use the best supported grade or family estimate, state uncertainty. For material-dependent decisions call cad_materials stock, then estimate or lookup. Apply saved observations only within matching conditions.",
  "If the task changes as you work, expand guidance immediately. design_guidance names: cad_build for CAD detail, cad_purpose for use/load checks, cad_scan for meshes, cad_colour for multi-part 3MF, cad_response for material mechanics. Read fdm_fit for interfaces, fdm_flexures for compliance, fdm_assembly for joints/splits, fdm_multicolor for several feeds, fdm_capability for difficult spans and fdm_after_slice after slicing.",
];
const construction = [
  "Use build123d 0.13.0 in mm. Build a rough complete checkpoint with cad_run early. Use cad_examples for patterns and cad_view for inspection. No printer or network in the script. One literal P dictionary contains all functional dimensions. Keep declared keys unique and their values unchanged. Derive geometry from P. Script printouts are self-reports. Verify claims against the exported shape and engineering results. build() returns a valid Shape, or Compound(children=[...]) of labelled disjoint solids, each supported at Z=0 in print orientation. Expose real adjustments. Avoid tiny booleans. Resolve validity, unsupported bodies, size, purpose, motion, and clearance errors before final selection.",
  "Give a literal PURPOSE beside P from the first design. Include for, modelled_on, holds and mounts as applicable. For any load, real object, mechanism or interaction fetch cad_purpose before building unless supplied. Test use() in service orientation. Keep print correction separate from design fit. Check assembly, insertion and all escape directions. With clearance and no preload, friction alone supplies no retention. Select only a checked result with final:true.",
];
export function passGuidance(raw: string | undefined, profile:ResolvedPrinterProfile, slicing:string) {
  if (!raw || raw.length > 65536) throw new Error("Supply a bounded pass context.");
  const input = JSON.parse(raw) as Pass;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a design pass.");
  const brief = typeof input.brief === "string" ? input.brief.normalize("NFKC").toLowerCase() : "";
  const printer = input.printer ?? {};
  const name = [printer.model,printer.profileTools?.model].join(" ").toLowerCase();
  const tools = printer.inventory === "unknown" || !Array.isArray(printer.tools) ? [] : printer.tools;
  const flags = {
    scan: input.scan === true,
    joint: /\b(?:magnet\w*|ndfeb|remov\w*|attach\w*|detach\w*|clos(?:e|ure)\w*|lid\w*|fasten\w*|swap\w*|docks?|snap\w*|mount\w*|modul\w*|fold\w*|hinge\w*|latche?s?|latch|seams?|assembl\w*|joint\w*|coupl\w*|retai\w*|releas\w*|split\w*|interchange\w*|replac\w*|inserts?|break[- ]?away|service\w*|tool[- ]?less|access (?:door|panel)|open\w*|cap|index\w*|detents?|articulat\w*|pos(?:e|able)\w*|housing\w*|enclos\w*|cases?|cassette\w*|covers?|rotor\w*|registr\w*|reclos\w*|stays? shut|comes? (?:off|apart)|takes? (?:off|apart)|click\w*|line[sd]? up)\b/.test(brief),
    regions: /\b(?:elast\w*|soft\w*|cushion\w*|grip\w*|handle\w*|press\w*|anti[- ]?slip|rubber\w*|damp\w*|nois\w*|quiet\w*|rattl\w*|vibrat\w*|pliable|flex\w*|hing\w*|fold\w*|articulat\w*|bend\w*|gasket\w*|straps?|shoes?|wearable\w*|padding|compliant|tpu|tpe|multi[- ]?hardness|durometer\w*|print[- ]in[- ]place)\b/.test(brief),
    multi: input.archive === true || /\b(?:colou?rs?|multicolou?r|gradient|palette|cmy\w*|mixed[- ]material|dual[- ](?:colour|color|material)|two[- ]materials?|multi[- ](?:tool|material)|dissolvable|inlay|logo|two[- ]tone|tool ?heads?|support (?:interface|material)|co[- ]print|mmu|ams)\b/.test(brief),
    flex: /\b(?:flex\w*|grip\w*|snaps?|snap[- ]?fit|clips?|tpu|tpe|rubber|gasket|seal|springs?|hinges?|bend\w*|compliant|clamp\w*|stretch\w*|silicone)\b/.test(brief),
    loads: /\b(?:mount\w*|bracket\w*|case|enclos\w*|stand|fit\w*|load\w*|carr(?:y|ies|ying)|hang(?:s|ing)?|hung|heavy|weight\w*|seats?|swings?|supports?|shelves|hold\w*|hook\w*|latch\w*|pull\w*|retai\w*|structur\w*|deflect\w*|friction|torque|gear\w*|press\w*|force|stress|strength|stiff\w*|thread\w*|locks?|shelf|shaft|joint\w*|toleranc\w*|bearing\w*|impact\w*|mechanis\w*|outdoor\w*|handles?|hangers?|wheels?|wrench(?:es)?|pegs?|legs?|foot|feet|levers?|clamps?|hammocks?|pulleys?|pounds?|lbs?|kg|psi|mpa)\b|\d\s*(?:lbs?|pounds?|kg|g|grams?|oz|ounces?|kn|n|nm)\b/.test(brief),
    finish: /\b(?:gloss\w*|matte|sheen|satin|opaqu\w*|clear|transluc\w*|transpar\w*|glass\w*|optical|diffus\w*|milky|frosted|lightbox|smooth\w*|iron\w*|finish\w*|gradient|palette|curl\w*|warp\w*|adhesion|delaminat\w*|bridg\w*|water[- ]?tight)\b/.test(brief),
    special: /\b(?:micro\w*|tiny|emboss\w*|silhouett\w*|nozzles?|tool\s*chang\w*|fine detail|high[- ]flow|abrasive|hardened|[a-z0-9]+[- ](?:cf|gf)\d*|carbon[- ]?fib\w*|glass[- ]?fib\w*|soluble|engineering|high[- ]temperature)\b/.test(brief),
  };
  if (input.locate === true) return {version:1, design:"Locate only.", slicing:"No slicing.", cad:cad.scan, topics:["scan"]};
  const use = flags.joint || flags.regions || flags.loads || flags.flex || (flags.scan && !input.copy);
  const hardware: string[]=[];
  const live = printer.inventory === "reported" || printer.inventory === "partial";
  const changer = live && ((printer.amsSlots ?? 0)>0 || Array.isArray(printer.loaded) && printer.loaded.some(s=>/ams|mmu/i.test(s?.feed ?? "")));
  const xl = profile.family==="prusa" && /\b(?:prusa[-_ ]*)?xl[125]?\b/.test(name);
  switch(profile.family) {
    case "h3c":
      hardware.push("H3C, enclosed, actively heated, nine possible docks. Plan from the actual installed tools and feed mapping.");
      if(flags.multi || flags.special || flags.flex || flags.regions) hardware.push("Treat each PrintTool melt path independently. Match dock, diameter, flow class, feed route and temperature to each spool. Respect current slicer restrictions on mixing head classes and external feeds. Check interface adhesion and transitions. A dock is not a guarantee of a loaded grade.");
      if(flags.regions) hardware.push("Check H3C PrintTool, strand and bypass separately. Bambu 75A uses 2.85 mm, 85A/90A may be 1.75 or 2.85. Never infer routes from Shore. Compare different hardness zones and an independent support feed, with registered volumes and actual material tool paths. Prefer a positive shear key over relying on PETG/TPU adhesion.");
      if(flags.multi && /\b(?:cmy\w*|mix\w*|blend\w*|gradient|palette)\b/.test(brief))
        hardware.push("For Studio Palette or gradient work, use cad_materials.palette with target (#RRGGBB), optional top, to rank stocked mixtures. Pass the returned palette to project_3mf(palette=...), assign the virtual_slot, and declare its optical-mix process intent. Plan the layer order, optical thickness, Z range, slot changes and purge. Verify actual sliced tool changes. Separate continuous gradients from a fixed blend.");
      break;
    case "bambu_dual":
      hardware.push("Two physical nozzles. Resolve each path independently. Trays feeding one nozzle share a melt path.");
      if(flags.multi || flags.flex || flags.regions) hardware.push(profile.bambuModel==="x2d"?
        "X2D's left nozzle is direct drive and takes the main material and any soft TPU. The right one is a slower tube-fed auxiliary for supports.":
        profile.bambuModel==="h2c"?"H2C's left hotend is fixed and its right side swaps among six hotends with little purge. Check which are fitted.":
        "Load soft TPU from the external spool on the right nozzle, with the rigid material on the left.");
      break;
    case "bambu_open_single":
    case "bambu_enclosed_single":
      hardware.push(profile.label + (profile.family==="bambu_open_single" ? " open frame. Account for drafts, shrinkage and the actual build envelope." : " enclosed. Use only reported chamber capability.") + " One shared nozzle.");
      if(changer || flags.multi) hardware.push(changer ? "Reported changer feeds share a nozzle. Price each transition in purge, time and contamination. Prefer deliberate layer boundaries." : "No confirmed automatic changer. Consider layer pauses or separate pieces when several feeds are needed.");
      break;
    case "prusa":
      hardware.push(xl ? "Prusa XL. Determine actual installed independent heads from the printer or selected machine preset. One, two or five are possible. A spare is not an active head." : "Prusa. Confirm the selected printer profile and actual tooling.");
      if(printer.nozzleReport) hardware.push("PrusaLink reads only tool 0. Its diameter does not establish a single-head machine.");
      if(printer.nozzleReport?.mmu===true) hardware.push("MMU enabled. Multiple feeds share the same melt path.");
      if(printer.profileTools) hardware.push(printer.profileTools.singleExtruderMultiMaterial
        ? "Profile nozzle entries represent shared-nozzle feeds. Check live tooling."
        : "Use profileTools as configuration only. The current PrusaSlicer CLI adapter loads one filament preset. Verify per-tool assignments in the slice.");
      if(flags.multi || tools.length>1) hardware.push("Distinguish independent tool changes from MMU feeds through one shared nozzle. Check nozzle offsets, ooze, wipe/prime, reachable volume and common layer heights per tool.");
      break;
    default: hardware.push("Use reported equipment and the active machine preset. Do not infer head count from filament slots.");
  }
  if(tools.length && printer.configuredNozzleMm && !tools.some(t=>t?.diameterMm===printer.configuredNozzleMm))
    hardware.push("Installed and configured diameter disagree. Reconcile the intended tool and profile before relying on extrusion width.");
  if(flags.joint || flags.regions) {
    hardware.push("Choose the product architecture before geometry. Use cad_materials architecture with functions and constraints. Consider both halves of each joint even when the person did not name hardware. Compare magnetic preload, keys, snaps, a separable seam or a co-printed soft joint against one continuous body. Follow the person's constraints.");
    if(flags.joint)hardware.push("For magnetic joints run coupling with real seat coordinates and both skins plus slack. Check the intended and reversed poses, alignment, sliding, withdrawal and the release effort. For use near children avoid accessible small magnets. For an expressly requested enclosed design model captive seats, protected retention and a backup mechanical closure. Test an adult bench prototype for liberation after abuse. Do not claim child safety. For reusable covers separate seating preload from accidental peel, sliding and deliberate release. Give the bill of materials, polarity and assembly order.");
    if(flags.regions)hardware.push("Assign stiffness by region. Compare a soft hinge, captive ligament, damper or overmould with single-material compliance. Where multiple compatible feeds exist, check mixed hardness and rigid/flexible interlocks with zero adhesion, service strain and stops. A flexible joint can connect rigid members in one print. Use flexure for torque and strain, and PURPOSE.interlocks for mechanical capture on each side.");
  }
  if(flags.multi || flags.special || flags.flex || flags.finish || use) {
    hardware.push("Check current tooling, slicer preset and recorded spare hardware before asking. If an unreported tool would change a consequential choice, ask ONE short question with the specific alternatives, the current setup and a write-in. A compatible preset does not establish ownership. Identify any swap required. Routine designs need no tooling survey.");
  }
  if (flags.regions || flags.multi || /\b(?:laminat\w*|co[- ]?print\w*|bond\w*|interface|interlock\w*|peel|delaminat\w*|adhesion|overmold\w*)\b/i.test(input.brief??""))
    hardware.push("When two materials touch, consult cad_materials.interface for the pair and print order. Distinguish a support intended to release from a load path. Include joint geometry and stress mode. Use a mechanical load path where bond uncertainty matters.");
  if (/\b(?:sun\w*|uv|garden|weather\w*|outdoor\w*|exterior|year[- ]round)\b/i.test(brief))
    hardware.push("Check service and weathering evidence for the actual material. Include UV, heat, load and water as relevant. Reassess flexible joints, bonds and metal coatings outdoors.");
  if (/\b(?:dishwash\w*|washable|utensils?|cutlery|placemat\w*|drain(?:er|board)|kitchen|sponge|sink|mugs?|food[- ]contact)\b/i.test(brief))
    hardware.push("Infer the real cleaning cycle. If machine washing is intended, include hot water, detergent, drying, drainage, creep, corrosion and repeated fits. Ask only when hand washing vs machine washing changes the answer. HDT does not establish dishwasher or food-contact suitability.");
  if (/\b(?:in[- ]service temperature|operating temperature|temperatures?|hot|heated|heat[- ](?:resistan\w*|deflect\w*)|cold|freez\w*|cryogenic|dashboard|under[- ]hood|sauna|dishwasher|oven|thermal\w*|\d+(?:[.]\d+)?\s*(?:°|degrees?\s*)?\s*(?:c(?:elsius)?|f(?:ahrenheit)?))\b/i.test(brief))
    hardware.push("For mechanical loads at temperature, use cad_materials.service kind temperature with temperature_c and axis. Compare stiffness, strength and travel on the same build. Keep HDT, nozzle settings, aging and creep distinct.");
  if (/\b(?:hooks?|hang(?:s|ing)?|hung|shelf|shelves|brackets?|bolts?|screws?|clamp(?:ed|s|ing)?|sustained|constant[- ]load|long[- ](?:term|duration)|[0-9]+[- ](?:days?|weeks?|years?|cycles?)|sag\w*|creep\w*|fatigue|vibrat\w*|cycles?|cyclic|weather\w*|sun\w*|outdoor\w*|fade\w*|ultraviolet|uv|warp\w*|shrink\w*|fasten\w*|retighten\w*)\b/i.test(brief))
    hardware.push("For relevant time, weathering or print effects call cad_materials.service for creep, dimension, warp, fixture, weather or fatigue. For fatigue match the signed stress ratio, frequency, orientation and test mode. A 50% survival fit gives no safe working life. Use beam.sustained_days for held loads with a known duration. Compare matched conditions. Name the fixture, sample size and limits. Distinguish a stopped test from a failure.");
  if (/\b(?:beams?|cantilever\w*|deflect\w*|bend\w*|stiff\w*|hooks?|brackets?|shelves|shelf|sag\w*|infill|walls? (?:count|loops)|perimeters?)\b/i.test(brief))
    hardware.push("For a prismatic arm under bending, use cad_materials beam. Use beam.printed from the selected slice’s manufacturing_report.resolved_process.construction.printed for nominal walls and skins, or measured values. Verify the loaded region and build axis. Compare process alternatives before fixing dimensions. The solid data alone cannot describe sparse construction. Use matching local measurements when available. Use beam.calibration for matching section records at the same load, span and dwell. Use measured_section for separately measured EI and kGA. Never feed measured section EI back as a dense modulus.");
  if ((use || input.question) && /\b(?:compare|best|which|stronger|stiffer|choose|preferred|tougher|lightest|selection|what material|what filament|stock|on hand|in my library)\b/i.test(brief))
    hardware.push("Use cad_materials.screen to compare the whole stock in one call by relevant properties and axes. Review incomplete candidates and matched tests when they could change the result. Use stock detail only for finalists.");
  if (input.question) {
    const rules = [
      "You are answering an engineering question about a design, material or process. No project, model, slice or print is requested. Use the read-only tools. Give the practical decision first in plain text with a short quantitative comparison where possible.",
      "Use cad_materials, one operation at a time, help for exact inputs. Read only relevant stock pages. Use detail:true for shortlisted spools. Reuse only a confirmed match of spool, test, setup, conditions and regime. For timed holds use hold_s on that record. Explicit hypothetical comparisons can use any grade. Weigh only relevant loaded or saved stock for what this user can make. A spare requires a swap.",
      "For a material, mechanics or process claim actually run its lookup, estimate, process or calculation. Name the evidence, distinguish a matching local measurement, a grade test and an estimated proxy. Never invent measurements, sources, capacities or confidence. Label observed spread, model scenarios and measurement limits separately. Preserve unknown, outside_model, outside_measured_curve, condition mismatches and missing results. State what would resolve them. Check comparisons, per-sample status and joint limits inside successful results. A nominal tie supplies no positive margin. An unload that requires tension invalidates later one-sided contact predictions. Never turn a failed check or a clipped curve into a prediction.",
      "For layered sections compare equal external dimensions under the same loads. Use the actual load line. Compute the homogeneous reference too. Report interface demand and bond assumptions, change in stiffness and outer strain separately from strength or creep. Use a straight approximation for a straight reach only. A curved root, stress concentration or uncertain joint can govern. Outside a model's domain, quote only independently supported bounds and name the smallest relevant test.",
      "Match ordinary indoor service without asking about water. Dry test values may be proxies for indoor humidity. For moisture-sensitive outdoor use, ask about shelter or soaking only if the answer changes the recommendation. No questionnaire. If one consequential input is missing and plausible assumptions lead to different answers, return a single follow-up with 2–5 short choices. Otherwise leave follow-up empty with zero choices.",
      "For a finish or manufacturing question name settings, mechanism, visible surface and scope of the supporting print. Credit documented practitioner trials alongside published data. Never claim to have sliced or tested a part here.",
      ...hardware
    ];
    return {version:1,mode:"question",design:rules.join("\n")};
  }
  const design=[...workflow, ...hardware, cad.question];
  // Reserve enough checks for each half of an assembly and its interfaces.
  // This is a ceiling. A completed design can return immediately.
  const extendedVerification = flags.joint && (flags.multi || flags.regions || flags.flex || flags.finish);
  if(extendedVerification) design.push("Make the first complete model early. Query stock and material data once per change. Reuse those results. Batch mating checks by pose. Reserve time for a final build, verifying each joint, and the print process.");
  // Prior summaries and inventory names can mention a finish the latest request reverses.
  const request=typeof input.request==="string"?input.request.normalize("NFKC").toLowerCase():brief;
  const wantsThrough=/\b(?:as (?:clear|transparent|see[- ]through) as (?:possible|you can)|(?:maximum|maximi[sz]e|improve|increase|high(?:est)?) (?:optical )?(?:transparency|clarity|light transmission)|glass[- ](?:clear|like)|crystal[- ]clear|less opaque|more transparent|see (?:clearly )?through (?:the|this|it)|(?:make|keep|want|print) (?:it|(?:the |this )?[\w-]+) (?:see[- ]through|transparent))\b/.test(request);
  const contrary=/\b(?:no|never|not|don't|don’t|avoid|without|stop)\b[^.!?\n]{0,46}\b(?:clear|transparent|transparency|see[- ]through|glassy|clarity)\b|\b(?:more opaque|make (?:it )?opaque|frosted|diffus(?:er|e|ion)|hide (?:the )?(?:leds?|source))\b/.test(request);
  const clarity=wantsThrough && !contrary && !/\bas clear as (?:possible|you can) (?:that|what|why|how|when|which)\b/.test(request);
  if(clarity) design.push('Visibility through the part is a priority. Check cad_materials process with goals ["clear-through"] and include clear-through in processIntent. Design thin, continuous viewing faces, parallel flat paths or uninterrupted perimeter shells. Route seams, hardware, ribs and different materials outside sightlines. Preserve seats, bridge cooling and minimum load sections. Keep the clear grade and each flexible grade in separate named volumes. On mixed-material 3MFs with generic polymer names, identify the viewing slot by naming the transparent material on that slot (e.g. "PETG Translucent"), passing named per-slot load_filaments, or setting process_intent.clear_slots to the 1-based model filament slot(s) (never AMS or dock numbers).');
  const instructions=[...construction];
  if(input.revision) instructions.push(cad.parameters,cad.edits);
  if(flags.scan) instructions.push(cad.scan);
  if(input.copy && !input.archive) instructions.push(cad.mesh,...(flags.scan?[cad.touchup]:[]));
  if(flags.multi || flags.regions && (changer || tools.length>1 || xl || profile.family==="h3c" || profile.family==="bambu_dual")) instructions.push(cad.colour);
  if(flags.joint || flags.regions) instructions.push(cad.connections);
  if(use) instructions.push(cad.purpose,cad.fit,cad.insertion,cad.materials);
  if(use || flags.special) design.push("Infer exposure from service. For ordinary indoor parts assume normal room service without a moisture survey. An oven-dried test is only a proxy for room humidity. For moisture-sensitive stock outdoors, ask once about shelter or soaking only if it could change the decision and the request leaves it unclear. Use wet evidence for stated immersion.");
  if(use) design.push("Read design_checks, problems and not_checked before final selection. State assumptions, units, governing load and unresolved checks. A ready model can still need a clearance check, a slice or a physical test. Never turn a screen, force demand or a geometric stop into a strength or lifetime claim.");
  if(use) design.push("Distinguish support from capture. For a captive load include holds[].capture in PURPOSE, check the real escape directions and combined play, and separately verify assembly, stop stiffness and release. For a friction-only design demonstrate sustained preload. Never infer grip from hardness, wall thickness or clearance.");
  if(flags.flex) design.push("Use cad_materials.flexure or measured compliance for large motion. Prescribe either pure moment or angle. A transverse end load is a separate case. Check each segment and every case status. A linear screening threshold supplies no reversible strain limit. Test the rest, insertion and release paths with tolerances. Verify layer direction, preload loss, stress concentrations, stops and fatigue. Use fdm_flexures.");
  if(flags.finish || flags.special || flags.multi || use) instructions.push(cad.finish);
  else design.push("For a consequential change in surface, timing, strength or appearance consult cad_materials process and return the supported processIntent.");
  return {version:1, ...(input.revision && !input.locate ? {revisionSource:true}:{}), ...(extendedVerification ? {extendedVerification:true}:{}),
    ...(clarity ? {suggestedProcess:{goals:["clear-through"]}}:{}), design:design.join("\n"), cad:instructions.join("\n"),
    slicing:flags.multi ? slicing : slicing.split("\n").filter(s=>!s.startsWith("- Colours:")).join("\n"),
    topics:Object.entries(flags).filter(([,value])=>value).map(([name])=>name)};
}

