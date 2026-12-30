import {constants} from "node:fs";
import {open, realpath} from "node:fs/promises";
import {basename, dirname, isAbsolute, join} from "node:path";

const entry = process.env.COUNTERPART_PASS_SOURCE;
const scope = process.env.COUNTERPART_DESIGN_PASS;
const enabled = (scope === "code" || scope === "archive") && !!entry && isAbsolute(entry)
  && basename(entry) === "touched.py" && basename(dirname(entry)) === "design";
const page = 32_768;
export const sourceTools = enabled ? [{
  name: "cad_read_source",
  description: "Read the staged original for this revision. Default gives the editable script and effective parameters. Pass field and offset for more.",
  inputSchema: {
    type: "object" as const, additionalProperties: false,
    properties: {
      field: {type:"string", enum:["script","parameters","inputs"]},
      offset: {type:"integer", minimum:0}, count: {type:"integer", minimum:1, maximum:page},
    },
  },
  outputSchema: {type:"object" as const, additionalProperties:true},
  annotations:{readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
}] : [];

/** The trusted caller has copied just this revision into pass/design. The tool
 * accepts no path and will neither execute the script nor follow input files. */
export async function readPassSource(args: Record<string,unknown>) {
  if (!enabled || !entry) throw new Error("No editable source is staged for this pass.");
  const field=args.field, offset=args.offset ?? 0, count=args.count ?? page;
  if (Object.keys(args).some(key=>!["field","offset","count"].includes(key)) ||
      (field!==undefined && field!=="script" && field!=="parameters" && field!=="inputs") ||
      typeof offset!=="number" || !Number.isSafeInteger(offset) || offset<0 ||
      typeof count!=="number" || !Number.isSafeInteger(count) || count<1 || count>page ||
      (!field && offset)) throw new Error("Choose script, parameters or inputs and a valid page.");
  const start=offset, limit=count;
  const root=await realpath(dirname(dirname(entry)));
  const dir=join(root,"design");
  if(await realpath(dir)!==dir) throw new Error("The staged source folder has changed.");
  async function read(key:"script"|"parameters"|"inputs") {
    const path=join(dir,key==="script"?"touched.py":"touched."+key+".json");
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const info=await file.stat();
      if(!info.isFile() || info.nlink!==1) throw new Error("Expected a private copy of the source.");
      const bytes=Buffer.alloc(Math.min(info.size,limit+4));
      // Offsets count UTF-8 bytes. End a page before any split codepoint.
      if (start>info.size) throw new Error("Offset exceeds the staged file length.");
      let used=0;
      while(used<bytes.length){
        const {bytesRead}=await file.read(bytes,used,bytes.length-used,start+used);
        if(!bytesRead)break;
        used+=bytesRead;
      }
      if (used && (bytes[0]!&192)===128) throw new Error("Use a returned nextOffset.");
      let end=Math.min(used,limit);
      while(end>0 && end<used && (bytes[end]!&192)===128) --end;
      if (end===0 && used>0) { end=1; while(end<used && (bytes[end]!&192)===128)++end; }
      const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,end));
      return {text, bytes:info.size, offset:start, ...(start+end<info.size ? {nextOffset:start+end} : {})};
    } finally {await file.close();}
  }
  return field ? {[field]:await read(field)} : {script:await read("script"),parameters:await read("parameters")};
}
