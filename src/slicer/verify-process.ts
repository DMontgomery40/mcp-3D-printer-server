import { beamEvidenceForPlate, type BeamEvidenceResult } from "./beam-evidence.js";
import {globalControls,opticalParts,type ClarityScope} from "./clarity.js";
import {compareControls,supportKeys} from "./compare-controls.js";
import type { RegionalSetting } from "./section-settings.js";
import {plateProcess, processValues} from "./plate-process.js";
import { mixtures } from "./optical.js";
import { sectionSettings, sectionKeys, regionTools, regionalSettings } from "./section-settings.js";
import { mixedWalls } from "./mixed-walls.js";
import { inspectSafe3mfFile, readBoundedPrintFile } from "../safety/archive.js";
import { localSettings, type Controls } from "./process-project.js";
import { processAdvice, processSpeedCaps, type Intent } from "./process-plan.js";

/** Evidence about this slice. Straight, deposited XY motions only. Neither arcs nor travel mark the grain. */
type PathStats={walls:number;core:number;gap:number;over:number;first:number;firstOver:number;unknown:number;under:number;count:number};
export function depositedDirections(code:string|Buffer,slots?:number[],audit?:PathStats) {
  const byFeature=new Map<string, Float64Array>();
  let x=NaN,y=NaN,e=0,relative=false,relativeE=false,feature="";
  let slot=slots?0:1,speed=NaN,speedFactor=1,layer=0;
  for(let start=0;start<code.length;){
    const end=typeof code==="string"?code.indexOf("\n",start):code.indexOf(10,start);
    const line=code.slice(start,end<0?code.length:end).toString().trim();
    start=end<0?code.length:end+1;
    if(slots&&/^T\d+\b/.test(line)){
      const tNum=Number.parseInt(line.slice(1),10);
      // Ignore virtual calibration/unload tools (T1000/T1001/T1100) so active slot stays valid.
      if(![1000,1001,1100].includes(tNum)){slot=tNum+1;feature="";}
      continue;
    }
    if(audit&&(line==="; CHANGE_LAYER"||line===";LAYER_CHANGE")){layer++;continue;}
    if(line.startsWith("; FEATURE: ")||line.startsWith(";TYPE:")){
      feature=line.slice(line.indexOf(":")+1).trim();
      continue;
    }
    if(/^M1031 S[01]\b/.test(line)) { feature=line.startsWith("M1031 S1")?"Ironing":"";continue; }
    const motion=line.split(";",1)[0].trim();
    if(!motion)continue;
    if(motion==="M83"||motion==="M82"){relativeE=motion==="M83";continue}
    if(motion==="G91"||motion==="G90"){relative=motion==="G91";continue}
    if(/^M220\b/.test(motion)){
      const s=/\bS(\d+\.?\d*|\.\d+)/.exec(motion);
      if(s&&Number(s[1])>0)speedFactor=Number(s[1])/100;
      continue;
    }
    if(!/^G(?:0|1|2|3|92)\b/.test(motion))continue;
    const reset=motion.startsWith("G92");
    const isArc=/^G[23]\b/.test(motion);
    let nx=x,ny=y,de=0,ci:number|undefined,cj:number|undefined;
    for(const match of motion.matchAll(/\b([XYEFIJ])([-+]?(?:\d+\.?\d*|\.\d+))/g)){
      const value=Number(match[2]);
      if(match[1]==="F"&&!reset)speed=value/60;
      if(match[1]==="E"){
        de=relativeE?value:value-e;
        e=relativeE&&!reset?e+value:value;
      }
      if(match[1]==="X")nx=relative&&!reset?x+value:value;
      if(match[1]==="Y")ny=relative&&!reset?y+value:value;
      if(match[1]==="I")ci=value;
      if(match[1]==="J")cj=value;
    }
    const dx=nx-x,dy=ny-y;
    const prevX=x,prevY=y;
    x=nx;y=ny;
    if(!(de>0)||!(motion.startsWith("G1 ")||isArc)||slots&&!slots.includes(slot))continue;
    let length=Math.hypot(dx,dy);
    if(isArc&&(ci!==undefined||cj!==undefined)){
      const cx=prevX+(ci??0),cy=prevY+(cj??0),r=Math.hypot(prevX-cx,prevY-cy);
      if(r>1e-4){
        const a0=Math.atan2(prevY-cy,prevX-cx),a1=Math.atan2(ny-cy,nx-cx);
        const full=Math.hypot(dx,dy)<=1e-6;
        let sweep=full?Math.PI*2:(motion.startsWith("G2")?a0-a1:a1-a0);
        if(!full&&sweep<0)sweep+=Math.PI*2;
        length=r*sweep;
      }
    }
    if(audit&&length>0&&Number.isFinite(length)&&["Outer wall","Inner wall","Overhang wall","Internal solid infill","Top surface","Bottom surface","Sparse infill","Gap infill","Gap fill"].includes(feature)){
      if(feature.endsWith("wall"))audit.walls+=length;
      else if(feature==="Gap infill"||feature==="Gap fill")audit.gap+=length;
      else audit.core+=length;
      const effectiveSpeed=speed*speedFactor;
      if(layer===1){audit.first+=length;if(effectiveSpeed>20.01)audit.firstOver+=length;}
      else if(!(effectiveSpeed>0))audit.unknown+=length;
      else if(effectiveSpeed>20.01)audit.over+=length;
      else audit.under+=length;
      audit.count++;
    }
    if(isArc)continue;
    if(!["Ironing","Internal solid infill","Top surface","Bottom surface","Solid infill","Top solid infill","Internal infill"].includes(feature)
      && !(audit&&feature==="Sparse infill")) continue;
    if(!(length>3)||!Number.isFinite(length))continue;
    const bins=byFeature.get(feature)??new Float64Array(180);
    bins[(Math.round(Math.atan2(dy,dx)*180/Math.PI)+180)%180]+=length;
    byFeature.set(feature,bins);
  }
  return Object.fromEntries([...byFeature].map(([name,bins])=>{
    const max=Math.max(...bins),total=bins.reduce((a,b)=>a+b,0),axis=bins.indexOf(max);
    return [name,{stroke_deg:axis,road_mm:Math.round(total*10)/10,within_one_degree:(max+bins[(axis+179)%180]+bins[(axis+1)%180])/total}];
  }));
}

