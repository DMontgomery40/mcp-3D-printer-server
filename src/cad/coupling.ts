import {discsCollide,discPairWrench,type DiscSpec} from "./poles.js";
import {remanence,temperatureIssue} from "./magnets.js";

/** Plane of the seam, looking from the moving part towards the base.
 * The two lists name the pole visible on each mating face when closed,
 * both projected onto the same plane, not the view after opening the lid.
 * Optional z_mm gives signed mating-face depth along the seam normal (+z
 * towards the moving part): fixed defaults to 0, moving to gap_mm. */
export type Site={
  x_mm:number;y_mm:number;pole:"N"|"S";
  z_mm?:number;diameter_mm?:number;thickness_mm?:number;grade?:string;br_t?:number;
};
export type Pose={dx_mm?:number;dy_mm?:number;lift_mm?:number;dz_mm?:number;turn_deg?:number};
export type Coupling={
  diameter_mm?:number;thickness_mm?:number;gap_mm:number;grade?:string;br_t?:number;
  datum_mm?:[number,number,number];
  fixed:Site[];moving?:Site[];path?:Pose[];
  opening_n?:number;release_max_n?:number;service_c?:number;rated_c?:number;
};
const num=(lo:number,hi:number)=>({type:"number",minimum:lo,maximum:hi});
const obj=(properties:Record<string,unknown>,required:string[]=[])=>({type:"object",properties,required,additionalProperties:false});
const xy=num(-1000,1000),positive=num(.1,200),gap=num(0,200),gradePat={type:"string",pattern:"^[Nn]\\d{2}(?:M|H|SH|UH|EH|AH)?$"};
const siteObj=obj({x_mm:xy,y_mm:xy,z_mm:num(-200,200),pole:{type:"string",enum:["N","S"]},
  diameter_mm:positive,thickness_mm:positive,grade:gradePat,br_t:num(.01,2)},["x_mm","y_mm","pole"]);
const layout={type:"array",minItems:1,maxItems:16,items:siteObj};
export const couplingInput={...obj({diameter_mm:positive,thickness_mm:positive,gap_mm:gap,grade:gradePat,
  br_t:num(.01,2),datum_mm:{type:"array",minItems:3,maxItems:3,items:xy},fixed:layout,moving:layout,
  path:{type:"array",minItems:1,maxItems:48,
    items:obj({dx_mm:xy,dy_mm:xy,lift_mm:gap,turn_deg:num(-1080,1080)})},
  opening_n:num(0,1e7),release_max_n:num(.001,1e7),
  rated_c:{...num(-273,1500),description:"Supplier's qualified operating limit for all sites in their installed geometry."},
  service_c:{...num(-273,1500),description:"Hottest use. Lowers the weak end of a named grade. br_t is taken as already at temperature."}},["gap_mm","fixed"]),
  description:"Two printed members with parallel axial discs. Give the pole facing the seam at each fixed site. Sites may vary in diameter_mm, thickness_mm, signed face depth z_mm, and grade or br_t; top-level values act as defaults. By default the moving member mirrors polarity at the same XY shifted by gap_mm. Optional path of absolute moving poses from seat, positive turns CCW about local zero then translate. datum_mm is the torque origin on the moving part before that transform. Targets apply to direct axial withdrawal only."};

type ResolvedSite={
  x_mm:number;y_mm:number;z_center_mm:number;z_face_mm:number;
  diameter_mm:number;thickness_mm:number;polarity:1|-1;
  br_low:number;br_nom:number;br_high:number;listed:boolean;specified:boolean;basis:string;
};

const siteStock=(q:Coupling,s:Site)=>({grade:s.grade??(s.br_t===undefined?q.grade:undefined),
  br_t:s.br_t??(s.grade===undefined?q.br_t:undefined)});

export function couplingTemperatureIssue(q:Coupling){
  return temperatureIssue(q.service_c,q.rated_c,[...q.fixed,...(q.moving??[])].map(s=>siteStock(q,s)));
}

