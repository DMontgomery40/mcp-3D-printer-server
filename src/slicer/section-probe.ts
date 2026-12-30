/** Optional mechanics check on the *returned* slice, isolated from print settings.
 * Integrate axial extrusion volume in short sections of a straight member.
 * Loading is normal to the bed. All coordinates use the final bed frame. */
import { createHash } from "node:crypto";
import { inspectSafe3mfFile, readBoundedPrintFile } from "../safety/archive.js";
import { projectedE } from "../cad/response.js";
import { readDeposition } from "./deposition.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";

type Stiffness={tool:number; grade:string; modulus_mpa:[number,number]; source:string;
  road_axes?:{across_over_along:number;shear_over_along:number;nu12:number}};
function factor(axes:Stiffness["road_axes"],cos2:number){
  return axes ? projectedE({along_mpa:1,across_mpa:axes.across_over_along,
    shear_in_plane_mpa:axes.shear_over_along,nu12:axes.nu12},cos2) : 1;
}
type Probe={window_mm?:[number,number,number,number]; axis?:"x"|"y"; object_id?:number;
  fixture?:"three_point"|"clamp_min"|"clamp_max"; force_n?:number; materials?:Stiffness[]};
const label={type:"string",minLength:1,maxLength:240,pattern:"\\S"};
export const sectionProbeInput={
  type:"object",additionalProperties:false,
  description:"Optional read-only slice analysis. {} lists object centerline extents and 0-based tool volumes. For a straight member give window_mm [xmin,ymin,xmax,ymax] in bed coordinates and axis x/y. Window length on that axis is the span. For a normal-to-bed load add fixture, force_n and per-tool directional modulus ranges with sources.",
  properties:{
    window_mm:{type:"array",minItems:4,maxItems:4,items:{type:"number",minimum:-10000,maximum:10000}},
    axis:{type:"string",enum:["x","y"]},object_id:{type:"integer",minimum:0,maximum:2147483647},
    fixture:{type:"string",enum:["three_point","clamp_min","clamp_max"]},force_n:{type:"number",exclusiveMinimum:0,maximum:1e7},
    materials:{type:"array",minItems:1,maxItems:32,items:{type:"object",additionalProperties:false,
      required:["tool","grade","source","modulus_mpa"],properties:{tool:{type:"integer",minimum:0,maximum:255},
        grade:label,source:label,
        road_axes:{type:"object",additionalProperties:false,
          description:"Optional measured in-plane orthotropy. Set modulus_mpa to the along-road range. Ratios E2/E1, G12/E1 and major Poisson ratio must refer to the same conditions. Otherwise supply effective span values in modulus_mpa.",
          required:["across_over_along","shear_over_along","nu12"],
          properties:{across_over_along:{type:"number",minimum:0.0001,maximum:100},
            shear_over_along:{type:"number",minimum:0.0001,maximum:100},nu12:{type:"number",minimum:-2,maximum:2}}},
        modulus_mpa:{type:"array",minItems:2,maxItems:2,items:{type:"number",minimum:1e-6,maximum:1e7}}}}}
  },
};
async function validator(){
  const {AjvJsonSchemaValidator}=await import("@modelcontextprotocol/sdk/validation/ajv");
  return new AjvJsonSchemaValidator().getValidator<Probe>(sectionProbeInput as JsonSchemaType);
}
let validating:ReturnType<typeof validator>|undefined;
export async function validatedProbe(value:unknown){
  const check=(await (validating??=validator()))(value);
  if(!check.valid)throw new Error("section_probe "+check.errorMessage.slice(0,360));
  const p=check.data;
  const w=p.window_mm;
  if(Boolean(w)!==Boolean(p.axis))throw new Error("Give both window_mm and axis, or omit both for the object list.");
  if(w && (w[0]>=w[2]||w[1]>=w[3]||w[p.axis==="x"?2:3]-w[p.axis==="x"?0:1]<4))
    throw new Error("Increasing [xmin,ymin,xmax,ymax] and a span of at least 4 mm required.");
  if((p.fixture||p.force_n||p.materials) && !(p.fixture&&p.force_n&&p.materials&&w))
    throw new Error("A bend check needs window_mm, axis, fixture, force_n and materials together.");
  if(p.materials && (p.materials.some(m=>m.modulus_mpa[1]<m.modulus_mpa[0]) ||
      new Set(p.materials.map(m=>m.tool)).size!==p.materials.length))
    throw new Error("One ordered [low,high] modulus range per tool.");
  for(const input of p.materials??[])factor(input.road_axes,.5);
  return p;
}

