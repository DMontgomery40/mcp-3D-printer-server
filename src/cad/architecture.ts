/** A seam can do several jobs. Compare physical routes before deciding
 * which bodies exist, then use the solvers on the shortlisted layouts.
 * Inputs describe required behavior, never names of example products. */
import {selectIdentifiedJointRecipes,classifyRecipeStock,jointRecipes,type JointKind,type ServiceEnvironment} from "./printed-joint-recipes.js";
const functions=["open","swap","locate","breakaway","index","fold","bend","dampen","conform","seal","split","transmit","permanent"] as const;
type Function=typeof functions[number];
const constraints=["no-inserts","no-magnets","no-tools","field-sensitive","child-accessible","barrier","flush","reversible","no-pause","high-cycle","shear","positive-lock","one-build"] as const;
type Constraint=typeof constraints[number];
type Item={location:"loaded"|"spare";index:number;grade:string;family?:string;strandMm?:number;slot?:number};
type Machine={inventory?:string;tools?:{diameterMm?:number;slot?:number;flow?:string;dock?:number}[];
  profileTools?:{nozzleDiametersMm?:number[];singleExtruderMultiMaterial?:boolean};
  nozzleReport?:{mmu?:boolean};slicing?:{mixedNozzleDiameters?:boolean}};
export type Context={printer?:Machine;stock:Item[]};
export type Problem={functions:Function[];constraints?:Constraint[];members?:string[];hardware?:"on-hand"|"obtainable"|"unknown";
  simultaneous_paths?:number;service?:ServiceEnvironment;joint_kind?:JointKind};
const set=(names:readonly string[])=>({type:"array",items:{type:"string",enum:names},minItems:1,maxItems:names.length,uniqueItems:true});
export const architectureInput={type:"object",additionalProperties:false,required:["functions"],properties:{
  members:{type:"array",items:{type:"string",minLength:1,maxLength:80},minItems:2,maxItems:8,uniqueItems:true},
  functions:set(functions),constraints:set(constraints),hardware:{type:"string",enum:["on-hand","obtainable","unknown"]},
  service:{type:"string",enum:["indoor","outdoor_uv","dishwasher"],description:"Only when the intended service is known. Indoor does not imply wet service."},
  joint_kind:{type:"string",enum:jointRecipes.map(r=>r.id),description:"Inspect a shortlisted joint with process settings, checks and sources. Omit for the first comparison."},
  simultaneous_paths:{type:"integer",minimum:1,maximum:64,description:"Off-app only. Independent usable material paths, excluding spare or shared tools."}},
  description:"Choose where the product separates and how two or more pieces cooperate. Describe function, not a connection already chosen. Use before geometry. For one-build require the primary members to leave the plate together. Barrier means motion through an unbroken wall."};

