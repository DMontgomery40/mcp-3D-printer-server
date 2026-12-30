/** Mixed filaments are virtual slots. The printer receives only their physical
 * components. Studio's CLI rebuilds the arrays from the loaded presets, even
 * when a project declares a complete mixture. Never import other settings. */
import { intent } from "./process-plan.js";
import { inspectSafe3mfFile } from "../safety/archive.js";

export interface Recipe {
  components: string[];
  preview: string;
  ratios_pct: number[];
  gradient_pct?: number[];
}
export type Fields = Record<string,string[]>;
export interface Mix { slot:number; tools:number[]; fractions:number[]; ramp?:number[] }
const rgb = /^#[0-9A-F]{6}$/i;
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error("Optical mix — " + message);
}

export function materialPlan(value: unknown) {
  const r=value as Recipe;
  check(Array.isArray(r?.components) && [2,3].includes(r.components.length) &&
    r.components.every(c=>typeof c==="string"&&rgb.test(c)) &&
    new Set(r.components.map(c=>c.toUpperCase())).size===r.components.length,
    "give two or three distinct physical #RRGGBB components.");
  const n=r.components.length;
  check(typeof r.preview==="string"&&rgb.test(r.preview),"give the expected preview color in #RRGGBB.");
  check(Array.isArray(r.ratios_pct)&&r.ratios_pct.length===n&&r.ratios_pct.every(v=>Number.isFinite(v)&&v>=10&&v<=90)&&
    Math.abs(r.ratios_pct.reduce((a,b)=>a+b,0)-100)<1e-6,"give physical layer shares of 10–90% totaling 100%.");
  const g=r.gradient_pct;
  check(g===undefined || n===2 && Array.isArray(g) && g.length===2 && g[0]!==g[1] &&
    g.every(v=>Number.isFinite(v)&&v>=10&&v<=90),"a gradient needs two colors and different first component shares at bottom and top (10–90%).");
  const colors=[...r.components,r.preview].map(c=>c.toUpperCase());
  const row=(last:string,base="")=>[...Array<string>(n).fill(base),last];
  return {filament_colour:colors,filament_type:colors.map(()=>"PLA"),
    filament_is_mixed:row("1","0"),filament_mixed_components:row(r.components.map((_,i)=>i+1).join(",")),
    filament_mixed_sublayer_ratios:row(r.ratios_pct.map(v=>v/100).join(",")),
    filament_mixed_gradient:row(g?"1":"0","0"),
    filament_mixed_gradient_range:row(g?g.map(v=>v/100).join(","):""),
    filament_mixed_gradient_curve:row(""),filament_mixed_gradient_per_part:row("0","0"),enable_mixed_color_sublayer:"1"};
}

function numbers(raw:string, label:string) {
  const tokens=raw.split(",").map(t=>t.trim());
  check(tokens.every(t=>/^(?:\d+\.?\d*|\.\d+)$/.test(t)&&Number.isFinite(Number(t))),"invalid "+label+".");
  return tokens.map(Number);
}

