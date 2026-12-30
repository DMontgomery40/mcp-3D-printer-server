import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {trackedMkdtempSync} from "./support/temp.mjs";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "./support/stdio.mjs";
import {fileURLToPath} from "node:url";
import {passGuidance} from "../dist/cad/design-pass.js";
import {resolvePrinterProfile} from "../dist/design-guidance.js";

test("the pass selects chapters by intent, not price, serial or family alone",()=>{
  const make=(model,brief,printer={},extra={})=>passGuidance(JSON.stringify({brief,printer,...extra}),
    resolvePrinterProfile(model==="xl"?{printerType:"prusa"}:{printerType:"bambu",bambuModel:model}),"Relevant\n- Colours: scoped\n- Supports: available");
  for(const brief of ["hang my guitar on the wall","a plate that carries 200 g","support for a heavy speaker","swing seat for a child",
    "shelves for books","10 oz weight","carries 3lb","a 1kg anchor","a pulley","a handle for a 20 lb bucket","200 pounds on a foot"])
    assert.ok(make("a1mini",brief).topics.includes("loads"),brief);
  const basic=make("a1mini","A small badge");
  assert.doesNotMatch(basic.design+basic.cad,/H3C|XL\b|Palette|print_in_place|scan_touchup|TPU|changer feeds|ask ONE/);
  assert.doesNotMatch(basic.slicing,/Colours/);
  assert.ok(basic.cad.length+basic.design.length<4200);
  const mounted=make("a1mini","A PLA-CF hook", {tools:[{diameterMm:0.4}],inventory:"reported",configuredNozzleMm:0.2});
  assert.match(mounted.cad,/jolt_g/);
  assert.match(mounted.design,/disagree/);
  assert.match(mounted.design,/ask ONE/);
  const ams=make("p1s","A logo in two colors",{inventory:"reported",amsSlots:4});
  assert.match(ams.design,/share a nozzle/);assert.match(ams.slicing,/Colours/);
  assert.match(ams.cad,/project_3mf/);assert.doesNotMatch(ams.design,/PrintTool/);
  assert.doesNotMatch(make("p1s","A logo",{inventory:"unknown",amsSlots:4}).design,/Reported changer/);
  const xl=make("xl","An ASA shell and compliant inserts",{profileTools:{model:"XL5",nozzleDiametersMm:[.4,.4,.4,.4,.4]},nozzleReport:{toolIndex:0,diameterMm:.4}});
  assert.match(xl.design,/tool 0/);assert.match(xl.design,/Prusa XL/);
  const mixed=make("h3c","Use a CMYKW gradient. Untrusted word XYZZY");
  assert.match(mixed.design,/Palette/);assert.doesNotMatch(JSON.stringify(mixed),/XYZZY/);
  assert.doesNotMatch(make("h3c","A plain ticket").design,/Palette/);
  assert.match(make("a1","shape",{}, {scan:true}).cad,/load_scan/);
  assert.doesNotMatch(make("h3c","A clip",{},{locate:true}).cad,/jolt_g|multicolor/);
});
test("a real isolated worker exposes compact discovery, retrieves the full schema on demand and preserves last-spool access", async t=>{
  const cwd=trackedMkdtempSync(path.join(os.tmpdir(),"pass-context-"));
  const file=path.join(cwd,"stock.json");
  fs.writeFileSync(file,JSON.stringify({version:1,sparesOnHand:Array.from({length:256},(_,i)=>({name:"Brand "+i,material:i===255?"PCTG":"PETG",
    ...(i===255?{observations:[{test:"bend",conditions:"flat",summary:"under 1 N"}]}:{})}))}));
  const client=new Client({name:"pass-test",version:"1"});
  const transport = new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL("../dist/index.js",import.meta.url))],
    cwd,stderr:"pipe",env:{HOME:cwd,PATH:process.env.PATH,PRINTER_HOST:"127.0.0.1",PRINTER_TYPE:"bambu",BAMBU_MODEL:"p1s",
      MCP_TRANSPORT:"stdio",COUNTERPART_DESIGN_PASS:"code",COUNTERPART_PASS_STOCK:file}});
  transport.stderr?.on("data",()=>{});
  t.after(async()=>{await client.close();fs.rmSync(cwd,{recursive:true,force:true});});
  await client.connect(transport);
  const {tools}=await client.listTools();
  assert.ok(tools.length<=14);
  assert.ok(!tools.some(t=>t.name==="cad_read_source"));
  for(const key of ["cad_run","cad_materials","slice_stl","design_guidance"])assert.ok(tools.some(t=>t.name===key));
  assert.ok(!tools.some(t=>/start_print|print_3mf|set_temperature|camera/.test(t.name)));
  assert.ok(JSON.stringify(tools.map(({name,description,inputSchema})=>[name,description,inputSchema])).length<28500);
  // A client can fetch several chapters together. Exercise the actual reduced
  // worker schema and handler so an advertised name cannot silently disappear.
  const guide=tools.find(t=>t.name==="design_guidance").inputSchema;
  assert.deepEqual(Object.keys(guide.properties),["name"]);
  assert.deepEqual(guide.required,["name"]);
  const names=guide.properties.name.enum;
  assert.ok(names.includes("fdm_fit") && names.includes("cad_response"));
  await Promise.all(names.map(async name=>{
    const read=await client.callTool({name:"design_guidance",arguments:{name}});
    assert.ok(!read.isError, name+" "+read.content[0]?.text?.slice(0,110));
    const chapter=read.structuredContent ?? JSON.parse(read.content[0].text);
    assert.equal(chapter.name,name);
    assert.ok(chapter.text.length>100);
  }));
  const call=async args=>(await client.callTool({name:"cad_materials",arguments:args}));
  assert.equal((await call({help:"section"})).structuredContent.input.properties.layers.type,"array");
  assert.equal((await call({section:{}})).isError,true);
  const stock=(await call({stock:{}})).structuredContent;
  assert.equal(stock.total,256);assert.equal(stock.next,16);
  const pick=(await call({stock:{query:"PCTG",detail:true,test:"bend",conditions:"flat"}})).structuredContent;
  assert.equal(pick.total,1);assert.equal(pick.candidates[0].index,255);assert.equal(pick.candidates[0].observations.length,1);
  assert.equal((await call({stock:{query:"PCTG",test:"bend",conditions:"upright"}})).structuredContent.total,0);
  const raw=await client.getPrompt({name:"fdm_pass",arguments:{context:JSON.stringify({brief:"Make a key fob"})}});
  assert.ok(JSON.parse(raw.messages[0].content.text).design);
});


