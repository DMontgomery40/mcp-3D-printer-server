/** Absolute input limits, in the units marked on the test. These are intervals,
 * not standard errors. A shared instrument bias does not shrink on repeat runs.
 * Do not invent an error from the number of digits displayed by an instrument. */
const labels:Record<string,string>={
  section:"span mm, load in chosen unit, travel mm",
  bend:"g, travel mm, width mm, thickness mm, span mm",
  gauge:"outside mm, opening mm",
  dimensions:"length mm, width mm, thickness mm, bore mm",
  density:"g, X mm, Y mm, Z mm",
  tilt:"angle °", slide:"normal N, pull N",
  tension:"strain points, N, width mm, thickness mm",force:"travel mm, N",
  shore_a:"Shore A",shore_d:"Shore D",
  creep:"s, travel mm, load N",relaxation:"s, force N, travel mm",
  engineering:"g, A mm, B mm, C mm, D mm",flex:"g, A mm, B mm, C mm, D mm"
};
export function errorField(test:string){
  if(!Object.prototype.hasOwnProperty.call(labels,test))return;
  return {id:"maxErrors",label:"Optional ± limits · "+labels[test],
    example:labels[test].includes(",")?"One absolute limit per value, comma separated":"Absolute error in the stated unit"};
}
export type Metric={quantity:string;unit:string;min:number;max:number;mean:number;sampleSd?:number;
  boundedMin?:number;boundedMax?:number};
export type ErrorSpec={inputs:string;absolute:number[]};
export function instrumentLimits(test:string,raw:string|undefined):ErrorSpec|undefined{
  if(!raw?.trim())return;
  const inputs=labels[test];
  const fields=raw.trim().split(/\s*,\s*|\s+/);
  if(!inputs||raw.length>128||fields.length!==inputs.split(",").length||
      fields.some(s=>!/^(?:\d+\.?\d*|\.\d+)$/.test(s)||Number(s)>1e9))
    throw new Error("Enter one nonnegative absolute error per value in order ("+inputs+"). Use decimal points. Leave blank if unknown.");
  const absolute=fields.map(Number);
  if(!absolute.some(v=>v>0))throw new Error("Use the instrument's error limits or leave blank if unknown.");
  return {inputs,absolute};
}

// Direct error spans are conditional on controlled inputs, not the
// response to changing a control. That requires a separate measured slope.
export function fixedInputNote(test:string,spec:ErrorSpec|undefined,count:number){
  if(!spec)return "";
  const e=spec.absolute;
  const held:string[]=[];
  if(test==="force"&&e[0])held.push("imposed travel ±"+e[0]+" mm");
  if(test==="creep"||test==="relaxation"){
    if(e[0])held.push("time ±"+e[0]+" s");
    if(e[2])held.push(test==="creep"?"load ±"+e[2]+" N":"imposed travel ±"+e[2]+" mm");
  }
  if((test==="engineering"||test==="flex")&&e[0])held.push("common mass ±"+e[0]+" g");
  if(test==="bend"){
    if(count<3&&e[2])held.push("width ±"+e[2]+" mm");
    if(count<3&&e[3])held.push("thickness ±"+e[3]+" mm");
    if(count<2&&e[4])held.push("span ±"+e[4]+" mm");
  }
  return held.length?"Held fixed in this calculation ("+held.join(", ")+"). Their effect on the response is unknown.":"";
}

type Pair=[number,number];
const paired=(v:number,e:number,nonzero=false):Pair=>{
  if(nonzero&&v<=e)throw new Error("An error limit reaches zero for a required positive input. Use a larger signal or check units.");
  return [Math.max(0,v-e),v+e];
};
const quotient=([a,b]:Pair,[c,d]:Pair):Pair=>[a/d,b/c];
const scaled=([a,b]:Pair,k:number):Pair=>[a*k,b*k];
const product=([a,b]:Pair,[c,d]:Pair):Pair=>[a*c,b*d];
// No rounding in the computation or stored metrics. The UI labels rounded
// ranges as approximate. Every function here is monotone on its input box.
export function includeErrors(test:string,rows:number[][],raw:Metric[],spec:ErrorSpec|undefined,
  width:number,thickness:number):Metric[]{
  if(!spec)return raw;
  const e=spec.absolute;
  const ranges:Pair[][]=raw.map(()=>[]);
  const add=(index:number,p:Pair)=>ranges[index].push(p);
  if(test==="creep"||test==="relaxation"){
    paired(rows[0][2],e[2],true);
    add(0,paired(rows[0][1],e[1]));
    add(1,paired(rows.at(-1)![1],e[1]));
  }else for(const r of rows){
    const field=(i:number,positive=false)=>paired(r[i],e[i],positive);
    if(test==="gauge"){
      r.forEach((v,i)=>add(i,paired(v,e[i<3?0:1],true)));
    }else if(test==="dimensions"){
      [70,12,1.6,6].forEach((nominal,i)=>{
        const [a,b]=field(i,true);
        add(i,[a-nominal,b-nominal]);
      });
    }else if(test==="density"){
      add(0,quotient(scaled(field(0,true),1000),product(product(field(1,true),field(2,true)),field(3,true))));
    }else if(test.startsWith("shore_")){
      const [a,b]=field(0);
      add(0,[a,Math.min(100,b)]);
    }else if(test==="tilt"){
      const [a,b]=field(0);
      if(b>=90)throw new Error("The slip angle including uncertainty must stay below 90°.");
      add(0,[Math.tan(a*Math.PI/180),Math.tan(b*Math.PI/180)]);
    }else if(test==="slide"){
      add(0,quotient(field(1),field(0,true)));
    }else if(test==="force"){
      field(0,true);
      add(0,field(1));
    }else if(test==="tension"){
      const stress=quotient(field(1),product(field(2,true),field(3,true)));
      add(0,stress);
      add(1,quotient(scaled(stress,100),field(0,true)));
    }else if(test==="bend"){
      const k=quotient(scaled(field(0,true),.00980665),field(1,true));
      add(0,k);
      const [a,b]=paired(50,e[4],true);
      if(raw.length>1){
        const ei=product(k,[a**3/3,b**3/3]);
        add(1,ei);
        if(raw.length>2){
          const w=paired(width,e[2],true),[l,h]=paired(thickness,e[3],true);
          add(2,quotient(scaled(ei,12),product(w,[l**3,h**3])));
        }
      }
    }else if(test==="engineering"||test==="flex"){
      field(0,true);
      const [a,b]=field(1,true),[c,d]=field(2,true),[x,y]=field(3,true),[v,w]=field(4,true);
      if(Math.max(b,d,y,w)>2.5)throw new Error("Travel including error exceeds 2.5 mm. Use a lower matched load.");
      add(0,[x-8/(7/d+1/b),y-8/(7/c+1/a)]);
      add(1,[v-8/(7/b+1/d),w-8/(7/a+1/c)]);
    }
  }
  return raw.map((m,i)=>{
    const r=ranges[i];
    if(!r.length)throw new Error("No error calculation for this test.");
    const boundedMin=Math.min(m.min,...r.map(p=>p[0])),boundedMax=Math.max(m.max,...r.map(p=>p[1]));
    if(!Number.isFinite(boundedMin+boundedMax))throw new Error("Check error units and denominators.");
    // A limit on a controlled input alone must not imply perfect
    // knowledge of the reading or a zero-width propagated interval.
    if(boundedMin===m.min&&boundedMax===m.max)return m;
    return {...m,boundedMin,boundedMax};
  });
}