const round=(n:number)=>Number(n.toPrecision(7));
const span=(a:number[])=>[round(Math.min(...a)),round(Math.max(...a))];
type Inventory={xmin:number;ymin:number;zmin:number;xmax:number;ymax:number;zmax:number;tools:Map<number,number>};
type Moments={v:number;vx:number;z:number;iz:number;bottom:number;top:number};
type Cell=Map<number,Moments>;
const empty=():Moments=>({v:0,vx:0,z:0,iz:0,bottom:Infinity,top:-Infinity});
function accumulate(c:Cell,t:number,v:number,cos2:number,z:number,h:number){
  const row=c.get(t)??empty();
  row.v+=v;
  row.vx+=v*cos2;
  row.z+=v*z;
  row.iz+=v*(z*z+h*h/12);
  row.bottom=Math.min(row.bottom,z-h/2);row.top=Math.max(row.top,z+h/2);
  c.set(t,row);
}
function cellValues(c:Cell,dx:number,es:Map<number,number>){
  let ea=0,ez=0,ez2=0,bottom=Infinity,top=-Infinity;
  for(const [t,m] of c){
    const factor=(es.get(t)??1)/dx;
    ea+=m.v*factor;ez+=m.z*factor;ez2+=m.iz*factor;
    bottom=Math.min(bottom,m.bottom);top=Math.max(top,m.top);
  }
  return {ea,axis:ez/ea,ei:ez2-ez*ez/ea,bottom,top};
}
function response(grid:Cell[],length:number,fixture:NonNullable<Probe["fixture"]>,force:number,es:Map<number,number>){
  const dx=length/grid.length;
  const sections=grid.map(c=>cellValues(c,dx,es));
  // Unit load method, integrate m^2 exactly across each cell (midspan is a boundary).
  const arm=(x:number)=>fixture==="three_point"?Math.min(x,length-x)/2:fixture==="clamp_min"?length-x:x;
  let deflection=0,energy=0,peak=0,station=0;
  for(let i=0;i<sections.length;i++){
    const s=sections[i],a=arm(i*dx),b=arm((i+1)*dx);
    if(!(s.ei>0))throw new Error("The selected section has zero or unresolved stiffness.");
    const increment=force*dx*(a*a+a*b+b*b)/(3*s.ei);
    if(increment>energy){energy=increment;station=(i+.5)*dx;}
    deflection+=increment;
    const strain=force*Math.max(a,b)*Math.max(s.top-s.axis,s.axis-s.bottom)/s.ei;
    peak=Math.max(peak,strain);
  }
  return {travel_mm:round(deflection),ei_n_mm2:span(sections.map(s=>s.ei)),neutral_z_mm:span(sections.map(s=>s.axis)),
    largest_compliance_contribution_at_mm:round(station),peak_nominal_fiber_strain:round(peak)};
}
type Band=[number,number];
// Keep the union of occupied height intervals, rather than treating air
// between separate parts as a bonded sandwich. Bound pathological inputs.
function cover(bands:Band[],lo:number,hi:number,gap:number) {
  const n=bands.length;
  if(!n||lo>bands[n-1][1]+gap){
    if(n>=256) throw new Error("Too many separate bands in this section.");
    bands.push([lo,hi]);
    return;
  }
  const end=bands[n-1];
  if(lo>=end[0]-gap){
    end[0]=Math.min(end[0],lo);
    end[1]=Math.max(end[1],hi);
    return;
  }
  let a=0;
  while(a<n&&bands[a][1]+gap<lo)a++;
  let b=a;
  while(b<n&&bands[b][0]<=hi+gap){
    lo=Math.min(lo,bands[b][0]);
    hi=Math.max(hi,bands[b][1]);
    b++;
  }
  if(n>=256&&a===b)throw new Error("Too many separate bands in this section.");
  bands.splice(a,b-a,[lo,hi]);
}
type Extent={left:number;right:number;z:Band[]};
function diagnostics(extents:Extent[],side:Band[],missingLabels:boolean,cut:boolean,untagged:number){
  const flags:string[]=[];
  if(missingLabels)flags.push("No object label. Confirm the window contains just one connected member.");
  if(untagged>0)flags.push("Extrusion without a feature tag could change the effective section.");
  if(cut)flags.push("The window cuts a road on a side. Include the full cross-section or isolate a straight member.");
  const centers=extents.map(c=>(c.left+c.right)/2);
  const drift=Math.max(...centers)-Math.min(...centers);
  const width=extents.reduce((v,c)=>v+c.right-c.left,0)/extents.length;
  if(drift>Math.max(.5,width*.1))flags.push("The centerline shifts across the span. Align the member with the selected axis and check eccentric loading.");
  if(extents.some(c=>c.z.length>1))flags.push("An empty height band separates deposited layers. Check the actual shear path before assuming a connected section.");
  if(side.length>1)flags.push("A lateral gap runs through the span. Check that the parts act together.");
  return {flags,centerline_drift_mm:round(drift)};
}