function resolveSites(q:Coupling):{fixed:ResolvedSite[];moving:ResolvedSite[]}{
  const build=(row:Site[],isMoving:boolean):ResolvedSite[]=>row.map(s=>{
    const d=s.diameter_mm??q.diameter_mm, t=s.thickness_mm??q.thickness_mm;
    if(d===undefined||t===undefined||!(d>0&&t>0))
      throw new Error("Specify diameter_mm and thickness_mm either on the coupling or on every magnet site.");
    const g=remanence({...siteStock(q,s),service_c:q.service_c});
    const [lo,hi]=g.br;
    const zFace=s.z_mm??(isMoving?q.gap_mm:0);
    // Fixed mating face is +z (so centre is zFace - t/2; pole N on +z => polarity +1).
    // Moving mating face is -z (so centre is zFace + t/2; pole S on -z => +z face is N => polarity +1).
    const zCenter=isMoving?zFace+t/2:zFace-t/2;
    const polarity:(1|-1)=isMoving?(s.pole==="S"?1:-1):(s.pole==="N"?1:-1);
    return {x_mm:s.x_mm,y_mm:s.y_mm,z_center_mm:zCenter,z_face_mm:zFace,
      diameter_mm:d,thickness_mm:t,polarity,br_low:lo,br_nom:(lo+hi)/2,br_high:hi,
      listed:Boolean(g.listed),specified:s.br_t!==undefined||(s.grade===undefined&&q.br_t!==undefined),basis:g.basis};
  });
  const movingRaw=q.moving??q.fixed.map(s=>({...s,z_mm:(s.z_mm??0)+q.gap_mm,pole:(s.pole==="N"?"S":"N") as "N"|"S"}));
  const fixed=build(q.fixed,false), moving=build(movingRaw,true);
  const checkOwn=(group:ResolvedSite[])=>{
    for(let i=0;i<group.length;i++){
      for(let j=i+1;j<group.length;j++){
        const a=group[i],b=group[j];
        if(discsCollide({diameter_mm:a.diameter_mm,thickness_mm:a.thickness_mm,x_mm:a.x_mm,y_mm:a.y_mm,z_mm:a.z_center_mm},
                        {diameter_mm:b.diameter_mm,thickness_mm:b.thickness_mm,x_mm:b.x_mm,y_mm:b.y_mm,z_mm:b.z_center_mm},1e-4))
          throw new Error("Magnet sites on one part overlap. Space the centres for the hardware plus a printable web.");
      }
    }
  };
  checkOwn(fixed);
  checkOwn(moving);
  return {fixed,moving};
}

const radians=Math.PI/180;
export type FieldSiteResult={x_n:number;y_n:number;pull_n:number;tx_nmm:number;ty_nmm:number;z_center_mm:number};
export type FieldResult={
  x_n:number;y_n:number;pull_n:number;
  mx_nmm:number;my_nmm:number;yaw_nmm:number;
  collision?:boolean;sites:FieldSiteResult[];
};

export type PairWrenchUnit={fx:number;fy:number;fz:number;mx:number;my:number;mz:number};
export type ArrayPairMatrix={
  fixedBr:[number,number][];movingBr:[number,number][];
  pairs:PairWrenchUnit[][];
};

/** Pairwise 1 T x 1 T force (N/T^2) and datum torque (N*mm/T^2) matrix for bilinear
 * mixed-strength bounding without repeated elliptic quadrature. */
