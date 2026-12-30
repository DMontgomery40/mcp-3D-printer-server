/** Outcome -> bounded changes to the machine's resolved process.
 * The evidence describes the trial, not an assertion that all printers repeat it.
 * No arbitrary config keys, G-code, temperature, pressure advance or motion limits from the designer.
 */
const source = {
  infill: "https://help.prusa3d.com/article/infill-patterns_177130",
  petgGrid: "https://www.reddit.com/r/FixMyPrint/comments/1ixmyc4/",
  patterns: "https://www.youtube.com/watch?v=upELI0HmzHc",
  transmission: "https://forum.bambulab.com/t/h2d-printing-translucent-petg/168067",
  lens: "https://forum.bambulab.com/t/transparent-petg-printing-tips-for-unenclosed-printers/172568",
  clear: "https://forum.bambulab.com/t/how-to-print-with-translucent-filaments/128728",
  tune: "https://www.reddit.com/r/BambuLab/comments/1f3svuj/",
  cnc: "https://www.youtube.com/watch?v=9qb25Gi4Jv0",
  volume: "https://www.cnckitchen.com/blog/big-nozzles-how-do-they-make-your-3d-prints-stronger",
  axis: "https://www.cnckitchen.com/blog/stop-printing-flat-the-45-secret-for-stronger-parts",
  shell: "https://www.youtube.com/watch?v=AmEaNAwFSfI",
  cooling: "https://www.youtube.com/watch?v=Bl2ESvtBiLo",
  adhesion: "https://www.mytechfun.com/video/416",
  creep: "https://www.mytechfun.com/video/143",
  ppt: "https://forum.bambulab.com/t/printing-with-polypropylene-pp-filament-and-magigoo-pp/60868",
  warp: "https://forum.bambulab.com/t/no-fuss-abs-asa-tips-and-tricks-to-minimize-warping/148751/3",
  moisture: "https://forum.bambulab.com/t/help-troubleshooting-pa6-cf-issue/103895",
  z: "https://www.mdpi.com/2073-4360/18/6/763",
  holes: "https://forum.bambulab.com/t/undersized-holes-on-h2d-compared-to-p1s/206484",
  contour: "https://www.reddit.com/r/BambuLab/comments/1hzhui2/outerinner_wall_order_is_a_cheatcode/",
  offset: "https://forum.bambulab.com/t/adjusting-the-hole-diameter/69468",
  bridge: "https://forum.bambulab.com/t/3-ways-to-improve-bridging-in-flat-roof-structures/192127",
  flex: "https://help.prusa3d.com/article/flexible-materials_2057",
  flexible: "https://www.reddit.com/r/BambuLab/comments/1sw6kt8/",
  release: "https://www.reddit.com/r/BambuLab/comments/18mhnzu/",
  separate: "https://forum.bambulab.com/t/printing-with-petg-and-supports-using-pla/115319",
  orcaGrain: "https://github.com/OrcaSlicer/OrcaSlicer/wiki/quality_settings_ironing",
  prusaGrain: "https://help.prusa3d.com/article/ironing_177488",
  finish: "https://blog.prusa3d.com/make-top-surfaces-super-smooth-ironing-prusaslicer-2-3-beta_41506/",
  field: "https://www.reddit.com/r/3Dprinting/comments/1mfz2cu/",
  grid: "https://www.reddit.com/r/BambuLab/comments/1jtgw5c/",
  path: "https://github.com/bambulab/BambuStudio/blob/master/src/libslic3r/Fill/Fill.cpp#L1113-L1115",
  gloss: "https://www.reddit.com/r/BambuLab/comments/1vkxjog/",
  lamps: "https://www.sunlu.com/community/posts/1206/translucent-filament-and-light-diffusion-why-wall-thickness-matters",
  blend: "https://forum.bambulab.com/t/fdm-color-mixing-guide-part-1/264100",
  bug: "https://github.com/bambulab/BambuStudio/issues/10399",
} as const;
const rule = (design:string, process:string, limits:string, ...sources:string[])=>({design,process,limits,sources});
const iron = rule(
  "Orient the show face up and flat. Support its skin from underneath. Carry the desired direction across adjacent faces.",
  "Select upper surfaces or just the highest. For a requested bed angle, PrusaSlicer also rotates the infill. Review any directional load assumption. Follow the resolved preset for spacing, speed and flow. Optional numbered trials change all three together.",
  "A printed comparison favored 60 mm/s at 30% and 65 at 22%. Another sample at 80 and 40% was poor. Relative angle and layer height affect deposited volume and sheen. PETG pickup, gloss on matte stock and corner scars can outweigh smoothing.",
  source.finish,source.field,source.grid,source.path,source.orcaGrain,source.prusaGrain);
