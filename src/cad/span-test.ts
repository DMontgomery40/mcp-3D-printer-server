/** Small displacement, simply supported beam loaded at the centre.
 *
 * At one force and dwell, travel = a*(L/100)^3 + b*(L/100) + c.
 * a = F*100^3/(48 EI), b = F*100/(4 kGA). The nonnegative intercept
 * can include local compliance and fixture motion. It is not assigned to
 * the filament. An unknown or changing fixture can swamp the shear term.
 * We solve for a feasible set, never a least-squares point with hidden
 * negative compliance. This is a shop screen, not an ASTM test.
 */
import type {ErrorSpec,Metric} from "./measurement-range.js";
import type {testScope} from "./test-conditions.js";
type V=[number,number,number];
type Plane={r:V;max:number};
function dot(a:V,b:V){return a[0]*b[0]+a[1]*b[1]+a[2]*b[2];}
function cross(a:V,b:V):V{return [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];}
function feasible(planes:Plane[]){
  // Closed bounded polyhedron in three scaled coordinates. Its coordinate
  // extrema occur at vertices. Enumerate triples of the active planes.
  const vertices:V[]=[];
  for(let i=0;i<planes.length;i++)for(let j=0;j<i;j++)for(let k=0;k<j;k++){
    const p=planes[i],q=planes[j],r=planes[k];
    const a=cross(q.r,r.r), b=cross(r.r,p.r), c=cross(p.r,q.r);
    const d=dot(p.r,a);
    if(Math.abs(d)<1e-12)continue;
    const v=a.map((x,u)=>(p.max*x+q.max*b[u]+r.max*c[u])/d) as V;
    if(planes.every(h=>dot(h.r,v)<=h.max+1e-10))vertices.push(v);
  }
  return vertices;
}

const display=(x:number)=>String(+x.toPrecision(5));
type Scope=ReturnType<typeof testScope>;
type Band={span:number;min:number;max:number};
export function spanFit(bands:Band[],load:number,errors:ErrorSpec|undefined,depth:number,shared:boolean){
  const fits:Metric[]=[];
  const finish=(note:string)=>({fits,note});
  if(bands.length<4)return finish("Repeat at four or more spans to separate flex, shear and contact.");
  if(!errors || errors.absolute.length!==3 || errors.absolute.some(x=>!(x>0)) || load<=errors.absolute[1])
    return finish("Report positive limits for span, load and travel to separate flex, shear and contact.");
  const [eL,eP,eD]=errors.absolute;
  if(bands.some(b=>b.span-eL<24 || b.span+eL>150))
    return finish("Support spacing including uncertainty must stay within the fixture limits.");
  if(bands.some((b,i)=>i>0 && b.span-bands[i-1].span<=2*eL))
    return finish("Support intervals overlap. Repeat at distinct spacings or use the observed travel.");
  if(bands.some(b=>b.min<=eD))
    return finish("At least one deflection is below instrument resolution. Keep the direct span responses.");
  const planes:Plane[]=[{r:[-1,0,0],max:0},{r:[0,-1,0],max:0},{r:[0,0,-1],max:0}];
  // A pooled range must not hide incompatible repeats. Keep the outer
  // envelope for sensitivity, but also ask whether ONE set of nonnegative
  // coefficients can reproduce every reading within its stated errors.
  const commonPlanes=planes.slice();
  for(const {span,min,max} of bands){
    if(!depth || span-eL<8*depth || max+eD>.05*(span-eL) ||
        6*depth*(max+eD)>.02*(span-eL)**2)
      return finish("Use the observed deflections only. Check the measured depth, spans and small-motion limits.");
    const x=(span-eL)/100,y=(span+eL)/100;
    // Scale readings to the nominal load. Resetting a gauge allows
    // different errors at every span, despite identical displayed loads.
    // A single reused weight has only one common multiplicative error.
    // For nonnegative contact motion these intervals also enclose a fixed
    // intercept that does not change proportionally with a small load error.
    const upper=(v:number)=>(v+eD)*(shared?1:load/(load-eP));
    const lower=(v:number)=>(v-eD)*(shared?1:load/(load+eP));
    const add=(out:Plane[],hi:number,lo:number)=>
      out.push({r:[x**3,x,1],max:hi},{r:[-(y**3),-y,-1],max:-lo});
    add(planes,upper(max),lower(min));
    add(commonPlanes,upper(min),lower(max));
  }
  const vs=feasible(planes);
  if(!vs.length)return finish("No common nonnegative fit. Check zero, contact, force, setup and repeatability.");
  if(bands.some(b=>b.min!==b.max) && !feasible(commonPlanes).length)
    return finish("No common fit for all repeats within their error limits. Check drift, load and fixture movement. Use direct travel only.");
  for(const [i,k,title,unit] of [[0,1e6/48,"EI","N·mm²"],[1,100/4,"kGA","N"]] as const){
    const lo=Math.min(...vs.map(v=>v[i])),hi=Math.max(...vs.map(v=>v[i]));
    // A term consistent with zero gives an unbounded reciprocal.
    if(lo<=1e-9)continue;
    const common=shared?eP:0;
    const min=(load-common)*k/hi,max=(load+common)*k/lo;
    if(!Number.isFinite(max) || !(min>0))continue;
    // Report the reciprocal of mid-compliance. There is no probability
    // model here, so this coordinate is not a statistical expected value.
    fits.push({quantity:title+" (inverse mid-compliance)",unit,min,mean:2*min/(1+min/max),max});
  }
  if(!fits.length)return finish("The readings cannot separate bending and shear. Use the measured span responses.");
  if(fits.length===1)return finish((fits[0].unit==="N"?"EI":"kGA")+" remains unresolved. Keep the fixture and load unchanged.");
  return finish("Coupled ranges at this load. The two representative values need not form a feasible pair.");
}