export function arrayPairMatrix(q:Coupling,pose:Pose={}):ArrayPairMatrix{
  const {fixed,moving}=resolveSites(q);
  const [ox,oy,oz]=q.datum_mm??[0,0,0];
  const {dx_mm:x=0,dy_mm:y=0,turn_deg:turn=0}=pose;
  const lift=(pose.lift_mm??0)+(pose.dz_mm??0);
  const ca=Math.cos(turn*radians),sa=Math.sin(turn*radians);
  const transformed=moving.map(s=>({
    s,
    mx:x+s.x_mm*ca-s.y_mm*sa,
    my:y+s.y_mm*ca+s.x_mm*sa,
    mz:s.z_center_mm+lift,
  }));
  const cache=new Map<string,{fr:number;fz:number;tPerp:number}>();
  const pairs:PairWrenchUnit[][]=fixed.map(b=>transformed.map(({s,mx:px,my:py,mz:pz})=>{
    if(discsCollide(
      {diameter_mm:b.diameter_mm,thickness_mm:b.thickness_mm,x_mm:b.x_mm,y_mm:b.y_mm,z_mm:b.z_center_mm},
      {diameter_mm:s.diameter_mm,thickness_mm:s.thickness_mm,x_mm:px,y_mm:py,z_mm:pz},1e-4))
      throw new Error("Fixed and moving magnets physically collide at this pose.");
    const dx=px-b.x_mm,dy=py-b.y_mm,dz=pz-b.z_center_mm;
    const d=Math.hypot(dx,dy);
    const key=`${b.diameter_mm}|${b.thickness_mm}|${s.diameter_mm}|${s.thickness_mm}|${d.toFixed(9)}|${dz.toFixed(9)}|${b.polarity*s.polarity}`;
    let k=cache.get(key);
    if(!k){
      const fSpec:DiscSpec={diameter_mm:b.diameter_mm,thickness_mm:b.thickness_mm,x_mm:0,y_mm:0,z_mm:0,br_t:1,polarity:b.polarity};
      const mSpec:DiscSpec={diameter_mm:s.diameter_mm,thickness_mm:s.thickness_mm,x_mm:d,y_mm:0,z_mm:dz,br_t:1,polarity:s.polarity};
      const wr=discPairWrench(fSpec,mSpec,1e-5);
      k={fr:wr.fx_n,fz:wr.fz_n,tPerp:wr.ty_nmm};
      cache.set(key,k);
    }
    let fx=0,fy=0,tx=0,ty=0;
    if(d>1e-12){
      const ux=dx/d,uy=dy/d;
      fx=k.fr*ux; fy=k.fr*uy;
      tx=-k.tPerp*uy; ty=k.tPerp*ux;
    }
    const fz=k.fz;
    const rx=(s.x_mm-ox)*ca-(s.y_mm-oy)*sa,ry=(s.x_mm-ox)*sa+(s.y_mm-oy)*ca,rz=s.z_center_mm-oz;
    return {fx,fy,fz,mx:ry*fz-rz*fy+tx,my:rz*fx-rx*fz+ty,mz:rx*fy-ry*fx};
  }));
  return {
    fixedBr:fixed.map(s=>[s.br_low,s.br_high]),
    movingBr:moving.map(s=>[s.br_low,s.br_high]),
    pairs,
  };
}