const rules = {
  "smooth-top":iron, "smooth-highest":iron,
  "beam-interlocking":rule(
    "Build touching, nonoverlapping volumes of one registered object. Assign a different filament to each side. Keep the interlock in a substantial anchor, clear of the bend span. Use captured geometry if the interface is thin, cosmetic, or would move.",
    "Enable beam interlocking. The paired Bambu Studio examples for TPU 95A HF and PAHT-CF switch it on with 0.8 mm beams, two layers per band, depth 2, boundary avoidance 2 and 22.5 degrees. Keep the selected process dimensions and select chamber, plate and support for the actual grades and printer.",
    "This setting affects eligible interfaces throughout the plate. Verify alternating deposits at the intended anchor. A setting alone cannot prove capture, bond strength or fatigue life. Preserve clearance on moving surfaces.",
    "https://wiki.bambulab.com/en/h2/manual/soft-and-hard-filament-multi-material-printing-guide",
    "https://github.com/bambulab/BambuStudio/blob/master/src/libslic3r/Interlocking/InterlockingGenerator.cpp"),
  "clear-through":rule(
    "Use a clear grade, parallel faces and short optical paths. Put seams, ribs, supports, lettering and texture outside the window. Orient a coupon like the window.",
    "For flat faces align dense roads, for upright shells prefer continuous walls without an air core. Aim for 20 mm/s. Use dry stock and a smooth compatible plate. Studio sets a shared first-layer speed ceiling. On mixed Studio projects keep opaque parts and soft inserts separate. Identify the viewing slot by naming the transparent stock on the 3MF, passing named per-slot load_filaments, or setting clear_slots to the 1-based model filament slot(s).",
    "The H3C 0.4 stock Bambu PETG Translucent trial uses 260 °C after layer one, ratio 1.00, minimum fan and auxiliary fan off. Keep bridge cooling. Leave other and calibrated profiles alone. Check swelling, blobs, bridging and fit. Air, pigments, plate texture and layer interfaces can still scatter light. Compare a matching thickness in transmission.",
    source.clear,source.transmission,source.lens,source.tune,source.cnc),
  diffuser:rule(
    "Use uniform translucent skins and a controlled air gap to the LEDs. Avoid infill in a thin luminous shell. Vary wall count first, keeping the LED distance and camera exposure fixed.",
    "Keep consistent texture on the top and outer walls. A thicker optical path can obscure the emitter. Use a textured surface on the desired face.",
    "Haze, total transmission, hiding power and gloss differ. A clear grade might never hide the source. Compare a 1, 2 and 3 road step before committing an optical fit.",
    source.lamps,source.clear),
  "even-sheen":rule(
    "Avoid abrupt cross-section changes on the show face. Hide starts and stops, use constant wall thickness and separate the seam from highlights.",
    "Cap visible wall and top speed to reduce fast/slow bands. Look for short-layer slowdowns and overhang changes in the actual speed preview.",
    "Slower outer walls often look glossier on silk. The same stock can vary with cooling, acceleration, flow and geometry. A speed cap cannot guarantee constant velocity.",
    source.gloss,source.tune),
  "outside-fit":rule(
    "Specify the true mating dimensions and keep the first-layer flare off the datum. Put critical holes on a stable axis. Keep the outside wall supported.",
    "Use outer before inner on supported contours and cap their speed. Measure internal and external errors separately. A diameter error needs half the radial correction. Apply it once.",
    "An 8 mm dowel needed different holes on two machines. An outer-first overhang can lose support. No universal offset follows.",
    source.holes,source.contour,source.offset),
  "shell-strength":rule(
    "Carry continuous perimeters through the load path, move seams from notches and align the stressed fibers. Use generous root radii and validate the weakest interlayer path.",
    "Start with a four-wall floor for bending unless a project supplies its own count. Cap structural speeds and compare the resulting paths with the section used for analysis.",
    "Shell thickness, line placement and orientation matter separately from the infill percentage. A wall floor changes flex and mass. Static stiffness cannot predict creep or impact.",
    source.shell,source.volume,source.axis,source.creep),
  "noncrossing-infill":rule(
    "Use alternating rectilinear paths to avoid same-layer infill crossings. Useful when PETG picks up material at grid intersections, or for fast, straight roads supporting roofs.",
    "Alternate the sparse direction by layer. Retain the specified density, skins and wall count. Verify the selected pattern in the plate and inspect the roads under important faces.",
    "Grid can be mechanically different. A pattern change invalidates measurements specific to another core. A crossing-free infill does not rule out nozzle contact on curled edges, solid fill or travel.",
    source.infill,source.petgGrid,source.patterns),
  "gyroid-infill":rule(
    "Use a continuous curved core for a sparse part that needs support in multiple directions without same-layer grid crossings.",
    "Use gyroid with the selected sparse density. Compare actual time and mass with alternating rectilinear at the same shell and density.",
    "A sparse pattern cannot determine overall stiffness or eliminate vibration. Curvature can reduce throughput. Preserve any calibrated core unless changing it intentionally.",
    source.infill,source.patterns,source.petgGrid),
  "layer-bond":rule(
    "Orient to avoid peeling layers, avoid sharp thickness transitions and add a mechanical key for dissimilar materials. Keep release material out of continuous load paths.",
    "Reduce peak wall and solid speeds. Check grade-specific drying, cooling and chamber profile. Validate a Z specimen or interface in the intended conditioning state.",
    "In My Tech Fun’s ASA-CF trial, two changed print conditions gave mean break readings of 22.1 and 31.55 kg. That comparison cannot identify temperature or fan alone. Adhesion and stiffness are distinct.",
    source.adhesion,source.cooling,source.z,source.moisture,source.release,source.separate),
  compliant:rule(
    "Design spring length, thickness, stops, strain relief and an insertion path. Plan independent capture if slip matters. Anchor soft/rigid boundaries against peeling.",
    "Keep each feed’s own verified flow limit and the calibrated perimeter count. Reduce bridge speed. Use steady-feed only for a demonstrated feed limitation or a deliberate slow trial. Prefer teardrops, short bridges or self-supporting lead-ins.",
    "Slow travel alone cannot cure moisture, hot unsupported turns or a missing preload. One Shore reading does not determine bending stiffness.",
    source.flex,source.flexible,source.bridge),
  "steady-feed":rule(
    "A soft spool, poor feed path or measured under-extrusion may need a slower trial. Compliance alone does not tell you how fast material can melt.",
    "Explicit trial only. Limit walls, solids, infill, top and bridges to 30 mm/s or their lower profile speeds. This affects every material on the plate. Keep each filament’s volumetric cap.",
    "Compare the same coupon and tool with the profile alone. A runtime speed multiplier also changes other features and may exceed flow headroom.",
    source.flex,source.flexible),
  "curl-control":rule(
    "Round corners, reduce uninterrupted stressed spans, balance skins and avoid excess interior mass. Reserve brim room including tool exclusions.",
    "Add an outer brim when adhesion was automatic or switched off, and hold a stable profile through cooling. Match build surface and release method to the grade. Compare cooled corner lift.",
    "Heated chambers reduce gradients but do not remove contraction. PP success depends strongly on surface and process. Annealing, absorbed moisture and post-print relaxation move dimensions.",
    source.warp,source.ppt,source.moisture,source.creep),
  "short-bridges":rule(
    "Split long roofs into smaller spans, arch or chamfer openings, and give both ends a landing. Rotate the part to keep support scars off interfaces.",
    "Limit bridge speed for a first controlled comparison. Retain grade-specific cooling. Inspect span, sag, weld and accessible removal before choosing more speed or fan.",
    "Forced cooling may weaken Z bonds. Dissolving or dissimilar interfaces and shared nozzles introduce separate contamination risks.",
    source.bridge,source.release,source.cooling),
  "optical-mix":rule(
    "Keep gradients along build Z on near-vertical walls. A shallow face exposes stripes and a horizontal cap can show just the last color. Check base colors against the real library.",
    "Use a Studio project with mapped physical components. Retain mixed slots and sublayer settings, check tool changes and Z order. Prefer a single object for a gradient.",
    "An enabled checkbox does not create a mixture. Confirm the actual toolpath, scale and lighting before promising color fidelity.",
    source.blend,source.bug),
};
type Goal = keyof typeof rules;
export type Intent = {goals:Goal[]; direction_deg?:number; trial?:string; clear_slots?:number[]};
const names = Object.keys(rules);
const trials = ["flat-60","flat-65","preset"];
export const processSchema = {
  type:"object" as const,additionalProperties:false,required:["goals"],
  properties: {
    goals:{type:"array",items:{type:"string",enum:names},minItems:1,maxItems:6,uniqueItems:true},
    direction_deg:{type:"integer",minimum:0,maximum:179,description:"Desired straight ironing travel angle in the sliced bed plane from positive X, 0 through 179 degrees."},
    trial:{type:"string",enum:trials,description:"Ironing trial for a flat PLA test at 0.4 mm only. Default preset preserves the printer's profile."},
    clear_slots:{type:"array",items:{type:"integer",minimum:1,maximum:64},minItems:1,maxItems:16,uniqueItems:true,description:"1-based 3MF model filament slot numbers for clear-through viewing parts on a mixed-material plate (never AMS slot or tool dock numbers). Optional when transparent stock is already named on the 3MF or supplied per-slot profiles."},
  },
  description:"Outcome choices for the resolved process. Use cad_materials.process for evidence, conflicts, and design constraints before slicing.",
};

