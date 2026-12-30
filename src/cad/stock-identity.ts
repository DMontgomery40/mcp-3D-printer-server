/** Resolve evidence for one declared spool. The printer may report a broader
 * material class. A slicer preset describes a recipe, not who made the spool. */
import type {Grade} from "./materials.js";
import {identity,product,thirdPartyGrade} from "./estimate.js";
import {key,label,familyIncludes} from "./grade-labels.js";

type Input={
  strandMm?:number;toolFlow?:string;
  vendor?:string;source?:string;name?:string;material?:string;reportedMaterial?:string;finish?:string;opacity?:string;
  colour?:string;colours?:string[];
  basePreset?:string;filamentId?:string;nameSource?:"manual"|"rfid";profileSource?:"rfid";linked?:boolean;
};


/** A product label can disprove a match even when the maker was omitted.
 * It never promotes an unbranded product to a measured Bambu reference. */
export function labelledProduct(value:string|undefined, all:Grade[]){
  if(!value?.trim())return;
  const raw=label(value);
  const specific=product(value,all)??product("Bambu "+raw,all);
  if(!specific?.reference||raw===key(specific.polymer))return;
  return specific;
}
export const statedShore=(value?:string)=>value ? key(value).match(/(?:^| )tpu ?(\d{2,3}) ?([ad])\b/)?.slice(1).join("") : undefined;
export function gradeShore(g?:Grade) {
  const nominal=g?.nominal_shore;
  return nominal ? String(nominal.value)+nominal.scale.toLowerCase() : statedShore(g?.grade);
}

function disagreesWithTag(item:Input,tag:Grade,all:Grade[]){
  const grade=gradeShore(tag);
  for(const v of [item.name,item.material]){
    if(!v)continue;
    const claimed=labelledProduct(v,all);
    if(claimed && claimed.id!==tag.id)return true;
    const hardness=statedShore(v);
    if(hardness && grade && hardness!==grade)return true;
  }
  return false;
}

