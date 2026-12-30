import {nominalGradeMaxC} from "./magnets.js";
import {arrayPairMatrix,axialPull,coupling,minimizeBilinear,type ArrayPairMatrix,type Coupling,type FieldResult} from "./coupling.js";

type Finding={requirement:string;status:string;says:string;unverified_capacity?:boolean;fix?:string};
type Assembly={name:string;between:[string,string];by:string;postprocess_note?:string};
type SeatInfo={
  body:string;host:string;facing:string;access:string;method?:string;
  diameter_mm?:number;thickness_mm?:number;
  radial_allowance_mm?:[number,number];axial_play_mm?:number;away_mm?:number;
  floor_retention_mm?:number;thickness_tolerance_mm?:number;install_note?:string;
};
type Magnetic=Assembly & {
  gap_limits_mm?:[number,number];layout:Coupling;support_mm:[number,number][];plane_mm?:number;plane_limits_mm?:[number,number];
  seats:SeatInfo[];
  demand:{bearing?:string;withdrawal_gravity_n?:number;gravity_n:number[];moment_nmm:number[];shock_n:number;arm_mm:number[];mass_centre_mm?:number[];moving:string[]};
  rated_c?:number;service_c?:number;opening_n?:number;release_max_n?:number;release_mm?:number;
  release?:{distance_mm?:number;end_gap_mm?:number;sampled_only?:boolean;largest_unresolved_interval_mm?:number};install_note?:string;
  grade_basis?:"confirmed"|"sensitivity";illustrative_grade?:string;
  tangent_n?:number;mu?:number;factor?:number;
  response?:ReturnType<typeof evaluateConnection>;
};
type Checked={ready?:boolean;purpose?:{connections?:(Assembly|Magnetic)[];requirements:Finding[];
  blocked:string[];ready:boolean;not_checked:string[]}};

// At each edge the contact reaction must have a nonnegative moment
// margin. Project the full inertial load sphere onto this edge's moment
// axis. The worst direction varies with the edge, including for a
// horizontal shock with a large centre-of-mass standoff.
function edgeMargins(vertices:[number,number][],mX:number,mY:number,reaction:number,
                     centre:number[],plane:number,jolt:number){
  if(vertices.length<3||reaction<=1e-9)return;
  const cx=vertices.reduce((s,v)=>s+v[0],0)/vertices.length;
  const cy=vertices.reduce((s,v)=>s+v[1],0)/vertices.length;
  let margin=Infinity,disturbance=0;
  for(const [i,[u,v]] of vertices.entries()){
    const [w,t]=vertices[(i+1)%vertices.length];
    const dx=t-v,dy=u-w;
    const inward=Math.sign((cx-u)*dx+(cy-v)*dy)/Math.hypot(dx,dy);
    const nx=inward*dx,ny=inward*dy;
    const arm=Math.hypot(centre[2]-plane,nx*(centre[0]-u)+ny*(centre[1]-v));
    const loss=arm*jolt;
    const left=nx*mY-ny*mX-reaction*(nx*u+ny*v)-loss;
    if(left<margin){margin=left;disturbance=loss;}
  }
  if(!Number.isFinite(margin))throw new Error("Cannot resolve the bearing edges.");
  return {edge_mm:margin/reaction,edge_margin_nmm:margin,edge_shock_nmm:disturbance};
}

// For an acceleration of arbitrary direction and magnitude up to j,
// T + j sqrt(1 + mu²) <= mu R screens the complete Coulomb cone. Using
// the full j for both opening and sliding at once would count it twice.
function frictionDemand(t:number,r:number,j:number,leverRatio=1){
  if(r<=j+1e-9)return;
  return (t*r+j*Math.hypot(leverRatio*Math.sqrt((r-j)*(r+j)),t))/((r-j)*(r+j));
}

function evalMatrix(mat:ArrayPairMatrix,b:number[],a:number[]){
  let fx=0,fy=0,fz=0,mx=0,my=0,mz=0;
  for(let i=0;i<b.length;i++){
    const bi=b[i],row=mat.pairs[i];
    for(let j=0;j<a.length;j++){
      const w=bi*a[j],p=row[j];
      fx+=w*p.fx; fy+=w*p.fy; fz+=w*p.fz;
      mx+=w*p.mx; my+=w*p.my; mz+=w*p.mz;
    }
  }
  return {x_n:fx,y_n:fy,pull_n:-fz,mx_nmm:mx,my_nmm:my,yaw_nmm:mz};
}

function shiftedLayout(q:Coupling,deltaGap:number):Coupling{
  if(Math.abs(deltaGap)<1e-9)return q;
  const moving=(q.moving??q.fixed.map(s=>({...s,z_mm:(s.z_mm??0)+q.gap_mm,pole:(s.pole==="N"?"S":"N") as "N"|"S"})))
    .map(s=>({...s,z_mm:(s.z_mm??q.gap_mm)+deltaGap}));
  return {...q,gap_mm:Math.max(0,q.gap_mm+deltaGap),moving};
}

