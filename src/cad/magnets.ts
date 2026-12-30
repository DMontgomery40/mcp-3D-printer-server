import {type Face,poleForceN} from "./poles.js";

// K&J Specifications, residual induction in tesla (1 kG = 0.1 T).
const grades={
  // N33 and N55 come from Arnold and Ohama instead. Temperature suffixes
  // are specific grades, not a service-temperature guarantee.
  N33:[1.13,1.17],N55:[1.47,1.53],
  N33H:[1.14,1.17],N42M:[1.30,1.33],N42H:[1.30,1.33],
  N48M:[1.36,1.42],N48H:[1.36,1.42],N52M:[1.43,1.48],
  N35:[1.17,1.21],N38:[1.22,1.26],N40:[1.26,1.29],N42:[1.30,1.32],
  N45:[1.33,1.37],N48:[1.38,1.42],N50:[1.41,1.45],N52:[1.45,1.48],
} as const;
type Load={normal_n?:number;tangent_n?:number;moment_nmm?:number;row_spacing_mm?:number;mu?:number;factor?:number};
type PullTest={source:string;conditions:string;temperature_c?:number;points:{gap_mm:number;readings_n:number[]}[]};
type Magnet=Face&{
  thickness_mm:number;mate:"identical"|"steel";grade?:string;br_t?:number;sites?:number;
  cover_mm?:number;mate_cover_mm?:number;clearance_mm?:number;
  offset_x_mm?:number;offset_y_mm?:number;service_c?:number;rated_c?:number;
  load?:Load;test?:PullTest;
  install?:"enclose"|"after";layer_mm?:number;xy_allowance_mm?:number;top_allowance_mm?:number;
};
const number=(minimum:number,maximum:number,description?:string)=>({type:"number",minimum,maximum,...(description?{description}:{})});
const object=(properties:Record<string,unknown>,required:string[]=[])=>({type:"object" as const,properties,required,additionalProperties:false});
const dimension=number(0.1,500), distance=number(0,1000), force=number(0,1e8);
const text={type:"string",maxLength:256,pattern:"\\S"};
export const magnetInput={...object({
  diameter_mm:dimension,width_mm:dimension,length_mm:dimension,thickness_mm:dimension,
  mate:{type:"string",enum:["identical","steel"],description:"Through-thickness, parallel, attracting face pair or a broad soft steel target."},
  grade:{type:"string",pattern:"^[Nn]\\d{2}(?:M|H|SH|UH|EH|AH)?$",description:"NdFeB. Use br_t for other materials or the supplier value."},
  br_t:number(.01,2,"Remanence at the actual temperature. Do not use surface field."),
  sites:{type:"integer",minimum:1,maximum:1000},cover_mm:distance,mate_cover_mm:distance,
  clearance_mm:number(0,1000,"All other separation including recess, bond-line on the face, and air. Include any seating play in a worst case."),
  offset_x_mm:number(-1000,1000),offset_y_mm:number(-1000,1000),
  service_c:number(-273,1500),rated_c:number(-273,1500,"Manufacturer's qualified operating limit in this geometry."),
  load:{...object({normal_n:force,tangent_n:force,moment_nmm:force,row_spacing_mm:number(.01,1e6),
    mu:number(0,10,"Static friction at the exterior mating surfaces."),factor:number(1,1000)}),
    description:"Positive separating force, in-plane force and overturning moment about the centroid. For a moment use two equally populated rigid rows, specifying their perpendicular spacing. Include all lever arms once."},
  test:{...object({source:text,conditions:text,temperature_c:number(-273,1500,"Measured specimen temperature. Match service_c to use the readings."),points:{type:"array",minItems:1,maxItems:64,
    items:object({gap_mm:distance,readings_n:{type:"array",items:force,minItems:1,maxItems:128}},["gap_mm","readings_n"]) }},
    ["source","conditions","points"]),description:"Actual axial pull per site on this stock, mate and setup at zero offset, increasing total gaps. Use all repeats. Use a single point for a one-gap test."},
  install:{type:"string",enum:["enclose","after"]},layer_mm:number(.02,2),
  xy_allowance_mm:number(-5,10,"Total added to diameter or each plan dimension. Use a matching hole calibration."),
  top_allowance_mm:number(0,10,"Extra cavity depth including retention method and vertical errors."),
},["mate","thickness_mm"]),
description:"Use diameter or width and length. Axial disc or block screen. Add both covers plus clearance. Sites count pairs or magnets facing steel. Choose install to draft a pocket. No pause for after-print assembly."};