export function intent(value:unknown): Intent {
  const p=value as Intent;
  if(!p || typeof p!=="object" || Array.isArray(p) || Object.keys(p).some(k=>!Object.prototype.hasOwnProperty.call(processSchema.properties,k))
    || !Array.isArray(p.goals) || p.goals.length<1 || p.goals.length>6 || new Set(p.goals).size!==p.goals.length
    || p.goals.some(g=>typeof g!=="string"||!names.includes(g))
    || (p.direction_deg!==undefined && (!Number.isInteger(p.direction_deg)||p.direction_deg<0||p.direction_deg>179))
    || (p.trial!==undefined && !trials.includes(p.trial))
    || (p.clear_slots!==undefined && (!Array.isArray(p.clear_slots)||p.clear_slots.length<1||p.clear_slots.length>16
      || new Set(p.clear_slots).size!==p.clear_slots.length
      || p.clear_slots.some(s=>!Number.isInteger(s)||s<1||s>64)))) throw new Error("Invalid process_intent. Choose a supported goal or ask cad_materials for a process.");
  const has=(g:Goal)=>p.goals.includes(g);
  if((has("gyroid-infill") && (has("noncrossing-infill") || has("clear-through"))) ||
    (has("noncrossing-infill") && has("clear-through")) ||
    (has("smooth-top")&&has("smooth-highest")) || (has("clear-through")&&has("diffuser")) ||
    (has("shell-strength")&&has("compliant")) || (has("outside-fit")&&has("short-bridges")))
    throw new Error("Conflicting process goals on one plate. Choose a priority or use independent plates.");
  if((p.direction_deg!==undefined||p.trial!==undefined)&&!has("smooth-top")&&!has("smooth-highest"))
    throw new Error("An ironing angle or trial needs smooth-top or smooth-highest.");
  if(p.clear_slots!==undefined&&!has("clear-through"))
    throw new Error("clear_slots needs the clear-through goal.");
  return p.clear_slots ? {...p,clear_slots:[...p.clear_slots].sort((a,b)=>a-b)} : p;
}
export function processAdvice(value:unknown, grade?:string) {
  const p=intent(value);
  return {status:"process", process_intent:p, ...(grade ? { grade } : {}),
    evidence:p.goals.map(goal=>({goal,...rules[goal]})),
    conditions:"Starting settings for the selected outcome. Match grade, printer, tool, conditioning, geometry and visible face. Explicit print settings win. Verify paths and compare against any matching measurements."};
}