const maxDirections=32*1024*1024;
const settings=[...supportKeys,"interlocking_beam","interlocking_beam_width","interlocking_beam_layer_count",
  "interlocking_depth","interlocking_boundary_avoidance","interlocking_orientation","ironing_type","ironing_direction","ironing_pattern","ironing_flow","ironing_speed","ironing_spacing",
  "ironing_angle","ironing_angle_fixed","infill_direction","wall_sequence","wall_loops","brim_type","brim_width",
  "sparse_infill_density","internal_solid_infill_pattern","bottom_surface_pattern","top_surface_pattern",
  "sparse_infill_pattern","layer_height","top_surface_speed","bridge_speed","outer_wall_speed","inner_wall_speed",
  "sparse_infill_speed","internal_solid_infill_speed","gap_infill_speed","enable_mixed_color_sublayer"];
const prusaSettings=["support_material","support_material_threshold","ironing","ironing_type","ironing_flowrate","ironing_speed","ironing_spacing","fill_angle",
  "external_perimeters_first","perimeters","brim_type","brim_width","fill_density","fill_pattern",
  "top_fill_pattern","bottom_fill_pattern","top_solid_layers","bottom_solid_layers","top_solid_min_thickness","bottom_solid_min_thickness","layer_height",
  "top_solid_infill_speed","bridge_speed","external_perimeter_speed","perimeter_speed","infill_speed","solid_infill_speed","gap_fill_speed"];