export function mixtures(cfg:Record<string,unknown>,count:number):{fields:Fields; mixes:Mix[]} {
  const fields:Fields={};
  const read=(name:string,fill?:string)=>{
    const a=cfg[name];
    if(a===undefined && fill!==undefined) return fields[name]=Array<string>(count).fill(fill);
    check(Array.isArray(a)&&a.length===count&&a.every(v=>["number","string"].includes(typeof v)&&String(v).length<128),
      "expected one "+name+" entry per physical and virtual slot.");
    return fields[name]=a.map(String);
  };
  check(count>=2&&count<=128,"unexpected slot count.");
  const virtual=read("filament_is_mixed");
  const raw=read("filament_mixed_components");
  const ratios=read("filament_mixed_sublayer_ratios");
  const gradient=read("filament_mixed_gradient","0");
  const range=read("filament_mixed_gradient_range","");
  const curves=read("filament_mixed_gradient_curve","");
  const perPart=read("filament_mixed_gradient_per_part","0");
  const mixes:Mix[]=[];
  for (let i=0;i<count;i++) {
    check([virtual[i],gradient[i],perPart[i]].every(v=>/^[01]$/.test(v)),"invalid mixed slot flags.");
    if (virtual[i]==="0") {
      raw[i]=ratios[i]=range[i]=curves[i]="";
      gradient[i]=perPart[i]="0";
      continue;
    }
    const tools=numbers(raw[i],"components");
    check([2,3].includes(tools.length)&&new Set(tools).size===tools.length&&
      tools.every(n=>Number.isSafeInteger(n)&&n>=1&&n<=count&&virtual[n-1]==="0"),"components must point to distinct physical slots.");
    const fractions=numbers(ratios[i],"shares");
    check(fractions.length===tools.length&&fractions.every(v=>v>0&&v<1)&&
      Math.abs(fractions.reduce((a,b)=>a+b,0)-1)<=1e-4,"invalid sublayer shares.");
    raw[i]=tools.join(",");ratios[i]=fractions.join(",");
    let ramp:number[]|undefined;
    if(gradient[i]==="1") {
      ramp=numbers(range[i],"gradient endpoints");
      check(tools.length===2&&ramp.length===2&&ramp.every(v=>v>=.1&&v<=.9)&&ramp[0]!==ramp[1],
        "use two physical colors and two distinct gradient endpoints in 0.10–0.90.");
      check(!curves[i],"use the linear gradient mode for verified slicing. A custom curve needs its own path check.");
      range[i]=ramp.join(",");
    } else {
      range[i]=curves[i]="";perPart[i]="0";
    }
    mixes.push({slot:i+1,tools,fractions,...(ramp?{ramp}:{})});
  }
  check(mixes.length,"a recipe needs a virtual slot. Use cad_materials.palette and project_3mf(palette=...) first.");
  return {fields,mixes};
}

/** A mixed 3MF is itself an explicit request for virtual material slots.
 * Detect this before resolving the process, including CLI callers without
 * process_intent. Only the separately validated slot fields may be imported. */
export async function includeMixedSlots<T extends Record<string,unknown>|undefined>(args:T):Promise<T> {
  if (!args || typeof args.stl_path!=="string" || !/\.3mf$/i.test(args.stl_path))return args;
  const current=args.process_intent===undefined?undefined:intent(args.process_intent);
  if(current?.goals.includes("optical-mix"))return args;
  const {archive}=await inspectSafe3mfFile(args.stl_path);
  const name="Metadata/project_settings.config";
  const bytes=archive.sizeOf(name);
  if(!bytes || bytes>8*1024*1024)return args;
  const data=await archive.read(name);
  if(!data?.includes("filament_is_mixed"))return args;
  const flags=JSON.parse(data.toString("utf8"))?.filament_is_mixed;
  if(!Array.isArray(flags)||!flags.some((v:unknown)=>String(v)==="1"))return args;
  const process_intent=intent({...current,goals:[...(current?.goals??[]),"optical-mix"]});
  return {...args,process_intent};
}

export async function withMixture(profile:Record<string,unknown>,inputPath:string,count:number,encoded?:string) {
  if (!encoded || !JSON.parse(encoded).goals.includes("optical-mix")) return profile;
  check(inputPath.toLowerCase().endsWith(".3mf"),"an STL cannot specify a virtual mixture. Use a mixed 3MF project.");
  const {archive}=await inspectSafe3mfFile(inputPath);
  const key="Metadata/project_settings.config";
  check((archive.sizeOf(key)??Infinity)<=8*1024*1024,"missing or oversized project settings.");
  const data=await archive.read(key);
  check(data,"missing project settings.");
  return {...profile,...mixtures(JSON.parse(data.toString("utf8")),count).fields};
}