function observed(test:PullTest,gap:number) {
  const list=test.points.map(({gap_mm:g,readings_n:q},i)=>{
    if(i&&g<=test.points[i-1].gap_mm)throw new Error("Use increasing gaps, with all repeats at one gap together.");
    return {g,min:Math.min(...q),max:Math.max(...q)};
  });
  for(const [i,hi] of list.entries()){
    if(Math.abs(gap-hi.g)<1e-8)return {range:[hi.min,hi.max],basis:"measured"};
    if(gap<hi.g){
      if(!i)return;
      const lo=list[i-1],a=(gap-lo.g)/(hi.g-lo.g);
      // Axial pull vs gap is strictly convex and decreasing, so a straight
      // secant chord overpredicts intermediate pull. Bound the lower limit
      // conservatively by the wider measured gap and the upper limit by the
      // convex linear chord.
      const chordMax=lo.max+a*(hi.max-lo.max);
      return {range:[Math.min(lo.min,hi.min),Math.max(hi.max,chordMax)],basis:"measured-interpolation"};
    }
  }
}

function dimensions(q:Magnet):Face {
  if("diameter_mm" in q && !("width_mm" in q || "length_mm" in q))return {diameter_mm:q.diameter_mm};
  if(!("diameter_mm" in q)&&"width_mm" in q&&"length_mm" in q)return {width_mm:q.width_mm,length_mm:q.length_mm};
  throw new Error("Use diameter_mm for a disc, or width_mm and length_mm for a block.");
}
function pocket(q:Magnet,face:Face,limits:string[]){
  if(!q.install)return;
  const enclosed=q.install==="enclose";
  const pitch=q.layer_mm??.2,xy=q.xy_allowance_mm??.25;
  const shape="diameter_mm" in face?{diameter_mm:face.diameter_mm+xy}:
    {width_mm:face.width_mm+xy,length_mm:face.length_mm+xy};
  if(Object.values(shape).some(x=>x<=0))throw new Error("The allowance removes the entire pocket.");
  const depth=q.thickness_mm+(q.top_allowance_mm??(enclosed?Math.max(.2,pitch):0));
  const depth_mm=enclosed?Math.ceil(depth/pitch-1e-9)*pitch:depth;
  if(q.xy_allowance_mm===undefined)limits.push("The 0.25 mm total XY allowance is a trial fit. Measure the part and an opening in this process.");
  if(xy<0)limits.push("Interference can chip magnets. Check stress and retention with the actual wall and material.");
  if(enclosed){
    if(depth_mm<=q.thickness_mm+1e-8)limits.push("No recess for Z error, adhesive or nozzle clearance. Increase depth or assemble after cooling.");
    if(!q.layer_mm)limits.push("Nominal 0.2 mm layers assumed for pocket sizing. Placement comes from the actual slice.");
    limits.push("Check the insert's actual heat exposure and the unsupported roof. A chamber or bed setpoint alone cannot predict insert temperature.");
  }
  return {...shape,depth_mm,headroom_mm:depth_mm-q.thickness_mm,xy_allowance_mm:xy,
    method:enclosed?"Declare the pocket on project_3mf. Use the last open layer in the slice. Check polarity, secure below the nozzle path against pickup, and inspect before resume.":
      "Fit after cooling. Mark the mating faces, check polarity, and retain with a cap, key or a compatible bond. No layer pause."};
}

function resist(load:Load,sites:number,perSite:number){
  const safety=load.factor??1;
  const moment=load.moment_nmm??0;
  if(moment && (!load.row_spacing_mm||sites%2!==0))throw new Error("An overturning moment needs two equal rows of sites and row_spacing_mm.");
  const opening=(safety/sites)*((load.normal_n??0)+(moment?2*moment/load.row_spacing_mm!:0));
  const slide=(safety/sites)*(load.tangent_n??0);
  const reserve=Math.max(0,perSite-opening);
  const minimum_mu=slide?(reserve>0?slide/reserve:undefined):0;
  const required=slide?(load.mu?opening+slide/load.mu:undefined):opening;
  const tie=required!==undefined&&Math.abs(perSite-required)<=64*Number.EPSILON*Math.max(perSite,required);
  const result=slide>0&&(reserve===0||load.mu===0)?"shortfall":
      tie?"at-limit":perSite<opening?"shortfall":
      required===undefined?"needs-friction":perSite>required?"within-estimate":"shortfall";
  return {factor:safety,per_site_opening_n:opening,per_site_slide_n:slide,
    ...(required!==undefined?{per_site_required_n:required}:{}),
    ...(minimum_mu!==undefined?{minimum_mu}:{}),result,
    ...(slide?{shear:"Use a lip, boss or rail to carry shear if friction is uncertain. Count only the residual demand here."}:{}),
    assumption:moment?"Rigid equal rows, worst row demand and equal shear. Check housing peel and retention separately.":
      "Equal load sharing, no prying moment. Recheck eccentric loads and local retention."};
}