// Studio serializes its Rectilinear UI option as "zig-zag".
export function corePattern(p:Intent | undefined, studio:boolean){
  return p?.goals.includes("gyroid-infill") ? "gyroid" :
    p?.goals.includes("noncrossing-infill") ? (studio ? "zig-zag" : "rectilinear") : undefined;
}

type Profile = Record<string,unknown>;
const numeric = (v:unknown)=>Number.parseFloat(String(v));
const cap = (v:unknown, n:number) => {
  const bound=(x:unknown)=>{
    const s=String(x??"").trim();
    if(s.endsWith("%"))return String(n);
    return Number.isFinite(numeric(s))&&numeric(s)>0 ? String(Math.min(n,numeric(s))) : x;
  };
  return Array.isArray(v)?v.map(bound):bound(v);
};
/** Shared by profile resolution, local modifiers and verification. Units are
 * mm/s. A ceiling never raises an existing lower speed. */
export function processSpeedCaps(p:Intent,prusa=false){
  const caps=new Map<string,number>();
  const outer=prusa?"external_perimeter_speed":"outer_wall_speed";
  const top=prusa?"top_solid_infill_speed":"top_surface_speed";
  const gap=prusa?"gap_fill_speed":"gap_infill_speed";
  const paths=prusa?["perimeter_speed","infill_speed","solid_infill_speed",outer]
    :[outer,"inner_wall_speed","internal_solid_infill_speed","sparse_infill_speed"];
  const limit=(value:number,...keys:string[])=>{
    for(const key of keys)caps.set(key,Math.min(value,caps.get(key)??Infinity));
  };
  const has=(goal:Goal)=>p.goals.includes(goal);
  if(has("layer-bond")||has("shell-strength"))limit(80,...paths);
  // Flex in use is a structural objective. A global road cap would slow
  // even the rigid inserts and skins. Slicers already limit each feed by
  // its volumetric profile at the actual strand width and layer height.
  if(has("compliant"))limit(30,"bridge_speed");
  if(has("steady-feed"))limit(30,...paths,top,"bridge_speed");
  if(has("short-bridges"))limit(25,"bridge_speed");
  if(has("even-sheen")||has("diffuser"))limit(45,outer,top);
  if(has("outside-fit"))limit(55,outer);
  if(has("clear-through"))limit(20,...paths,top,gap);
  return caps;
}