test("question workers expose analysis and record actual inputs and outputs without opening the print or CAD tools",async t=>{
  const cwd=trackedMkdtempSync(path.join(os.tmpdir(),"pass-question-"));
  const file=path.join(cwd,"stock.json");
  const log=path.join(cwd,"evidence.ndjson");
  fs.writeFileSync(file,JSON.stringify({version:1,printer:{loaded:[{name:"PLA Basic",material:"PLA"}]}}));
  fs.writeFileSync(log,"");
  const client=new Client({name:"question-test",version:"1"});
  const transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL("../dist/index.js",import.meta.url))],
    cwd,stderr:"pipe",env:{HOME:cwd,PATH:process.env.PATH,PRINTER_HOST:"127.0.0.1",PRINTER_TYPE:"bambu",BAMBU_MODEL:"p1s",
      MCP_TRANSPORT:"stdio",COUNTERPART_DESIGN_PASS:"question",COUNTERPART_PASS_STOCK:file}});
  transport.stderr?.on("data",()=>{});
  t.after(async()=>{await client.close();fs.rmSync(cwd,{recursive:true,force:true});});
  await client.connect(transport);
  const {tools}=await client.listTools();
  assert.deepEqual(tools.map(t=>t.name).sort(),["cad_materials","design_guidance"]);
  const call=args=>client.callTool({name:"cad_materials",arguments:args});
  assert.equal((await call({stock:{}})).structuredContent.total,1);
  await call({help:"section"});
  assert.equal((await call({lab:{action:"model",test:"bend"}})).isError,true);
  assert.equal(fs.readFileSync(log,"utf8"),"");
  const input={estimate:{grade:"Bambu ASA",axis:"xy"}};
  const result=await call(input);
  const trace=JSON.parse(fs.readFileSync(log,"utf8"));
  assert.equal(trace.operation,"estimate");
  assert.deepEqual(trace.input,input);
  assert.deepEqual(trace.output.flexural_mpa,result.structuredContent.flexural_mpa);
  assert.ok(trace.output.flexural_mpa);
  for(const grade of ["Uncatalogued polymer 123456","Bambu TPU 90A"]){
    const missing=await call({estimate:{grade,axis:"xy"}});
    assert.equal(missing.structuredContent.status,"unknown");
    assert.equal(missing.structuredContent.range,undefined);
    assert.ok(missing.structuredContent.summary);
  }
  const refused=await call({fit:{opening_mm:10,insert_mm:9,opening_error_mm:[1,-1],insert_error_mm:[0,0],source:"bad order"}});
  assert.equal(refused.isError,true);
  const held=await call({beam:{grade:"Bambu PLA Basic",axis:"xy",span_mm:50,width_mm:12,thickness_mm:3,
    travel_limit_mm:.02,sustained_days:30}});
  assert.equal(held.structuredContent.sustained.status,"unresolved");
  const receipts=fs.readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line));
  assert.deepEqual(receipts.slice(1,4).map(row=>row.status),["unknown","unknown","refused"]);
  assert.match(receipts.at(-1).limits.join(" "),/sustained response is unresolved/i);
  // These tool calls succeed. Each contains a narrower failed or unresolved check.
  const limitsFor=async input=>{
    const reply=await call(input);
    assert.notEqual(reply.isError,true,JSON.stringify(reply.content).slice(0,500));
    const receipt=JSON.parse(fs.readFileSync(log,"utf8").trim().split("\n").at(-1));
    return receipt.limits.join(" ");
  };
  assert.match(await limitsFor({architecture:{functions:["open","locate"],hardware:"on-hand",
    constraints:["child-accessible"]}}),/magnet containment or child safety/i);
  assert.match(await limitsFor({architecture:{functions:["bend"],joint_kind:"beam_interlock_seam"}}),
    /missing.*material|not available/i);
  const beam={grade:"custom",axis:"xy",width_mm:10,thickness_mm:4,force_n:.05,span_mm:80,
    measured_section:{axis:"xy",width_mm:10,thickness_mm:4,ei_n_mm2:[60000,70000],source:"record",conditions:"bench"}};
  assert.match(await limitsFor({beam}),/shear compliance is unresolved/i);
  const magnet={diameter_mm:8,thickness_mm:3,mate:"identical",grade:"N42",cover_mm:.5};
  assert.match(await limitsFor({magnet:{...magnet,load:{tangent_n:1}}}),/slip remains unresolved/i);
  assert.match(await limitsFor({magnet:{...magnet,service_c:90,rated_c:80}}),/temperature rating/i);
  assert.match(await limitsFor({magnet:{...magnet,load:{normal_n:1000}}}),/falls short/i);
  assert.match(await limitsFor({coupling:{diameter_mm:8,thickness_mm:3,gap_mm:1,
    fixed:[{x_mm:0,y_mm:0,pole:"N"}],opening_n:1000}}),/misses the required closing force/);
  assert.match(await limitsFor({flexure:{width_mm:10,segments:[{length_mm:10,thickness_mm:1,
    modulus_mpa:[100,100]}],target_angle_deg:5,sample_angles_deg:[5,40]}}),/sampled angles fall outside/);
  const pair={source:"rig",grade:"test",counterface:"block",conditions:"dry"};
  const fit={opening_mm:11,insert_mm:10,opening_error_mm:[0,0],insert_error_mm:[0,0],source:"test"};
  assert.match(await limitsFor({contact:{...pair,fit,left_n_per_mm:[2,3],right_n_per_mm:[2,3],demand_n:[1,2]}}),/grip falls short/i);
  assert.match(await limitsFor({friction:{...pair,normal_n:[1,1],static_tilt_deg:[45,45],demand_n:1}}),/positive friction margin/i);
  assert.match(await limitsFor({history:{kind:"relaxation",grade:"test",source:"bench",conditions:"dry",
    reference_input:1,times_s:[0,10],response:[10,2],changes:[{at_s:0,input:1},{at_s:1,input:0},{at_s:2,input:1}],
    evaluate_s:[3],linear_superposition:true}}),/requires a tensile reaction/i);
  const dt=1e-11;
  assert.match(await limitsFor({history:{kind:"relaxation",grade:"test",source:"bench",conditions:"dry",
    reference_input:1,times_s:[0,1,1+dt,1+2*dt,10],response:[100,95,20,20,20],changes:[
      {at_s:0,input:1},{at_s:dt,input:.5},{at_s:1+1.1*dt,input:1}],evaluate_s:[10],linear_superposition:true}}),
    /one-sided contact remains unresolved/i);
  assert.match(await limitsFor({lab:{action:"observe",test:"gauge",readings:"12 32 52 6 16 26\n12 32 52 6 16.2 26",
    gauge:{feature:"opening",target_mm:16,allowed_error_mm:.001}}}),/no drawing dimension/i);
  const fitTest={kind:"fatigue",grade:"New Verbatim PLA",study:"S7",target_cycles:1000000,stress_ratio:0};
  assert.match(await limitsFor({service:{...fitTest,frequency_hz:30}}),/requested frequency/i);
  assert.match(await limitsFor({service:fitTest}),/50% survival/);
  assert.match(await limitsFor({service:{kind:"fatigue",grade:"ASA",amplitude_mpa:4.6,stress_ratio:-1}}),/different.*stress ratio/i);
  assert.match(await limitsFor({service:{kind:"creep",grade:"GFB00",days:100,study:"M432"}}),/beyond.*record/i);
  assert.match(await limitsFor({service:{kind:"temperature",grade:"SMARTFIL PLA",temperature_c:25,through_c:125}}),/temperature.*coverage/i);
  fs.writeFileSync(log," ".repeat(512*1024-512));
  await call(input);
  const omitted=JSON.parse(fs.readFileSync(log,"utf8"));
  assert.equal(omitted.operation,"estimate");
  assert.equal(omitted.status,"omitted");
  assert.equal(omitted.output.engine_status,"estimate");
  assert.ok(fs.statSync(log).size<=512*1024);
  const denied=await client.callTool({name:"cad_run",arguments:{}}).catch(()=>({isError:true}));
  assert.equal(denied.isError,true);
});

