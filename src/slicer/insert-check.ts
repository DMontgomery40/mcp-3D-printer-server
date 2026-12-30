import { localObjectFrame } from "../counterpart/part-meshes.js";
import { drawOpeningMaps, MAP_SEGMENT_LIMIT, MAP_TOWER_RE, openingMaps } from "./insert-map.js";
import { SaxesParser } from "saxes";
import { inspectSafe3mfFile, inspectSafe3mfEntries } from "../safety/archive.js";
import { extrusionSegments, type Segment } from "../safety/print-preview.js";
import type { BuiltInsert, Installed } from "./insert-project.js";
import { plateOrigin } from "./plate-frame.js";
import { layerTops, isOperatorPause } from "./layer-pauses.js";

export type Placed=Pick<BuiltInsert,"label"|"object"|"joint"|"mate"|"grade"|"plate"|"up"|"x_mm"|"y_mm"|"diameter_mm"|"thickness_mm"|"floor_mm"|"roof_mm"|"floor_retention_mm"|"thickness_tolerance_mm"|"install_note">;
type Stop={layer:number;opening_top_mm:number;headroom_mm:number;
  items:(Omit<Placed,"roof_mm"|"plate">&{clearance_mm:number})[]};
const round=(x:number)=>Math.round(x*1000)/1000;
const check=(item:Placed,why:string):never=>{
  throw new Error("Insert "+item.label+" in "+item.object+". "+why+" Nothing was sent to the printer.");
};

function openXml(text:string,accept:(name:string,attributes:Record<string,string>,parent:string)=>void){
  const p=new SaxesParser(),stack:string[]=[];
  p.on("doctype",()=>{throw new Error("Unsupported XML in the sliced project.");});
  p.on("opentag",node=>{
    const name=node.name.split(":").pop()!;
    accept(name,node.attributes,stack.at(-1)??"");
    stack.push(name);
  });
  p.on("closetag",()=>{stack.pop();});
  p.write(text).close();
}

/** Recompute the part frame after the slicer re-centres individual volumes.
 * Use the final assembly transform, including a possible end-for-end turn.
 * Path evidence below must independently agree with that placement. */