/** Only the process gets this merge. Preserve explicit settings, array length, lower caps and hardware limits. */
export function applyPlan(profile:Profile, encoded:string|undefined, studio:boolean, exact:Profile):Profile {
  if (encoded===undefined) return profile;
  const p=intent(JSON.parse(encoded));
  const out={...profile}, has=(g:Goal)=>p.goals.includes(g);
  for(const [k,ceiling] of processSpeedCaps(p))if(out[k]!==undefined)out[k]=cap(out[k],ceiling);
  if(has("shell-strength")&&exact.wall_loops===undefined) out.wall_loops=String(Math.max(4,numeric(out.wall_loops)||0));
  if(has("beam-interlocking"))out.interlocking_beam="1";
  if(has("diffuser"))out.top_surface_pattern="monotonic";
  const core=corePattern(p,studio);
  if(core){
    const density=numeric(exact.sparse_infill_density??out.sparse_infill_density);
    if(core==="gyroid" && (density===100||density===0))throw new Error("Gyroid needs a sparse core. Resolve the density or remove gyroid-infill.");
    out.sparse_infill_pattern=core;
  }
  if(has("curl-control")&&(!out.brim_type||out.brim_type==="auto_brim"||out.brim_type==="no_brim")){
    out.brim_type="outer_only";out.brim_width=String(Math.max(5,numeric(out.brim_width)||0));
  }
  if(has("outside-fit")){
    out.wall_sequence="outer wall/inner wall";
  }
  if(has("clear-through")){
    if(exact.sparse_infill_density!==undefined&&numeric(exact.sparse_infill_density)!==100)
      throw new Error("A clear-through solid needs 100% infill. Resolve the explicit infill choice.");
    out.sparse_infill_density="100%";
    for(const k of ["internal_solid_infill_pattern","sparse_infill_pattern","bottom_surface_pattern","top_surface_pattern"])out[k]="alignedrectilinear";
  }
  if(has("smooth-top")||has("smooth-highest")){
    out.ironing_type=has("smooth-top")?"top":"topmost";
    if(p.direction_deg!==undefined){
      if(studio){
        const base=numeric(out.infill_direction??45);
        if(!Number.isFinite(base))throw new Error("Resolve the infill direction before setting ironing grain.");
        out.ironing_pattern="zig-zag";
        // Studio adds infill_direction to the sweep normal.
        out.ironing_direction=String(((p.direction_deg-90-Math.trunc(base))%180+180)%180);
      }else{
        // OrcaSlicer 2.5.5 has a fixed bed-frame direction, independent of infill.
        out.ironing_pattern="rectilinear";
        out.ironing_angle_fixed="1";
        out.ironing_angle=String(p.direction_deg);
      }
    }
    if(p.trial&&p.trial!=="preset"){
      out.ironing_speed=p.trial==="flat-60"?"60":"65";
      out.ironing_flow=p.trial==="flat-60"?"30%":"22%";
      out.ironing_spacing="0.15";
    }
  }
  if(has("optical-mix")){
    if(!studio)throw new Error("A Studio mixed-color project needs its compatible slicer.");
    out.enable_mixed_color_sublayer="1";
  }
  return out;
}