// Arnold's 151021 catalogue: 80 °C for plain grades up to N50, 60 °C for
// plain N52 and N55, then by suffix. A thin disc can demagnetize sooner.
export const nominalGradeMaxC=(grade?:string)=>{
  // An unknown grade can be as weak as N52.
  if(!grade)return 60;
  const name=grade.toUpperCase();
  if(/^N5[2-9]$/.test(name))return 60;
  const suffix=name.replace(/^N\d{2}/,"");
  return ({ "":80, M:100, H:120, SH:150, UH:180, EH:200, AH:220 } as Record<string,number>)[suffix]??80;
};

// Every site must be suitable. A low supplied remanence may describe a
// different magnet material. Never infer a temperature rating from a pull test.
export function temperatureIssue(service:number|undefined,rated:number|undefined,stock:{grade?:string;br_t?:number}[]){
  if(service===undefined)return;
  const nd=stock.filter(s=>s.br_t===undefined||s.br_t>=1);
  if(nd.length&&service>310)return "Service exceeds the approximate 310 °C NdFeB Curie point. No holding force is established.";
  const ceiling=rated??Math.min(...nd.map(s=>nominalGradeMaxC(s.grade)));
  if(service>ceiling)return `Service at ${service} °C exceeds the ${rated===undefined?"nominal NdFeB":"supplied magnet"} temperature rating of ${ceiling} °C. No usable holding force is established.`;
}

// A real steel face never reaches the ideal image force at contact: plating,
// roughness and saturation act like extra air. Fitted so that all twelve
// supermagnete.de steel ratings checked, 5x3 to 30x10 mm in N42 and N45, come
// out at or above this estimate. Their equivalent gap grows from 0.10 mm at
// 6 mm diameter to 0.33 mm at 30 mm. The ideal formula reads 23-34% high.
const steelGap=(face:Face)=>{
  const d="diameter_mm" in face?face.diameter_mm:Math.sqrt(4*face.width_mm*face.length_mm/Math.PI);
  return .07+.012*d;
};

// Br falls reversibly with heat: 0.12% per °C, 0.15% for N55 (Arnold). The
// strong end stays at room temperature because release happens there too.
export function remanence(q:{grade?:string;br_t?:number;service_c?:number}){
  if(q.br_t!==undefined&&q.grade)throw new Error("Choose br_t or a grade.");
  const named=q.grade?.toUpperCase();
  const grade=named&&Object.prototype.hasOwnProperty.call(grades,named)?named as keyof typeof grades:undefined;
  const listed=grade&&grades[grade];
  const room:readonly [number,number]=q.br_t?[q.br_t,q.br_t]:listed||[1.17,1.48];
  const warm=q.br_t?0:Math.max(0,(q.service_c??20)-20);
  const br:readonly [number,number]=[room[0]*Math.max(0,1-(grade==="N55"?.0015:.0012)*warm),room[1]];
  return {br,listed,grade,basis:q.br_t?"specified-remanence":listed?"nominal-grade":"assumed-NdFeB-range"};
}

