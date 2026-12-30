/** Rank Studio's color observations against just this design's available stock.
 * Palette spools use different UI swatches in some profile releases. Retain
 * the selected spool and both swatches when an unambiguous trade name matches. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { detectProfilesRoot } from "../slicer/profile-flatten.js";
import type { Recipe } from "../slicer/optical.js";

type Available={name?:string;vendor?:string;material?:string;filamentId?:string;colour?:string; colours?:string[];slot?:number};
export type PaletteRequest={target:string;top?:string;mode?:"CMYKW"|"CMYW"|"RYBW";spools?:Available[]};
type Component={key:string;rgb:string};
type Datum={material:string;mode:string;components:Component[];ratios:number[];measured_rgb:string;measured_lab:number[];source:string};
const source="https://github.com/bambulab/BambuStudio/blob/master/resources/filament_mixing/standard_color_recipes.json";
const valid=/^#[\da-f]{6}$/i;
const norm=(s:string)=>s.toLowerCase().replace(/[_\s-]+/g," ").trim();
const trimHex=(s="")=>s.replace(/^#?/,"#").slice(0,7).toUpperCase();
const display=(s:Available)=>trimHex(s.colour||s.colours?.[0]);

/** sRGB (D65) to CIELAB with the same white. No adaptation to print lighting. */
export function lab(rgb:string) {
  const [r,g,b]=[1,3,5].map(i=>{
    const c=parseInt(rgb.slice(i,i+2),16)/255;
    return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;
  });
  const f=(v:number)=>v>216/24389?Math.cbrt(v):(24389/27*v+16)/116;
  const x=f((.4124564*r+.3575761*g+.1804375*b)/.95047);
  const y=f(.2126729*r+.7151522*g+.072175*b);
  const z=f((.0193339*r+.119192*g+.9503041*b)/1.08883);
  return [116*y-16,500*(x-y),200*(y-z)];
}
const distance=(a:number[],b:number[])=>Math.hypot(...a.map((v,i)=>v-b[i]));
const rounded=(x:number)=>Number(x.toFixed(2));

function recipes() {
  const root=detectProfilesRoot(process.env.SLICER_PATH);
  const resources=join(homedir(),"Applications","BambuStudio-H3C.app","Contents","Resources");
  const paths=[join(root,"..","filament_mixing","standard_color_recipes.json")];
  if(process.platform==="darwin"&&!process.env.BAMBU_PROFILES_ROOT&&!process.env.SLICER_PATH)
    paths.push(join(resources,"filament_mixing","standard_color_recipes.json"));
  const file=paths.find(p=>existsSync(p));
  if(!file || statSync(file).size>4*1024*1024)return;
  const raw=readFileSync(file);
  const {entries}=JSON.parse(raw.toString("utf8"));
  if(!Array.isArray(entries)||entries.length>5000)return;
  return {entries: entries as Datum[],sha256:createHash("sha256").update(raw).digest("hex")};
}