export function stockIdentity(item:Input,location:"loaded"|"spare",all:Grade[]){
  const maker=key(item.vendor??"");
  const bambu=maker==="bambu"||maker==="bambu lab";
  const raw=item.name?.trim()??"";
  const printed=label(raw);
  const withMaker=/^bambu(?: lab)? /.test(printed);
  const canName=bambu||(!maker&&withMaker);
  const source=location==="spare"||item.linked===true;
  const fixed=item.filamentId?product(item.filamentId,all):undefined;
  const base=item.basePreset?product(item.basePreset.split(" @")[0],all):undefined;
  const recipe=fixed??base;
  const tag=location==="loaded"&&(item.nameSource==="rfid"||item.profileSource==="rfid")&&!!fixed?.reference&&key(fixed.id)===key(item.filamentId!);
  const short=printed.replace(/^bambu(?: lab)? /,"");
  const family=item.material?identity(item.material,all):undefined;
  const declared=family?.polymer;
  const name=canName&&short?product("Bambu "+short,all):undefined;
  const materialLabel=key(item.material??"").replace(/^bambu(?: lab)? /,"");
  const materialProduct=(bambu||!maker)&&/^bambu(?: lab)? /i.test(item.material??"")?family?.exact:undefined;
  // A photographed finish can be a separate field. Opacity is also a
  // preference, so require an agreeing product profile before narrowing by it.
  const qualifier=key(item.finish??"");
  const baseLabel=materialLabel||short;
  const split=canName&&(!short||short===baseLabel);
  const finish=split&&qualifier?product("Bambu "+baseLabel+" "+qualifier,all):undefined;
  const translucent=split && key(item.opacity??"")==="translucent"?product("Bambu "+baseLabel+" translucent",all):undefined;
  const optical=translucent && (translucent.id===fixed?.id||translucent.id===base?.id)?translucent:undefined;
  const explicit=finish??optical??name??materialProduct;
  const independent=thirdPartyGrade(item.vendor,item.name);
  const named=identity(independent??raw,all);
  const tagged=tag && (!maker||bambu);
  const authoritative=tagged?fixed:source?explicit:undefined;
  const r=authoritative??recipe??explicit;
  const activeName=independent??authoritative?.grade;
  // The library tells us what the material is. A nearby recipe is common
  // for third-party blends. A tray can also report only the parent family.
  const finer=named.polymer && (!item.material || (declared && familyIncludes(declared,named.polymer)))?named.polymer:undefined;
  const actual=authoritative?.polymer??(independent?named.polymer:undefined)??finer??declared;
  const hint=materialLabel?product("Bambu "+materialLabel,all):undefined;
  // A field such as "TPU 90A" carries more information than "TPU".
  const specific=hint && key(hint.polymer)!==materialLabel;
  const substrates=r?.role==="support"?key(r.grade).replace(/^bambu support for /,""):"";
  const supportPair=!!substrates && (substrates===materialLabel || substrates.split(" ").includes(materialLabel));
  const hard=materialLabel.match(/^tpu (\d{2,3}) ?([ad])(?: hf)?$/);
  const hardMismatch=hard && activeName && !key(activeName).replace(/(\d) ([ad])\b/g,"$1$2").includes(hard[1]+hard[2]) &&
    !(actual==="TPU-AMS"&&hard[1]==="68"&&hard[2]==="d");
  const wrongLabel=!!actual&&!!declared&&!supportPair&&!familyIncludes(declared,actual);
  const wrongMaker=!!maker&&(!bambu&&withMaker||!independent&&!!thirdPartyGrade(undefined,item.name));
  const ids=[fixed,base,explicit,materialProduct].filter((g):g is Grade=>!!g);
  const differentProducts=new Set(ids.filter(g=>g.reference).map(g=>g.id)).size>1;
  const recipeDiffers=!!actual && [fixed,base].some(g=>g&&!familyIncludes(g.polymer,actual)&&
    // A printer can report only the parent class alongside a narrower
    // recipe. That is compatible, but the profile alone never proves a SKU.
    (source||!!finer||!!independent||!familyIncludes(actual,g.polymer)));
  // Distinguish an asserted ID from one that simply accompanies the
  // user's slicing preset. A tag contradicting the label is never a hint.
  const asserted=location==="spare"&&!!fixed?.reference&&!item.basePreset&&!item.source&&!item.linked;
  const tray=item.reportedMaterial?identity(item.reportedMaterial,all).polymer:undefined;
  const trayDiffers=!!actual&&!!tray&&!familyIncludes(tray,actual);
  const conflictingProfile=tag && (!!maker&&!bambu||!!independent||trayDiffers||
    item.linked&&fixed&&disagreesWithTag(item,fixed,all));
  const mismatch=!!(wrongLabel||wrongMaker||hardMismatch||conflictingProfile||
    (differentProducts && (tag||!!explicit)) || (recipeDiffers && (asserted||tag||!!authoritative&&!!recipe?.reference))||
    (specific&&hint&&authoritative&&hint.id!==authoritative.id));
  const role=actual==="HIPS"?undefined:authoritative?.role??named.role??family?.role??
    (recipe?.role==="support"||recipe?.role==="foam"?recipe.role:undefined);
  const special=role==="foam"||role==="support";
  const grade=mismatch?"unresolved":activeName??(special?(named.role===role?raw:family?.role===role?item.material:recipe?.grade):undefined)??actual??"unresolved";
  return {inconsistent:mismatch,independent,identified:!!authoritative?.reference,r,tag:tagged,grade,recipe,
    role:role==="standard"?undefined:role,family:mismatch?undefined:actual,recipeDiffers,trayDiffers};
}

/** A service preset may be only a starting recipe. A broad feed name
 * does not establish a particular grade. Feed compatibility is independent
 * of mechanical evidence and cannot authorize a route or temperature. */
function feedLabel(item:Input,location:"loaded"|"spare",all:Grade[]) {
  if(!item.material?.trim())return;
  let s=stockIdentity(item,location,all);
  const profile=s.recipe, raw=key(item.material).replace(/^(?:generic|bambu(?: lab)?) /,"");
  if(s.inconsistent && location==="spare"){
    // A conflicting preset can invalidate a grade lookup without changing
    // the user's declaration of what is physically on the shelf.
    s=stockIdentity({...item,basePreset:undefined,filamentId:undefined},location,all);
  }
  if(s.inconsistent)return;
  const polymer=s.family;
  if(profile?.role==="support" || s.role==="support") {
    const declared=labelledProduct(item.name,all)??labelledProduct(item.material,all)??s.r;
    const g=declared?.role==="support"?declared:profile?.role==="support"?profile:undefined;
    return key(g?.grade??item.material).replace(/^(?:bambu(?: lab)?|generic) /,"");
  }
  if(!polymer)return raw;
  if(profile && familyIncludes(polymer,profile.polymer) &&
      (profile.role==="foam"||!/(?: cf| gf)$/.test(key(polymer)) && / (?:cf|gf)$/.test(key(profile.polymer))))
    return key(profile.polymer);
  // For manually assigned profiles, a PAHT-CF recipe does not narrow a PA-CF
  // feed. A TPU for AMS profile does identify a distinct feed requirement.
  if(location==="loaded" && raw==="tpu" && profile?.polymer==="TPU-AMS")return "tpu ams";
  const family=key(polymer);
  const hardness=raw.match(/^tpu (\d{2,3}) ?([ad])\b/);
  return hardness && family==="tpu" ? "tpu "+hardness[1]+hardness[2] : family;
}

