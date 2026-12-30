/** Directional stiffness scenarios for a straight printed bar, mm, N and MPa.
 * Keep apparent flexural measurements distinct from tensile and shear constants.
 */
import type {Axis} from "./materials.js";
import type {Exposure,Treatment} from "./estimate.js";
import {tipResponse} from "./response.js";

type Range=[number,number];
// Largest dried-to-damp bending ratio in the published pairs: Ultrafuse PA,
// 2149 MPa dry and 428 MPa conditioned (Z).
const DAMP_NYLON=5;
type RecordSource={source:string;conditions:string;exposure?:Exposure;treatment?:Treatment};
export type Printed={
  infill_percent:number;pattern?:string;nozzle_mm?:number;
  wall_mm?:number;top_mm?:number;bottom_mm?:number;
  wall_loops?:number;outer_line_width_mm?:number;inner_line_width_mm?:number;
  top_layers?:number;bottom_layers?:number;layer_height_mm?:number;first_layer_height_mm?:number;
  measured_core?:RecordSource & {fraction:number};
  dense_control?:RecordSource & {modulus_mpa:Range};
  shear?:RecordSource & {rigidity_n:Range};
};
export type MeasuredSection=RecordSource & {
  ei_n_mm2:Range;kga_n?:Range;
  test?:{fixture:"three_point";spans_mm:number[];force_n:number;dwell_s:number;record_id:string};
  width_mm:number;thickness_mm:number;axis:Axis;
};
export type PrintedLoad={
  span_mm:number;width_mm:number;thickness_mm:number;axis:Axis;grade:string;force_n?:number;
  fixture?:"cantilever"|"three_point";printed?:Printed;travel_limit_mm?:number;family?:string;
  exposure?:Exposure;treatment?:Treatment;measured_section?:MeasuredSection;
};
type Control=RecordSource & {status:"dense_control";grade:string;axis:Axis;modulus_mpa:number;low:number;high:number};

function ordered(r:Range){
  if(r[0]>r[1])throw new Error("Expected the smaller reading first.");
  return r;
}
export function denseControl(q:PrintedLoad):Control|undefined {
  const control=q.printed?.dense_control;
  if(!control)return;
  const {modulus_mpa,...trace}=control;
  const [low,high]=ordered(modulus_mpa);
  return {...trace,status:"dense_control",low,high,modulus_mpa:(low+high)/2,grade:q.grade,axis:q.axis};
}
function conditions(q:PrintedLoad,c:RecordSource|undefined){
  if(!c)return [];
  const differences:string[]=[];
  for(const k of ["exposure","treatment"] as const){
    const fallback=k==="exposure"?"indoor":"as_printed";
    const requested=q[k]??fallback;
    if(requested!==(c[k]??fallback))differences.push(k+": requested "+(requested??"unstated")+", measured "+(c[k]??"unstated"));
  }
  return differences;
}
function shell(p:Printed,axis:Axis){
  const upright=axis==="z";
  const {wall_mm,top_mm,bottom_mm,wall_loops,outer_line_width_mm,inner_line_width_mm,
    layer_height_mm,first_layer_height_mm,top_layers,bottom_layers}=p;
  // For a dense section shell boundaries have no influence on EI or kGA.
  if(p.infill_percent===100)return {wall:wall_mm??0,top:top_mm??0,bottom:bottom_mm??0,basis:"uniform",assumed:[] as string[]};
  const assumed:string[]=[];
  const assume=(k:string,v:number|undefined,fallback:number)=>{
    if(v!==undefined)return v;
    assumed.push(k+"="+Number(fallback.toPrecision(5)));
    return fallback;
  };
  if(wall_mm!==undefined && [wall_loops,outer_line_width_mm,inner_line_width_mm].some(v=>v!==undefined) ||
     top_mm!==undefined && top_layers!==undefined || bottom_mm!==undefined && bottom_layers!==undefined)
    throw new Error("Use a measured dimension or a path specification for each wall or skin, not both.");
  const loops=wall_mm===undefined?assume("wall_loops",wall_loops,2):0;
  const topCount=top_mm===undefined&&!upright?assume("top_layers",top_layers,5):0;
  const bottomCount=bottom_mm===undefined&&!upright?assume("bottom_layers",bottom_layers,3):0;
  const useHeight=!!(topCount||bottomCount||loops>1);
  const needNozzle=loops>0&&outer_line_width_mm===undefined || loops>1&&inner_line_width_mm===undefined ||
    useHeight&&layer_height_mm===undefined;
  const d=needNozzle?assume("nozzle_mm",p.nozzle_mm,.4):0;
  const h=useHeight?assume("layer_height_mm",layer_height_mm,d/2):0;
  const outer=loops?assume("outer_line_width_mm",outer_line_width_mm,d*1.05):0;
  const inner=loops>1?assume("inner_line_width_mm",inner_line_width_mm,d*1.125):0;
  // Footprint from outer to inner flank. The centre spacing for two
  // classic paths is the mean of their widths minus h*(1-pi/4).
  const overlap=h*(1-Math.PI/4);
  if(loops>1 && Math.min(outer,inner)<=overlap)
    throw new Error("Invalid spacing. Check line width, layer height or use measured wall thickness.");
  const wall=wall_mm??(loops ? outer+(loops-1)*(inner-overlap):0);
  const top=top_mm??topCount*h;
  const bottom=bottom_mm??(bottomCount ? (first_layer_height_mm??h)+(bottomCount-1)*h : 0);
  const paths=wall_mm===undefined || (!upright&&(top_mm===undefined||bottom_mm===undefined));
  return {wall,top,bottom,basis:assumed.length?"assumed_paths":paths?"nominal_paths":"dimensions",assumed};
}