export function magnet(q:Magnet){
  const face=dimensions(q),steel=q.mate==="steel",sites=q.sites??1;
  const gap=(q.cover_mm??0)+(q.mate_cover_mm??0)+(q.clearance_mm??0);
  const dx=q.offset_x_mm??0,dy=q.offset_y_mm??0;
  if(steel&&(dx||dy))throw new Error("An infinite steel face has no alignment centre. Test finite edges in the real setup.");
  const {br,listed,grade,basis}=remanence(q);
  const limits:string[]=[];
  if(q.cover_mm===undefined&&q.mate_cover_mm===undefined&&q.clearance_mm===undefined)limits.push("Assumes bare faces in contact. Include the actual skins, seating recess and slack before sizing the joint.");
  const sample=q.test?observed(q.test,gap):undefined;
  const matched=q.service_c===undefined?(q.test?.temperature_c??20)===20:q.test?.temperature_c===q.service_c;
  const local=dx||dy||!matched?undefined:sample;
  if(q.test&&!local)limits.push(!matched?"Test temperature is missing or differs from service. Using pole estimate.":
    dx||dy?"A normal test at zero offset cannot predict this offset. Using pole estimate.":
    "Outside the measured gaps. Using pole estimate without extrapolating the test.");
  // Image magnet in a plane with infinite permeability. The reflected
  // pole sits just as far behind the plane. Count one real magnet.
  const allowance=steel?steelGap(face):0;
  const pull=(b:number,g:number)=>poleForceN(face,q.thickness_mm,steel?g*2:g,b,dx,dy);
  const per_site_n=local?.range??br.map(b=>pull(b,gap+allowance)).sort((a,b)=>a-b);
  if(!local){
    if(!q.br_t&&!listed)limits.push("No matched remanence. This N35 to N52 comparison is illustrative and cannot bound ungraded stock.");
    if(steel)limits.push("Thick, flat, bare mild steel. Includes a "+allowance.toFixed(2)+" mm contact allowance fitted to published pull ratings. Thin, weakly magnetic, painted or saturated steel can hold much less. Include any coating in the gap.");
    if(!q.br_t)limits.push(q.service_c!==undefined&&q.service_c>20?
      "The weak end is reduced for the reversible loss at "+q.service_c+" °C. Permanent loss needs the supplier curve for this shape.":
      "Room-temperature grade range. Check the supplier curve at the actual temperature.");
    limits.push("Uniform through-thickness magnetization with parallel faces. Check actual axial pull at this gap before relying on it.");
    if(!steel&&gap<.5)limits.push("Ideal bare faces. It matches laboratory pulls of 3 mm pairs within 8%. Makers rate plated pairs in contact about the same as one magnet on thick steel, which can be a quarter lower.");
    if(dx||dy)limits.push("This is only the axial component. Use coupling for lateral forces, adjacent magnets and yaw.");
  }else{
    limits.push("Observed min to max within the supplied setup. This does not bound future parts.");
    if(local.basis==="measured-interpolation")limits.push("Convex magnetic decay lies below the linear chord; the lower bound uses the wider measured gap and the upper bound uses the chord. Measure at the working distance for tighter bounds.");
  }
  if(sites>1)limits.push("Isolated sites. Nearby magnets and steel can redirect flux. Verify the full array.");
  const over=temperatureIssue(q.service_c,q.rated_c,[q]);
  if(over)limits.push(over);
  else if(q.service_c!==undefined&&q.rated_c===undefined)limits.push("Check the temperature limit for this shape, grade and load line.");
  const parts=sites*(steel?1:2);
  const available=Math.max(0,per_site_n[0]);
  if(!available)limits.push("No usable closing force at this offset. Check alignment, polarity and face coverage.");
  const demand=q.load?resist(q.load,sites,available):undefined;
  if(demand&&over)demand.result="outside-temperature-rating";
  if(demand?.result==="at-limit")limits.push("The magnetic joint has no positive holding margin at the specified load.");
  const fit=pocket(q,face,limits);
  if(fit&&fit.headroom_mm>1e-8)limits.push("Pocket headroom can increase the gap. Include any unfilled recess on both sides in clearance_mm. The estimate uses the declared separation only.");
  return {status:"magnet",mate:q.mate,sites,parts,gap_mm:gap,
    basis:local?.basis??basis,
    ...(!local?{br_t:br,source:q.br_t?"User-supplied remanence":grade==="N33"?"Arnold Magnetic Technologies, sintered NdFeB N33, 151021":
        grade==="N55"?"Ohama Magnet, spec-magnet10, N55":"https://www.kjmagnetics.com/specs.asp",
      ...(steel?{steel_allowance_mm:allowance,ideal_contact_n:br.map(b=>pull(b,gap)).sort((a,b)=>a-b)}:{})}:{source:q.test!.source,conditions:q.test!.conditions}),
    per_site_n,...(over?{outside_temperature_rating:true}:{available_normal_n:available*sites}),
    ...(demand?{demand}:{}),...(fit?{pocket:fit}:{}),
    polarity:steel?"Confirm the mating surface attracts the magnet.":"Mark opposite poles on facing sides and test each pair before capture.",
    limits};
}