export async function slicedLocations(file:string|Buffer,sites:BuiltInsert[]):Promise<Placed[]>{
  const archive=typeof file==='string'?(await inspectSafe3mfFile(file)).archive:inspectSafe3mfEntries(file);
  const text=async(name:string)=>{
    if(!archive.has(name)||(archive.sizeOf(name)??0)>16*1024*1024)throw new Error("Cannot locate inserts in the sliced assembly. Check the original plate layout.");
    return (await archive.read(name))!.toString("utf8");
  };
  const frame=localObjectFrame(archive),ids=new Map<string,string>();
  const names=new Map<string,string>(),matrices=new Map<string,number[][]>();
  let id="",plates=0;
  openXml(await text("Metadata/model_settings.config"),(tag,a,parent)=>{
    if(tag==="plate")plates++;
    if(tag==="object")id=a.id;
    if(tag==="metadata"&&parent==="object"&&a.key==="name")names.set(id,a.value);
  });
  openXml(await text("3D/3dmodel.model"),(tag,a)=>{
    if(tag!=="item"||a.printable==="0")return;
    const label=names.get(a.objectid);
    if(!label)return;
    const mat=(a.transform??"").trim().split(/\s+/).map(Number);
    ids.set(label,a.objectid);
    const list=matrices.get(label)??[];
    list.push(mat);
    matrices.set(label,list);
  });
  const plate=sites[0].plate;
  if(sites.some(s=>s.plate!==plate))throw new Error("Select one build plate for the hardware guide.");
  let offset=[0,0];
  if(plate>1){
    const setup=JSON.parse(await text("Metadata/project_settings.config"));
    const area=setup.printable_area??setup.bed_shape;
    if(!Array.isArray(area)||area.length<3||plates<plate)throw new Error("Cannot locate the selected plate in this printer's build grid.");
    const polygon=area.map(p=>String(p).split("x").map(Number));
    const span=(axis:number)=>Math.max(...polygon.map(p=>p[axis]))-Math.min(...polygon.map(p=>p[axis]));
    const w=span(0),h=span(1);
    if(!(w>0&&h>0&&Number.isFinite(w+h)))throw new Error("The printer profile has no usable bed extent.");
    offset=plateOrigin(plate,plates,[w,h]);
  }
  const info="Metadata/plate_"+plate+".json";
  if(archive.has(info)){
    const plateInfo=JSON.parse(await text(info));
    if(plateInfo.is_seq_print)throw new Error("Use print by layer to pause together at the insert pockets.");
  }
  const placed:Placed[]=[];
  for(const s of sites){
    const items=matrices.get(s.object);
    if([...matrices.keys()].some(name=>name.startsWith(s.object)&&/^(?:[ _-]+(?:copy[ _-]*)?\d+| ?\(\d+\))$/i.test(name.slice(s.object.length))
        &&!sites.some(m=>m.object===name)))
      return check(s,"An extra copy of the host has no checked hardware. Give each member its own name and positions.");
    if(!items||items.length!==1)return check(s,"Cannot uniquely match the host on the sliced plate. Use distinct names and one copy per host.");
    const m=items[0];
    if(m.length!==12||!m.every(Number.isFinite)||Math.max(...[2,5,6,7].map(k=>Math.abs(m[k])))>.00001
       ||Math.abs(Math.abs(m[8])-1)>.00001||Math.abs(Math.hypot(m[0],m[1])-1)>.00001
       ||Math.abs(Math.hypot(m[3],m[4])-1)>.00001||Math.abs(m[0]*m[3]+m[1]*m[4])>.00001
       ||Math.abs((m[0]*m[4]-m[3]*m[1])*m[8]-1)>.00001)
      return check(s,"The slicer tilted, mirrored or scaled the pocket. Keep the model at full size and the seat parallel to the bed.");
    const {centre,size}=await frame(ids.get(s.object)!);
    if(size.some((span,i)=>!Number.isFinite(span)||Math.abs(span-s.size_mm[i])>.02))
      return check(s,"The sliced host changed size. Keep the original units and component poses.");
    const dx=s.x_mm-s.centre_mm[0]+centre[0],dy=s.y_mm-s.centre_mm[1]+centre[1];
    const z=[s.floor_mm,s.roof_mm].map(v=>m[11]+m[8]*(v-s.centre_mm[2]+centre[2]));
    const up=m[8]>0?s.up:s.up==="N"?"S":"N";
    const {grade,object,label,mate,joint,diameter_mm,thickness_mm,install_note,floor_retention_mm,thickness_tolerance_mm}=s;
    placed.push({grade,object,label,mate,joint,diameter_mm,thickness_mm,plate,up,
      ...(install_note?{install_note}:{}),
      ...(floor_retention_mm!==undefined?{floor_retention_mm}:{}),
      ...(thickness_tolerance_mm!==undefined?{thickness_tolerance_mm}:{}),
      x_mm:round(m[9]-offset[0]+m[0]*dx+m[3]*dy),y_mm:round(m[10]-offset[1]+m[1]*dx+m[4]*dy),
      floor_mm:round(Math.min(...z)),roof_mm:round(Math.max(...z))});
  }
  return placed;
}

type Track={inner:number;angles:number;support:boolean};
function trace(t:Track,s:Placed,p:Segment,feature:string){
  const x=p.x0-s.x_mm,y=p.y0-s.y_mm;
  const a=p.x1-p.x0,b=p.y1-p.y0;
  const u=Math.max(0,Math.min(1,-(x*a+y*b)/(a*a+b*b||1)));
  const nearX=x+u*a,nearY=y+u*b;
  const r=s.diameter_mm/2;
  const inner=Math.hypot(nearX,nearY)-p.width/2;
  if(inner>r+Math.max(.9,r*.26))return;
  t.inner=Math.min(inner,t.inner);
  if(inner<r&&feature.includes("support"))t.support=true;
  if(inner>r-.05){
    const i=Math.floor((Math.atan2(nearY,nearX)+Math.PI)*6/Math.PI)%12;
    t.angles|=1<<i;
  }
}
const count=(x:number)=>x.toString(2).replace(/0/g,"").length;
export function pauseIndex(gcode:string){
  const stops=new Map<number,number[]>(),markers:number[]=[];
  const len=gcode.length;
  const hasCR=gcode.includes("\r");
  let pos=0,lineNum=0;
  while(pos<=len){
    let end:number,next:number;
    if(!hasCR){
      end=gcode.indexOf("\n",pos);
      if(end<0){end=len;next=len+1;}
      else next=end+1;
    }else{
      const lf=gcode.indexOf("\n",pos),cr=gcode.indexOf("\r",pos);
      if(lf<0&&cr<0){end=len;next=len+1;}
      else if(cr>=0&&(lf<0||cr<lf)){end=cr;next=cr+1<len&&gcode.charCodeAt(cr+1)===10?cr+2:cr+1;}
      else{end=lf;next=lf+1;}
    }
    if(pos<end){
      const c0=gcode.charCodeAt(pos);
      if(c0===59){ // ';'
        let p=pos+1;
        while(p<end&&gcode.charCodeAt(p)<=32)p++;
        if(p<end&&gcode.charCodeAt(p)===90){ // 'Z'
          const line=gcode.slice(pos,end);
          if(/^;\s*(?:Z_HEIGHT|Z)\s*:\s*[\d.]/.test(line))markers.push(lineNum);
        }
      }else if(markers.length){
        let p=pos;
        while(p<end&&gcode.charCodeAt(p)<=32)p++;
        if(p<end){
          const c=gcode.charCodeAt(p);
          if(c!==59&&c!==71&&c!==103&&isOperatorPause(gcode.slice(p,end))){
            const group=stops.get(markers.length)??[];
            group.push(lineNum);
            stops.set(markers.length,group);
          }
        }
      }
    }
    pos=next;
    lineNum++;
  }
  return {stops,markers};
}

