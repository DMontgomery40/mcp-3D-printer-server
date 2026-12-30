import {StringDecoder} from "node:string_decoder";

/** Only the small, actionable part of a slicer diagnostic follows the job.
 * The CLI can print its full arguments, paths and substituted scripts. */
export type NativeNotice = {kind:"review"|"advice";text:string};
const maxItems=24, maxText=720;
export function validNotices(items:unknown):items is NativeNotice[]{
  return Array.isArray(items)&&items.length<=maxItems&&items.every(item=>
    item && (item.kind==="review"||item.kind==="advice")&&typeof item.text==="string"&&
    item.text.length>0&&item.text.length<=maxText&&!/[\x00-\x1f]/.test(item.text));
}

function add(items:NativeNotice[],value:string,kind:NativeNotice["kind"]="review"){
  if(items.length>=maxItems)return;
  const text=value.replace(/[\s\x00-\x1f\x7f]+/g," ").trim().slice(0,maxText);
  if(!text||items.some(m=>m.text===text))return;
  // Studio calls the vibration reminder a warning even for supported
  // infill. Keep the information without asking the operator to approve it.
  if(/^When the infill pattern is 3D Honeycomb, Honeycomb, or Gyroid, the printer produces significant vibration and noise[.!]?$/i.test(text))
    kind="advice";
  items.push({kind,text});
}

function substitution(items:NativeNotice[],key:unknown,oldValue:unknown,newValue:unknown){
  if(typeof key!=="string"||!/^[a-z_][a-z_0-9]{0,77}$/.test(key)||typeof newValue!=="string")return;
  if(oldValue===newValue)return;
  // Display values only for process controls, never scripts or credentials.
  if(!/(?:infill|fill_|layer_|spiral|nozzle|wall|perimeter|temperature|support|extrusion|ironing|speed|bridge|brim|filament_type|fan_|retract|flow|plate_type)/.test(key) ||
      /(?:code|command|script|notes|url|token|host|password|path)/.test(key)){
    add(items,"The slicer replaced a setting in the imported profile. Check the selected preset.","advice");
    return;
  }
  const label=(s:unknown)=>typeof s==="string"&&/^[A-Za-z0-9%., +_:;-]{1,96}$/.test(s)?s:undefined;
  const from=label(oldValue),to=label(newValue);
  add(items,"The slicer replaced "+key+(from&&to?" from "+from+" to "+to:" in the imported profile")+".");
}

// Parse only diagnostic records, never a generic "[warning]" prefix.
// PrusaSlicer 2.9.4 omits the closing quote after the old value.
function diagnostic(items:NativeNotice[],line:string){
  if(!line.trim()||items.length>=maxItems)return;
  const subst=/^\s*key\s*=\s*"([^"]+)"\s+loaded\s*=\s*"([^"\t]*)"?\s+substituted\s*=\s*"([^"]*)"\s*$/.exec(line)
    ?? /\bvalue "([^"]*)" for ([a-z_0-9]+) is not valid, using "([^"]*)" instead/i.exec(line);
  if(subst){
    if(subst[0].startsWith("value "))substitution(items,subst[2],subst[1],subst[3]);
    else substitution(items,subst[1],subst[2],subst[3]);
    return;
  }
  const warning=/(?:\bgot warnings:|\bplate\s+\d+:\s*found (?:NON_CRITICAL )?slicing warnings:)\s*(.+)/i.exec(line);
  if(warning)add(items,warning[1].replace(/,?\s*no_check=[01]\s*$/,""));
}

/** Inspect whole lines from each stream without retaining the log or
 * relying on the last 64 KiB. A bad diagnostic can't fail a valid slice. */
export class CliNotices {
  readonly items:NativeNotice[]=[];
  private readonly streams={out:this.stream(),err:this.stream()};
  private stream(){return {decoder:new StringDecoder("utf8"),partial:"",skipping:false}}
  write(name:"out"|"err",bytes:Buffer){
    if(this.items.length>=maxItems)return;
    const stream=this.streams[name];
    const text=stream.decoder.write(bytes);
    let start=0;
    while(start<text.length&&this.items.length<maxItems){
      const end=text.indexOf("\n",start);
      const piece=text.slice(start,end<0?text.length:end);
      if(stream.partial.length+piece.length>8192)stream.skipping=true;
      if(!stream.skipping)stream.partial+=piece;
      if(end<0)break;
      if(!stream.skipping)diagnostic(this.items,stream.partial);
      stream.partial="";stream.skipping=false;start=end+1;
    }
  }
  finish(){
    for(const stream of Object.values(this.streams)){
      if(!stream.skipping)diagnostic(this.items,stream.partial+stream.decoder.end());
      stream.partial="";
    }
    return this.items;
  }
}

export function nativeFeedback(result:Record<string,unknown>,plateWarnings:string[],stream:NativeNotice[]){
  const items:NativeNotice[]=[];
  for(const warning of plateWarnings)add(items,warning);
  for(const item of Array.isArray(result.warnings)?result.warnings.slice(0,maxItems):[]){
    if(item?.class==="config_value_substituted")substitution(items,item.key,item.old_value,item.new_value);
    else if(typeof item==="string")add(items,item);
    else if(typeof item?.message==="string")add(items,item.message);
  }
  for(const item of stream)add(items,item.text,item.kind);
  const change=result.process_switch as {switched?:unknown;from?:unknown;to?:unknown}|undefined;
  if(change?.switched===true){
    const profile=(s:unknown)=>typeof s==="string"&&s.length<=120&&!/[\r\n\\/]/.test(s)?s:undefined;
    const from=profile(change.from),to=profile(change.to);
    add(items,"The slicer switched the process profile"+(from&&to?" from "+from+" to "+to:"")+". Check the resulting plate settings.","advice");
  }
  const text=(kind:NativeNotice["kind"])=>items.filter(n=>n.kind===kind).map(n=>n.text).join("\n").slice(0,2000);
  return {review:text("review"),advice:text("advice")};
}