export function arrayField(q:Coupling,br:number|"low"|"nominal"|"high"="nominal") {
  const {fixed,moving}=resolveSites(q);
  const [ox,oy,oz]=q.datum_mm??[0,0,0];
  const pickBr=(s:ResolvedSite)=>typeof br==="number"?br:br==="low"?s.br_low:br==="high"?s.br_high:s.br_nom;
  // Cache pair kernel by exact geometry + polarity + remanence to avoid repeated elliptic quadrature.
  const cache=new Map<string,{fr:number;fz:number;tPerp:number}>();
  return function field(pose:Pose,opts?:{allowCollision?:boolean}):FieldResult{
    const {dx_mm:x=0,dy_mm:y=0,turn_deg:turn=0}=pose;
    const lift=(pose.lift_mm??0)+(pose.dz_mm??0);
    const ca=Math.cos(turn*radians),sa=Math.sin(turn*radians);
    let fx=0,fy=0,fz=0,mx=0,my=0,yaw=0;
    const transformed=moving.map(s=>({
      s,
      mx:x+s.x_mm*ca-s.y_mm*sa,
      my:y+s.y_mm*ca+s.x_mm*sa,
      mz:s.z_center_mm+lift,
    }));
    for(const t of transformed){
      for(const b of fixed){
        if(discsCollide(
          {diameter_mm:b.diameter_mm,thickness_mm:b.thickness_mm,x_mm:b.x_mm,y_mm:b.y_mm,z_mm:b.z_center_mm},
          {diameter_mm:t.s.diameter_mm,thickness_mm:t.s.thickness_mm,x_mm:t.mx,y_mm:t.my,z_mm:t.mz},1e-4)){
          if(opts?.allowCollision)return {x_n:0,y_n:0,pull_n:0,mx_nmm:0,my_nmm:0,yaw_nmm:0,collision:true,sites:[]};
          throw new Error("Fixed and moving magnets physically collide at this pose.");
        }
      }
    }
    const sites:FieldSiteResult[]=transformed.map(({s,mx:px,my:py,mz:pz})=>{
      let u=0,v=0,w=0,tx=0,ty=0;
      const brM=pickBr(s);
      for(const b of fixed){
        const brF=pickBr(b);
        const dx=px-b.x_mm,dy=py-b.y_mm,dz=pz-b.z_center_mm;
        const d=Math.hypot(dx,dy);
        const key=`${b.diameter_mm}|${b.thickness_mm}|${s.diameter_mm}|${s.thickness_mm}|${d.toFixed(9)}|${dz.toFixed(9)}|${brF}|${brM}|${b.polarity*s.polarity}`;
        let k=cache.get(key);
        if(!k){
          const fSpec:DiscSpec={diameter_mm:b.diameter_mm,thickness_mm:b.thickness_mm,x_mm:0,y_mm:0,z_mm:0,br_t:brF,polarity:b.polarity};
          const mSpec:DiscSpec={diameter_mm:s.diameter_mm,thickness_mm:s.thickness_mm,x_mm:d,y_mm:0,z_mm:dz,br_t:brM,polarity:s.polarity};
          const wr=discPairWrench(fSpec,mSpec,1e-5);
          // For d along +x, wr.tx_nmm===0 and wr.ty_nmm===tauPerp.
          k={fr:wr.fx_n,fz:wr.fz_n,tPerp:wr.ty_nmm};
          cache.set(key,k);
        }
        if(d>1e-12){
          const ux=dx/d,uy=dy/d;
          u+=k.fr*ux; v+=k.fr*uy;
          tx+=-k.tPerp*uy; ty+=k.tPerp*ux;
        }
        w+=k.fz;
      }
      fx+=u;fy+=v;fz+=w;
      const rx=(s.x_mm-ox)*ca-(s.y_mm-oy)*sa,ry=(s.x_mm-ox)*sa+(s.y_mm-oy)*ca,rz=s.z_center_mm-oz;
      mx+=ry*w-rz*v+tx;
      my+=rz*u-rx*w+ty;
      yaw+=rx*v-ry*u;
      return {x_n:u,y_n:v,pull_n:-w,tx_nmm:tx,ty_nmm:ty,z_center_mm:pz};
    });
    return {x_n:fx,y_n:fy,pull_n:-fz,mx_nmm:mx,my_nmm:my,yaw_nmm:yaw,sites};
  };
}