/** The first pass discovers each open interval. The final pass recomputes
 * it and must contain a real machine pause before extrusion on the roof
 * layer. An XML entry, pause comment or nominal layer number is insufficient. */
export function inspectOpenings(gcode:string,sites:Placed[],tops=layerTops(gcode),verify=false,mapLayers?:Map<number,Segment[]>):Stop[]{
  if(!sites.length)return [];
  const {stops,markers}=pauseIndex(gcode);
  if(markers.length!==tops.length||tops.some((v,i)=>!Number.isFinite(v)||v<=(tops[i-1]??0)))
    throw new Error("Layer heights do not identify a single build sequence for these inserts. Use print by layer.");
  if(tops.length*sites.length>1200000)throw new Error("Split this insert assembly into smaller plates for path checks.");
  const bins=Array.from({length:tops.length},()=>new Map<number,Track>());
  const z=new Map(tops.map((mm,i)=>[Math.round(mm*1000),i]));
  const earliest=Array<number>(tops.length).fill(Infinity);
  const near=(j:number,goal:number)=>Math.abs(tops[j]-goal)<=.65*Math.max(tops[j]-(tops[j-1]??0),(tops[j+1]??tops[j])-tops[j])+.015;
  for(let i=0;i<sites.length;i++){
    const s=sites[i];
    for(let j=0;j<tops.length;j++){
      const dz=tops[j]-(tops[j-1]??0);
      if(tops[j]>=s.floor_mm-1.6*dz-.01&&tops[j]<=s.roof_mm+2.1*dz+.01)
        bins[j].set(i,{inner:Infinity,angles:0,support:false});
      if(mapLayers&&near(j,s.roof_mm)){
        const key=Math.round(tops[j]*1000);
        if(!mapLayers.has(key))mapLayers.set(key,[]);
      }
    }
  }
  // Map any extrusion Z (including independent_support_layer_height or scarf-seam Z)
  // to the enclosing model layer interval (tops[j-1], tops[j] + 0.015].
  const findLayerIndex = (pz: number): number | undefined => {
    const exact = z.get(Math.round(pz * 1000));
    if (exact !== undefined) return exact;
    let lo = 0, hi = tops.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] + 0.015 < pz) lo = mid + 1;
      else hi = mid;
    }
    const prev = lo > 0 ? tops[lo - 1] : 0;
    if (pz > prev - 0.015 && pz <= tops[lo] + 0.015) return lo;
    return undefined;
  };
  extrusionSegments(gcode,(p,line,feature)=>{
    const zKey=Math.round(p.z*1000);
    if(mapLayers&&!MAP_TOWER_RE.test(feature)){
      const segs=mapLayers.get(zKey);
      if(segs){
        if(segs.length>=MAP_SEGMENT_LIMIT)mapLayers.delete(zKey);
        else segs.push(p);
      }
    }
    if(line<markers[0])return;
    const j=findLayerIndex(p.z);
    if(j===undefined)return;
    earliest[j]=Math.min(earliest[j],line);
    for(const [i,t] of bins[j])trace(t,sites[i],p,feature);
  });
  const grouped=new Map<number,Stop>();
  for(let i=0;i<sites.length;i++){
    const s=sites[i],r=s.diameter_mm/2;
    const row=(j:number)=>bins[j]?.get(i);
    // Surface crossings closest to the nominal floor, and first intrusion
    // over the centre after the open band. The whole bore must stay clear.
    let floor=tops.length-1;
    while(floor>=0&&(!near(floor,s.floor_mm)||(row(floor)?.inner??Infinity)>=.35*r))floor--;
    if(floor<0)return check(s,"No printed floor was found at the measured seat. Check the placement and first layer.");
    const roof=tops.findIndex((_,j)=>j>floor&&(row(j)?.inner??Infinity)<r-.025);
    if(roof<=floor+1||!near(roof-1,s.roof_mm)||row(roof)!.support||row(roof)!.inner>=.35*r)
      return check(s,"The path does not show a clear opening up to a closing roof. Check supports inside the pocket, hole compensation and the layer preview.");
    for(let j=floor+1;j<roof;j++){
      const section=row(j);
      if(!section||section.support||section.inner<r-.025||count(section.angles)<7)
        return check(s,"Layer "+(j+1)+" does not show a clear, walled seat. Check the toolpaths and pocket dimensions.");
    }
    const pad=s.floor_retention_mm??0;
    const tol=s.thickness_tolerance_mm??0;
    const top=tops[roof-1],clearance=round(top-tops[floor]-s.thickness_mm-pad-tol);
    if(clearance<.05){
      const stack=[...(pad>0?[pad+" mm floor retention"]:[]),...(tol>0?[tol+" mm thickness tolerance"]:[])].join(" and ");
      return check(s,"The real layers leave only "+clearance+" mm above the insert"+(stack?" after "+stack:"")+". Deepen the recess or change the layer height.");
    }
    const layer=roof+1;
    if(verify){
      const pauses=stops.get(layer)??[];
      if(pauses.length!==1||pauses[0]>=earliest[roof]||!Number.isFinite(earliest[roof]))
        return check(s,"No single machine pause was verified before covering layer "+layer+".");
    }
    const stop=grouped.get(layer)??{layer,opening_top_mm:top,headroom_mm:clearance,items:[]};
    const {plate:_,roof_mm:__,...item}=s;
    stop.items.push({...item,floor_mm:tops[floor],clearance_mm:clearance});
    stop.headroom_mm=Math.min(stop.headroom_mm,clearance);
    grouped.set(layer,stop);
  }
  return [...grouped.values()].sort((a,b)=>a.layer-b.layer);
}
export type AssemblyStep={layer?:number;mapPng?:string;title:string;detail:string};
export type InsertPlan={version:1;plate:number;verified:true;stops:Stop[];title:string;steps:AssemblyStep[];note:string};
const nameOfPole=(up:string)=>up==="N"?"north":"south";
function part(t:Pick<Placed,"diameter_mm"|"thickness_mm"|"grade">){
  return "Ø"+t.diameter_mm+" × "+t.thickness_mm+" mm"+(t.grade?" "+t.grade:"");
}
export function confirmedPlan(plate:number,stops:Stop[],assembly:Installed[]=[],gcodeForMaps?:string|Map<number,Segment[]>):InsertPlan{
  const maps=gcodeForMaps?(typeof gcodeForMaps==="string"?openingMaps(gcodeForMaps,stops):drawOpeningMaps(gcodeForMaps,stops)):undefined;
  const items=stops.flatMap(s=>s.items);
  const members:(Installed|Stop['items'][number])[]=assembly.length?assembly.filter(s=>s.method==="enclose"?items.some(i=>i.label===s.label):s.plate===undefined||s.plate===plate):items;
  const elsewhere=assembly.filter(s=>!members.includes(s));
  if(elsewhere.some(s=>s.method==="enclose"&&(!s.plate||s.plate===plate)))
    throw new Error("An enclosed magnet has no verified stop on its plate. Slice again from the checked assembly.");
  const list=new Map<string,string[]>();
  for(const t of members){
    const labels=list.get(part(t))??[];
    if(!labels.includes(t.label))labels.push(t.label);
    list.set(part(t),labels);
  }
  const count=[...list.values()].reduce((n,v)=>n+v.length,0);
  const title=count===0?"Assembly across plates":count+(count===1?" magnet":" magnets")+(stops.length?" · "+stops.length+(stops.length===1?" automatic pause":" automatic pauses"):" · fit after printing");
  const closeStopPairs:[number,number][]=[];
  for(let i=0;i+1<stops.length;i++){
    const cur=stops[i],nxt=stops[i+1];
    if(nxt.layer-cur.layer<=5||nxt.opening_top_mm-cur.opening_top_mm<=1.0+1e-6)
      closeStopPairs.push([cur.layer,nxt.layer]);
  }
  const closePrepNote=closeStopPairs.length
    ? "\nClosely spaced pauses at layers "+closeStopPairs.map(([a,b])=>a+" & "+b).join(", ")+": wait for each assigned stop (align pocket roofs to one height in CAD to combine into a single pause)."
    : "";
  const steps:AssemblyStep[]=count===0?[]:[{title:"Prepare the magnets",detail:[...list].map(([what,ids])=>ids.length+" × "+what).join("\n")+
    "\nMark both poles using a reference magnet. Check each pair before fitting. "+(stops.length?"Wait for the printer to pause.":"Fit these after the print cools.")+closePrepNote}];
  for(let idx=0;idx<stops.length;idx++){
    const s=stops[idx];
    const detail=s.items.slice().sort((a,b)=>a.y_mm-b.y_mm||a.x_mm-b.x_mm).map(t=>{
      const budget=[
        ...(t.floor_retention_mm?[t.floor_retention_mm+" mm floor retention"]:[]),
        ...(t.thickness_tolerance_mm?["±"+t.thickness_tolerance_mm+" mm thickness tolerance"]:[]),
      ].join(", ");
      return t.object+" · "+t.label+" · "+part(t)+" · "+nameOfPole(t.up)+" up"
        +(budget?" · "+budget:"")
        +"\nX "+t.x_mm+" mm   Y "+t.y_mm+" mm";
    }).join("\n");
    const notes=[...new Set(s.items.map(t=>t.install_note).filter((v):v is string=>Boolean(v)))];
    const retentionGuidance=notes.length
      ? notes.join("\n")+"\nConfirm polarity, seat each magnet below the rim, and verify nozzle clearance before resuming."
      : "Seat each magnet fully below the rim and secure it so it cannot lift onto a steel nozzle or rattle (verify clearance before adding any tape or adhesive). Confirm polarity and nozzle clearance before resuming.";
    const cues:string[]=[];
    const prev=idx>0?stops[idx-1]:undefined;
    const next=idx+1<stops.length?stops[idx+1]:undefined;
    if(prev&&(s.layer-prev.layer<=5||s.opening_top_mm-prev.opening_top_mm<=1.0+1e-6))
      cues.push("Follows close pause at layer "+prev.layer+"; confirm only this stop's pockets are loaded before resuming.");
    if(next&&(next.layer-s.layer<=5||next.opening_top_mm-s.opening_top_mm<=1.0+1e-6)){
      const dl=next.layer-s.layer;
      cues.push("Close follow-up pause at layer "+next.layer+" ("+dl+(dl===1?" layer":" layers")+" later, "+next.items.length+(next.items.length===1?" magnet":" magnets")+"); insert only this stop's pockets now and wait for layer "+next.layer+".");
    }
    const mapPng=maps?.get(s.layer);
    steps.push({layer:s.layer,...(mapPng?{mapPng}:{}),title:"Before layer "+s.layer+" · "+s.items.length+(s.items.length===1?" magnet":" magnets"),
      detail:[detail,retentionGuidance,...cues].join("\n")});
  }
  if(elsewhere.length){
    const other=new Set(elsewhere.map(t=>"Plate "+t.plate+" · "+t.label+" in "+t.host+
      (t.method==="enclose"?" · insert at that plate’s pause":" · fit after cooling")));
    steps.push({title:"Other plates",detail:[...other].join("\n")});
  }
  const methods={bond:"Bond",press_fit:"Press in",capture:"Capture",cap:"Fit and cap",enclose:"Already enclosed"};
  const groups=new Map<string,Installed[]>();
  for(const s of assembly){
    const g=groups.get(s.joint)??[];
    g.push(s);
    groups.set(s.joint,g);
  }
  for(const [name,group] of groups){
    const lines=group.filter(s=>s.method!=="enclose"&&members.includes(s)).map(s=>
      methods[s.method]+" "+s.label+" in "+s.host+" from the "+(s.access==="back"?"back":"mating face")+
      ", "+nameOfPole(s.facing)+" facing "+s.other+" · "+part(s)+
      "\nAssembled centre ("+s.position_mm.map(round).join(", ")+") mm");
    const pairs=group.filter((_,i)=>i%2===0).map(s=>s.label+" "+s.facing+" ↔ "+s.mate+" "+(s.facing==="N"?"S":"N"));
    const rawPp=group.flatMap(s=>[
      ...(Array.isArray(s.postprocess_notes)?s.postprocess_notes:[]),
      ...(s.postprocess_note?[s.postprocess_note]:[]),
    ]);
    const ppNotes=[...new Set(rawPp)].map(n=>"Post-processing: "+n);
    steps.push({title:"Assemble "+name,detail:[...lines,...pairs,...ppNotes,"Match opposing poles. Check seating, pull and release on the real assembly."].join("\n")});
  }
  return {version:1,verified:true,plate,stops,title,steps,note:steps.map(s=>s.title+"\n"+s.detail).join("\n\n")};
}