/** z increases across the depth. Widths are normalized by the outer
 * polymer's modulus. E and G can have different effective widths.
 * Integrate (Q/I)^2/(G b) for a unit shear force. Q is quadratic within
 * each strip, so three-point Gauss integrates the energy exactly. */
type Strip={depth:number;width:number;weakWidth:number};
function transformed(rows:Strip[],gross:number,h:number){
  const strips=rows.filter(r=>r.depth>0);
  let first=0,area=0,a=0;
  for(const {width,depth} of strips){
    area+=width*depth;
    first+=width*depth*(a+depth/2);
    a+=depth;
  }
  if(!area)return {i:0,y:h/2,ratio:0,shearArea:0,weakArea:0};
  const y=first/area;
  let i=0;
  a=0;
  for(const {width,depth} of strips){
    i+=width*depth*(depth**2/12+(a+depth/2-y)**2);
    a+=depth;
  }
  let normal=0,weak=0,Q=0;
  a=0;
  for(const {width,weakWidth,depth} of strips){
    const at=(s:number)=>Q+width*s*(a+s/2-y);
    const square=(x:number)=>(at(depth*(1+x)/2)/i)**2;
    const u=Math.sqrt(.6);
    const energy=depth*(5*square(-u)+8*square(0)+5*square(u))/18;
    normal+=width?energy/width:Infinity;
    weak+=weakWidth?energy/weakWidth:Infinity;
    Q=at(depth);
    a+=depth;
  }
  return {i,y,ratio:i/gross,shearArea:1/normal,weakArea:1/weak};
}
function construction(p:Printed,axis:Axis,b:number,h:number){
  const {wall,top,bottom,basis,assumed}=shell(p,axis);
  const low=axis==="xy"?bottom:wall, high=axis==="xy"?top:wall;
  const sides=axis==="edge"?bottom+top:2*wall;
  const setpoint=p.infill_percent/100;
  const phi=p.measured_core?.fraction??setpoint;
  const innerH=Math.max(0,h-low-high), innerB=Math.max(0,b-sides);
  const gross=b*h**3/12;
  const full=innerH===0 || innerB===0;
  if(p.measured_core && (full||setpoint===0||setpoint===1||!(phi>0&&phi<1)))
    throw new Error("A measured core fraction must lie between zero and one, with an interior sparse region. Exclude the shell from both mass and volume.");
  if(!full && !phi && (!sides||(!low&&!high)))
    throw new Error("A hollow section without connecting walls or skins can be disconnected. Resolve its separate members.");
  const coreArea=innerB*innerH;
  const solid=full||phi===1;
  const section=(f:number)=>solid?{i:gross,y:h/2,ratio:1,shearArea:5*b*h/6,weakArea:5*b*h/6}:
    transformed([{depth:low,width:b,weakWidth:b},
      {depth:innerH,width:sides+f*innerB,weakWidth:sides},
      {depth:high,width:b,weakWidth:b}],gross,h);
  const hollow=section(0), nominal=section(phi**2), linear=section(phi);
  const printed={basis,skins_mm:{wall,top,bottom},axis,infill_percent:p.infill_percent,
    ...(p.measured_core?{measured_core:p.measured_core,nominal_relative_ei:section(setpoint**2).ratio,
      core_basis:"As-built polymer volume divided by available interior volume. Relative mass assumes solid walls and skins."}:{}),
    ...(p.pattern?{pattern:p.pattern}:{}),gross_i_mm4:gross,effective_i_mm4:nominal.i,
    neutral_axis_mm:nominal.y,relative_ei:nominal.ratio,relative_mass:1-(1-phi)*coreArea/(b*h),
    shear_area_mm2:nominal.shearArea,
    scenarios:{shell:hollow.ratio,quadratic:nominal.ratio,linear:linear.ratio},
    ...(full?{solid_by_shell:true}:{}),
    ...(axis==="z"?{orientation:"End caps do not run along the span. The interior section uses four perimeter walls."}:{}),
    ...(assumed.length?{assumptions:assumed,profile_note:"Illustrative dimensions for missing inputs only. Use the actual sliced paths for a decision."}:{}),
    ...(["nominal_paths","assumed_paths"].includes(basis)?{check:"Classic rounded bead spacing. Use actual depths and wall footprints if variable layers, gap fill, overlap or minimum shell depths change the slice."}:{})};
  return {solid,printed,hollow,nominal,linear};
}
export function printedSection(p:Printed,axis:Axis,b:number,h:number){
  return construction(p,axis,b,h).printed;
}