const notes="Planned extrusion volume from E and filament diameter. Bin widths smooth individual roads. The model assumes connected sections, uniform through-road thickness, perfect bonding and small rotation. Travel is idealized, varying the specified modulus only. An optional road_axes rotates the input along each road under uniaxial plane stress. Other tools use one effective span modulus. Assumes independent axial contribution without lateral constraint. Check geometry and supports. Deflection can be underestimated. No shear, slip, creep, strength, stress concentrations or printed quality inferred.";
export function probeProgram(code:string,diameters:number[],p:Probe) {
  const objects=new Map<number,Inventory>();
  const w=p.window_mm,vertical=p.axis==="y";
  const left=w?.[vertical?1:0]??0,right=w?.[vertical?3:2]??0;
  const length=right-left;
  // The three-point moment changes slope at midspan. Keep that point on
  // boundaries of BOTH meshes used to estimate discretization error.
  const count=w?Math.min(512,Math.max(4,Math.round(length/4)*4)):0;
  const fine=Array.from({length:count},()=>new Map<number,Moments>());
  const axes=new Map(p.materials?.filter(m=>m.road_axes).map(m=>[m.tool,m.road_axes]));
  const stiffness=axes.size?Array.from({length:count},()=>new Map<number,Moments>()):fine;
  const coarse=Array.from({length:count/2},()=>new Map<number,Moments>());
  const all:Cell=new Map();
  const extents=Array.from({length:count},():Extent=>({left:Infinity,right:-Infinity,z:[]}));
  const lateral:Band[]=[];
  let clipped=false,sparse=0,transverseSparse=0;
  let work=0;
  const selection=new Set<number>();
  const parsed=readDeposition(code,diameters,(id,tool,x,y,x1,y1,z,h,vol,feature)=>{
    if(p.object_id!==undefined && p.object_id!==id)return;
    if(!objects.has(id) && objects.size>=512)throw new Error("Too many object labels. Choose an object_id.");
    const obj=objects.get(id)??{xmin:Infinity,ymin:Infinity,zmin:Infinity,xmax:-Infinity,ymax:-Infinity,zmax:-Infinity,tools:new Map<number,number>()};
    obj.xmin=Math.min(obj.xmin,x,x1);obj.xmax=Math.max(obj.xmax,x,x1);
    obj.ymin=Math.min(obj.ymin,y,y1);obj.ymax=Math.max(obj.ymax,y,y1);
    obj.zmin=Math.min(obj.zmin,z-h);obj.zmax=Math.max(obj.zmax,z);
    obj.tools.set(tool,(obj.tools.get(tool)??0)+vol);
    objects.set(id,obj);
    if(!w)return;
    let lo=0,hi=1;
    const dx=x1-x,dy=y1-y;
    if(!dx&&!dy)return;
    for(let j=0;j<2;j++){
      const a=j?y:x,b=j?dy:dx;
      if(!b){if(a<w[j]||a>w[j+2])return;continue;}
      const u=(w[j]-a)/b,v=(w[j+2]-a)/b;
      lo=Math.max(lo,Math.min(u,v));hi=Math.min(hi,Math.max(u,v));
    }
    if(hi-lo<=1e-10)return;
    selection.add(id);
    const d=vertical?dy:dx,base=(vertical?y:x)-left;
    const frac=d*d/(dx*dx+dy*dy);
    const start=(base+d*lo)*count/length,end=(base+d*hi)*count/length;
    const a=Math.min(start,end),b=Math.max(start,end);
    const bin=(t:number)=>Math.min(count-1,Math.max(0,Math.floor(t)));
    const total=(hi-lo)*vol;
    const cross=vertical?dx:dy, origin=vertical?x:y;
    const sl=origin+cross*lo,sr=origin+cross*hi;
    const sideMin=w[vertical?0:1],sideMax=w[vertical?2:3];
    const atEdge=(v:number)=>Math.abs(v-sideMin)<1e-6||Math.abs(v-sideMax)<1e-6;
    if(Math.abs(cross)>1e-8 && ((lo>1e-7&&atEdge(sl))||(hi<1-1e-7&&atEdge(sr))))clipped=true;
    // Projected road envelope for grossly separated islands. Individual
    // track width is approximate and never used to inflate the moment.
    const halfWidth=.5*Math.min(3,vol/(h*Math.hypot(dx,dy)))*Math.sqrt(frac);
    cover(lateral,Math.min(sl,sr)-halfWidth,Math.max(sl,sr)+halfWidth,.1);
    if(/^(?:sparse|internal) infill$/i.test(feature)){
      sparse+=total;
      if(frac<.25)transverseSparse+=total;
    }
    const directional=factor(axes.get(tool),frac);
    accumulate(all,tool,total,frac,z-h/2,h);
    const begin=bin(a),last=bin(b);
    if((work+=last-begin+1)>12000000)throw new Error("Section integration budget exceeded.");
    for(let k=begin;k<=last;k++){
      const v=begin===last?total:total*Math.max(0,Math.min(k+1,b)-Math.max(k,a))/(b-a);
      if(v>0){
        const first=begin===last?0:(Math.max(k,a)-a)/(b-a);
        const lastPoint=begin===last?1:(Math.min(k+1,b)-a)/(b-a);
        const u=start<=end?sl:sr,vEnd=start<=end?sr:sl;
        const l=u+(vEnd-u)*first,r=u+(vEnd-u)*lastPoint;
        const ext=extents[k];
        ext.left=Math.min(ext.left,l,r);ext.right=Math.max(ext.right,l,r);
        cover(ext.z,z-h,z,1e-4);
        accumulate(fine[k],tool,v,frac,z-h/2,h);
        if(axes.size)accumulate(stiffness[k],tool,v*directional,frac,z-h/2,h);
        accumulate(coarse[Math.floor(k/2)],tool,v*directional,frac,z-h/2,h);
      }
    }
  });
  const items=Array.from(objects,([id,m])=>({object_id:id<0?null:id,
    path_bounds_mm:[m.xmin,m.ymin,m.zmin,m.xmax,m.ymax,m.zmax].map(round),
    tool_volume_mm3:Object.fromEntries(Array.from(m.tools,([t,v])=>[t,round(v)]))}));
  const summary={...parsed,objects:items.slice(0,32),object_count:items.length,filament_diameter_mm:diameters,
    limits:"Tool indices start at zero. Extents follow centerlines. Excludes identified towers, supports, travel and ironing."};
  if(!items.length)return {...summary,status:"unavailable",reason:"No matching object."};
  if(!w)return {...summary,status:"toolpaths"};
  const region={...summary,window_mm:w,span_mm:length,axis:p.axis,bin_width_mm:round(length/count),
    tools:Array.from(all,([tool,m])=>({tool,volume_mm3:round(m.v),mean_area_mm2:round(m.v/length),
      mean_direction_cosine_squared:round(m.vx/m.v)})),limits:summary.limits+" "+notes};
  if(!all.size || fine.some(c=>!c.size))return {...region,status:"unavailable",reason:"At least one section has no model extrusion."};
  if(selection.size!==1 || parsed.unknown_features.length)return {...region,status:"unavailable",
    reason:"Isolate one labeled member and check unknown feature tags before inferring stiffness."};
  const shape=fine.map(c=>cellValues(c,length/count,new Map()));
  const {flags,centerline_drift_mm}=diagnostics(extents,lateral,selection.has(-1),clipped,parsed.untagged_moves);
  // A disconnected set of parallel roads need never cross the sides of the
  // window. Full member extents catch that case as well.
  const object=objects.get([...selection][0])!;
  const wider=vertical?object.xmin<w[0]-1e-6||object.xmax>w[2]+1e-6:object.ymin<w[1]-1e-6||object.ymax>w[3]+1e-6;
  if(wider&&!clipped)flags.push("The labeled geometry is wider than this window. Confirm that the member is isolated.");
  const totalVol=Array.from(all.values()).reduce((v,m)=>v+m.v,0);
  const sparse_fraction=round(sparse/totalVol);
  const transverse_sparse_fraction=totalVol>0?transverseSparse/totalVol:0;
  // Studio may tag even 100% infill as sparse. Compare the modeled amount to
  // the local envelope rather than using feature names as density values.
  const budget=extents.reduce((sum,c,k)=>sum+(c.right-c.left)*(shape[k].top-shape[k].bottom),0);
  const envelope=budget>0?shape.reduce((sum,c)=>sum+c.ea,0)/budget:0;
  if(transverse_sparse_fraction>.25)
    flags.push("Transverse sparse infill roads run mostly across the span and do not provide continuous axial stiffness.");
  const geometric={...region,centerline_drift_mm,infill_tag_volume_fraction:sparse_fraction,
    area_over_centerline_envelope:round(envelope),flags,area_mm2:span(shape.map(s=>s.ea)),second_moment_mm4:span(shape.map(s=>s.ei)),
    depth_mm:span(shape.map(s=>s.top-s.bottom))};
  if(!p.materials||!p.fixture||p.force_n===undefined)return {...geometric,status:"geometry"};
  const inputs=p.materials.filter(m=>all.has(m.tool));
  const missing=[...all.keys()].filter(t=>!inputs.some(m=>m.tool===t));
  if(missing.length)return {...geometric,status:"unavailable",missing_tools:missing,
    reason:"No directional modulus for tool(s) "+missing.join(", ")+" inside the window."};
  const scenarios=([0,1] as const).map(i=>{
    const moduli=new Map(inputs.map(m=>[m.tool,m.modulus_mpa[i]]));
    const high=response(stiffness,length,p.fixture!,p.force_n!,moduli);
    const low=response(coarse,length,p.fixture!,p.force_n!,moduli);
    return {moduli:i?"high":"low",...high,coarse_travel_mm:low.travel_mm,bin_sensitivity:round(Math.abs(low.travel_mm/high.travel_mm-1))};
  });
  if(inputs.some(m=>m.road_axes&&(m.road_axes.across_over_along<.1||m.road_axes.shear_over_along<.05)))
    flags.push("Strong orthotropy. Verify road continuity and shear transfer.");
  const highest=Math.max(...inputs.map(m=>m.modulus_mpa[1]));
  const lowest=Math.min(...inputs.map(m=>m.modulus_mpa[0]));
  if(inputs.length>1 && highest>=10*lowest)
    flags.push("Large stiffness contrast. Shear across a compliant core or joint can dominate bending.");
  if(envelope<.45||(sparse_fraction>.25&&envelope<.75))
    flags.push("Sparse construction. Check the shear path, local skin bending and welds.");
  if(length<10*geometric.depth_mm[1])flags.push("Short or deep member. Shear or local effects may dominate.");
  if(scenarios.some(s=>s.travel_mm>length/10 || s.peak_nominal_fiber_strain>.02)) flags.push("Large displacement or strain. Check nonlinear response.");
  if(scenarios.some(s=>s.bin_sensitivity>.05)) flags.push("Result varies by over 5% with bin size. Resolve local detail.");
  return {...geometric,status:flags.length?"sensitivity_only":"screen",fixture:p.fixture,force_n:p.force_n,
    inputs,scenarios,flags,...(!flags.length?{travel_mm:span(scenarios.map(s=>s.travel_mm))}:{})};
}