export function choosePalette(request:PaletteRequest, inventory:{loaded?:Available[];sparesOnHand?:Available[]}) {
  const mode=request.mode??"CMYKW";
  const product=mode==="CMYKW"?"PLA Palette":"PLA Basic";
  const id=mode==="CMYKW"?"GFA20":"GFA00";
  const lookup=recipes();
  if(!lookup)return {status:"missing_recipe_table",source,next:"Use the installed Studio resources folder for measured mixtures. No colors have been synthesized."};
  const rows=lookup.entries.filter(row=>row?.mode===mode&&row.material===product&&valid.test(row.measured_rgb)&&
    Array.isArray(row.measured_lab)&&row.measured_lab.length===3&&row.measured_lab.every(Number.isFinite)&&
    Array.isArray(row.components)&&[2,3].includes(row.components.length)&&
    row.components.every(c=>typeof c?.key==="string"&&/^[A-Za-z ]{1,30}$/.test(c.key)&&valid.test(c.rgb))&&
    Array.isArray(row.ratios)&&row.ratios.length===row.components.length&&row.ratios.every(v=>Number.isFinite(v)&&v>=10&&v<=90)&&
    row.ratios.reduce((a,b)=>a+b,0)===100&&["measured","interpolated"].includes(row.source));
  const parts=new Map(rows.flatMap(row=>row.components.map(c=>[c.key,c] as const)));
  // The companion groups identical recipes into a single row of swatches.
  // Match each swatch separately. A shared group name cannot disambiguate
  // two different component colors, so group matching uses the actual hex.
  const items=(spools:Available[]|undefined,location:string)=>(spools??[]).flatMap((s,index)=>
    s.colours && s.colours.length>1
      ? s.colours.map(colour=>({s:{...s,colour},location,index,grouped:true}))
      : [{s,location,index,grouped:false}]);
  const pool=[...items(inventory.loaded,"loaded"),...items(inventory.sparesOnHand,"spare")];
  const selected=new Map<string,{key:string;recipe_rgb:string;display_rgb?:string;index:number;location:string;slot?:number;by:string}>();
  for(const {s,index,location,grouped} of pool) {
    if(s.vendor&&!/^bambu( lab)?$/i.test(s.vendor.trim()))continue;
    if(s.material&&!/^(?:bambu(?: lab)? )?pla(?: basic| palette)?$/i.test(s.material.trim()))continue;
    if(s.filamentId&&s.filamentId.toUpperCase()!==id)continue;
    const label=norm(s.name??"").replace(/^bambu(?: lab)? /,"").replace(/\bkey black\b/,"black");
    if(!s.filamentId && !(label.startsWith(norm(product)+" ")&&(s.vendor||/^bambu /i.test(s.name??""))))continue;
    if(/^pla (?:palette|basic)\b/.test(label)&&!label.startsWith(norm(product)))continue;
    if(/^(?:bambu(?: lab)? )?pla (?:basic|palette)$/i.test(s.material??"")&&!norm(s.material!).endsWith(norm(product)))continue;
    const color=display(s);
    const named=[...parts.values()].find(c=>label===norm(product+" "+c.key));
    const matched=[...parts.values()].find(c=>c.rgb.toUpperCase()===color);
    if(named&&matched&&named.key!==matched.key)continue;
    const c=grouped?matched:named??matched;
    if(!c||selected.has(c.key))continue;
    selected.set(c.key,{key:c.key,recipe_rgb:c.rgb,...(valid.test(color)?{display_rgb:color}:{}),index,location,
      ...(s.slot===undefined?{}:{slot:s.slot}),by:named?"grade and component name":"grade and display color"});
  }
  const targets=[request.target,...(request.top?[request.top]:[])].map(lab);
  const candidates=rows.filter(row=>(!request.top||row.components.length===2)&&row.components.every(c=>selected.has(c.key)));
  const info={mode,product,source,table_sha256:lookup.sha256,stock:[...selected.keys()],eligible_recipes:candidates.length};
  if(!candidates.length)return {status:"no_stocked_mix",...info,next:"Use the exact product and named colors from the library. A generic PLA spool does not identify a palette component."};
  const delta=(row:Datum,k=0)=>distance(row.measured_lab,targets[k]);
  const key=(r:Datum)=>r.components.map(c=>c.key).join("/");
  let best:Datum[]=[];
  let cost=Infinity;
  for(const a of candidates){
    const possible=request.top ? candidates.filter(b=>key(a)===key(b)&&a.ratios[0]!==b.ratios[0]) : [undefined];
    for(const b of possible){
      const score=b?Math.hypot(delta(a),delta(b,1)):delta(a);
      if(score<cost){cost=score;best=b?[a,b]:[a];}
    }
  }
  const [start,end]=best;
  if(!start)return {status:"no_stocked_gradient",...info};
  const components=start.components.map(c=>selected.get(c.key)!);
  const palette:Recipe={components:components.map(c=>c.display_rgb??c.recipe_rgb),preview:start.measured_rgb,
    ratios_pct:start.ratios,...(end?{gradient_pct:[start.ratios[0],end.ratios[0]]}:{})};
  const plain=[...selected.values()].map(c=>({...c,delta_e76:rounded(distance(lab(c.recipe_rgb),targets[0]))})).sort((a,b)=>a.delta_e76-b.delta_e76)[0];
  return {status:"palette",...info,components,closest_plain_display:plain,
    endpoints:best.map((r,i)=>({target:i?request.top:request.target,preview:r.measured_rgb,reported_lab:r.measured_lab,
      evidence:r.source,ratios_pct:r.ratios,delta_e76:rounded(delta(r,i))})),
    palette,virtual_slot:components.length+1,process_intent:{goals:["optical-mix"]},
    instructions:"Pass palette unchanged to project_3mf(palette=...). Use the virtual_slot for mixed geometry. Physical slots follow components in order. Supply one slicing profile per declared slot, repeating the first for the virtual one. Only physical slots need spools.",
    limits:["Nearest table entries by Euclidean Lab distance, using sRGB D65 targets. A screen swatch is an estimate. The table does not establish the printed color under your light.",
      ...(end?["Both endpoints use the same two components. Studio varies layer share along Z, not perceptual color. Keep the intended gradient upright."]:[]),
      ...(components.some(c=>c.display_rgb&&c.display_rgb!==c.recipe_rgb)?["A named library component uses a different display hex from the recipe. Check the physical product label."]:[]),
      "Inspect the sliced outer-wall fraction samples, layer order, nozzle compatibility, waste, and any pure first or last layer."]};
}