type SectionData={low:number;high:number;modulus_mpa:number;conditioning?:string;room_humidity?:string;evidence?:{basis?:string;room_humidity?:string;coverage?:string;polymer?:string;representative_conditioning?:string}};
// Deliberate sensitivity cases, not a constitutive law. The literature
// measures different planes and sometimes a different kind of modulus.
// See docs/printed-beams.md for the individual tests and their limitations.
export function shearRatio(q:{axis:Axis;grade:string;family?:string},polymer?:string):Range{
  // Avoid matching Bambu filament profile IDs like GFA00 / GFB00 / GFG00 / GFC00.
  const reinforced=/(?:(?<![a-z0-9])[cg]f(?:\d{1,2}%?)?(?![a-z0-9])|\bfib(?:er|re)\b|\bcarbon\b|\bglass\b|\baramid\b|\bkevlar\b|\bonyx\b|\breinforced\b)/i.test([q.grade,q.family,polymer].join(" "));
  return [reinforced||q.axis==="z" ? .08 : .18,.40];
}

const referenceNote="Assumed G/E ratios vary web shear independently of the core. Flexural inputs may already contain test-fixture and shear motion, so retain bending alone as an alternative. No conversion to true tensile E.";
const screenLimits="Bonded, prismatic, immediate response. Nominal face stresses are demands. No failure, bond or lifetime rating.";
const sparseNote="Density squared is one core model. Shell-only and linear-fill sensitivities are scenarios, not confidence bounds. Raster, pattern, alignment, slip and local bearing can dominate.";
const historical="On 58 reported cases in four studies, 18 were softer than shell-only and 11 stiffer than linear-fill. 15 fell outside the wider scenarios. Nominal stiffness error reached 83%. No printer-specific probability.";
const spanNote="Local support, indentation and clamping can dominate short spans. Confirm actual fixture motion.";
const small=(L:number,deflection:number,strain:number)=>Number.isFinite(deflection)&&deflection<=.05*L && strain<=.02;