export async function inspectSection(path:string,plateIndex:number,request:unknown){
  try {
    return await inspectPlate(path,plateIndex,await validatedProbe(request));
  } catch {
    // Analysis cannot invalidate or mask a completed slice.
    return {status:"unavailable",reason:"Unable to read this plate or its settings for section analysis."};
  }
}
async function inspectPlate(path:string,plateIndex:number,p:Probe){
  const max=64*1024*1024;
  let raw:Buffer|undefined,diameters:number[]=[];
  if(/\.3mf$/i.test(path)){
    const {archive}=await inspectSafe3mfFile(path);
    const name="Metadata/plate_"+(plateIndex+1)+".gcode";
    if((archive.sizeOf(name)??Infinity)<=max)raw=await archive.read(name);
    const config="Metadata/project_settings.config";
    if((archive.sizeOf(config)??Infinity)<4*1024*1024){
      const cfg=await archive.read(config);
      const df=cfg && JSON.parse(cfg.toString("utf8")).filament_diameter;
      if(Array.isArray(df))diameters=df.map((v:unknown)=>String(v??"").trim()===""?NaN:Number(v));
    }
  }else if(/\.(?:gcode|gco)$/i.test(path)){
    const file=await readBoundedPrintFile(path);
    if(file.length<=max)raw=file;
  }
  if(!raw)return {status:"unavailable",reason:"Needs a readable plate with at most 64 MiB of commented G-code."};
  const sha256=createHash("sha256").update(raw).digest("hex"),program=raw.toString("utf8");
  if(!diameters.length){
    const fields=/^;\s*filament_diameter\s*[=:]\s*([0-9.,; ]+)\s*$/m.exec(program)?.[1];
    if(fields)diameters=fields.split(/[,;]/).map(s=>s.trim()===""?NaN:Number(s));
  }
  // Trim trailing empty slots (common in Studio multi-slot configs) without shifting tool indices.
  while(diameters.length>1&&Number.isNaN(diameters[diameters.length-1]))diameters.pop();
  if(!diameters.length || diameters.length>256 || !diameters.some(v=>Number.isFinite(v)&&v>=.5&&v<=4) ||
      diameters.some(v=>!Number.isNaN(v)&&(!Number.isFinite(v)||v<.5||v>4)))
    return {status:"unavailable",reason:"Missing or invalid filament diameters."};
  try{return {gcode_sha256:sha256,...probeProgram(program,diameters,p)};}
  catch(e){return {status:"unavailable",gcode_sha256:sha256,reason:e instanceof Error?e.message:"Cannot reconstruct these toolpaths."};}
}

