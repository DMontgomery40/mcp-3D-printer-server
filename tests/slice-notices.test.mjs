import { identityFixture } from "./support/cache-executable.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {slicerReport} from "../dist/counterpart/sliced-file.js";
import {CliNotices} from "../dist/slicer/slice-notices.js";
import {reviewAutoSlice} from "../dist/slicer/slice-review.js";
import {sliceCacheKey,keepSlice,restoreSlice} from "../dist/slicer/slice-cache.js";

const orca='warning: /tmp/a profile.json: value "unexpectedInfill" for sparse_infill_pattern is not valid, using "crosshatch" instead';
const prusa='The following configuration values were substituted when loading " << file << ":\r\n'+
  '\tkey = "fill_pattern"\t loaded = "legacy\tsubstituted = "stars"\r\n';
const native={return_code:0,warnings:[{class:"config_value_substituted",file:"/tmp/a profile.json",key:"sparse_infill_pattern",old_value:"unexpectedInfill",new_value:"crosshatch"}]};
function read(...rows){
  const collector=new CliNotices();
  for(const [name,text]of rows)for(const byte of Buffer.from(text))collector.write(name,Buffer.from([byte]));
  return collector.finish();
}

test("the same substitution from Orca's stderr and Linux result is shown once. Prusa's stdout also survives, without a JSON file",()=>{
  const info=read(["err",orca]);
  const r=slicerReport(native,info);
  assert.equal(r.failed,false);
  assert.match(r.message,/sparse_infill_pattern.*unexpectedInfill.*crosshatch/);
  assert.equal(r.message.match(/crosshatch/g).length,1);
  assert.doesNotMatch(r.message,/profile.json|tmp/);
  assert.deepEqual(slicerReport(native),r);
  const p=slicerReport(undefined,read(["out",prusa]));
  assert.equal(p.failed,false);
  assert.match(p.message,/fill_pattern.*legacy.*stars/);
  assert.doesNotMatch(p.message,/file|<<|>>/);
  assert.equal(slicerReport(undefined,[]),undefined);
});

test("an earlier plate warning survives the CLI's last-write-wins field, noise and diagnostics do not become permission prompts",()=>{
  const last="A floating cantilever is present.";
  const info=read(["err","[warning] no filament colors found in projects\n[warning] begin to dump object\nno substitutions performed\n"],
    ["out","[warning] got warnings: Some unsupported bridges exceed 52 mm.\n"],
    ["err","plate 1: found NON_CRITICAL slicing warnings: Uneven extrusion at 230°C.\n"],
    ["out","plate 1: found slicing warnings: "+last+", no_check=0\n"]);
  const raw={return_code:0,sliced_plates:[{id:1,warning_message:last}]};
  const report=slicerReport(raw,info);
  assert.match(report.message,/52 mm/);
  assert.match(report.message,/230°C/);
  assert.equal(report.message.match(/cantilever/g).length,1);
  assert.doesNotMatch(report.message,/no_check|dump|colors|substitutions/);
  assert.equal(slicerReport({...raw,return_code:-100},info).failed,true);
  const advisory=slicerReport({return_code:0,process_switch:{enabled:true,switched:true,from:"0.16 Fine",to:"0.20 Standard"},
    sliced_plates:[{id:1,warning_message:"When the infill pattern is 3D Honeycomb, Honeycomb, or Gyroid, the printer produces significant vibration and noise."}]});
  assert.equal(advisory.message,undefined);
  assert.match(advisory.advice,/Gyroid/);
  assert.match(advisory.advice,/0.16 Fine.*0.20 Standard/);
  assert.equal(slicerReport({return_code:0,process_switch:{enabled:true,switched:false}}).advice,undefined);
  assert.deepEqual(read(["out","[warning] no filament colors found in projects\nwarning: log init\n"]),[]);
});

test("notices are bounded, tolerate arbitrary splits, ignore script values and outlive verbose progress",()=>{
  const collector=new CliNotices();
  collector.write("out",Buffer.from(prusa+'\tkey = "start_gcode" loaded = "leak\tsubstituted = "run me"\n'));
  for(let i=0;i<70;i++)collector.write("err",Buffer.alloc(96000,65));
  collector.write("err",Buffer.from("\n"+orca));
  const report=slicerReport(undefined,collector.finish());
  assert.match(report.message,/stars/);
  assert.match(report.message,/crosshatch/);
  assert.doesNotMatch(JSON.stringify(report),/leak|run me|AAAA/);
});

async function scratch(t){
  const d=await mkdtemp(join(tmpdir(),"slice-advice-"));
  t.after(()=>rm(d,{force:true,recursive:true}));
  return d;
}

test("the cache restores the advice with the artifact or misses. An old verdict cannot silently lose a warning",async t=>{
  const d=await scratch(t);
  process.env.SLICE_CACHE="on";process.env.SLICE_CACHE_DIR=join(d,"cache");
  const file=join(d,"test.gcode");
  const command={command:await identityFixture(d),args:["--test"],outputs:[file],notices:read(["out",prusa])};
  await writeFile(file,"; generated\n");
  const key=await sliceCacheKey(command);
  assert.ok(key);
  await keepSlice(key,command);
  await rm(file);
  const second={...command,notices:[]};
  assert.equal(await restoreSlice(key,second),true);
  assert.deepEqual(second.notices,command.notices);
  const meta=join(process.env.SLICE_CACHE_DIR,key,"meta.json");
  const old=JSON.parse(await readFile(meta,"utf8"));
  delete old.notices;await writeFile(meta,JSON.stringify(old));
  assert.equal(await restoreSlice(key,{...command,notices:[]}),false);
});

test("direct printing handles text-only warnings and refuses a different artifact on return from review",async t=>{
  const dir=await scratch(t);
  const path=join(dir,"plate.gcode");
  await writeFile(path,"; before");
  const out={path,notices:read(["out",prusa])};
  let n=0;
  await assert.rejects(reviewAutoSlice(out,async form=>{
    n++;assert.match(form.message,/stars/);
    await writeFile(path,"; after");
    return {action:"accept",content:{confirmed:true}};
  }),error=>error.code==="slicer-warning"&&/changed/.test(error.message)&&/stars/.test(error.toolError("print_3mf").structuredContent.slicer_report.message));
  assert.equal(n,1);
});