type Motion={rigidity:Range;shear?:Range;far:number};
function motion(L:number,three:boolean,{rigidity:[low,high],shear,far}:Motion){
  const lever=three?L/4:L;
  const unit=L**3/(three?48:3);
  const bend:Range=[unit/high,unit/low];
  const shearMotion:Range=shear?[lever/shear[1],lever/shear[0]]:[0,0];
  const travel:Range=[bend[0]+shearMotion[0],bend[1]+shearMotion[1]];
  return {bend,shearMotion,travel,peakStrain:lever*far/low};
}
const scale=([a,b]:Range,f:number):Range=>[f*a,f*b];
const invert=([a,b]:Range):Range=>[1/b,1/a];

/** Inverse design when the grade has no matching flexural measurement.
 * k = F/delta is a fixture-level requirement, including contact and shear.
 * Do not turn a tensile, DMA or molded reference into a bending prediction. */
export function sectionDemand(q:PrintedLoad) {
  const {span_mm:L,width_mm:b,thickness_mm:h,force_n:F,travel_limit_mm:t,fixture="cantilever"}=q;
  const three=fixture==="three_point";
  const lever=three?L/4:L, coefficient=L**3/(three?48:3);
  const {printed,nominal,linear,hollow,solid}=construction(q.printed??{infill_percent:100},q.axis,b,h);
  const review=conditions(q,q.printed?.measured_core);
  const requirements={fixture,span_mm:L,width_mm:b,thickness_mm:h,grade:q.grade,axis:q.axis,printed,
    ...(review.length?{condition_review:review.map(item=>"measured core "+item)}:{}),
    ...(F?{force_n:F,moment_n_mm:F*lever}:{}),...(t?{travel_limit_mm:t}:{}),
    ...(F&&t?{minimum_secant_n_per_mm:F/t}:{})};
  const stop=(limits:string)=>({...requirements,limits});
  if(!F||!t)return stop("Supply load and travel limit to size the section independently of its material.");
  const far=Math.max(nominal.y,h-nominal.y);
  const strain=t*lever*far/coefficient;
  if(L<4*h||!small(L,t,strain))return stop("Use the fixture stiffness target directly. Section too short or travel too large for a small-rotation inversion.");
  const k=F/t;
  const ei=k*coefficient;
  const flex={...requirements,bending_only_ei_n_mm2:ei,
    bending_only_control_mpa:ei/nominal.i,
    ...(!solid?{alternative_controls_mpa:{shell:hollow.i>0?ei/hollow.i:null,linear:ei/linear.i}}:{})};
  const limits="Demand, not material evidence. Small-displacement, perfect bonding, no support indentation. Check the complete part at the requested load and dwell.";
  if(q.printed?.shear){
    const known=q.printed.shear;
    const review=conditions(q,known);
    if(review.length)return {...flex,limits,shear_excluded:review};
    const [lo,hi]=ordered(known.rigidity_n);
    const withShear=(K:number)=>{
      const remaining=t-F*lever/K;
      return remaining>0?F*coefficient/(remaining*nominal.i):null;
    };
    return {...flex,limits,shear:known,with_shear_control_mpa:[withShear(hi),withShear(lo)],
      note:"Null means supplied shear alone uses the full stroke or more. No finite bending stiffness suffices in that case."};
  }
  const [lo,hi]=shearRatio(q);
  const withShear=(ratio:number)=>ei/nominal.i+k*lever/(ratio*nominal.shearArea);
  return {...flex,limits,assumed_g_over_e:[lo,hi],with_shear_control_mpa:[withShear(hi),withShear(lo)],
    note:"Sensitivity for the nominal construction only. The assumed shear ratios are not measured limits."};
}

