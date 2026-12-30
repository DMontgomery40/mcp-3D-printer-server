/** Controls that make a measurement transferable. Kept in the printing MCP.
 * The app renders the supplied fields. Incomplete measurements stay in history. */
type Field={id:string;label:string;numeric?:boolean;preset?:string;options?:string[];example?:string};
export type Setup=Record<string,string>;
type Spec={id:string;model:string;paired:boolean};
const num=(id:string,label:string,preset?:string,example?:string):Field=>({id,label,numeric:true,...(preset?{preset}:{}),...(example?{example}:{})});
const text=(id:string,label:string,example:string):Field=>({id,label,example});
export function setupFields(t:Spec) {
  const solid=t.id!=="density"&&t.id!=="section", trace=["creep","relaxation"].includes(t.id);
  const fields:Field[]=[
    num("nozzleMm","Nozzle diameter (mm)",undefined,"0.4"),
    num("layerMm","Layer height (mm)",t.paired?"0.2":undefined,"0.2"),
    num("walls","Perimeters",solid?"2":undefined,"2"),
    num("infillPct","Infill (%)",solid?"100":undefined,"20"),
    {id:"axis",label:t.id==="gauge"?"Width axis on the bed":"Long axis on the bed",options:t.id==="gauge"?["X","Y"]:["X","Y","Z","45° XY","Other"],...(!t.model.endsWith("pad.stl")?{preset:"X"}:{})},
    num("ambientC","Test temperature (°C)",undefined,"23"),
    text("process","Print profile and material state","0.20 Standard, dry, as printed"),
  ];
  if(!trace&&!["density","dimensions","gauge","slide"].includes(t.id))fields.push(num("dwellS","Reading after (s)",undefined,"5"));
  if(t.id==="section")fields.push(
    {id:"loadUnit",label:"Total load unit",options:["N","g"],preset:"N"},
    {id:"moisture",label:"State when tested",options:["Unspecified","Indoor","Dry","Conditioned","Wet"],preset:"Unspecified"},
    {id:"treatment",label:"Heat treatment",options:["Unspecified","As printed","Annealed"],preset:"Unspecified"},
    {id:"loadHistory",label:"How did you apply the load?",options:["Reset each time","Same dead weight"],preset:"Reset each time"},
    num("widthMm","Measured width (mm)",undefined,"12"),
    num("thicknessMm","Measured depth (mm)",undefined,"3.2"),
    text("interior","Infill pattern, angle and layer sequence","Gyroid, default rotation"),
    text("shell","Wall widths and actual top and bottom skins","0.42/0.45 mm lines, 0.8/0.8 mm skins"),
    text("fixture","Supports, loading nose and displacement reference","5 mm rollers and nose, centre relative to supports"));
  if(["tilt","slide"].includes(t.id))fields.push(text("surface","Counterface, finish and direction","Brushed steel, along lines"));
  if(t.id==="slide")fields.push(num("speedMmS","Speed (mm/s)"));
  if(t.id==="tilt")fields.push(num("massG","Total moving mass (g)"));
  if(["force","tension"].includes(t.id))fields.push(num("speedMmS","Loading speed (mm/s)"));
  if(t.paired)fields.push(text("partnerProcess","Second profile and feed","Dry, standard 0.4 mm"));
  if(["bend","force","creep","relaxation"].includes(t.id)){
    fields.push(num("widthMm","Measured width (mm)",undefined,"12"),
      num("thicknessMm","Measured thickness (mm)",undefined,t.id==="bend"?"1.6":"2.4"));
  }
  if(t.id.startsWith("shore_"))fields.push(num("thicknessMm","Measured pad thickness (mm)",undefined,"6.4"));
  return fields;
}
export function specimenGeometry(t:Spec) {
  if(t.id==="section")return "Flat 160 × 12 × 3.2 mm rectangular bar. Simply supported, centre load normal to the bed face. Use the same load, span, section and print construction.";
  if(t.id==="gauge")return "Flat 6 mm tall U shapes, 14 mm deep, 4 mm back. Outside 12/32/52 mm. Openings 6/16/26 mm. Measure 5 mm behind the open ends at half height.";
  if(t.model==="pad.stl")return "Nominal 40 × 40 × 6.4 mm pad.";
  const thickness=t.model==="soft.stl"||t.model==="flex.3mf"?"2.4":"1.6";
  const section="Nominal "+(t.paired?"A / B / C / D ":"")+"70 × 12 × "+thickness+" mm strips, 6 mm bore.";
  if(t.id==="dimensions")return section;
  if(t.id==="tension")return section+" Central 20 mm gauge length. Use actual initial area in each row.";
  return section+" Fixed edge at 16 mm, load at 66 mm, 50 mm span. Stiffness belongs to this geometry. Rescale only within a supported constitutive model.";
}
const bounds:Record<string,[number,number]>={
  nozzleMm:[.01,10],layerMm:[.005,10],walls:[0,1000],infillPct:[0,100],ambientC:[-273.15,500],
  widthMm:[.001,1000],thicknessMm:[.001,1000],dwellS:[0,1e9],speedMmS:[1e-9,1e6],massG:[1e-9,1e9],
};
function numericValue(key:string,raw:string,label:string){
  const n=Number(raw),[low,high]=bounds[key];
  if(!/^-?(?:\d+\.?\d*|\.\d+)$/.test(raw) || !Number.isFinite(n) || n<low || n>high ||
      (key==="walls"&&!Number.isInteger(n)))throw new Error("Check "+label+".");
  return String(n);
}
// Only normalize known controls. A missing, extra or nonmatching field
// remains a mismatch, including a changed material state or print profile.
export function querySetup(setup:Setup) {
  return Object.fromEntries(Object.entries(setup).map(([k,v])=>[k,
    Object.prototype.hasOwnProperty.call(bounds,k)?numericValue(k,v.trim(),k):v.trim().replace(/\s+/gu," ")]));
}
export function testScope(t:Spec,setup:Setup={}) {
  const fields=setupFields(t);
  const canonical:Setup={};
  for(const [key,val] of Object.entries(setup)) {
    const field=fields.find(f=>f.id===key);
    if(!field || typeof val!=="string" || val.trim().length>128)throw new Error("Unknown or invalid setup field.");
    const raw=val.trim();
    if(!raw)continue;
    if(field.numeric) {
      canonical[key]=numericValue(key,raw,field.label);
    } else {
      if(field.options?!field.options.includes(raw):!/[\p{L}\p{N}]/u.test(raw))throw new Error("Check "+field.label+".");
      canonical[key]=raw.replace(/\s+/gu," ");
    }
  }
  const complete=fields.every(f=>canonical[f.id]!==undefined || ["loadHistory","moisture","treatment"].includes(f.id));
  const structure=t.id==="density" || t.id==="section" || canonical.infillPct==="100";
  const section=t.id!=="section"||(["X","Y","45° XY"].includes(canonical.axis) &&
    Math.abs(Number(canonical.widthMm)-12)<=1 && Number(canonical.thicknessMm)>=2.8 && Number(canonical.thicknessMm)<=3.6);
  const method=section&&(!t.paired||canonical.layerMm==="0.2")&&(!t.id.startsWith("shore_")||Number(canonical.thicknessMm)>=6);
  return {setup:canonical,geometry:specimenGeometry(t),
    reusable:complete&&structure&&method&&canonical.axis!=="Other",
    ...(!complete?{scopeNote:"Incomplete setup. Kept in measurement history."}:
      !structure||!method||canonical.axis==="Other"?{scopeNote:"Setup differs from the reference protocol. Recorded for comparison only."}:{})};
}