function playLayouts(row:Magnetic,q:Coupling,nominal:ReturnType<typeof coupling>){
  const hasPerSeatPlay=row.seats.length===2*q.fixed.length&&row.seats.some(s=>(s.axial_play_mm??0)>1e-4);
  if(hasPerSeatPlay){
    const movingBase=q.moving??q.fixed.map(s=>({...s,z_mm:(s.z_mm??0)+q.gap_mm,pole:(s.pole==="N"?"S":"N") as "N"|"S"}));
    const wide:Coupling={...q,
      fixed:q.fixed.map((s,i)=>({...s,z_mm:(s.z_mm??0)-(row.seats[2*i].away_mm??0)})),
      moving:movingBase.map((s,i)=>({...s,z_mm:(s.z_mm??q.gap_mm)+(row.seats[2*i+1].away_mm??0)}))};
    const close:Coupling={...q,
      fixed:q.fixed.map((s,i)=>({...s,z_mm:(s.z_mm??0)+((row.seats[2*i].axial_play_mm??0)-(row.seats[2*i].away_mm??0))})),
      moving:movingBase.map((s,i)=>({...s,z_mm:(s.z_mm??q.gap_mm)-((row.seats[2*i+1].axial_play_mm??0)-(row.seats[2*i+1].away_mm??0))}))};
    const gaps=row.gap_limits_mm??[q.gap_mm,q.gap_mm];
    return [
      {gap:gaps[0],layout:close,field:coupling(close)},
      {gap:q.gap_mm,layout:q,field:nominal},
      {gap:gaps[1],layout:wide,field:coupling(wide)},
    ];
  }
  const gaps=row.gap_limits_mm??[q.gap_mm,q.gap_mm];
  return [...new Set([gaps[0],q.gap_mm,gaps[1]])].map(gap=>{
    const ly=Math.abs(gap-q.gap_mm)<1e-9?q:shiftedLayout(q,gap-q.gap_mm);
    return {gap,layout:ly,field:ly===q?nominal:coupling(ly)};
  });
}

