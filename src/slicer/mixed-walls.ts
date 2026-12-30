import type { Mix } from "./optical.js";

type Layer = { object:string; top:number; height:number; heights:Map<number,number> };
type Row = { z_mm:number; fraction:number[] };

/** Find actual extrusions on the visible walls. A tool change, purge, support,
 * header or pair of adjacent solid-color objects is not a mixed wall. Studio
 * annotates the extrusion height at feature changes, distinct from travel Z. */
export function mixedWalls(code:string,mixes:Mix[]) {
  let top=0, prevTop=0, height=0, nominal=0, hasStep=false, tool=0, object="", wall=false, bridge=false, e=0, relativeE=false;
  const records=new Map<string,Layer>();
  const seen=mixes.map(()=>new Map<string,Row[]>());
  function finish() {
    for(const layer of records.values()) {
      const denom=layer.height>0?layer.height:[...layer.heights.values()].reduce((a,b)=>a+b,0);
      if(!(denom>0))continue;
      mixes.forEach(({tools,ramp,fractions},i)=>{
        const shares=tools.map(t=>(layer.heights.get(t)??0)/denom);
        if(shares.some(x=>x<=0)||Math.abs(shares.reduce((a,b)=>a+b,0)-1)>.002)return;
        if(!ramp && shares.some((x,j)=>Math.abs(x-fractions[j])>.002))return;
        if(ramp && (shares[0]<Math.min(...ramp)-.002||shares[0]>Math.max(...ramp)+.002))return;
        const group=seen[i].get(layer.object)??[];
        group.push({z_mm:layer.top,fraction:shares.map(s=>Number(s.toFixed(5)))});
        seen[i].set(layer.object,group);
      });
    }
    records.clear();
  }
  for(let start=0;start<code.length;) {
    const end=code.indexOf("\n",start);
    const line=code.slice(start,end<0?code.length:end).trim();
    start=end<0?code.length:end+1;
    if(line.startsWith("; Z_HEIGHT:")) {
      finish();
      const nextTop=Number(line.split(":")[1]);
      const step=prevTop>0?nextTop-prevTop:0;
      hasStep=step>0.01&&step<2.0;
      nominal=hasStep?step:0;
      prevTop=top=nextTop; height=0; wall=false; bridge=false;
    } else if(line.startsWith("; OBJECT_ID:")) {
      object=line.split(":")[1].trim();wall=false;bridge=false;
    } else if(line.startsWith("; LAYER_HEIGHT:")) {
      height=Number(line.split(":")[1]);
      // Only update nominal from non-bridge heights when Z step wasn't available.
      if(!hasStep&&!bridge&&height>nominal&&height<=2.0)nominal=height;
    } else if(line.startsWith("; FEATURE:")) {
      wall=line==="; FEATURE: Outer wall";
      bridge=/bridge/i.test(line);
    } else if(/^T\d+\b/.test(line)) {
      const idx=Number.parseInt(line.slice(1),10);
      // Ignore virtual calibration/unload tools so active filament stays intact.
      if(![1000,1001,1100].includes(idx)){tool=idx+1;wall=false;}
    } else if(/^M8[23]\b/.test(line)) {
      relativeE=line.startsWith("M83");
    } else if(/^G(?:0|1|2|3|92)\b/.test(line)){
      const motion=line.split(";",1)[0];
      const token=motion.match(/\bE([-+]?(?:\d+\.?\d*|\.\d+))/);
      if(!token)continue;
      const next=Number(token[1]),delta=relativeE?next:next-e;
      const reset=motion.startsWith("G92");
      e=reset||!relativeE?next:e+next;
      const hasMove=/\b[XY][-+.\d]/.test(motion)||(/^G[23]\b/.test(motion)&&/\b[IJ][-+.\d]/.test(motion));
      if(!wall||reset||delta<=0||!hasMove||!(height>0&&top>0))continue;
      const layer=records.get(object)??{object,top,height:nominal,heights:new Map<number,number>()};
      if(nominal>layer.height)layer.height=nominal;
      // Only record sublayers strictly thinner than the nominal layer (or summed across multiple tools).
      if(height<layer.height-1e-4||layer.heights.size>0||height<nominal){
        layer.heights.set(tool,height);
        records.set(object,layer);
      }
    }
  }
  finish();
  const observations=mixes.flatMap((mix,i)=>{
    const groups=[...seen[i].values()].filter(rows=>{
      if(!mix.ramp)return rows.length>0;
      const sign=Math.sign(mix.ramp[1]-mix.ramp[0]);
      return rows.length>=2 && sign*(rows[rows.length-1].fraction[0]-rows[0].fraction[0])>.001 &&
        rows.every((row,k)=>!k||sign*(row.fraction[0]-rows[k-1].fraction[0])>=-.002);
    }).sort((a,b)=>b.length-a.length);
    const rows=groups[0];
    return rows?[{virtual_slot:mix.slot,physical_slots:mix.tools,nominal_layers:rows.length,
      first:rows[0],middle:rows[Math.floor(rows.length/2)],last:rows[rows.length-1]}]:[];
  });
  if(!observations.length)throw new Error("No deposited outer-wall sublayers matched the requested physical mixture or gradient. Check the object’s virtual slot, vertical walls and Z range.");
  return observations;
}