export function sectionObservation(scope:Scope,rows:number[][],columns:string[],errorSpec?:ErrorSpec){
  const unit=scope.setup.loadUnit??"N";
  const factor=unit==="g" ? .00980665 : 1;
  const input=rows[0][1];
  const [eL,eP,eD]=errorSpec?.absolute??[0,0,0];
  const groups=new Map<number,number[]>();
  if(input<=eP)throw new Error("Use a load above its error limit.");
  for(const [span,load,travel] of rows){
    if(load!==input)throw new Error("Hold one total load across repeats and spans. Save each different load separately.");
    if(span-eL<24||span+eL>150)throw new Error("Keep support spacing within 24–150 mm including its error.");
    if(travel+eD>.05*(span-eL))throw new Error("Reduce the load. Use travel up to 5% of the span including error.");
    if(Math.round(span*1000)/1000!==span)throw new Error("Use up to three decimal places for the support spacing.");
    const values=groups.get(span)??[];
    values.push(travel);
    groups.set(span,values);
  }
  if(groups.size>6)throw new Error("Record one to six support spacings at a time.");
  const metrics:Metric[]=[], bands:Band[]=[];
  for(const [span,v] of [...groups].sort(([a],[b])=>a-b)){
    if(v.length<2)throw new Error("Record at least two readings at every span, re-zeroing after unload.");
    const min=Math.min(...v),max=Math.max(...v),mean=v.reduce((a,b)=>a+b)/v.length;
    bands.push({span,min,max});
    metrics.push({quantity:"Travel at "+span+" mm span",unit:"mm",min,max,mean,
      sampleSd:Math.sqrt(v.reduce((a,b)=>a+(b-mean)**2,0)/(v.length-1)),
      ...(errorSpec?{boundedMin:Math.max(0,min-eD),boundedMax:max+eD}:{})});
  }
  const shared=scope.setup.loadHistory==="Same dead weight";
  const {fits,note}=spanFit(bands,input*factor,errorSpec?
    {...errorSpec,absolute:[eL,eP*factor,eD]}:undefined,Number(scope.setup.thicknessMm),shared);
  const regime="Centre load "+input+" "+unit+" · spans "+bands.map(b=>b.span).join(", ")+" mm";
  const summary=[regime,...metrics.map(m=>m.quantity+" · "+display(m.mean)+" ["+display(m.min)+"–"+display(m.max)+"] mm"),
    ...fits.map(m=>m.quantity.split(" ")[0]+" "+display(m.min)+"–"+display(m.max)+" "+m.unit),note].join(" · ");
  return {test:"section",...scope,regime,referenceInput:input,metrics:[...metrics,...fits],columns,summary,count:rows.length,
    ...(errorSpec?{errorSpec}:{}),limits:(shared?"One shared weight. ":"Load error may vary per reading. ")+"EI and kGA ranges include supplied errors given fixed contact compliance. Their centres are inverse mid-compliances. Reuse at the measured setup, load, dwell and spans only. No strength rating."};
}