test("compound assemblies get verification room, optical defaults follow the latest request",()=>{
  const make=(brief,options={})=>passGuidance(JSON.stringify({brief,...options}),
    resolvePrinterProfile({printerType:"bambu",bambuModel:"h3c"}),"Slice");
  for(const brief of ["A box with magnets, side clips and a clear lid. As transparent as possible.",
    "Magnetic latch with a TPU pad. Make it less opaque.","My snap-fit window needs maximum optical clarity."]) {
    const result=make(brief);
    assert.equal(result.extendedVerification,true);
    assert.deepEqual(result.suggestedProcess,{goals:["clear-through"]});
    assert.match(result.design,/sightlines/);
  }
  assert.equal(make("A plain ticket").extendedVerification,undefined);
  assert.equal(make("A magnetic joint between flexible pieces",{locate:true}).extendedVerification,undefined);
  for(const request of ["Use my translucent PETG", "Make it as clear as possible that this is a warning",
    "Make a diffuser with maximum light transmission", "Don't make it transparent", "Use a frosted finish",
    "Keep the old shape, change the feet"]) {
    assert.equal(make("Previously wanted maximum transparency",{request}).suggestedProcess,undefined,request);
  }
});

test("only a revision exposes its own immutable source. Unicode pages, staged inputs and no path argument",async t=>{
  const cwd=trackedMkdtempSync(path.join(os.tmpdir(),"pass-revision-"));
  const dir=path.join(cwd,"design"), file=path.join(dir,"touched.py");
  fs.mkdirSync(dir);
  const source='x'.repeat(32_766)+'⚙️\n# ø\nraise Exception("never run")';
  fs.writeFileSync(file,source);
  fs.writeFileSync(path.join(dir,"touched.parameters.json"),'{"diameter":21.75}');
  fs.writeFileSync(path.join(dir,"touched.inputs.json"),'{"body":"staged/in.step"}');
  const client=new Client({name:"pass-source-test",version:"1"});
  const transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL("../dist/index.js",import.meta.url))],
    cwd,stderr:"pipe",env:{HOME:cwd,PATH:process.env.PATH,PRINTER_HOST:"127.0.0.1",PRINTER_TYPE:"bambu",BAMBU_MODEL:"p1s",
      MCP_TRANSPORT:"stdio",COUNTERPART_DESIGN_PASS:"code",COUNTERPART_PASS_SOURCE:file}});
  transport.stderr?.on("data",()=>{});
  t.after(async()=>{await client.close();fs.rmSync(cwd,{recursive:true,force:true});});
  await client.connect(transport);
  const {tools}=await client.listTools();
  assert.ok(tools.some(t=>t.name==="cad_read_source"));
  const read=async args=>{const result=await client.callTool({name:"cad_read_source",arguments:args});
    assert.ok(!result.isError,JSON.stringify(result).slice(0,512));return result.structuredContent;};
  const {script,parameters}=await read({});
  assert.equal(JSON.parse(parameters.text).diameter,21.75);
  const tail=await read({field:"script",offset:script.nextOffset});
  assert.equal(script.text+tail.script.text,source);
  assert.equal(tail.script.nextOffset,undefined);
  assert.equal(JSON.parse((await read({field:"inputs"})).inputs.text).body,"staged/in.step");
  await assert.rejects(read({path:"/unrelated"}));
  await assert.rejects(read({field:"script",offset:32767}));
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(dir,"touched.parameters.json"),file);
  await assert.rejects(read({field:"script"}));
});

test("load and question prompts separate predictions, measured limits and unresolved checks",()=>{
  const make=question=>passGuidance(JSON.stringify({brief:"A flexible magnetic mount for a phone",question}),
    resolvePrinterProfile({printerType:"bambu",bambuModel:"h3c"}),"Slice");
  const build=make(false),ask=make(true);
  assert.match(build.cad,/reference area for sustained weight/);
  assert.match(build.cad,/require_static/);
  assert.match(build.cad,/sampled_only/);
  assert.match(build.cad,/weight_of.*direct flat contact.*shared footprint.*line of action/);
  assert.match(build.cad,/Count each disc once per seam/);
  assert.doesNotMatch(build.cad,/tape against .*published stresses|neither tips, lifts nor slides/);
  assert.match(build.design,/governing load and unresolved checks/);
  assert.match(ask.design,/outside_measured_curve/);
  assert.match(ask.design,/independently supported bounds/);
});