export function measuredBeam(q:PrintedLoad,c:MeasuredSection) {
  const {span_mm:L,width_mm:b,thickness_mm:h,force_n:F,travel_limit_mm:target,fixture="cantilever"}=q;
  const three=fixture==="three_point";
  const evidence=[{...c,status:"measured_section" as const}];
  const base={grade:q.grade,axis:q.axis,span_mm:L,width_mm:b,thickness_mm:h,fixture,evidence};
  if(b!==c.width_mm || h!==c.thickness_mm || q.axis!==c.axis)
    return {...base,status:"unknown" as const,next:"Use the measured width, thickness and orientation. EI and kGA describe a section, not a material."};
  if(c.test && (fixture!==c.test.fixture || L<Math.min(...c.test.spans_mm) || L>Math.max(...c.test.spans_mm)))
    return {...base,status:"unknown" as const,next:"Keep the recorded fixture and dwell. Choose a span within the tested spacings."};
  if(L<4*h)return {...base,status:"unknown" as const,next:spanNote};
  const rigidity=ordered(c.ei_n_mm2),shear=c.kga_n?ordered(c.kga_n):undefined;
  const response=motion(L,three,{rigidity,shear,far:h/2});
  const note=conditions(q,c);
  const stiffness=invert(response.travel);
  const limits="Outer sensitivity over marginal intervals. Endpoint pairs need not be feasible together. Same uniform symmetric build, load regime, rate and dwell. Fixture movement excluded. "+
    (shear?"Bending plus measured shear.":"Bending only. Total travel is unresolved without kGA.")+(L<16*h?" "+spanNote:"");
  // At fixed load the softest shear stiffness maximises V/kGA. At a
  // prescribed stroke use the stiffest bending and softest shear together:
  // gamma = target / (kGA * bending_compliance + lever) / force_divisor.
  const gamma=shear?(F===undefined?target!/(shear[0]*response.bend[0]+(three?L/4:L)):F/shear[0])/(three?2:1):undefined;
  if(gamma!==undefined && gamma>.05)
    return {...base,status:"unknown" as const,next:"Effective shear strain exceeds the 5% linear screen. Use measured travel at this load."};
  // At a fixed stroke curvature peaks for soft bending with stiff shear.
  // Force and curvature per unit force cannot vary independently.
  const maxBendingStrain = response.peakStrain * (F ?? target!/(response.bend[1]+response.shearMotion[0]));
  const common={...base,max_bending_strain:maxBendingStrain,...(gamma===undefined?{}:{max_effective_shear_strain:gamma}),rigidity_range_n_mm2:rigidity,...(shear?{stiffness_n_mm:stiffness}:{bending_stiffness_n_mm:stiffness}),
    limits,...(note.length?{condition_review:note}:{}),
    ...(!q.exposure||!q.treatment||!c.exposure||!c.treatment?{assumption:"Unspecified exposure and heat treatment default to indoor and as printed."}:{}),
    ...(c.test?{method:"section_interpolation",scope:"Assume linear response from zero to the test load at the recorded dwell, within the tested span range."}:{})};
  const status="estimate" as const;
  const worst=F??target!*stiffness[1];
  if(c.test&&worst>c.test.force_n*(1+1e-8))
    return {...base,status:"unknown" as const,next:"Force exceeds the recorded loading range. Use a smaller load or stroke."};
  if(!small(L,F===undefined?target!:F*response.travel[1],maxBendingStrain))
    return {...base,status:"unknown" as const,next:"Outside the linear screen. Use the measured load response for this stroke."};
  if(F===undefined)return {...common,status,travel_mm:[target,target],
    ...(shear?{force_at_travel_n:scale(stiffness,target!)}:
      {bending_only_force_n:scale(stiffness,target!),next:"Shear compliance is unresolved. Bending alone gives an upper force scenario."})};
  const [lo,hi]=scale(response.travel,F);
  return {...common,status,force_n:F,bending_range_mm:scale(response.bend,F),
    ...(shear?{shear_mm:scale(response.shearMotion,F),travel_mm:[lo,hi]}:{}),
    ...(target===undefined?{}:{comparison:{limit_mm:target,
      relation:note.length?"check_conditions":lo>target?"exceeds_inputs":!shear?"shear_unresolved":hi<=target?(c.test?"within_scenarios":"within_inputs"):"depends_on_inputs",
      ...(!shear || note.length || (lo<=target&&target<hi)?{optional_test:"section"}:{})}})};
}

