/**
 * Axial force of uniformly magnetized, parallel, through-thickness poles.
 * The integral of z/(2π |r|³) against the overlap of two pole faces has
 * units of area. Its z→0+ limit is the overlap itself. Combine all four
 * signed face pairs, not point dipoles at contact. See docs/magnets.md.
 */
export type Face = {diameter_mm:number} | {width_mm:number; length_mm:number};
const PI=Math.PI;
const gauss=(()=>{
  const pairs:[number,number][]=[];
  const n=32;
  for(let i=1;i<=n/2;i++){
    let t=Math.cos(PI*(i-0.25)/(n+0.5)),slope=0;
    for(let k=0;k<10;k++){
      let p=1,q=t;
      for(let j=2;j<=n;j++)[p,q]=[q,((2*j-1)*t*q-(j-1)*p)/j];
      slope=n*(t*q-p)/(t*t-1);
      const step=q/slope;
      t-=step;
      if(Math.abs(step)<2e-16) break;
    }
    const w=2/((1-t*t)*slope*slope);
    pairs.push([-t,w],[t,w]);
  }
  return pairs;
})();

/** Split precisely at changes of overlap and resolve either shoulder of a narrow pole. */
function integrate(min:number,max:number,splits:number[],z:number,fn:(x:number)=>number) {
  const points=[min,...splits.filter(x=>x>min&&x<max),max].sort((a,b)=>a-b);
  let sum=0;
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i];
    if(a===b)continue;
    // du = z dx/(z²+x²). Split wide cells so close faces don't
    // hide an entire edge inside the last quadrature node.
    const pieces=Math.ceil(Math.log2(1+Math.abs(b-a)/Math.max(z,Math.min(Math.abs(a),Math.abs(b)))));
    const n=Math.max(1,pieces);
    const increasing=Math.abs(a)<Math.abs(b);
    const delta=(b-a)/(2**n-1);
    for(let j=0;j<n;j++){
      const v=delta*(2**j-1),w=delta*(2**(j+1)-1);
      const lo=increasing?a+v:b-w,hi=increasing?a+w:b-v;
      const half=Math.atan2(z*(hi-lo),z*z+hi*lo)/2;
      const mid=Math.atan2(lo,z)+half;
      // Smooth the 3/2 power at the outer rim of a circular overlap.
      for(const [t,weight] of gauss){
        const u=t*PI/2;
        sum+=half*weight*(PI/2)*Math.cos(u)*fn(z*Math.tan(mid+Math.sin(u)*half));
      }
    }
  }
  return sum;
}

