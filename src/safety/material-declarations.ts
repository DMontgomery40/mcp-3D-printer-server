/** Optional, independent shop limits. Only the MCP host can supply these at
 * startup. A project, tool argument, editable preset or tag cannot set them.
 * The strict parser rejects an invalid set. The runtime isolates bad rows.
 * The caller always checks the actual machine and live feed separately. */
export type Declaration={material:string;max_nozzle_c:number;source:string};
function identifier(input:unknown) {
  if(typeof input!=="string" || /\p{Cc}/u.test(input) || !/^[A-Za-z][A-Za-z0-9+_. -]{0,79}$/.test(input.trim()))return;
  const name=input.trim().toUpperCase();
  if(/^(?:UNKNOWN|NONE|UNSET|GENERIC|PLASTIC|OTHER|DEFAULT|CUSTOM|EMPTY|UNIDENTIFIED|NULL|NAN|UNDEFINED|N[. ]?A)$/.test(name))return;
  return name;
}
function validRow(row:unknown,builtin:(name:string)=>string|undefined):Readonly<Declaration>|undefined {
  if(!row || typeof row!=="object" || Array.isArray(row))return;
  const rec=row as Record<string,unknown>;
  const name=identifier(rec.material);
  const limit=rec.max_nozzle_c, source=rec.source;
  if(!name || builtin(name) ||
    Object.keys(rec).sort().join(",")!=="material,max_nozzle_c,source" ||
    typeof limit!=="number" || !Number.isFinite(limit) || limit<=0 ||
    typeof source!=="string" || source.length>512 || !/[\p{L}\p{N}]/u.test(source) || /[\p{Cc}\p{Cf}]/u.test(source))
    return;
  return Object.freeze({material:name,max_nozzle_c:limit,source:source.trim()});
}
export function declarations(raw:string|undefined,builtin:(name:string)=>string|undefined) {
  const byName=new Map<string,Readonly<Declaration>>();
  if(raw!==undefined && raw.trim()!=="") {
    if(raw.length>131072)throw new Error("Material declarations exceed 128 KiB");
    let rows:unknown;
    try {rows=JSON.parse(raw);} catch {throw new Error("Material declarations must be a JSON array");}
    if(!Array.isArray(rows) || rows.length>256)throw new Error("Expected up to 256 material declarations");
    for(const [i,row] of rows.entries()){
      const parsed=validRow(row,builtin);
      if(!parsed || byName.has(parsed.material))
        throw new Error("Check material declaration "+(i+1)+". Supply a unique new name, positive max_nozzle_c and source.");
      byName.set(parsed.material,parsed);
    }
  }
  return (name:unknown)=>byName.get(identifier(name)??"");
}
/** Isolate malformed or conflicting host rows without discarding valid siblings.
 * Built-in materials can never be overridden, and duplicate names invalidate
 * both entries so a conflicting row can never raise or weaken a ceiling. */
export function isolatedDeclarations(raw:string|undefined,builtin:(name:string)=>string|undefined) {
  const byName=new Map<string,Readonly<Declaration>>();
  const rejected:string[]=[];
  if(raw!==undefined && raw.trim()!=="") {
    if(raw.length>131072) {
      rejected.push("Material declarations exceed 128 KiB");
    } else {
      let rows:unknown;
      try {rows=JSON.parse(raw);} catch {rejected.push("Material declarations must be a JSON array");}
      if(rows!==undefined) {
        if(!Array.isArray(rows) || rows.length>256) {
          rejected.push("Expected up to 256 material declarations");
        } else {
          const conflicting=new Set<string>();
          for(const [i,row] of rows.entries()) {
            const parsed=validRow(row,builtin);
            if(!parsed) {
              rejected.push("Ignored invalid material declaration "+(i+1)+". Supply a unique new name, positive max_nozzle_c and source.");
              continue;
            }
            if(conflicting.has(parsed.material) || byName.has(parsed.material)) {
              conflicting.add(parsed.material);
              byName.delete(parsed.material);
              rejected.push("Ignored conflicting duplicate material declaration "+(i+1)+" ("+parsed.material+").");
              continue;
            }
            byName.set(parsed.material,parsed);
          }
        }
      }
    }
  }
  return {lookup:(name:unknown)=>byName.get(identifier(name)??""), rejected};
}