type Artifact={program?:string;config:Record<string,any>;found:boolean;prusa:boolean};
function textArtifact(bytes:Buffer):Artifact{
  if(bytes.includes(0))return {config:{},found:false,prusa:false};
  // The directional scan budget is independent of plate settings.
  const {prusa,block}=plateProcess(bytes);
  const lists=["filament_type","nozzle_diameter","filament_max_volumetric_speed","nozzle_temperature","filament_flow_ratio",
    "fan_min_speed","fan_max_speed","additional_cooling_fan_speed"];
  const config:Record<string,unknown>=processValues(block,[...(prusa?prusaSettings:settings),...sectionKeys(prusa),...regionTools,...lists]);
  for(const key of lists){
    const value=config[key];
    if(typeof value==="string")config[key]=value.split(/[,;]/).map(v=>v.trim());
  }
  return {config,found:Object.keys(config).length>0,program:bytes.length<=maxDirections?bytes.toString("utf8"):undefined,prusa};
}

function checkPlate(result:Artifact,plateIndex:number,p:Intent,keys:Controls,allowUnmixed=false,regional?:RegionalSetting[],perPlate:Artifact=result,scope?:ClarityScope,raw?:Buffer){
  const {program,prusa}=result;
  const cfg={...result.config};
  // The project profile can list every nozzle combination (e.g. both
  // standard and high flow). Honor the values exported for this plate.
  // Keep full tool and grade inventories for multi-tool trial validation.
  for(const key of [...sectionKeys(prusa),...(prusa?prusaSettings:settings),"filament_max_volumetric_speed"])
    if(perPlate.config[key]!==undefined)cfg[key]=perPlate.config[key];
  const plate=perPlate.config;
  const structural=p.goals.some(g=>["shell-strength","layer-bond","compliant","steady-feed","noncrossing-infill","gyroid-infill"].includes(g));
  const construction=structural?sectionSettings(result.config,plate,program,regional):undefined;
  const effective=Object.fromEntries((prusa?prusaSettings:settings).filter(k=>cfg[k]!==undefined).map(k=>[k,cfg[k]]));
  const clear=p.goals.includes("clear-through")&&!prusa;
  const audit=clear?{walls:0,core:0,gap:0,over:0,first:0,firstOver:0,unknown:0,under:0,count:0}:undefined;
  const source=program??(clear?raw:undefined);
  const vectors=source?depositedDirections(source,scope?.slots,audit):undefined;
  const limits:string[]=[];
  const fill=prusa?"fill_density":"sparse_infill_density";
  const differences=compareControls(cfg,prusa,plateIndex,keys,p.goals.includes("shell-strength"),limits);
  if(differences.length)throw new Error(differences.join(" ")+" Check the resolved profile.");
  let weave: BeamEvidenceResult | undefined;
  if(p.goals.includes("beam-interlocking")){
    if(prusa || !["1","true"].includes(String(cfg.interlocking_beam)))
      throw new Error("Plate "+(plateIndex+1)+" did not retain beam interlocking. Use a supported process or model the anchors.");
    // Presence of the option is only a request. Inspect the selected plate, including its own overrides.
    weave = beamEvidenceForPlate(program, cfg, {plateIndex:plateIndex+1});
    if (weave.status !== "observed")
      limits.push(weave.summary+" Check the interface or model the anchors before relying on the joint.");
  }
  if(p.goals.includes("noncrossing-infill")||p.goals.includes("gyroid-infill")){
    const key=prusa?"fill_pattern":"sparse_infill_pattern";
    const allowed=p.goals.includes("gyroid-infill")?["gyroid"]:["zig-zag","rectilinear"];
    // A 3MF project can keep a different global default. Also read the
    // selected plate's settings when the slicer included them.
    const selected=plate[key]??program?.match(/^; (?:sparse_infill_pattern|fill_pattern) = ([a-z-]+)\s*$/m)?.[1]??cfg[key];
    if(selected===undefined)limits.push("This plate does not report the selected sparse pattern.");
    else if(!allowed.includes(String(selected)))
      throw new Error("Sparse pattern on plate "+(plateIndex+1)+" does not match the selected core. Requested "+
        allowed.join(" or ")+", plate reports "+String(selected).slice(0,64)+".");
    if(selected)effective[key]=selected;
    const pct=Number.parseFloat(String(cfg[fill]));
    if(pct===0||pct===100)limits.push("This density does not have a sparse core.");
  }
  if(p.goals.includes("compliant")||p.goals.includes("steady-feed")){
    const raw=cfg.filament_max_volumetric_speed;
    const values=Array.isArray(raw)?raw:raw==null?[]:String(raw).split(/[;,]/);
    // A fallback profile can store a value per filament × nozzle combination. Keep
    // that order instead of zipping the array to the slot list.
    if(values.length&&values.length<=256&&values.every(v=>Number.isFinite(Number(v))&&Number(v)>0)){
      effective.filament_max_volumetric_speed=values.map(Number);
    }else limits.push("The slice did not confirm a positive volumetric limit for every feed. Verify the filament profile or use a measured flow limit before relying on its speed.");
  }
  const issues=[];
  for(const [name,max] of processSpeedCaps(scope?{...p,goals:p.goals.filter(g=>g!=="clear-through")}:p,prusa)){
    const values=Array.isArray(cfg[name])?cfg[name]:String(cfg[name]??"").split(/[;,]/);
    if(!values.length||values.some((v:unknown)=>!(Number(v)>0)||Number(v)>max))
      issues.push(name+" ≤ "+max);
  }
  if(issues.length)limits.push("Speed limits in mm/s need confirmation for missing, relative, automatic or higher settings. "+issues.join(", ")+".");
  if(prusa&&p.direction_deg!==undefined)
    limits.push("PrusaSlicer also changes the infill angle to obtain this ironing direction. Check any directional load assumption against the deposited pattern.");
  if(!vectors)limits.push("Toolpath directions unavailable or plate exceeds the 32 MiB directional scan budget.");
  if(!result.found)limits.push("This artifact has no readable project settings.");
  if(p.goals.some(g=>g.startsWith("smooth-"))){
    const grain=vectors?.Ironing;
    if(!grain)limits.push("No measurable straight ironing stroke over 3 mm. Check eligible surfaces and plate orientation.");
    else if(p.direction_deg!==undefined){
      const diff=Math.abs(p.direction_deg-grain.stroke_deg);
      if(Math.min(diff,180-diff)>1) throw new Error("The dominant ironing direction differed from the requested bed angle. Requested "+
        p.direction_deg+"°, measured "+grain.stroke_deg+"° on plate "+(plateIndex+1)+". Review orientation and per-object overrides.");
      if(grain.within_one_degree<0.8)limits.push("The longest strokes agree with the target, but ironing directions vary over the plate.");
    }
    if(p.trial&&p.trial!=="preset"&&Array.isArray(cfg.nozzle_diameter)&&cfg.nozzle_diameter.some((v:unknown)=>Number(v)!==0.4))
      throw new Error("This named trial needs a 0.4 mm nozzle on every participating tool.");
    if(p.trial&&p.trial!=="preset"&&Array.isArray(cfg.filament_type)&&cfg.filament_type.some((s:any)=>!/^PLA(?:$|[- ])/i.test(String(s))))
      throw new Error("The named PLA test settings do not match the selected grade. Use the resolved ironing preset or a matched trial.");
  }
  const pathAudit=audit&&{
    slots:scope?.slots??"all",...(scope?{solid_regions:scope.parts}:{}),
    wall_path_mm:Math.round(audit.walls),skin_core_path_mm:Math.round(audit.core),gap_fill_path_mm:Math.round(audit.gap),first_layer_mm:Math.round(audit.first),first_layer_above_20_mm_s_path_mm:Math.round(audit.firstOver),
    observed_path_mm:Math.round(audit.under+audit.over),above_20_mm_s_path_mm:Math.round(audit.over),
    unknown_speed_path_mm:Math.round(audit.unknown),
    selected_plate:Object.fromEntries(["nozzle_temperature","filament_flow_ratio","fan_min_speed","fan_max_speed","additional_cooling_fan_speed"]
      .filter(key=>plate[key]!==undefined).map(key=>[key,plate[key]])),
    method:"Plate values follow filament order. Speed uses commanded linear deposits (including M220 overrides) on walls, skins, core and gap fill after layer one, excluding bridges, special features and arcs. Inspect a sample in transmission."
  };
  if(p.goals.includes("clear-through")){
    if(audit&&audit.firstOver>1)limits.push("The first layer includes passes above 20 mm/s. Check the plate-facing surface.");
    if(audit?.over&&audit.over>1)limits.push(Math.round(audit.over)+" mm of measured optical roads command more than 20 mm/s after the first layer.");
    if(audit&&!audit.count)limits.push("No measurable optical wall or skin passes on this plate.");
    if(audit?.unknown)limits.push("Some speeds were not recorded.");
    const bands=(prusa?["Solid infill","Internal infill","Top solid infill"]:
      ["Internal solid infill","Sparse infill","Top surface","Bottom surface"]).flatMap(k=>vectors?.[k]?[vectors[k]]:[]);
    const primary=prusa?vectors?.["Internal infill"]??vectors?.["Solid infill"]:vectors?.["Internal solid infill"]??vectors?.["Sparse infill"];
    if(audit&&audit.walls>0&&audit.core===0)limits.push("Perimeter-only shell. Check continuity, seams and haze across the wall.");
    else if(!primary||bands.some(b=>{
      const diff=Math.abs(b.stroke_deg-primary.stroke_deg);
      return b.within_one_degree<.9||Math.min(diff,180-diff)>1;
    }))limits.push("Could not confirm aligned roads through all observed surfaces and interior. Inspect the section and the transmitted image.");
    if(!scope&&(prusa?cfg.fill_density:cfg.sparse_infill_density)!=="100%")limits.push("The artifact did not confirm solid fill.");
  }
  let sublayers:ReturnType<typeof mixedWalls>|undefined;
  if(p.goals.includes("optical-mix")){
    if(!Array.isArray(cfg.filament_is_mixed)||!cfg.filament_is_mixed.some((v:unknown)=>String(v)==="1"))
      throw new Error("The output lost its virtual mixed-color slots. A solid-color slice would not produce the requested mixture.");
    const {mixes}=mixtures(cfg,cfg.filament_is_mixed.length);
    if(!program)limits.push("Mixed slots present. No path verification available for this plate size.");
    else {
      try{sublayers=mixedWalls(program,mixes)}
      catch(error){
        if(!allowUnmixed||!(error instanceof Error)||!error.message.startsWith("No deposited outer-wall"))throw error;
        limits.push("No matching mixed outer wall seen on this plate. Check object assignments.");
      }
      if(sublayers)limits.push("Samples show the longest matching set of outer-wall layers per mixture on this plate. Verify other regions, Z order, lighting and printed color independently.");
    }
  }
  return {plate_index:plateIndex, effective, directions:vectors,...(weave?{beam_interlocking:weave}:{}),...(pathAudit?{clarity:pathAudit}:{}),...(construction?{construction}:{}), ...(sublayers?{sublayers}:{}), limits,
    method:"Settings are requested wall counts, not measured thickness. Directions use linear deposits over 3 mm, weighted by length and binned by undirected angle. Thin features can remove strokes."};
}