function seating(field:ReturnType<typeof arrayField>,s:FieldResult,moving:ResolvedSite[]){
  // Linearized lateral and yaw stiffness about the intended seat. Use
  // an equivalent rim travel so all three coordinates are measured in mm.
  const maxD=Math.max(...moving.map(p=>p.diameter_mm));
  const radius=Math.max(maxD/2,...moving.map(p=>Math.hypot(p.x_mm,p.y_mm)));
  const h=Math.min(.005,maxD*.001);
  const vector=(axis:number,step:number)=>{
    const f=field({dx_mm:axis===0?step:0,dy_mm:axis===1?step:0,turn_deg:axis===2?step/(radius*radians):0},{allowCollision:true});
    if(f.collision)return null;
    return [f.x_n,f.y_n,f.yaw_nmm/radius];
  };
  const raw:number[][]=[];
  for(const axis of [0,1,2]){
    const a=vector(axis,-h),b=vector(axis,h);
    if(!a||!b){
      return {at_equilibrium:false,planar_response:"constrained-by-geometry" as const,rim_mm:radius,
        scope:"Free in-plane perturbation collided with a stepped magnet. Check locating stops separately."};
    }
    raw.push(a.map((v,j)=>(v-b[j])/(2*h)));
  }
  const k=raw.map((row,i)=>row.map((t,j)=>(t+raw[j][i])/2));
  const [a,b,c]=k[0],[,d,e]=k[1],f=k[2][2];
  const tol=1e-7*Math.max(1,...k.flat().map(Math.abs));
  const plane=a>tol&&a*d-b*b>tol**2;
  const all=plane&&a*d*f+2*b*c*e-a*e*e-d*c*c-f*b*b>tol**3;
  const neutral=Math.hypot(s.x_n,s.y_n,s.yaw_nmm/radius)<1e-6*Math.max(Math.abs(s.pull_n),.01);
  return {at_equilibrium:neutral,
    planar_response:!neutral?"biased":all?"restoring":plane?"guide-rotation":"guide-position",
    rim_mm:radius,xy_yaw_stiffness_n_mm:k,
    scope:"Free in-plane response near this seat at fixed gap. Dry friction, guides and stops change how the pieces settle."};
}

/** Minimize bilinear form sum_{i,j} C[i][j] * b[i] * a[j] over b[i] in [Li,Hi], a[j] in [lj,hj].
 * Returns a mathematically sound lower bound `lb` and an achievable extreme vertex `(val, b, a)`
 * in O(Nf*Nm) time without exponential blowup. For a requested bound or a straddled threshold with min(Nf,Nm)<=10,
 * resolves the exact global minimum by enumerating the smaller side with closed-form best response. */
export function minimizeBilinear(C:number[][],fixedBr:[number,number][],movingBr:[number,number][],threshold?:number|"bounds"){
  const nf=fixedBr.length,nm=movingBr.length;
  let lb=0;
  for(let i=0;i<nf;i++){
    const [li,hi]=fixedBr[i],row=C[i];
    for(let j=0;j<nm;j++){
      const c=row[j];
      lb+=c>=0?c*li*movingBr[j][0]:c*hi*movingBr[j][1];
    }
  }
  const bestA=(b:number[])=>movingBr.map(([lj,hj],j)=>{
    let g=0;
    for(let i=0;i<nf;i++)g+=b[i]*C[i][j];
    return g>=0?lj:hj;
  });
  const bestB=(a:number[])=>fixedBr.map(([li,hi],i)=>{
    let g=0;
    const row=C[i];
    for(let j=0;j<nm;j++)g+=row[j]*a[j];
    return g>=0?li:hi;
  });
  const evalC=(b:number[],a:number[])=>{
    let s=0;
    for(let i=0;i<nf;i++){const bi=b[i],row=C[i];for(let j=0;j<nm;j++)s+=bi*a[j]*row[j];}
    return s;
  };
  // Four deterministic O(Nf*Nm) seeds: all-low, all-high, diagonal-sign, row-sum-sign.
  const seeds:number[][]=[
    fixedBr.map(([l])=>l),
    fixedBr.map(([,h])=>h),
    fixedBr.map(([l,h],i)=>i<nm&&C[i][i]>=0?l:h),
    fixedBr.map(([l,h],i)=>C[i].reduce((s,v)=>s+v,0)>=0?l:h),
  ];
  let bestVal=Infinity,bestVecB=seeds[0],bestVecA=movingBr.map(([l])=>l);
  for(const seed of seeds){
    let b=seed,a=bestA(b),val=evalC(b,a);
    for(let iter=0;iter<12;iter++){
      const nb=bestB(a),na=bestA(nb),nv=evalC(nb,na);
      if(nv>=val-1e-12){b=nb;a=na;val=nv;break;}
      b=nb;a=na;val=nv;
    }
    if(val<bestVal){bestVal=val;bestVecB=b;bestVecA=a;}
  }
  let exact=Math.abs(bestVal-lb)<=1e-9*Math.max(1,Math.abs(bestVal));
  // If a threshold sits strictly inside the (lb, bestVal] sandwich, resolve exactly when small.
  if(!exact&&Math.min(nf,nm)<=10&&(threshold==="bounds"||threshold!==undefined&&lb<threshold&&bestVal>=threshold)){
    if(nf<=nm){
      const count=1<<nf;
      for(let mask=0;mask<count;mask++){
        const b=fixedBr.map(([l,h],i)=>(mask&(1<<i))?h:l);
        const a=bestA(b),v=evalC(b,a);
        if(v<bestVal){bestVal=v;bestVecB=b;bestVecA=a;}
      }
    }else{
      const count=1<<nm;
      for(let mask=0;mask<count;mask++){
        const a=movingBr.map(([l,h],j)=>(mask&(1<<j))?h:l);
        const b=bestB(a),v=evalC(b,a);
        if(v<bestVal){bestVal=v;bestVecB=b;bestVecA=a;}
      }
    }
    lb=bestVal;
    exact=true;
  }
  return {lb,val:bestVal,b:bestVecB,a:bestVecA,exact};
}

