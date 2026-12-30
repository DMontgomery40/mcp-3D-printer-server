import type {Metric} from "./measurement-range.js";

export type GaugeTarget={feature:"outside"|"opening";drawing_mm?:number;target_mm?:number;allowed_error_mm?:number};
const round=(x:number)=>Math.abs(x)<1e-10?0:Number(x.toPrecision(9));
const span=(xs:number[])=>xs.map(round);
export const dimensions=[12,32,52,6,16,26];
export const columns=["Outside 12 mm","Outside 32 mm","Outside 52 mm","Opening 6 mm","Opening 16 mm","Opening 26 mm"];
type Stat="low"|"high"|"mean";
function line(x:number,a:number,b:number,c:number,d:number){
  return c+(x-a)*(d-c)/(b-a);
}
function calibration(metrics:Metric[],feature:GaugeTarget["feature"]){
  const start=feature==="outside"?0:3;
  const points=metrics.slice(start,start+3).map((m,i)=>{
    if(m.quantity!==columns[start+i]||m.unit!=="mm")throw new Error("Check gauge definition and recorded column order.");
    return {x:dimensions[start+i],low:m.boundedMin??m.min,mean:m.mean,high:m.boundedMax??m.max};
  });
  if(points.length!==3)throw new Error("Need three separate measurements for each feature.");
  const [a,b,c]=points;
  const chord=(k:Stat)=>(a[k]+c[k])/2;
  const gain=(c.mean-a.mean)/(c.x-a.x);
  const separated=points.every((p,i)=>!i||p.low>points[i-1].high);
  const fit={feature,domain_mm:[a.x,c.x],endpoint_scale:round(gain),endpoint_offset_mm:round(a.mean-gain*a.x),
    middle_check:{nominal_mm:b.x,predicted_mm:round(chord("mean")),observed_mm:round(b.mean),
      residual_mm:round(b.mean-chord("mean")),overlaps_chord:b.low<=chord("high")+1e-9&&b.high>=chord("low")-1e-9},
    separated};
  const project=(x:number,k:Stat)=>{
    const [p,q]=x<b.x?[a,b]:[b,c];
    return line(x,p.x,q.x,p[k],q[k]);
  };
  const invert=(y:number,k:Stat)=>{
    const [p,q]=y<b[k]?[a,b]:[b,c];
    return line(y,p[k],q[k],p.x,q.x);
  };
  return {a,b,c,fit,project,invert};
}
export function gaugeSummary(metrics:Metric[]){
  return (["outside","opening"] as const).map(f=>{
    const {fit}=calibration(metrics,f);
    return f+" ×"+fit.endpoint_scale+" "+(fit.endpoint_offset_mm<0?"−":"+")+
      Math.abs(fit.endpoint_offset_mm)+" mm, middle residual "+fit.middle_check.residual_mm+" mm"+
      (fit.separated?"":" (overlap, repeat with a finer gauge)");
  }).join(" · ");
}

/** Piecewise linear response through the measured levels. The outer-point line
 * is evaluated on the unused middle size first to expose a poor scale-only rule.
 * The lower and upper envelopes are interpolated in dimension space, not as
 * independent errors on the correlated scale and intercept. */
export function gaugePrediction(metrics:Metric[],q:GaugeTarget){
  if((q.target_mm===undefined)===(q.drawing_mm===undefined) ||
    (q.allowed_error_mm!==undefined&&q.target_mm===undefined))
    throw new Error("Provide either the drawing dimension or a finished target with optional symmetric error.");
  const {a,b,c,fit,project,invert}=calibration(metrics,q.feature);
  const base={...fit,observed_domain_mm:span([a.mean,c.mean]),request:q,
    meaning:"Interpolate only on this print axis, process and feature. The range covers recorded repeats and supplied error limits. The middle check tests a single straight line. No allowance for unrelated geometry, process drift or layer-one flare."};
  if(!fit.separated)return {...base,status:"overlap",next:"Overlapping levels. Recheck the units, instrument and measurement force."};
  const target=q.target_mm;
  // A target just outside the mean response may still have a feasible
  // tolerance band at an endpoint. Never extrapolate the fitted response.
  const tolerance=q.allowed_error_mm;
  if(target!==undefined&&(target+(tolerance??0)<a.mean-1e-9||target-(tolerance??0)>c.mean+1e-9))
    return {...base,status:"outside",next:"Target band lies beyond measured finished sizes. Use a closer witness."};
  let x=target===undefined?q.drawing_mm!:target<=a.mean?a.x:target>=c.mean?c.x:invert(target,"mean");
  if(x<a.x||x>c.x)return {...base,status:"outside",next:"Drawing dimension lies beyond the test span."};
  // A drawing is feasible only when BOTH envelopes stay inside the
  // requested tolerance. Do not treat the central inverse as sufficient.
  let decision;
  if(target!==undefined&&tolerance!==undefined){
    const small=target-tolerance,big=target+tolerance;
    const lo=small<=a.low?a.x:small>c.low?Infinity:invert(small,"low");
    const hi=big>=c.high?c.x:big<a.high?-Infinity:invert(big,"high");
    const feasible=lo<=hi+1e-9;
    if(feasible)x=Math.max(lo,Math.min(x,hi));
    decision={status:feasible?"within_interpolated_inputs":"no_common_window",
      ...(feasible?{drawing_window_mm:span([lo,hi])}:{}),
      ...(Math.abs(fit.middle_check.residual_mm)>tolerance+1e-9&&![a.x,b.x,c.x].some(v=>Math.abs(x-v)<1e-9)?
        {verify_at_target:"The endpoint line missed the middle by more than this tolerance. Check a witness at the requested size."}:{})};
  }
  return {...base,status:"estimate",drawing_mm:round(x),finished_mm:round(project(x,"mean")),
    finished_range_mm:span([project(x,"low"),project(x,"high")]),
    ...(target===undefined?{}:{drawing_change_mm:round(x-target)}),...(decision?{decision}:{})};
}