/** Strand and nozzle diameters are different quantities. A nominal
 * strand size can be explicit, printed on the spool or encoded by a
 * specific installed profile. Unknown information is never a new size. */
export function strandDiameter(item:Input,all:Grade[]) {
  if(item.strandMm!==undefined)return item.strandMm;
  if(item.toolFlow==="tpu285")return 2.85;
  if(item.toolFlow==="standard"||item.toolFlow==="high_flow")return 1.75;
  const name=[item.name,item.material,item.basePreset].join(" ");
  const size=name.match(/(?:^|[ (])([12]\.\d{1,2})\s*mm(?:\b|$)/i);
  if(size && Number(size[1])>=1.5)return Number(size[1]);
  return (item.filamentId?product(item.filamentId,all)?.diameter_mm:undefined)??
    (item.basePreset?product(item.basePreset.split(" @")[0],all)?.diameter_mm:undefined);
}

function sameFeed(a:string|undefined,b:string|undefined) {
  if(!a||!b)return false;
  if(a===b)return true;
  if((a==="tpu"&&/^tpu \d+a$/.test(b))||(b==="tpu"&&/^tpu \d+a$/.test(a)))return true;
  if(/ (?:esd|ht)$/.test(b) && familyIncludes(a,b))return true;
  const broad=familyIncludes(a,b)?a:b, specific=broad===a?b:a;
  return /^(pa|pe)( cf| gf)?$/.test(broad) && familyIncludes(broad,specific) &&
    (broad.match(/ (cf|gf)$/)?.[1]??"")===(specific.match(/ (cf|gf)$/)?.[1]??"");
}
export type ReportedFeed=Pick<Input,"filamentId"|"name"|"nameSource"|"profileSource"> & {material:string};

function normHex(value:string):string|undefined {
  const s=value.trim();
  if(!s)return;
  const hex=s.replace(/^#/,"");
  if(/^[0-9a-f]{6}$/i.test(hex))return "#"+hex.toUpperCase();
  if(/^[0-9a-f]{8}$/i.test(hex)){
    const up=hex.toUpperCase();
    return "#"+(up.endsWith("FF")?up.slice(0,6):up);
  }
  return s.toLowerCase();
}
function itemColours(item:Input):string[]|undefined {
  const raw=item.colours?.length?item.colours:item.colour?[item.colour]:[];
  const list=raw.map(normHex).filter((v):v is string=>!!v);
  return list.length?list.sort():undefined;
}
function sameColours(a:string[]|undefined,b:string[]|undefined){
  return !!a && !!b && a.length===b.length && a.every((v,i)=>v===b[i]);
}
function normVendor(vendor:string|undefined){
  const v=key(vendor??"");
  return !v?undefined:v==="bambu"||v==="bambu lab"?"bambu lab":v;
}
function nameTokens(name:string|undefined){
  const t=key(name??"").split(/[^a-z0-9]+/).filter(Boolean);
  return t.length?t:undefined;
}
function compatibleNames(a:string|undefined,b:string|undefined){
  const ta=nameTokens(a),tb=nameTokens(b);
  if(!ta||!tb)return true;
  const sa=new Set(ta),sb=new Set(tb);
  return ta.every(w=>sb.has(w))||tb.every(w=>sa.has(w));
}
function displayEquivalent(loaded:Input,spare:Input,all:Grade[]){
  if(!sameColours(itemColours(loaded),itemColours(spare)))return false;
  const ls=stockIdentity(loaded,"loaded",all);
  const ss=stockIdentity(spare,"spare",all);
  if(ls.inconsistent||ss.inconsistent)return false;
  const isRfid=loaded.nameSource==="rfid"||loaded.profileSource==="rfid";
  const tag=isRfid && loaded.filamentId ? product(loaded.filamentId,all) : undefined;
  const lv=normVendor(loaded.vendor)??(tag?.reference?"bambu lab":undefined);
  const sv=normVendor(spare.vendor);
  if(lv && sv && lv!==sv)return false;
  if(lv && lv!=="bambu lab" && !sv && /^bambu(?: lab)? /.test(label(spare.name??"")))return false;
  if(sv && sv!=="bambu lab" && !lv && /^bambu(?: lab)? /.test(label(loaded.name??"")))return false;
  if(loaded.opacity?.trim() && spare.opacity?.trim() && key(loaded.opacity)!==key(spare.opacity))return false;
  if(loaded.finish?.trim() && spare.finish?.trim() && key(loaded.finish)!==key(spare.finish))return false;
  if(tag?.reference){
    const plain=stockIdentity({...spare,basePreset:undefined,filamentId:undefined},"spare",all);
    if(disagreesWithTag(spare,tag,all)||plain.inconsistent||plain.independent||
      (plain.identified && plain.r?.id!==tag.id))return false;
    if(!plain.identified && spare.filamentId){
      const exp=product(spare.filamentId,all);
      if(exp?.reference && exp.id!==tag.id)return false;
    }
  }
  const lid=loaded.filamentId?.trim()?key(loaded.filamentId):undefined;
  const sid=spare.filamentId?.trim()?key(spare.filamentId):undefined;
  if(lid && sid && lid!==sid)return false;
  const sameId=!!(lid && sid && lid===sid);
  const bothNamed=!!(nameTokens(loaded.name) && nameTokens(spare.name));
  if(!compatibleNames(loaded.name,spare.name))return false;
  // Neither material class nor colour alone proves a physical roll:
  // require matching filamentId, matching RFID tag product, or exact compatible names.
  const rfidProductMatch=!!(tag?.reference && (ss.r?.id===tag.id ||
    (spare.basePreset && product(spare.basePreset.split(" @")[0],all)?.id===tag.id)));
  if(!sameId && !rfidProductMatch && !bothNamed)return false;
  return true;
}

export function feedClasses(q:{loaded:Input[];sparesOnHand:Input[];link?:boolean},all:Grade[]){
  const spares=q.sparesOnHand.map(s=>feedLabel(s,"spare",all));
  const diameters=q.sparesOnHand.map(s=>strandDiameter(s,all));
  const indices=q.loaded.map(item=>{
    const feed=feedLabel(item,"loaded",all);
    const size=strandDiameter(item,all);
    const tag=q.link && (item.nameSource==="rfid"||item.profileSource==="rfid") && item.filamentId ?
      product(item.filamentId,all):undefined;
    return spares.flatMap((family,i)=>{
      const intended=diameters[i];
      if(size && intended && (size>2.5)!==(intended>2.5))return [];
      if(!sameFeed(feed,family)){
        // An explicitly assigned foaming spool may use a standard resin
        // preset. Only the matching manual assignment authorizes that choice.
        // Do not widen a tagged solid roll, or a different configured feed.
        const candidate=q.sparesOnHand[i];
        const ownFoam=family?.endsWith(" aero") && feed===family.slice(0,-5) &&
          candidate.material && key(candidate.material)===feed &&
          item.filamentId && item.filamentId===candidate.filamentId &&
          !item.profileSource && item.nameSource!=="rfid";
        if(!ownFoam)return [];
      }
      // Calibration transfer requires the physical product. A generic
      // slicing recipe ID need not equal the RFID of the named product.
      if(tag?.reference){
        const candidate=q.sparesOnHand[i];
        const s=stockIdentity({...candidate,basePreset:undefined,filamentId:undefined},"spare",all);
        if(disagreesWithTag(candidate,tag,all) || s.inconsistent || s.independent || s.identified && s.r?.id!==tag.id ||
          candidate.vendor && !/^bambu(?: lab)?$/.test(key(candidate.vendor)))return [];
        if(!s.identified && candidate.filamentId){
          const explicit=product(candidate.filamentId,all);
          if(explicit?.reference && explicit.id!==tag.id)return [];
        }
      }
      return [i];
    });
  });
  const hasColours=q.loaded.some(item=>!!itemColours(item)) || q.sparesOnHand.some(item=>!!itemColours(item));
  if(!hasColours)return {status:"feed_classes",indices};
  const candidates=q.loaded.map((item,li)=>indices[li].filter(si=>displayEquivalent(item,q.sparesOnHand[si],all)));
  const spareUses=new Map<number,number>();
  for(const list of candidates)for(const si of list)spareUses.set(si,(spareUses.get(si)??0)+1);
  const matches=candidates.map(list=>list.length===1 && spareUses.get(list[0])===1 ? list[0] : null);
  return {status:"feed_classes",indices,matches};
}

/** Slicer metadata follows the actual feeder spelling. Resolve the same
 * chemistry test here as in the picker, even for direct slice_stl callers.
 * Keep the recipe and library grade untouched for provenance. */
export function sliceMaterial(spec:Input & {material:string;reportedFeed?:ReportedFeed},all:Grade[]) {
  if(!spec.reportedFeed)return spec.material.trim();
  const reported=spec.reportedFeed;
  if(typeof reported.material!=="string"||!reported.material.trim()||reported.material.length>128||
      /[\p{C}\p{Zl}\p{Zp};]/u.test(reported.material))throw new Error("Invalid reported feed material.");
  if(!feedClasses({loaded:[reported],sparesOnHand:[{...spec,source:"manual"}]},all).indices[0].length)
    throw new Error("The selected library material does not match the reported feed class.");
  return reported.material.trim();
}