function evaluateConnection(row:Magnetic,companionKinds:string[]=[]) {
  // If grade was explicitly marked as illustrative/sensitivity only, strip any site/layout grade so the full ungraded NdFeB envelope is preserved.
  const base:Coupling=row.grade_basis==="sensitivity"
    ? {
        ...row.layout,
        grade:undefined,
        fixed:row.layout.fixed.map(({grade:_g,...s})=>s),
        ...(row.layout.moving?{moving:row.layout.moving.map(({grade:_g,...s})=>s)}:{}),
      }
    : row.layout;
  const q:Coupling=row.service_c===undefined?base:{...base,service_c:row.service_c};
  const c=coupling(q);
  const gaps=row.gap_limits_mm??[q.gap_mm,q.gap_mm];
  const endpoints=playLayouts(row,q,c);
  const safety=row.factor??1;
  const {shock_n:shock,gravity_n:[fx,fy,fz],moment_nmm:[mx,my,mz=0]}=row.demand;
  const planes=[...new Set(row.plane_limits_mm??[row.plane_mm??0])];
  const centre=row.demand.mass_centre_mm??row.demand.arm_mm;
  // Centre the bounding circle and yaw moment on the support footprint so
  // shock torque and grip checks are invariant under coordinate translation.
  const count=Math.max(1,row.support_mm.length);
  const cx=row.support_mm.reduce((s,p)=>s+p[0],0)/count;
  const cy=row.support_mm.reduce((s,p)=>s+p[1],0)/count;
  const radius2=Math.max(0,...row.support_mm.map(([x,y])=>(x-cx)**2+(y-cy)**2));
  const radius=Math.sqrt(radius2);
  const offset=Math.hypot(centre[0]-cx,centre[1]-cy);
  const grip=(t:number,reaction:number,twistAtCentre:number)=>{
    const slide=frictionDemand(t,reaction,safety*shock);
    if(!radius||slide===undefined)return slide;
    const yaw=frictionDemand(Math.abs(twistAtCentre)/radius,reaction,safety*shock,offset/radius);
    return yaw===undefined?undefined:Math.max(yaw,slide);
  };
  // Scale the dead-load wrench (gravity + gravity moment) rigidly together by
  // gScale ∈ {1, safety} so safety > 1 never amplifies stabilizing dead weight
  // (fz < 0 or stabilizing gravity moment), while imposed external loads
  // (opening_n, tangent_n, shock) always scale by safety.
  const gScales=safety>1?[1,safety]:[safety];
  // Pressure-weighted planar contact, as in purpose._Contact. An applied
  // shear through the origin can still twist a pad if normal pressure
  // is concentrated near a corner. For pressure centre p and traction per
  // unit pressure t, the residual moment divided by reaction is their
  // cross covariance. Cauchy-Schwarz bounds it by
  // sqrt((radius² - |p - centre|²) (mu² - |mean t|²)).
  // The additional bound applies to the static member of the load set.
  // The independent shock and imposed shear checks above still apply.
  const atPressureCentre=(x:number,y:number,r:number,mx:number,my:number,yaw:number)=>{
    const yawAtCentre=yaw-(cx*y-cy*x);
    const direct=grip(Math.hypot(x,y)+safety*(row.tangent_n??0),r,yawAtCentre);
    if(direct===undefined||row.support_mm.length<3)return {required_mu:direct,free_twist_nmm:0};
    let residual=0,mu=direct;
    for(const z of planes){
      const px=(my-z*x)/r,py=-(mx+z*y)/r;
      const variance=radius2-(px-cx)**2-(py-cy)**2;
      if(variance<=0)continue; // The edge check already rejects this resultant.
      const moment=Math.abs(yaw-(px*y-py*x));
      if(moment<=1e-9*(1+radius*Math.hypot(x,y)))continue;
      residual=Math.max(residual,moment);
      mu=Math.max(mu,Math.hypot(x,y,moment/Math.sqrt(variance))/r);
    }
    return {required_mu:mu,free_twist_nmm:residual};
  };
  const gravity=Math.max(0,fz);
  const required=(gravity+shock+(row.opening_n??0))*safety;
  const issues:string[]=[];
  const notes:string[]=[];
  if(gaps[1]-gaps[0]>.001)notes.push("Screened both axial travel limits and the installed pose. Check unequal motion of loose discs, radial play, coatings and tolerance on real parts.");
  const maxRadialPlay=Math.max(0,...row.seats.filter(s=>s.method!=="bond"&&s.radial_allowance_mm).map(s=>s.radial_allowance_mm![1]));
  if(maxRadialPlay>.05)notes.push("Measured loose-disc radial clearance up to "+n(maxRadialPlay)+" mm. Check rattle, alignment play and local edge shear on real parts.");

  // Screen uniform low/high branches PLUS mixed per-magnet strength extremes
  // (critical for ungraded stock and uneven grade tolerances where one strong
  // and one weak magnet can tip a narrow pad or increase lateral shear).
  const pulls:number[]=[];
  let mixedPeelBoundConservative=false;
  let mixedSlipBoundConservative=false;
  let mixedChangedTipping=false;
  let partialTwist=false;

  const scenarios=endpoints.flatMap(({gap,layout:epLayout,field:fc})=>{
    const mat=arrayPairMatrix(epLayout);
    const hasSpread=mat.fixedBr.some(([l,h])=>h-l>1e-9)||mat.movingBr.some(([l,h])=>h-l>1e-9);
    const totalMagnets=mat.fixedBr.length+mat.movingBr.length;
    const pullMin=totalMagnets>12?minimizeBilinear(mat.pairs.map(r=>r.map(p=>-p.fz)),mat.fixedBr,mat.movingBr,required):undefined;
    const pullMax=totalMagnets>12?minimizeBilinear(mat.pairs.map(r=>r.map(p=>p.fz)),mat.fixedBr,mat.movingBr):undefined;
    if(!hasSpread||totalMagnets>12){
      pulls.push(pullMin?pullMin.lb:fc.seat_low.pull_n,pullMax?-pullMax.lb:fc.seat_high.pull_n);
    }

    const makeScenario=(br:number,seat:Pick<FieldResult,"x_n"|"y_n"|"pull_n"|"mx_nmm"|"my_nmm"|"yaw_nmm">,gScale:number,label?:string)=>{
      const fxTot=gScale*fx+seat.x_n;
      const fyTot=gScale*fy+seat.y_n;
      const mX=gScale*mx+seat.mx_nmm;
      const mY=gScale*my+seat.my_nmm;
      const reaction=seat.pull_n-gScale*fz-safety*(row.opening_n??0);
      const edges=planes.map(z=>edgeMargins(row.support_mm,mX+z*fyTot,mY-z*fxTot,reaction,centre,z,safety*shock));
      const worst=edges.reduce((a,b)=>!a||b&&b.edge_margin_nmm<a.edge_margin_nmm?b:a);
      const t=Math.hypot(fxTot,fyTot)+safety*(row.tangent_n??0);
      const twist=gScale*mz+seat.yaw_nmm;
      const twistAtCentre=twist-(cx*fyTot-cy*fxTot);
      return {gap_mm:gap,br_t:br,twist_nmm:Math.abs(twistAtCentre)+safety*shock*offset,...(label?{strength_case:label}:{}),reaction_n:reaction,...worst,
        tangent_n:t+safety*shock,...atPressureCentre(fxTot,fyTot,reaction,mX,mY,twist)};
    };

    const base=gScales.flatMap(gScale=>[
      makeScenario(fc.br_t[0],fc.seat_low,gScale),
      makeScenario(fc.br_t[1],fc.seat_high,gScale),
    ]);
    if(!hasSpread)return base;

    const uniformWorstEdge=Math.min(...base.map(s=>s.edge_mm??Infinity));
    const mixedScenarios:typeof base=[];
    const extraVertices:{b:number[];a:number[];tag:string}[]=pullMin?[{b:pullMin.b,a:pullMin.a,tag:"mixed_min_pull"}]:[];

    // Exact bilinear tipping extreme for every bearing edge on every plane and dead-load factor
    if(row.support_mm.length>=3){
      let worstMixedEdge:{edge_mm?:number;edge_margin_nmm:number;edge_shock_nmm:number;b:number[];a:number[];lbMargin:number;gScale:number}|undefined;
      for(const gScale of gScales){
        const effFx=gScale*fx,effFy=gScale*fy,effFz=gScale*fz+safety*(row.opening_n??0);
        const effMx=gScale*mx,effMy=gScale*my;
        for(const z of planes){
          for(const [ei,[u,v]] of row.support_mm.entries()){
            const [w,t]=row.support_mm[(ei+1)%row.support_mm.length];
            const dx=t-v,dy=u-w;
            const inward=Math.sign((cx-u)*dx+(cy-v)*dy)/Math.hypot(dx,dy);
            const nx=inward*dx,ny=inward*dy;
            const arm=Math.hypot(centre[2]-z,nx*(centre[0]-u)+ny*(centre[1]-v));
            const loss=arm*safety*shock;
            const c0=nx*(effMy-z*effFx)-ny*(effMx+z*effFy)+effFz*(nx*u+ny*v)-loss;
            const C=mat.pairs.map(r=>r.map(p=>nx*(p.my-z*p.fx)-ny*(p.mx+z*p.fy)+p.fz*(nx*u+ny*v)));
            const sol=minimizeBilinear(C,mat.fixedBr,mat.movingBr,-c0-1e-6);
            const lbMargin=c0+sol.lb;
            const valMargin=c0+sol.val;
            if(lbMargin<-1e-6&&valMargin>=-1e-6)mixedPeelBoundConservative=true;
            const seatV=evalMatrix(mat,sol.b,sol.a);
            const reaction=seatV.pull_n-effFz;
            const effMargin=Math.min(lbMargin,valMargin);
            const edgeMm=reaction>1e-9?effMargin/reaction:undefined;
            if(!worstMixedEdge||effMargin<worstMixedEdge.edge_margin_nmm){
              worstMixedEdge={edge_mm:edgeMm,edge_margin_nmm:effMargin,edge_shock_nmm:loss,b:sol.b,a:sol.a,lbMargin,gScale};
            }
          }
        }
      }
      if(worstMixedEdge){
        const seatM=evalMatrix(mat,worstMixedEdge.b,worstMixedEdge.a);
        const sc=makeScenario(fc.nominal_br_t,seatM,worstMixedEdge.gScale,"mixed_peel");
        if(worstMixedEdge.lbMargin<-1e-6&&(sc.edge_margin_nmm??0)>=-1e-6){
          sc.edge_margin_nmm=worstMixedEdge.lbMargin;
          if(sc.reaction_n>1e-9)sc.edge_mm=worstMixedEdge.lbMargin/sc.reaction_n;
          else delete sc.edge_mm;
        }
        if(sc.edge_mm!==undefined&&sc.edge_mm<-1e-6&&uniformWorstEdge>=-1e-6)mixedChangedTipping=true;
        mixedScenarios.push(sc);
        extraVertices.push({b:worstMixedEdge.b,a:worstMixedEdge.a,tag:"mixed_peel"});
      }
    }

    // Mixed-strength lateral slip: exact enumeration for small arrays, directional bilinear + interval bound for large arrays
    if(totalMagnets<=12){
      const nf=mat.fixedBr.length,nm=mat.movingBr.length;
      const b=new Array<number>(nf),a=new Array<number>(nm);
      let bestMu=-1,bestTan=-1,bestB:number[]|undefined,bestA:number[]|undefined,bestGScale=gScales[0],unrestrained=false;
      let exactMinPull=Infinity,exactMaxPull=-Infinity;
      const count=1<<totalMagnets;
      for(let mask=0;mask<count;mask++){
        for(let i=0;i<nf;i++)b[i]=mat.fixedBr[i][(mask>>i)&1];
        for(let j=0;j<nm;j++)a[j]=mat.movingBr[j][(mask>>(nf+j))&1];
        const vertex=evalMatrix(mat,b,a);
        const pull=vertex.pull_n;
        if(pull<exactMinPull)exactMinPull=pull;
        if(pull>exactMaxPull)exactMaxPull=pull;
        for(const gScale of gScales){
          const reaction=pull-gScale*fz-safety*(row.opening_n??0);
          const x=gScale*fx+vertex.x_n,y=gScale*fy+vertex.y_n;
          const t=Math.hypot(x,y)+safety*(row.tangent_n??0);
          const muReq=atPressureCentre(x,y,reaction,gScale*mx+vertex.mx_nmm,
            gScale*my+vertex.my_nmm,gScale*mz+vertex.yaw_nmm).required_mu;
          if(muReq===undefined){
            if(!unrestrained||t+safety*shock>bestTan){
              unrestrained=true;bestTan=t+safety*shock;bestB=b.slice();bestA=a.slice();bestGScale=gScale;
            }
          }else if(!unrestrained&&(muReq>bestMu+1e-12||(Math.abs(muReq-bestMu)<=1e-12&&t+safety*shock>bestTan))){
            bestMu=muReq;bestTan=t+safety*shock;bestB=b.slice();bestA=a.slice();bestGScale=gScale;
          }
        }
      }
      pulls.push(exactMinPull,exactMaxPull);
      if(bestB&&bestA)mixedScenarios.push(makeScenario(fc.nominal_br_t,evalMatrix(mat,bestB,bestA),bestGScale,"mixed_slip"));
    }else{
      const fxMin=minimizeBilinear(mat.pairs.map(r=>r.map(p=>p.fx)),mat.fixedBr,mat.movingBr);
      const fxMax=minimizeBilinear(mat.pairs.map(r=>r.map(p=>-p.fx)),mat.fixedBr,mat.movingBr);
      const fyMin=minimizeBilinear(mat.pairs.map(r=>r.map(p=>p.fy)),mat.fixedBr,mat.movingBr);
      const fyMax=minimizeBilinear(mat.pairs.map(r=>r.map(p=>-p.fy)),mat.fixedBr,mat.movingBr);
      const yawMin=minimizeBilinear(mat.pairs.map(r=>r.map(p=>p.mz-(cx*p.fy-cy*p.fx))),mat.fixedBr,mat.movingBr);
      const yawMax=minimizeBilinear(mat.pairs.map(r=>r.map(p=>-(p.mz-(cx*p.fy-cy*p.fx)))),mat.fixedBr,mat.movingBr);
      extraVertices.push(
        {b:yawMin.b,a:yawMin.a,tag:"mixed_slip"},
        {b:yawMax.b,a:yawMax.a,tag:"mixed_slip"},
        {b:fxMin.b,a:fxMin.a,tag:"mixed_slip"},
        {b:fxMax.b,a:fxMax.a,tag:"mixed_slip"},
        {b:fyMin.b,a:fyMin.a,tag:"mixed_slip"},
        {b:fyMax.b,a:fyMax.a,tag:"mixed_slip"},
      );
      const muRef=row.mu??0.5;
      for(let k=0;k<8;k++){
        const th=k*Math.PI/4,ct=Math.cos(th),st=Math.sin(th);
        const dirSol=minimizeBilinear(mat.pairs.map(r=>r.map(p=>-ct*p.fx-st*p.fy-muRef*p.fz)),mat.fixedBr,mat.movingBr);
        extraVertices.push({b:dirSol.b,a:dirSol.a,tag:"mixed_slip"});
      }
      let worstSlip:ReturnType<typeof makeScenario>|undefined;
      for(const v of extraVertices){
        for(const gScale of gScales){
          const sc=makeScenario(fc.nominal_br_t,evalMatrix(mat,v.b,v.a),gScale,v.tag);
          // A larger tangential force with much more preload must not
          // displace an earlier case that actually slips or has no reaction.
          const isWorse=!worstSlip||(sc.required_mu??Infinity)>(worstSlip.required_mu??Infinity)||
            (sc.required_mu===worstSlip.required_mu && sc.tangent_n>worstSlip.tangent_n);
          if(isWorse)worstSlip=sc;
        }
      }
      if(worstSlip)mixedScenarios.push(worstSlip);

      // The interval bounds straight slip and yaw about the support centroid.
      // Combined traction around the pressure centre is sampled only.
      partialTwist=true;
      const maxVertexMu=Math.max(...[...base,...mixedScenarios].map(s=>s.required_mu??0));
      for(const gScale of gScales){
        const fxAbsMax=Math.max(Math.abs(gScale*fx+fxMin.lb),Math.abs(gScale*fx-fxMax.lb));
        const fyAbsMax=Math.max(Math.abs(gScale*fy+fyMin.lb),Math.abs(gScale*fy-fyMax.lb));
        const tUb=Math.hypot(fxAbsMax,fyAbsMax)+safety*(row.tangent_n??0);
        const rLb=pullMin!.lb-gScale*fz-safety*(row.opening_n??0);
        const mzCentre=gScale*(mz-(cx*fy-cy*fx));
        const yawUb=Math.max(Math.abs(mzCentre+yawMin.lb),Math.abs(mzCentre-yawMax.lb));
        const muUb=grip(tUb,rLb,yawUb);
        if(row.mu!==undefined&&(muUb===undefined||muUb>row.mu+1e-8)&&maxVertexMu<=row.mu+1e-8)
          mixedSlipBoundConservative=true;
      }
    }

    return [...base,...mixedScenarios];
  });

  const weak=Math.min(...pulls),strong=Math.max(...pulls);
  const tensileFail=weak<=required+64*Number.EPSILON*Math.max(Math.abs(weak),required);
  if(tensileFail)issues.push("Closing force falls short or has no positive reserve. Move the seam, reduce the gap or add a latch.");
  const peelFail=scenarios.some(s=>s.edge_mm!==undefined&&s.edge_mm<=1e-9);
  if(peelFail){
    issues.push(mixedChangedTipping
      ?"Mixed magnet strengths within the allowed remanence range tip the joint about a printed edge. Widen the seating footprint, specify a tighter grade or match the magnets."
      :"The load tips the joint about a printed edge or reaches that edge with no margin. Widen the seating footprint, move the magnets or change the load path.");
  }
  if(mixedPeelBoundConservative)
    notes.push("Large-array mixed-strength tipping used a conservative pairwise interval lower bound; verify with matched-grade magnets.");
  if(mixedSlipBoundConservative)
    notes.push("Large-array mixed-strength sliding interval upper bound exceeds specified friction while sampled mixed-strength cases pass; add positive shear location or tighter grade control.");
  if(row.support_mm.length<3)issues.push("No bearing footprint for a tipping check. Model coplanar pads, a shoulder or a seated stop on the two members.");
  if(planes.length>1)notes.push("Screened the extreme bearing planes. Verify simultaneous seating and local pressure on the stepped contact.");
  const imposed=Math.hypot(fx,fy)+shock+(row.tangent_n??0);
  const freeTwist=Math.max(...scenarios.map(s=>s.free_twist_nmm));
  const originTwist=Math.max(...scenarios.map(s=>s.twist_nmm));
  const twist=Math.max(freeTwist,originTwist);
  if(freeTwist>1e-6)notes.push("The resultant shear alone cannot balance the moment about the pressure centre. Check torsional friction.");
  if(partialTwist)notes.push("Combined slip and twist were sampled at selected magnet strengths. Test the assembled seam.");
  if(twist>1e-6)notes.push("Off-centre loading or magnet imbalance can twist the seam. Required friction is a lower bound. Simultaneous rotation and translation need a locating feature or a contact test.");
  const shear=Math.max(...scenarios.map(s=>s.tangent_n));
  const required_mu=Math.max(...scenarios.map(s=>s.required_mu??0));
  if(row.demand.bearing)notes.push("Gravity carried by "+row.demand.bearing+". Check that support in the real assembly.");
  let slipMode:"pass"|"fail"|"needs_friction"|"not_modelled"="pass";
  const hasDemand=shear>.001 || twist>1e-6;
  if(hasDemand && row.mu===undefined && (imposed>.001 || Math.abs(mz)>1e-6)){
    slipMode="needs_friction";
    const need=scenarios.some(s=>s.required_mu===undefined)?"requires positive shear restraint":"needs static friction of at least "+n(required_mu);
    issues.push("Sliding load "+n(shear)+" N "+(twist>1e-6?"and twisting moment "+n(twist)+" N mm ":"")+need+". Model a load-bearing lip, rail or key, or supply the coefficient for these mating faces.");
  }else if(hasDemand){
    if(row.mu===undefined)notes.push("Check the shear load on a key, rail or lip, or measure friction of the mating faces.");
    else if(scenarios.some(s=>s.required_mu===undefined||s.required_mu>row.mu!+1e-8)){
      slipMode="fail";
      issues.push(twist>1e-6?"Surface friction cannot resist the tangential or twisting load. Provide a positive locating feature.":
        "The specified surface friction cannot carry the tangential load. Provide positive shear location.");
    }else if(required_mu>0&&required_mu>=row.mu-64*Number.EPSILON*Math.max(required_mu,row.mu)){
      slipMode="fail";
      issues.push("The specified friction leaves no positive margin before slip. Provide a locating feature or verify a higher value.");
    }
  }
  const scalarShear=(row.tangent_n??0)>0;
  if(scalarShear)notes.push("The additional tangential load gives a magnitude only. Its application point and resulting torque are unverified.");
  if(shock>0)notes.push("The separate slip and yaw bounds cannot verify combined grip during a shock.");
  if(slipMode==="pass"&&(scalarShear||shock>0||partialTwist||mixedSlipBoundConservative||twist>1e-6||hasDemand&&row.mu===undefined))
    slipMode="not_modelled";
  if(row.service_c!==undefined&&row.rated_c===undefined)
    notes.push("Temperature limit unknown. Check the supplier's working limit for the actual geometry before relying on room-temperature pull.");
  if(row.service_c!==undefined&&q.br_t===undefined&&row.service_c>30)
    notes.push("The weak end includes the reversible loss at temperature. Permanent loss needs the supplier curve for this shape.");
  if(!row.gap_limits_mm)notes.push("Nominal separation from use(). Include adhesive thickness and compare the largest and smallest seating gaps before committing.");
  if(row.service_c!==undefined&&row.rated_c!==undefined&&row.service_c>row.rated_c)issues.push("Service exceeds the stated magnet temperature limit.");
  if(row.service_c!==undefined&&row.rated_c===undefined){
    // Unnamed stock gets the lowest usual limit. A low supplied remanence is not neodymium.
    const ceiling=Math.min(...[...q.fixed,...(q.moving??[])].flatMap(s=>{
      const br=s.br_t??(s.grade?undefined:q.br_t);
      return br!==undefined&&!s.grade&&br<1?[]:[nominalGradeMaxC(s.grade??(s.br_t===undefined?q.grade:undefined))];
    }));
    if(row.service_c>ceiling)issues.push("Service at "+n(row.service_c)+" °C exceeds the usual "+ceiling+" °C limit for "+(q.grade||q.fixed.some(s=>s.grade)?"this magnet grade":"unnamed neodymium stock")+". Use a higher-temperature grade or give the supplier's rating.");
  }
  if(row.grade_basis==="sensitivity")
    notes.push("Illustrative grade "+(row.illustrative_grade??"cited")+" treated as sensitivity only; full assumed NdFeB range ("+n(weak)+"–"+n(strong)+" N) preserved because actual stock grade is unconfirmed.");
  else if(c.assumption==="assumed-NdFeB-range")
    notes.push("Ungraded stock. Verify the assumed NdFeB range and assembled pull.");
  if(row.opening_n===undefined&&required<=1e-9)
    notes.push("No opening load declared (0 N demand); tensile and peel pass only for zero external pull. Supply opening_n or jolt_g if the seam carries service load.");
  if(row.release_max_n===undefined)
    notes.push("No maximum release effort (release_max_n) declared; verify hand separation is acceptable up to "+n(strong)+" N.");
  if(shock>0)notes.push("Screened quasi-static inertial force and peel about each bearing edge at the centre of mass. Impact, torsional slip and transient latch response still need tests.");
  if(c.registration.planar_response!=="restoring")notes.push("Check in-plane registration with the printed locating features.");
  if(c.half_turn_collision)notes.push("Stepped magnets collide if reversed 180 degrees. Verify mechanical keying.");
  else if(c.half_turn_pull_n!==undefined&&c.half_turn_pull_n>Math.max(0.05,Math.abs(weak)*1e-3))
    notes.push("Reversed assembly attracts ("+n(c.half_turn_pull_n)+" N at 180 degrees). Use asymmetric polarity or geometric keying if reversal matters.");
  const releaseDist=row.release_mm??row.release?.distance_mm;
  // A support reaction at the seat no longer holds up a departing part.
  // Offset arrays can pull harder partway through a stroke than at either end.
  const weight=row.demand.withdrawal_gravity_n??fz;
  let peak=strong,at=0;
  let release_travel:{distance_mm:number;pull_n:[number,number];seat_pull_n:[number,number];
    sampled_peak_pull_n:number;at_mm:number;sampled_effort_n:number;positions:number}|undefined;
  if(releaseDist!==undefined&&Number.isFinite(releaseDist)&&releaseDist>0){
    const positions=new Set<number>([releaseDist]);
    // Uniform coverage plus finer resolution near closure for long strokes.
    for(let i=1;i<16;i++)positions.add(i*releaseDist/16);
    for(let d=releaseDist/32;d>.01;d/=2)positions.add(d);
    let rLow=Infinity,rHigh=-Infinity,conservative=false;
    for(const {layout} of endpoints)for(const lift_mm of positions){
      const bounds=axialPull(layout,{lift_mm});
      const [lo,hi]=bounds.pull_n;
      conservative ||= bounds.conservative;
      if(hi>peak){peak=hi;at=lift_mm;}
      if(lift_mm===releaseDist){rLow=Math.min(rLow,lo);rHigh=Math.max(rHigh,hi);}
    }
    release_travel={distance_mm:releaseDist,pull_n:[rLow,rHigh],seat_pull_n:[weak,strong],
      sampled_peak_pull_n:peak,at_mm:at,sampled_effort_n:Math.max(0,peak-weight),positions:positions.size+1};
    notes.push("Straight withdrawal sampled at "+(positions.size+1)+" positions for each seating case. The peak between poses, guide friction and other restraints remain unverified.");
    if(conservative)notes.push("Large-array withdrawal uses conservative independent-pair bounds.");
    if(row.release?.sampled_only)
      notes.push("Withdrawal clearance is sampled only. A contact interval up to "+n(row.release.largest_unresolved_interval_mm??0)+" mm remains unresolved.");
    if(companionKinds.length){
      notes.push("Magnetic pull at "+n(releaseDist)+" mm straight separation is "+n(rLow)+"–"+n(rHigh)+" N (magnetic field only; companion "+
        companionKinds.join("/")+" deflection or engagement force is separate and unmodelled).");
    }else if(releaseDist<2){
      notes.push("Magnetic pull at "+n(releaseDist)+" mm straight separation is "+n(rLow)+"–"+n(rHigh)+" N (short pre-travel, not full hand withdrawal).");
    }
  }else if(companionKinds.length){
    notes.push("Companion "+companionKinds.join("/")+" present without declared release_mm travel or release sequence; verify real egress path, catch clearance and separation effort up to "+n(strong)+" N magnetic pull (companion kinematics unmodelled).");
  }
  if(row.release_max_n!==undefined){
    if(peak-weight>row.release_max_n)
      issues.push("Straight withdrawal exceeds the requested release effort at "+n(at)+" mm. Give the user leverage or reduce pull and recheck.");
    else if(!release_travel)
      notes.push("Release effort was compared only at the installed pose. Set release_mm to check pull through the stroke.");
  }
  const hasFloorRetention=row.seats.some(s=>(s.floor_retention_mm??0)>0);
  const hasThickTol=row.seats.some(s=>(s.thickness_tolerance_mm??0)>0);
  if(hasFloorRetention||hasThickTol)
    notes.push("Declared flush-seating budget ("+
      [...(hasFloorRetention?["floor retention"]:[]),...(hasThickTol?["thickness tolerance"]:[])].join(" + ")+
      ") checked against pocket headroom; verify real stack during pause.");
  if(row.postprocess_note)notes.push("Post-processing: "+row.postprocess_note);
  const peelMode:"pass"|"fail"|"not_modelled"=peelFail?"fail":row.support_mm.length<3||mixedPeelBoundConservative||scenarios.some(s=>s.edge_mm===undefined)?"not_modelled":"pass";
  return {basis:c.assumption,pull_n:[weak,strong],gap_mm:gaps,opening_demand_n:required,shear_n:shear,twist_nmm:originTwist,free_twist_nmm:freeTwist,required_mu,
    modes:{tensile:tensileFail?"fail":"pass",peel:peelMode,slip:slipMode},
    ...(release_travel?{release_travel}:{}),
    scenarios,half_turn_pull_n:c.half_turn_pull_n,registration:c.registration.planar_response,issues,notes};
}