// Complete elliptic integral E. Input is the complementary modulus, so an
// extremely close pair does not lose the small difference 1−k².
function elliptic(b:number):[number,number]{
  let a=1, sum=(1+b*b)/2, weight=1;
  for(let i=0;i<24;i++){
    const c=(a-b)/2;
    if(c<1e-15)break;
    sum-=weight*c*c;
    [a,b]=[(a+b)/2,Math.sqrt(a*b)];
    weight*=2;
  }
  return [PI/(2*a),PI*sum/(2*a)];
}
function lens(diameter:number,r:number){
  if(r>=diameter)return 0;
  if(r<=0)return PI*diameter**2/4;
  const a=Math.acos(r/diameter);
  return diameter**2/2*(a<0.001?a**3*(2/3-2*a*a/15):a-Math.sin(a)*Math.cos(a));
}
/** Overlap area and circle-1 segment area for two circles of radii r1, r2 at distance r. */
function lensPair(r1:number,r2:number,r:number):[number,number]{
  if(r>=r1+r2)return [0,0];
  if(r<=Math.abs(r1-r2)){
    if(r1<=r2){const a=PI*r1*r1;return [a,a];}
    return [PI*r2*r2,0];
  }
  const c1=Math.max(-1,Math.min(1,(r*r+r1*r1-r2*r2)/(2*r*r1)));
  const c2=Math.max(-1,Math.min(1,(r*r+r2*r2-r1*r1)/(2*r*r2)));
  const a1=Math.acos(c1),a2=Math.acos(c2);
  const seg=(rad:number,a:number)=>rad*rad*(a<0.001?a**3*(2/3-2*a*a/15):a-Math.sin(a)*Math.cos(a));
  const s1=seg(r1,a1),s2=seg(r2,a2);
  return [s1+s2,s1];
}
function disc(diameter:number,d:number,z:number) {
  if(z===0)return lens(diameter,d);
  // Angular integral about the axis of the overlap function. With
  // u=atan((r−d)/z) only one smooth finite integral remains.
  return integrate(-d,diameter-d,[0],z,x=>{
    const r=d+x, outer=Math.hypot(r+d,z);
    return lens(diameter,r)*(2/PI)*r/outer*elliptic(Math.hypot(x,z)/outer)[1];
  });
}
function discPairAz(r1:number,r2:number,d:number,z:number){
  const az=Math.abs(z);
  if(az===0)return lensPair(r1,r2,d)[0];
  const rmax=r1+r2,rmin=Math.abs(r1-r2);
  return integrate(-d,rmax-d,[0,rmin-d],az,x=>{
    const r=d+x;
    if(r<=0||r>=rmax)return 0;
    const [area]=lensPair(r1,r2,r);
    const outer=Math.hypot(r+d,az);
    return area*(2/PI)*r/outer*elliptic(Math.hypot(x,az)/outer)[1];
  });
}
function block(width:number,length:number,dx:number,dy:number,z:number){
  if(z===0)return Math.max(0,width-Math.abs(dx))*Math.max(0,length-Math.abs(dy));
  return integrate(dx-width,dx+width,[0,dx],z,x=>{
    const h=Math.hypot(z,x);
    // Integrate the triangular y overlap exactly. Antiderivative of
    // y/sqrt(h²+y²) at both edges and the peak.
    const y=Math.hypot(h,dy-length)+Math.hypot(h,dy+length)-2*Math.hypot(h,dy);
    return Math.max(0,width-Math.abs(x-dx))*y/(2*PI);
  });
}
const mu0=4*PI*1e-7;
export function poleForceN(face:Face,thickness:number,gap:number,br:number,dx=0,dy=0) {
  const area=(z:number)=>"diameter_mm" in face?disc(face.diameter_mm,Math.hypot(dx,dy),z):
    block(face.width_mm,face.length_mm,dx,dy,z);
  const effective=area(gap)-2*area(gap+thickness)+area(gap+2*thickness);
  return br*br*1e-6*effective/(2*mu0);
}

// Integrate in linear coordinates, with vanishing endpoint weight. A
// contact edge has only a logarithmic singularity after the angular
// integral. Resolve its inner scales explicitly for small offsets.
function interval(end:number,edges:number[],f:(x:number)=>number){
  const split=[0,...edges.filter(d=>d>0&&d<end),end].sort((a,b)=>a-b);
  let total=0;
  for(let i=1;i<split.length;i++){
    const a=split[i-1],b=split[i];
    if(a===b)continue;
    for(const [t,weight] of gauss){
      const x=t*PI/2;
      total+=weight*(b-a)*PI/4*Math.cos(x)*f(a+(b-a)/2*(1+Math.sin(x)));
    }
  }
  return total;
}

/** Tangential force from the gradient of surface interaction energy.
 * Integrate by parts onto the slope of the overlap, which works even
 * for contact. This is distinct from friction between the printed faces. */
function discRadial(diameter:number,d:number,z:number){
  if(d===0)return 0;
  const edges=[d];
  for(let s=Math.max(z,diameter*1e-7);s<diameter;s*=8)edges.push(d-s,d+s);
  return interval(diameter,edges,r=>{
    const w=Math.hypot(d+r,z),m=4*d*r/(w*w);
    let v:number;
    if(m<.001)v=PI/2*m*m*(1/16+m*(3/64+m*75/2048));
    else{
      const [K,E]=elliptic(Math.hypot(r-d,z)/w);
      v=(1-m/2)*K-E;
    }
    return Math.sqrt((diameter-r)*(diameter+r))*w*v/(PI*d);
  });
}