/** Undefined index means the CLI sliced every plate. Open the archive once.
 * The first plate retains the single-plate result shape for existing clients. */
export async function checkProcess(path:string,plateIndex:number|undefined,requested:unknown,
    keys:Controls={},adjusted:Record<string,number>={},warnings:string[]=[],sourceRegions?:RegionalSetting[],scope?:ClarityScope){
  const advice=processAdvice(requested),p:Intent=advice.process_intent;
  const plates:ReturnType<typeof checkPlate>[]=[];
  if(/\.3mf$/i.test(path)){
    const {archive}=await inspectSafe3mfFile(path);
    const bytes=await archive.read("Metadata/project_settings.config");
    const config=bytes?JSON.parse(bytes.toString("utf8")):{};
    const requestedKeys={...keys,process_intent:JSON.stringify(p)};
    if(scope){
      const member="Metadata/model_settings.config";
      if((archive.sizeOf(member)??0)>16*1024*1024)throw new Error("Optical part metadata exceeds 16 MiB.");
      const data=await archive.read(member);
      if(!data||opticalParts(data.toString("utf8"),scope.slots,true).parts!==scope.parts)
        throw new Error("The slicer did not retain the intended optical regions. Check per-part settings.");
    }
    const local=await localSettings(archive,scope?globalControls(requestedKeys):requestedKeys,
      config.ironing_angle!==undefined||config.ironing_angle_fixed!==undefined?"orca":"studio");
    if(local.files.size)throw new Error("The slice still has conflicting local 3MF overrides for "+Object.keys(local.adjusted).join(", ")+".");
    warnings=[...warnings,...local.limits];
    const regional=[...(sourceRegions??[]),...await regionalSettings(archive).catch(()=>["unknown regions"])];
    const indices=plateIndex===undefined?archive.names().flatMap(n=>{
      const m=/^Metadata\/plate_([1-9]\d{0,3})\.gcode$/.exec(n);
      return m?[Number(m[1])-1]:[];
    }).sort((a,b)=>a-b):[plateIndex];
    if(!indices.length)indices.push(0);
    for(const index of indices){
      const name="Metadata/plate_"+(index+1)+".gcode";
      const data=await archive.read(name);
      const actual:Artifact=data?textArtifact(data):{config:{},found:false,prusa:false};
      plates.push(checkPlate({config,found:!!bytes,program:actual.program,prusa:false},index,p,keys,indices.length>1,regional,actual,scope,data));
    }
    if(indices.length>1&&p.goals.includes("optical-mix")&&!plates.some(x=>x.sublayers?.length))
      throw new Error("No checked plate confirmed deposited sublayers for the requested mixture.");
  }else{
    plates.push(checkPlate(textArtifact(await readBoundedPrintFile(path)),plateIndex??0,p,keys,false,sourceRegions));
  }
  if(p.goals.includes("beam-interlocking")&&!/\.3mf$/i.test(path))
    throw new Error("A machine-code-only export cannot confirm the beam interlocking process.");
  const limits=[...new Set([...warnings,...plates.flatMap(r=>r.limits.map(l=>plates.length===1?l:"Plate "+(r.plate_index+1)+". "+l))])];
  const changed=Object.values(adjusted).reduce((a,b)=>a+b,0);
  const summaries:string[]=[];
  for(const plate of plates){
    if(plate.beam_interlocking?.status==="observed")
      summaries.push((plates.length>1?"Plate "+(plate.plate_index+1)+". ":"")+plate.beam_interlocking.summary);
  }
  if(scope){
    const regions=scope.parts===1?"1 clear region":scope.parts+" clear regions";
    const slots=(scope.slots.length===1?"model slot ":"model slots ")+scope.slots.join(", ");
    summaries.push("Set 100% aligned infill for "+regions+" on "+slots+", overriding the general infill setting.");
  }
  if(changed)summaries.push("Applied this process to "+changed+" local project "+(changed===1?"setting":"settings")+" in the slice copy.");
  if(plates.length===1&&p.direction_deg!==undefined&&plates[0].directions?.Ironing)
    summaries.push("Dominant ironing strokes ran at "+plates[0].directions.Ironing.stroke_deg+"° from the bed X axis.");
  // Emit a compact informational note. Only the slicer's own verdict can
  // require the user's print confirmation.
  const note=[...summaries,...limits].join(" ");
  return {...advice,...(note?{note:note.length>800?note.slice(0,757)+"… See process verification for details.":note}:{}),
    verification:{...plates[0],limits,...(plates.length>1?{plates}:{}),
    ...(Object.keys(adjusted).length?{adjusted_local_settings:adjusted}:{})}};
}