export function architecture(q:Problem,context?:Context,scoped=false){
  const need=(...values:Function[])=>values.some(v=>q.functions.includes(v));
  const forbid=(...values:Constraint[])=>values.some(v=>q.constraints?.includes(v));
  const actions:string[]=[], gaps:string[]=[];
  // A feed count cannot establish the number of independent melt paths.
  // Tool 0 alone in a status response is also not an installed-head count.
  const printer=context?.printer;
  const shared=printer?.profileTools?.singleExtruderMultiMaterial===true || printer?.nozzleReport?.mmu===true;
  const rack=printer?.inventory==="unknown"?undefined:printer?.tools;
  const paths=scoped?(shared?1:rack?.length||undefined):q.simultaneous_paths;
  const stock=context?.stock;
  const identified=stock?.map(item=>({item,cls:classifyRecipeStock(item)}));
  const flexible=identified?.filter(({cls})=>cls.kind.endsWith("_elastomer"));
  const flex=flexible?.map(s=>s.item);
  const rigid=identified?.filter(s=>s.cls.kind==="rigid").map(s=>s.item);
  const ungraded=flexible?.some(s=>!s.cls.shore);
  const hardness=new Set(flexible?.flatMap(({cls})=>cls.shore?[cls.shore.scale+cls.shore.value]:[]));
  const soft=flexible?.filter(s=>s.cls.kind==="soft_elastomer"||s.cls.kind==="medium_elastomer");
  const separate=need("open","swap","locate","split","breakaway");
  const motion=!!q.joint_kind||need("bend","fold","dampen","conform","seal");
  const proposals=motion?selectIdentifiedJointRecipes({functions:q.functions,constraints:q.constraints,service:q.service,joint_kind:q.joint_kind},
    {printer,stock:identified,simultaneous_paths:paths}):[];
  const feasible=proposals.filter(r=>r.stock_status==="original_matched"||r.stock_status==="on_hand_substitution");
  const field=need("index","transmit");
  const permanent=need("permanent");
  const stop=forbid("positive-lock");
  const choices:{route:string;purpose:string;detail:string;check:string}[]=[];
  const add=(route:string,purpose:string,detail:string,check:string)=>choices.push({route,purpose,detail,check});
  if(need("split"))actions.push("Place the seam where it shortens support, fits the bed, improves layer direction or gives access. Preserve a continuous load path and put the seam away from peak bending.");
  if(separate||motion||field)actions.push("Choose the members and seam first. Assign location, shear, preload, permitted motion and removal to specific features. Check the installed and separated states.");
  if(need("open","swap","index","breakaway")&&permanent)gaps.push("The same interface cannot be permanently joined and routinely separated. Put the moving function on a different seam.");
  const canUseMagnets=!forbid("no-inserts","no-magnets","field-sensitive","child-accessible");
  if(forbid("no-tools"))
    actions.push("Show how to assemble the joint without tools. For removable members check reach, finger clearance, release force and pinch points.");
  if(forbid("flush"))
    actions.push("Keep the exterior flush. Check the assembled height and swept clearance of the catch, cover and release feature with tolerances.");
  if(forbid("high-cycle"))
    actions.push("State the required cycle count, load amplitude, mean load, rate and temperature. Match fatigue data to the print direction or leave life unresolved. Check wear and preload loss separately.");
  if(forbid("shear"))
    actions.push("Trace the shear load into a shoulder, key or other positive stop. Check bearing pressure, root bending and layer direction on both members.");
  if(forbid("barrier")){
    if(need("open","swap","breakaway","split"))
      gaps.push("Separate the removable members outside the continuous boundary. Opening the barrier itself would breach it.");
    if(need("transmit")&&(!canUseMagnets||permanent))
      gaps.push("A sealed flexing diaphragm can transfer limited displacement. Continuous rotation remains unresolved. A through-shaft breaches the barrier.");
  }
  if(separate&&need("locate","swap"))
    actions.push("Constrain only the needed degrees of freedom. Use tapered lead-ins, stops or a cone, V and flat for repeatable replacement. Keep wear surfaces serviceable.");
  if(canUseMagnets&&!permanent&&(separate||field||need("fold","seal"))){
    const magnet=need("transmit")?"magnetic drive":need("index")?"magnetic detent":
      need("breakaway")?"magnetic breakaway":need("locate","swap")?"magnetically preloaded seat":"magnetic closure";
    const work=need("transmit")?"Drive through a nonmagnetic barrier with opposed alternating arrays, supported on bearings.":
      need("index")?"Give the moving member discrete stable positions with a track or ring of poles and an independent guide.":
      need("breakaway")?"Let the members separate at a controlled load without yielding printed tabs.":
      "Split the product into reusable mating members. Seat them on printed datums and apply closing preload across the seam.";
    let detail=field?"Keep running clearance and evaluate every moving site against the entire fixed array.":
      "Support shear on a shoulder, rail or key. " +
        (forbid("flush")?"Provide recessed release access. ":"Provide finger access or a peel tab. ");
    if(!field)detail+=forbid("reversible")?"Preserve attraction in every permitted orientation.":
      "Alternate polarity or key an asymmetric layout when backward seating matters.";
    if(stop)detail+=" Provide an independent mechanical lock. Use magnetic preload for location only.";
    if(forbid("no-pause"))detail+=" Fit after cooling through an open seat with a cap or bond.";
    add(magnet,work,detail,field?"coupling over the full travel. Check stable positions, peak torque and slip.":
      "coupling and magnet. Compare separating, sliding, peel, reversal, release effort and hardware retention.");
    if(q.hardware!=="on-hand")gaps.push("Include the exact insert bill. Confirm available sizes only if committing the geometry depends on stock.");
  }
  // Owning inserts says nothing about whether the intended use permits them.
  if(forbid("child-accessible"))
    gaps.push("Use an integral closure and check for small parts released by wear, impact or prying. A printed cover cannot establish magnet containment or child safety.");
  if(forbid("field-sensitive"))
    gaps.push("Use positive mechanical location away from field-sensitive components.");
  if(motion){
    const multigrade=hardness.size>1;
    const sameBuild=paths!==undefined&&paths>1&&(!stock||feasible.some(r=>new Set(r.assignments.flatMap(a=>a.chosen?[a.chosen.location+":"+a.chosen.index]:[])).size>1));
    if(ungraded)gaps.push("Hardness is unknown for at least one flexible grade. Use its printed response or a stated estimate before sizing a flexure.");
    const bend=need("fold","bend");
    const reason=bend?"Keep the rigid members out of the bend. Join them with a compliant web, ligament or bushing. Give the web a free span, radiused roots and travel stops.":
      "Zone stiffness at the contact, transition and supporting structure. Put compression in a replaceable pad or captured overmould.";
    const route=sameBuild?"co-printed compliant joint":forbid("one-build")?"integral compliant region":"separately captured flexure";
    const process=sameBuild?"Print as separate registered volumes of one object. Capture each end with through-keys or dovetails and an end stop. Keep support, purge and interlocking out of the moving region.":
      forbid("one-build")?"Use a compatible single material with local geometry changes or a captive print-in-place pivot. Verify clearances.":
        "Provide an installation path and mechanical seats. If only one grade is available, change span, thickness or cell geometry.";
    add(route,reason,process,"flexure for travel, strain and torque, interface for both deposition orders. Check anchors with zero adhesion, then fatigue and creep.");
    if(sameBuild){
      actions.push("Assign each material to a compatible physical path, matching strand, feed, nozzle and temperatures. Reconcile regions, interlocks, print order and tool changes with the actual slice.");
      if(multigrade)actions.push("Compare two or more stocked hardnesses against one grade with different local sections. Use strain and force curves, not a Shore-to-stiffness conversion.");
    }
    if(paths===undefined&&(!stock||flex?.length))gaps.push("If the manufacturing route changes the design, check independent tools and shared-path compatibility.");
    if(stock&&!soft?.length)gaps.push("No soft grade identified in this inventory. Consider a printed pivot or single-material compliance.");
  }
  if(!forbid("barrier")&&(separate||field||need("permanent"))){
    if(permanent)add("keyed permanent seam","Locate the pieces on a step or scarf.","Allow clamp access and qualified bonding or welding. Keep peel low.","interface, contact area and conditioned seam test");
    else if(field)add(need("transmit")?"positive drive":"guided detent","Transmit motion through guided mechanical engagement.","Provide axial restraint, bearing clearance and controlled stops.","motion path, contact stress, backlash and wear");
    else add(stop?"positive latch":"guided removable seam","Constrain motion on printed features.",
      need("breakaway")?"Use a replaceable calibrated release feature and test scatter.":"Use a rail or lip and a stop, with a latch for release access. Keep flex away from layer separation.",
      "motion path, insertion, end stops, retention and cycle life");
  }
  if(!choices.length)add("continuous body","Preserve the boundary.","Use local section changes or form the seal around a moving diaphragm.","strain and path clearance");
  if(stop&&need("breakaway"))
    gaps.push("A positive lock resists release. Specify when it unlocks and what force should separate the members in that state.");
  const list=(items?:Item[])=>items?.slice(0,4).map(({grade,location,index,slot,strandMm})=>({grade,location,index,slot,strandMm}));
  // Default to the viable options closest to the requested function. Return
  // the detailed process and provenance only when a particular joint is chosen.
  const viable=(!scoped&&stock===undefined)?proposals:feasible;
  const preview=q.joint_kind?proposals:viable.slice(0,2);
  const recipes=preview.map(r=>{
    if(q.joint_kind)return r;
    const {id,title,provenance,stock_status,assignments,construction,verify}=r;
    return {id,title,provenance,stock_status,construction,verify,
      assignments:assignments.map(({role,status,chosen})=>({role,status,...(chosen?{chosen}:{})})),
      ...(r.missing_roles.length?{missing_roles:r.missing_roles}:{}),
      ...(r.warnings.length?{warnings:[...new Set(r.warnings)]}:{})};
  });
  const more=q.joint_kind?[]:viable.slice(preview.length).map(r=>r.id);
  if(motion&&!q.joint_kind&&recipes.length)actions.push("For one shortlisted joint, repeat architecture with joint_kind set to its id for the process settings, limits and sources.");
  if(motion&&!q.joint_kind&&!recipes.length&&proposals.some(r=>r.stock_status==="unmet_constraint"))
    gaps.push("A proposed joint needs a different feed or tool. Check recorded swaps and use a single-material flexure or separately captured parts where appropriate.");
  if(motion&&q.service==="dishwasher")actions.push("Check the actual wash and drying temperatures, dwell, detergent and repeated exposure of the printed joint and inserts. Hot strength and dimensional recovery matter.");
  if(motion&&q.service==="outdoor_uv")actions.push("Check exposure over time on the actual skins, joint and fasteners. Include UV, temperature and moisture only where they apply.");
  if(motion&&shared)gaps.push("The changer shares one melt path. Check feed compatibility and purge or assemble the materials separately.");
  if(motion&&printer?.slicing?.mixedNozzleDiameters===false&&new Set(rack?.map(t=>t.diameterMm)).size>1)
    gaps.push("Use a common nozzle diameter or change the slicing route. The current route does not support mixed diameters.");
  return {status:"architecture",members:q.members,functions:q.functions,choices,actions,gaps,
    ...(recipes.length?{recipes}:{}),...(more.length?{other_recipe_ids:more}:{}),
    ...(motion&&context?{available:{paths,flexible:list(flex),other:list(rigid),
      scope:"Shortlist only. Inspect stock for alternatives, including unidentified grades. A spare needs loading. A tool count does not confirm a feasible route."}}:{})};
}
