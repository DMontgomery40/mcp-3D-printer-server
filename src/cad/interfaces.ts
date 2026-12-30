/** Printed joints. A result belongs to one loading mode, construction and material pair.
 * Preserve both orders when they were measured. Never feed a tensile value into a shear limit. */
import { identity, key, specialProcess } from "./estimate.js";
import type { Grade } from "./materials.js";

const modes = ["support","tension","shear","opening","all"] as const;
export type JointRequest = { base:string; next:string; mode?:typeof modes[number] };
export const jointInput = {type:"object",additionalProperties:false,required:["base","next"],properties:{
  base:{type:"string",minLength:1,maxLength:256,pattern:"\\S",description:"Substrate or support, printed first for stacked joints."},
  next:{type:"string",minLength:1,maxLength:256,pattern:"\\S",description:"Second material or supported model."},
  mode:{type:"string",enum:modes}
},description:"Printed material pairs, joint geometry and order evidence. Keep the tenacity, shear, axial and release fixtures distinct."};
type Test = {ref:string; authors:string; machine:string; process:string; method:string; units:string;
  mode:Exclude<typeof modes[number],"all">;ordered:boolean;notes:string};
type Row = {base:string;next:string;configuration:string;mean:number;sd?:number;n?:number;force_n?:number};
type Series=Test & {values:Row[]};
const studies:Series[] = [];

// Seregi, Ficzere and Zsoldos. Tables 1, 3 and 4–7. Missing measurements are omitted.
const supports:[string,string,number,number,number,number][]=[
  ["ASA","ABS",19.05,.93,5,350.09],["PETG","ABS",22.98,1.21,4,425.30],
  ["SUPP ABS","ABS",6.26,3.1,5,115.57],["SUPP PA","ABS",8.58,1.37,5,152.71],
  ["ABS","ASA",18.81,1.17,3,344.23],["PETG","ASA",18.99,.82,3,344.90],
  ["SUPP ABS","ASA",4,.56,5,72.40],["SUPP PA","ASA",6.94,1.2,5,122.62],
  ["ABS","PETG",13.40,4.32,5,245.97],["ASA","PETG",9.15,4.78,3,160.86],
  ["SUPP ABS","PETG",4.62,1.13,4,82.21],["SUPP PA","PETG",10.33,.65,5,177.04],
  ["ABS","PAHT-CF",.94,.94,4,17.37],["ASA","PAHT-CF",.05,.05,2,.92],["SUPP PA","PAHT-CF",15.11,.82,5,271.93]
];
studies.push({mode:"support",ref:"https://doi.org/10.3390/polym18070805",authors:"Seregi, Ficzere & Zsoldos (2026), Tables 1, 3–7",
  machine:"Bambu Lab X1C",process:"Bambu filaments, 0.4 mm nozzle, 0.20 mm layers, six walls, snug supports, three dense rectilinear interlaced interface layers, 0 mm gap. Nominal profile temperatures ABS/ASA/SUPP ABS 270, PETG 255, PAHT-CF 290, SUPP PA 280 °C.",
  method:"Peak nominal tensile stress across a model/support contact",ordered:true,units:"MPa",
  notes:"The support is the substrate. A large stress can make removal harder. A very weak bond can detach during printing. These small sample sets cover a particular zero-gap toolpath. SUPP ABS and SUPP PA are dedicated products.",
  values:supports.map(([base,next,mean,sd,n,force_n])=>({base,next,configuration:"Full contact",mean,sd,n,force_n}))});

// Zatloukal et al. Use the individual pair results. No inferred PLA/PETG tooth value from a reported ratio.
const geometries:[string,string,number,number|null,number][]=[
  ["PLA","PETG",1.6,null,25.4],["PC","PETG",15.2,28.2,29.9],
  ["PC","ASA",8.3,21.7,25.3],["ASA","PETG",8.9,27.1,23.6]
];
studies.push({mode:"tension",ref:"https://doi.org/10.3390/ma18163846",authors:"Zatloukal et al. (2025), Tests 2–4",
  machine:"Original Prusa XL, enclosed, five heads",process:"0.2 mm layers, 0.5 mm lines, rectilinear solid. PLA 225, PETG 250, ASA 260, Prusament PC Blend 275 °C. Bed 70 °C for PLA/PETG, 100 °C for PC/ASA, 90 °C for the other pairs.",
  method:"Nominal tensile strength across shaped joints",ordered:false,units:"MPa",
  notes:"Whole joint specimens. The tooth and pressure-assisted geometry change the contact area and load path. ASA/PETG did better with teeth alone in this series. No numerical scatter inferred.",
  values:geometries.flatMap(([base,next,...values])=>values.flatMap((mean,i)=>mean===null?[]:
    [{base,next,mean,configuration:["Butt","Tooth","Tooth plus interlayer pressure"][i]}]))});