// Primitive of the triangular transverse overlap / distance.
function lineIntegral(x:number,length:number,y:number,z:number){
  const h=Math.hypot(x,z);
  const fn=(v:number)=>v*Math.asinh(v/h)-Math.hypot(v,h);
  return fn(y-length)-2*fn(y)+fn(y+length);
}
function blockAxis(width:number,length:number,dx:number,dy:number,z:number){
  if(!dx)return 0;
  const d=Math.abs(dx),edges=[d];
  for(let s=Math.max(z,width*1e-7);s<width;s*=8)edges.push(d-s,d+s);
  return Math.sign(dx)/(2*PI)*interval(width,edges,
    x=>lineIntegral(d-x,length,dy,z)-lineIntegral(d+x,length,dy,z));
}

export type Vector={x:number;y:number;z:number};
/** Force on the moving (upper) member. An attracting pair pulls down,
 * so has negative z. Positive dx moves that member to the right. */
export function pairVector(face:Face,t:number,gap:number,br:number,dx:number,dy:number):Vector{
  const z=-poleForceN(face,t,gap,br,dx,dy);
  const gradient=(f:(s:number)=>number)=>-br*br*1e-6*(f(gap)-2*f(gap+t)+f(gap+2*t))/(2*mu0);
  const d=Math.hypot(dx,dy);
  if(d===0)return {x:0,y:0,z};
  if("diameter_mm" in face){
    const f=gradient(s=>discRadial(face.diameter_mm,d,s));
    return {x:f*dx/d,y:f*dy/d,z};
  }
  return {x:gradient(s=>blockAxis(face.width_mm,face.length_mm,dx,dy,s)),
    y:gradient(s=>blockAxis(face.length_mm,face.width_mm,dy,dx,s)),z};
}

function intervalRange(start:number,end:number,edges:number[],f:(x:number)=>number){
  const split=[start,...edges.filter(d=>d>start&&d<end),end].sort((a,b)=>a-b);
  let total=0;
  for(let i=1;i<split.length;i++){
    const a=split[i-1],b=split[i];
    if(a===b)continue;
    for(const [t,weight] of gauss){
      const x=t*PI/2;
      total+=weight*(b-a)*PI/4*Math.cos(x)*f(a+(b-a)/2*(1+Math.sin(x)));
    }
  }
  return total;
}

/** Radial face-pair force kernel for unequal radii r1, r2 at lateral offset d and |z|. */
function discPairAr(r1:number,r2:number,d:number,z:number){
  if(d===0)return 0;
  const az=Math.abs(z),rmin=Math.abs(r1-r2),rmax=r1+r2;
  const edges=[d];
  for(let s=Math.max(az,rmax*1e-7);s<rmax;s*=8)edges.push(d-s,d+s);
  return intervalRange(rmin,rmax,edges,r=>{
    if(r<=rmin||r>=rmax)return 0;
    const w=Math.hypot(d+r,az),m=4*d*r/(w*w);
    let v:number;
    if(m<0.001)v=PI/2*m*m*(1/16+m*(3/64+m*75/2048));
    else{
      const [K,E]=elliptic(Math.hypot(r-d,az)/w);
      v=(1-m/2)*K-E;
    }
    const dAdr=Math.sqrt((rmax*rmax-r*r)*(r*r-rmin*rmin))/r;
    return dAdr*w*v/(PI*d);
  });
}

/** First moment of normal face-pair force about disc 2's centre along the offset axis d. */
function discPairMx(r1:number,r2:number,d:number,z:number){
  if(d===0)return 0;
  const az=Math.abs(z),rmin=Math.abs(r1-r2),rmax=r1+r2;
  if(az===0)return -d*lensPair(r1,r2,d)[1];
  return integrate(-d,rmax-d,[0,rmin-d],az,x=>{
    const r=d+x;
    if(r<=0||r>=rmax)return 0;
    const [,seg1]=lensPair(r1,r2,r);
    if(seg1===0)return 0;
    const w=Math.hypot(r+d,az),m=4*d*r/(w*w),oneM=(x*x+az*az)/(w*w);
    let ang:number;
    if(m<0.001)ang=-(PI/2)*m*(3/8+m*(9/32+m*225/1024))/oneM;
    else{
      const [K,E]=elliptic(Math.hypot(x,az)/w);
      ang=(2*oneM*K-(2-m)*E)/(m*oneM);
    }
    return (2/PI)*(r*r*seg1)*(oneM/w)*ang;
  });
}