const n=(x:number)=>Number(x.toPrecision(3));
/** Resolve after the isolated inspector measures use(), and before the
 * design can be selected as final. Use the same solver as question mode. */
export function resolveConnections(output:Checked){
  const p=output.purpose;
  if(!p?.connections?.length)return;
  const samePair=(a:[string,string],b:[string,string])=>
    (a[0]===b[0]&&a[1]===b[1])||(a[0]===b[1]&&a[1]===b[0]);
  for(const c of p.connections){
    if(c.by!=="magnet")continue;
    const row=c as Magnetic;
    const requirement="connection "+row.name;
    const companionRows=p.connections.filter(o=>o.by!=="magnet"&&samePair(o.between,row.between));
    const companions=[...new Set(companionRows.map(o=>o.by))];
    let refusal:string|undefined;
    try{
      const s=row.response=evaluateConnection(row,companions);
      if(s.scenarios.some(x=>!Number.isFinite(x.reaction_n)||x.edge_mm!==undefined&&!Number.isFinite(x.edge_mm)))
        throw new Error("Unresolved contact geometry.");
      refusal=s.issues.length?s.issues.join(" "):undefined;
      p.not_checked.push(...s.notes.map(note=>row.name+". "+note));
      for(const cr of companionRows){
        if(cr.postprocess_note){
          const pp=cr.name+". Post-processing: "+cr.postprocess_note;
          if(!p.not_checked.includes(pp))p.not_checked.push(pp);
        }
      }
      const poles=row.seats.map(m=>m.body+" "+m.facing).join(", ");
      const travelNote=s.release_travel
        ?" Peak sampled effort including weight "+n(s.release_travel.sampled_effort_n)+" N at "+n(s.release_travel.at_mm)+" mm. Pull at "+n(s.release_travel.distance_mm)+" mm straight separation "+s.release_travel.pull_n.map(n).join("–")+" N"
          +(companions.length?" (magnetic only; "+companions.join("/")+" deflection separate). ":". ")
        :"";
      p.requirements.push({requirement,status:refusal?"fail":"pass",unverified_capacity:true,
        says:row.seats.length+" magnets. Estimated pull "+s.pull_n.map(n).join("–")+" N at "+
             [...new Set(s.gap_mm.map(n))].join("–")+" mm separation. Opening load "+n(s.opening_demand_n)+" N."+travelNote+" "+
             (s.shear_n>.001&&!refusal?"Tangential load "+n(s.shear_n)+" N. Required friction coefficient at least "+n(s.required_mu)+". ":"")+
             (refusal??"Verify retention and release after assembly. Facing the seam, "+poles+"."),
        ...(refusal?{fix:refusal}:{})});
    }catch(err){
      refusal="Check both halves of "+row.name+". "+String(err).slice(0,240);
      p.requirements.push({requirement,status:"not_modelled",says:refusal,fix:refusal});
    }
    if(refusal){
      p.ready=output.ready=false;
      p.blocked.push(requirement+". "+refusal);
    }
  }
  const unverified=p.requirements.filter(r=>r.unverified_capacity&&r.status==="pass").map(r=>r.requirement);
  if(unverified.length&&output.ready!==false&&p.ready!==false){
    const summary="Ready covers checked geometry and modelled loads only; connections with unverified capacity ("+
      [...new Set(unverified)].join(", ")+") still require separate capacity or physical verification.";
    if(!p.not_checked.includes(summary))p.not_checked.push(summary);
  }
}