/** Independent site strengths at a particular pose. A nominal force or
 * simultaneous all-high/all-low values need not bound opposing pairs. */
export function axialPull(q:Coupling,pose:Pose={}){
  const mat=arrayPairMatrix(q,pose);
  const bound=(sign:number)=>minimizeBilinear(mat.pairs.map(row=>row.map(p=>sign*p.fz)),mat.fixedBr,mat.movingBr,"bounds");
  const low=bound(-1),high=bound(1);
  return {pull_n:[low.lb,-high.lb] as [number,number],conservative:!low.exact||!high.exact};
}

export function coupling(q:Coupling){
  const issue=couplingTemperatureIssue(q);
  if(issue)return {status:"coupling",outside_temperature_rating:true,limits:[issue]};
  return couplingField(q);
}

// Assembly inspection also needs the field to diagnose geometry and polarity
// when the temperature check independently blocks the joint.
export function couplingField(q:Coupling){
  const {fixed,moving}=resolveSites(q);
  const allSites=[...fixed,...moving];
  const anyUngraded=allSites.some(s=>!s.specified&&!s.listed);
  const allSpecified=allSites.every(s=>s.specified);
  const lowBr=Math.min(...allSites.map(s=>s.br_low));
  const highBr=Math.max(...allSites.map(s=>s.br_high));
  const nominal=(lowBr+highBr)/2;
  const basis=allSpecified?"specified-remanence":anyUngraded?"assumed-NdFeB-range":"nominal-grade";

  const field=arrayField(q,"nominal");
  const fieldLow=arrayField(q,"low");
  const fieldHigh=arrayField(q,"high");
  const seat=field({});
  const seatLow=fieldLow({});
  const seatHigh=fieldHigh({});
  // Yaw perturbations rotate the part about its local origin. A different
  // torque reporting datum must not change the generalized stiffness.
  const registrationField=q.datum_mm?arrayField({...q,datum_mm:undefined}):field;
  const local=seating(registrationField,q.datum_mm?registrationField({}):seat,moving);
  const limits:string[]=[];
  if(anyUngraded)limits.push("The ungraded stock comparison assumes NdFeB. Verify actual forces on the assembled pieces.");
  if(seat.pull_n<=0)limits.push("Net repulsion at the seat. Check the opposing poles in assembled coordinates.");
  if(seat.sites.some(f=>f.pull_n<0))limits.push("At least one location pushes apart. Check local peel even if the total closes.");
  if(local.planar_response!=="restoring")limits.push("Add positive location or indexing. The magnetic layout alone does not settle in every free direction at the requested seat.");
  const halfturn=field({turn_deg:180},{allowCollision:true});
  if(halfturn.collision)
    limits.push("A 180-degree reversed pose causes stepped magnets to collide geometrically; verify keyed assembly.");
  else if(halfturn.pull_n>1e-6&&halfturn.pull_n>=seat.pull_n*.5)
    limits.push("The reversed part still attracts. If orientation matters, key the geometry or change the pole pattern.");
  let closing:[number,number]=[seat.pull_n,seat.pull_n];
  let conservative=false;
  if(allSites.some(s=>s.br_low!==s.br_high)){
    // All-low and all-high need not bound a sum of opposing interactions.
    const bounds=axialPull(q);
    closing=bounds.pull_n;
    conservative=bounds.conservative;
    if(conservative)limits.push("Pull uses conservative per-pair bounds for a large array. Those extremes may not occur together.");
  }
  if(seat.pull_n>0&&closing[0]<=0)limits.push("Independent magnet variation can remove the closing margin. Match the magnets and check the actual assembly.");
  if(q.opening_n!==undefined&&closing[0]<q.opening_n)limits.push("The low estimate misses the required closing force.");
  if(q.release_max_n!==undefined&&closing[1]>q.release_max_n)limits.push("Pulling straight off may be too hard. Reduce attraction or add a peel tab and check the lever.");
  const path=q.path?.map(pose=>{
    const {sites:_,...f}=field(pose,{allowCollision:true});
    if(f.collision)return {pose,collision:true as const};
    const axial=!pose.dx_mm && !pose.dy_mm && !pose.turn_deg;
    const bounds=axial ? axialPull(q,pose) : undefined;
    if(bounds && q.release_max_n!==undefined && bounds.pull_n[1]>q.release_max_n &&
        !limits.some(note=>note.includes("sampled axial")))
      limits.push("A sampled axial pose can exceed the release effort target. Check the full path and installed weight.");
    return {pose,...f,...(bounds?{axial_pull_n:bounds.pull_n,
      pull_basis:bounds.conservative?"pairwise_bounds":"independent_site_extremes"}:{})};
  });
  if(q.release_max_n!==undefined && !q.path?.some(p=>!p.dx_mm&&!p.dy_mm&&!p.turn_deg&&(p.lift_mm??0)>0))
    limits.push("Release target compared at the seat only. Supply axial path poses to check for higher pull during separation.");
  const pathCollisions=(path??[]).filter(v=>v.collision).length;
  if(pathCollisions>0)
    limits.push(`Sampled path hits a magnet collision on ${pathCollisions} of ${path!.length} poses. Colliding poses have no valid force or torque and are excluded from sampled_peaks; check clearance along the full travel.`);
  const valid=[seat,...(path??[]).filter((v):v is Exclude<typeof v,{collision:true}>=>!v.collision)];
  limits.push("Parallel axial faces. Torque is about the moving datum including intrinsic disc moments. Check friction, peel, housing loads, pole retention and real withdrawal separately.");
  return {status:"coupling",fixed_count:fixed.length,moving_count:moving.length,
    assumption:basis,nominal_br_t:nominal,br_t:[lowBr,highBr] as [number,number],
    pull_n:closing,pull_basis:conservative?"pairwise_bounds":"independent_site_extremes",seat,seat_low:seatLow,seat_high:seatHigh,
    half_turn_pull_n:halfturn.collision?undefined:halfturn.pull_n,...(halfturn.collision?{half_turn_collision:true}:{}),
    registration:local,
    ...(path?{path,sampled_peaks:{pull_n:Math.max(0,...valid.map(v=>v.pull_n)),
        lateral_n:Math.max(...valid.map(v=>Math.hypot(v.x_n,v.y_n))),
        abs_yaw_nmm:Math.max(...valid.map(v=>Math.abs(v.yaw_nmm))),
        abs_tilt_nmm:Math.max(...valid.map(v=>Math.hypot(v.mx_nmm,v.my_nmm))),
        ...(pathCollisions>0?{collision_count:pathCollisions}:{})}}:{}),
    limits};
}