export type DiscSpec={
  diameter_mm:number;thickness_mm:number;
  x_mm:number;y_mm:number;z_mm:number;
  br_t:number;polarity:1|-1;
};
export type Wrench={fx_n:number;fy_n:number;fz_n:number;tx_nmm:number;ty_nmm:number;tz_nmm:number};

/** Exact 3D overlap test for two parallel axial discs. Face-to-face contact is not a collision. */
export function discsCollide(
  a:Pick<DiscSpec,"diameter_mm"|"thickness_mm"|"x_mm"|"y_mm"|"z_mm">,
  b:Pick<DiscSpec,"diameter_mm"|"thickness_mm"|"x_mm"|"y_mm"|"z_mm">,
  tol_mm=1e-4,
):boolean{
  const d=Math.hypot(b.x_mm-a.x_mm,b.y_mm-a.y_mm);
  const dz=Math.abs(b.z_mm-a.z_mm);
  return d<(a.diameter_mm+b.diameter_mm)/2-tol_mm && dz<(a.thickness_mm+b.thickness_mm)/2-tol_mm;
}

/** Exact force (N) and intrinsic torque (N·mm, about moving disc centre) on moving due to fixed.
 * Handles unequal diameters, unequal thicknesses, unequal remanence, lateral offsets and signed face depths. */
export function discPairWrench(fixed:DiscSpec,moving:DiscSpec,tol_mm=1e-4):Wrench{
  if(discsCollide(fixed,moving,tol_mm))
    throw new Error("Magnet discs physically overlap at this pose.");
  const r1=fixed.diameter_mm/2,r2=moving.diameter_mm/2;
  const dx=moving.x_mm-fixed.x_mm,dy=moving.y_mm-fixed.y_mm,dz=moving.z_mm-fixed.z_mm;
  const d=Math.hypot(dx,dy);
  const pref=fixed.br_t*moving.br_t*1e-6/(2*mu0);
  const z1Faces:[1|-1,number][]=[[1,fixed.z_mm+fixed.thickness_mm/2],[-1,fixed.z_mm-fixed.thickness_mm/2]];
  const z2Faces:[1|-1,number][]=[[1,moving.z_mm+moving.thickness_mm/2],[-1,moving.z_mm-moving.thickness_mm/2]];
  let fz=0,fr=0,frTop=0,frBot=0,mx=0;
  for(const [q1,z1] of z1Faces){
    for(const [q2,z2] of z2Faces){
      const q=(fixed.polarity*q1)*(moving.polarity*q2);
      const zeta=z2-z1;
      // For two touching faces (zeta===0, d<r1+r2), take the one-sided limit from dz's sign.
      const sgn=zeta>0?1:zeta<0?-1:(d<r1+r2?(dz>=0?1:-1):0);
      if(sgn!==0){
        const az=discPairAz(r1,r2,d,zeta);
        fz+=q*sgn*pref*az;
        if(d>0)mx+=q*sgn*pref*discPairMx(r1,r2,d,zeta);
      }
      if(d>0){
        const frij=q*pref*discPairAr(r1,r2,d,zeta);
        fr+=frij;
        if(q2>0)frTop+=frij;else frBot+=frij;
      }
    }
  }
  const tauPerp=(moving.thickness_mm/2)*(frTop-frBot)-mx;
  if(d>1e-12){
    const ux=dx/d,uy=dy/d;
    return {fx_n:fr*ux,fy_n:fr*uy,fz_n:fz,tx_nmm:-tauPerp*uy,ty_nmm:tauPerp*ux,tz_nmm:0};
  }
  return {fx_n:0,fy_n:0,fz_n:fz,tx_nmm:0,ty_nmm:0,tz_nmm:0};
}