// Fenta et al., Table 2, Mode I. Keep the original raster codes and scatter.
const ct:[string,number,number,number,number,number,number][]=[
  ["R-0/90",12.3,10.5,11.3,2.2,250.8,114.2],
  ["R-45/−45",29,14,19.5,7.6,326.4,195],
  ["AR-0",15.2,8.8,4,2,306.7,57.6],
  ["AR-45",13.7,8,21.2,5.9,375.5,34.9],
  ["AR-90",3.2,1.1,18.4,.3,341.1,168.5]
];
studies.push({mode:"opening",ref:"https://doi.org/10.3390/polym18202529",authors:"Fenta et al. (2026), Table 2",
  machine:"Bambu Lab H2D",process:"Dried Bambu PLA Basic, PETG Translucent and TPU for AMS. 0.4 mm nozzle, 0.20 mm layers, 55 °C plate, 220/245/230 °C respectively. Compact tension at 1 mm/min.",
  method:"Mode I critical energy release rate GIC",ordered:false,units:"N/m",
  notes:"Values grouped by interface and raster. Pairing mattered more than raster in this experiment. Preserve the scatter. TPU for AMS differs from 90A and 95A TPU.",
  values:ct.flatMap(([configuration,...values])=>[["PLA","PETG"],["PLA","TPU-AMS"],["PETG","TPU-AMS"]].map(([base,next],i)=>
    ({base,next,configuration,mean:values[2*i],sd:values[2*i+1]})))});

// Jafor et al. factorial design. External heat was a laboratory factor. Never emit a hot-air procedure to the slicer.
const fracture=[[8.34,4.89],[18.08,11.21],[11.18,8.11],[13.85,5.23],[27.67,13.42],[28.70,15.82],[41.70,43.31],[42.12,6.83]];
studies.push({mode:"opening",ref:"https://doi.org/10.3390/ma17163953",authors:"Jafor et al. (2024), Tables 1–4",
  machine:"Ultimaker S3",process:"MatterHackers CFPA at 260 °C and 35 mm/s, Ultimaker TPU 95A at 227 °C and 25 mm/s, 70 °C bed. Ironing factor used zero flow, zigzag, 0.4 mm spacing at 10 mm/s.",
  method:"Mode I interfacial fracture energy GIC, reinforced arms",ordered:true,units:"kJ/m²",
  notes:"The study varied print order, ironing and supplemental heat. High scatter. External heating belongs only to the experiment. Avoid inferring a general improvement from ironing.",
  values:fracture.map(([mean,sd],i)=>({base:i%2?"TPU 95A":"PA-CF",next:i%2?"PA-CF":"TPU 95A",mean,sd,
    configuration:String.fromCharCode(65+i)+" · "+(i&2?"ironed":"unironed")+(i&4?", supplemental heat":", no supplemental heat")}))});

studies.push({mode:"shear",ref:"https://doi.org/10.3390/ma14216464",authors:"Brancewicz-Steinmetz, Sawicki & Byczkowska (2021)",
  machine:"Ultimaker dual nozzle",process:"2.85 mm Ultimaker red PLA and Fillamentum Flexfill 98A Natural, 200/210 °C, 70/30 mm/s. Shear fixture at 1 mm/min.",
  method:"Cylinder shear, mean across surface patterns",ordered:true,units:"MPa",
  notes:"Order means pool different surface patterns. Keep this TPU formulation and the specimen fixture attached to the result.",
  values:[{base:"PLA",next:"TPU 98A",mean:.37,configuration:"Pooled"},{base:"TPU 98A",next:"PLA",mean:.39,configuration:"Pooled"}]});

function family(label:string,grades:Grade[]) {
  const k=key(label).replace(/^(bambu(?: lab)?|generic) /,"");
  if(/^(?:support for|supp) (?:abs|abs asa)$/.test(k))return "SUPP ABS";
  if(/^(?:support for|supp) (?:pa|pa pet)$/.test(k))return "SUPP PA";
  // Preserve separately measured release contacts above. A support for
  // PLA is not PLA in a permanent joint.
  if(specialProcess(label,grades))return "SPECIAL "+k;
  if(k==="cfpa"||k==="nylon cf")return "PA-CF";
  if(k==="pc blend" || k==="prusament pc blend")return "PC";
  if(/^tpu (?:95a|98a)$/.test(k))return k.toUpperCase();
  return identity(label,grades).polymer ?? k.toUpperCase();
}
const related=(s:string)=>/^TPU(?: |-|$)/.test(s)?"TPU":/^PA(?:6|12)?-CF$/.test(s)?"PA-CF":s;
export function jointEvidence(q:JointRequest, grades:Grade[]) {
  const a=family(q.base,grades),b=family(q.next,grades);
  const groups=studies.flatMap(({values,...test})=>{
    if(q.mode && q.mode!=="all" && q.mode!==test.mode)return [];
    const matches=values.flatMap(row=>{
      const forward=related(a)===related(row.base)&&related(b)===related(row.next);
      const reverse=related(a)===related(row.next)&&related(b)===related(row.base);
      if(!forward&&!reverse)return [];
      const families=forward ? [row.base,row.next] : [row.next,row.base];
      return [{...row,order:!test.ordered?"pair only":forward?"as requested":"reversed",
        scope:a===families[0]&&b===families[1]?"same material families":"related grade only"}];
    }).sort((x,y)=>Number(x.order==="reversed")-Number(y.order==="reversed"));
    return matches.length?[{...test,measurements:matches}]:[];
  });
  return {status:groups.length?"published":"no_matching_test",requested:q,groups,
    limits:"These measurements compare printed specimens. Keep units, rate, mode, configuration and order together. Do not use any value as a bond allowable or treat opening energy as strength. A structural laminate assumes load transfer. Check interface demand separately and test if needed.",
    next:q.mode==="support"?"For release, check both in-process anchorage and removal on the actual support gap and path.":
      "For a permanent connection consider overlap or interlocking features, avoid peeling edges, and compare a mechanically retained or unbonded load path."};
}