export function printedBeam<T extends SectionData>(q:PrintedLoad,stock:T,layers?:{skin:SectionData;core:SectionData;shear:Range}){
  const layerShear=layers?.shear;
  const {width_mm:b,thickness_mm:h,span_mm:L,force_n:F,travel_limit_mm:limit,fixture="cantilever"}=q;
  const p=q.printed??{infill_percent:100};
  const {printed,nominal,hollow,linear,solid}=construction(p,q.axis,b,h);
  const three=fixture==="three_point";
  const kga=p.shear?ordered(p.shear.rigidity_n):undefined;
  const sparseRefCond=stock.conditioning??stock.evidence?.representative_conditioning??"";
  const sparseRefMatch=/\b([1-9]\d?)\s*%\s*(?:grid|gyroid|rectilinear|cubic|triangle|hexagonal|infill)\b/i.exec(sparseRefCond);
  const sparseRefWarning=q.printed && q.printed.infill_percent<100 && sparseRefMatch && Number(sparseRefMatch[1])<100
    ? [`reference modulus is from an already-infilled specimen (${sparseRefMatch[1]}% infill); applying sparse infill scaling double-counts porosity — supply a 100% dense control`]
    : [];
  const damp=(layers?[layers.skin,layers.core]:[stock]).some(s=>(s.room_humidity??s.evidence?.room_humidity)==="not_measured");
  const humidity="No damp test for this nylon. Published nylons lose up to "+DAMP_NYLON+"x of their dried stiffness when damp. Keep the part dry in service, or test one at room humidity.";
  const review=[...conditions(q,p.dense_control),...conditions(q,p.shear),
    ...conditions(q,p.measured_core).map(item=>"measured core "+item),...sparseRefWarning];
  const point=stock.low===stock.high;
  const one=stock.evidence?.basis==="family"&&stock.evidence.coverage!=="multiple_formulations";
  const short=L<16*h;
  const basic={width_mm:b,thickness_mm:h,span_mm:L,fixture,printed,evidence:[stock],
    ...(damp&&(F===undefined||limit===undefined)?{humidity}:{}),
    ...(F!==undefined?{force_n:F}:{}),...(review.length?{condition_review:review}:{}),
    ...([p.dense_control,p.shear,p.measured_core].some(c=>c&&(!c.exposure||!c.treatment||!q.exposure||!q.treatment))?
       {assumption:"Unspecified exposure and heat treatment default to indoor and as printed."}:{}),
    sensitivity:[point?"Point prediction only. No documented spread for the solid control.":"Solid input spread only.",
      one?"One analogue formulation. Between-brand variability is unknown.":"",
      solid?"Uniform or shell-filled section.":"Quadratic core for nominal EI. Each travel range includes the stated shear cases."].filter(Boolean).join(" ")};
  const unavailable=(next:string)=>({...basic,status:"unknown" as const,next,optional_test:"section"});
  if(L<4*h)return unavailable(spanNote);
  const ratios=shearRatio(q,stock.evidence?.polymer);
  function model(s:typeof nominal){
    const far=Math.max(s.y,h-s.y);
    const rigidity:Range=[stock.low*s.i,stock.high*s.i];
    const shear:Range=kga??layerShear??[stock.low*s.shearArea*ratios[0],stock.high*s.shearArea*ratios[1]];
    return {far,rigidity,shear,...motion(L,three,{rigidity,shear,far})};
  }
  const a=model(nominal);
  if(!(a.rigidity[0]>0)||!Number.isFinite(a.travel[1]))return unavailable("No connected section. Resolve webs and core.");
  const D=nominal.i*stock.modulus_mpa;
  const stiffness=invert(a.travel);
  const warning=printed.basis==="assumed_paths"||!solid||short||one||point||review.length>0||!!layerShear;
  const limits=[screenLimits,...(!q.printed&&!layerShear?
    ["No construction supplied. Assumes a uniform solid section. Use the sliced walls, skins and infill for a printed part."]:[]),...(!solid?[sparseNote]:[]),...(short?[spanNote]:[]),
    kga?"Supplied effective shear rigidity.":referenceNote,
    three?"Small rotations at two ideal supports.":"Dead tip load. Travel integrates rotation and shear together. Stiffness and bending_only_mm use the initial slope."].join(" ");
  // Use the same equations on both sides of the old 5% switch. Changing
  // the presentation at large travel must never change the mechanics.
  const cache=new Map<string,ReturnType<typeof tipResponse>>();
  function solve(rigidity:number,shear:number,far:number){
    if(!(rigidity>0&&shear>0))return;
    if(three){
      const bending=L**3/(48*rigidity),slip=L/(4*shear);
      const force=F??limit!/(bending+slip);
      const y=force*(bending+slip),strain=force*L*far/(4*rigidity);
      if(!small(L,y,strain)||force/(2*shear)>.05)return;
      return {force_n:force,travel_mm:y,shear_mm:force*slip,root_strain:strain};
    }
    const key=[rigidity,shear,far].join(":");
    if(!cache.has(key))cache.set(key,tipResponse(L,rigidity,shear,far,F,F===undefined?limit:undefined));
    const result=cache.get(key);
    if(result&&result.root_strain<=.02)return result;
  }
  const soft=solve(a.rigidity[0],a.shear[0],a.far);
  const stiff=solve(a.rigidity[1],a.shear[1],a.far);
  if(!soft||!stiff)return unavailable(three?
    "Outside small three-point motion or the linear strain screen. Use measured travel.":
    "Outside the finite-rotation or strain model. Use measured section response.");
  // An explicit kGA interval is independent of the control modulus.
  // Stiff bending with soft shear can exceed the shear limit at a given
  // stroke, while soft bending with stiff shear concentrates curvature.
  // Do not form those combinations when G is derived from the same E.
  function mixed(c:ReturnType<typeof model>) {
    if (!kga || kga[0]===kga[1] || c.rigidity[0]===c.rigidity[1]) return [];
    const highShearStrain=solve(c.rigidity[1],kga[0],c.far);
    const highBendingStrain=solve(c.rigidity[0],kga[1],c.far);
    return highShearStrain && highBendingStrain ? [highShearStrain,highBendingStrain] : undefined;
  }
  const corners=mixed(a);
  if(!corners)return unavailable("A combination of the independent bending and shear inputs exceeds the strain or rotation screen. Use measured section response.");
  const travel:Range=[stiff.travel_mm,soft.travel_mm];
  const forces:Range=[soft.force_n,stiff.force_n];
  const finite=!three&&Math.max(...travel)>.05*L;
  const finite_rotation=finite?{status:"screen",bounds:[soft,stiff],force_n:forces,travel_mm:travel,
    max_root_strain:Math.max(soft.root_strain,stiff.root_strain,...corners.map(r=>r.root_strain)),
    limits:"Geometric nonlinearity and shear with constant elastic EI and kGA. Free horizontal tip slip. Screen limited to 2% bending strain and 5% shear strain, not material allowables."}:undefined;
  // Evaluate the same boundary conditions with weak and stiff core
  // hypotheses. With apparent flexural data, bending alone is also a
  // possible interpretation. Keep it separate from a measured kGA.
  const values=[soft,stiff,...corners];
  let open=false;
  for(const s of solid?[nominal]:[nominal,hollow,linear]){
    const c=model(s);
    const softK=kga||layerShear?c.shear[0]:Math.min(c.shear[0],stock.low*ratios[0]*s.weakArea);
    const stiffK=kga?c.shear[1]:Infinity;
    const weak=solve(c.rigidity[0],softK,c.far);
    const strong=solve(c.rigidity[1],stiffK,c.far);
    if(!weak||!strong || (s!==nominal && !mixed(c)))open=true;
    if(weak)values.push(weak);
    if(strong)values.push(strong);
  }
  const notes=open?{open_end:"A core or web-only scenario is disconnected, unresolved or beyond this model."}:{};
  const common={...basic,...notes,...(!solid?{model_check:historical}:{}),status:"estimate" as const,
    rigidity_n_mm2:D,rigidity_range_n_mm2:a.rigidity,stiffness_n_mm:stiffness,
    ...(finite_rotation?{finite_rotation,...rootStress()}:{}),
    ...(p.shear?{shear:p.shear}:layerShear?{shear_scenario:{kga_n:layerShear,
      basis:"Integrated layer shear using directional G/E sensitivity at the end values of each flexural input."}}:
      {shear_scenario:{g_over_e:ratios,kga_n:a.shear,
        basis:"Assumed directional sensitivity. Nominal core scales both E and G. The wider envelope includes web-only shear and bending alone."}}),limits};
  // Root bending stress at the solved shape. It stays available at large
  // rotation, where the load's lever arm shortens.
  function rootStress(){
    const at=(r:NonNullable<ReturnType<typeof solve>>,E:number)=>r.root_strain*E;
    // The equivalent modulus gives EI, but the outer fibre is made of the skin.
    const skin=layers?.skin??stock;
    const range=[at(soft!,skin.low),at(stiff!,skin.high)].sort((x,y)=>x-y) as Range;
    return {nominal_skin_stress_mpa:range[1],nominal_skin_stress_range_mpa:range};
  }
  if(F===undefined)return {...common,travel_mm:[limit,limit],force_at_travel_n:forces,
    ...rootStress(),
    scenario_force_n:open?[null,null]:[Math.min(...values.map(r=>r.force_n)),Math.max(...values.map(r=>r.force_n))],
    basis:"Elastic force at stroke. No failure load."};
  const moment=F*(three?L/4:L);
  const unit=F*L**3/(three?48:3);
  const lo=Math.min(...values.map(r=>r.travel_mm)),hi=open?null:Math.max(...values.map(r=>r.travel_mm));
  const comparison=limit===undefined?undefined:{
    limit_mm:limit,relation:review.length?"check_conditions":
      lo>limit?(!warning&&!finite?"exceeds_inputs":"exceeds_scenarios"):open?"depends_on_inputs":
      damp&&hi!==null&&hi<=limit&&hi*DAMP_NYLON>limit?"check_conditions":
      hi!==null&&hi<=limit?(!warning&&!finite?"within_inputs":"within_scenarios"):"depends_on_inputs",
    ...(damp?{humidity}:{}),
    ...(warning||finite||hi===null||hi>=.8*limit?{optional_test:layerShear?"engineering":solid&&!three?"bend":"section",
      reason:"A measured bending response on this exact section could change the choice."}:{}),
    ...(solid&&!three&&!kga&&!finite?{required_ei_n_mm2:unit/limit,
      ...(!layerShear?{minimum_bending_modulus_mpa:unit/(limit*nominal.i)}:{}),
      ...(limit<=.05*L&&hi!==null?{width_at_limit_mm:[b*F*a.bend[0]/limit,b*F*a.travel[1]/limit]}:{}),
      sizing_basis:"Initial slopes. Minimum EI and modulus exclude shear. Width range includes a shear scenario. Fixed depths, proportions and paths."}:{}),
    basis:kga?"Core scenarios plus supplied kGA.":"Scenario envelope includes bending alone and alternative shear response. No acceptance guarantee."};
  const shearTravel=[stiff.shear_mm,soft.shear_mm].sort((x,y)=>x-y);
  const bendTravel=[stiff.travel_mm-stiff.shear_mm,soft.travel_mm-soft.shear_mm].sort((x,y)=>x-y);
  return {...common,...(!finite?{bending_only_mm:unit/D,outer_strain:moment*a.far/D,
      nominal_skin_stress_mpa:moment*a.far/D*(layers?.skin.modulus_mpa??stock.modulus_mpa),
      ...(!point?{outer_strain_range:scale(invert(a.rigidity),moment*a.far),
        nominal_skin_stress_range_mpa:[moment*a.far/nominal.i,moment*a.far/nominal.i]}:{})}:{}),
    components:[stiff,soft].map(r=>({travel_mm:r.travel_mm,bending_mm:r.travel_mm-r.shear_mm,shear_mm:r.shear_mm})),
    bending_range_mm:bendTravel,...(!point?{sensitivity_mm:travel}:{}),shear_mm:shearTravel,travel_mm:travel,
    core_sensitivity_mm:[lo,hi],...(comparison?{comparison}:{})};
}


