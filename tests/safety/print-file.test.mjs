import {trackedMkdtemp} from '../support/temp.mjs';
// Ported Bambu inspection regressions; transports remain mocked and no physical printer is contacted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import JSZip from 'jszip';
const load = async () => {
  const module = await import('../../dist/safety/print-file.js').catch(() => ({}));
  assert.equal(typeof module.inspectPrintFile, 'function', 'print artifact inspection must exist'); return module;
};
const header = (model='P1S', material='PLA', nozzle='0.4') => `; printer_model = Bambu Lab ${model}\n; nozzle_diameter = ${nozzle}\n; filament_type = ${material}\n`;
async function fixture(t, text, entries) {
  const dir=await trackedMkdtemp(path.join(os.tmpdir(),'bambu-file-safety-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const filename=path.join(dir,entries ? 'job.gcode.3mf' : 'job.gcode');let bytes=text;
  if(entries) {const zip=new JSZip();for(const [key,value] of Object.entries(entries)) zip.file(key,typeof value==='string'?value:JSON.stringify(value));bytes=await zip.generateAsync({type:'nodebuffer'});}
  await fs.writeFile(filename,bytes); return filename;
}
async function inspect(t,text,options={model:'p1s'},entries) {const {inspectPrintFile}=await load(); return inspectPrintFile(await fixture(t,text,entries),options);}
test('valid raw Bambu G-code returns identity, materials, peaks and exact artifact hash',async t=>{
  const source=header()+'M104 S250\nM109 R220\nM140 S60\nG1 X20 Y20 E1\nM104 S0\n';const r=await inspect(t,source);
  assert.equal(r.model,'p1s');assert.deepEqual(r.nozzleDiameters,[0.4]);assert.deepEqual(r.materials,['PLA']);assert.deepEqual(r.usedFilamentPositions,[0]);
  assert.equal(r.maxNozzleTemperature,250);assert.equal(r.maxBedTemperature,60);assert.equal(r.sha256,crypto.createHash('sha256').update(source).digest('hex'));
});
test('all late, reordered, numbered and commented heater targets are inspected',async t=>{
  for(const command of ['M104 S400','M109 R400','M104 T0 S400','N123 M109 (wait) R400','m104s400','M140 S101','M190 R101','M104 S220 R400','M104 S220\n'+('G1 X1\n'.repeat(10000))+'M104 S400'])
    await assert.rejects(inspect(t,header()+command+'\n'),/temperature|limit|target/i,command);
});
test('malformed, nonfinite, dynamic and negative thermal targets cannot authorize heat',async t=>{
  for(const command of ['M104 SNaN','M104 SInfinity','M104 S-1','M104 S','M104 S1e309','M104 S{nozzle_temperature}','M109 R[temperature]','M104 S220 S400','M104 S220foo','G1 X0 M104 S400','M104.1 S400','SET_HEATER_TEMPERATURE HEATER=extruder TARGET=400','M303 S400','M145 S0 H400','M149 F','G10 P0 S400'])
    await assert.rejects(inspect(t,header()+command+'\n'),/temperature|unsupported|syntax|target|parameter|command|dynamic/i,command);
});
test('comments cannot authorize heat and ordinary vendor commands survive inspection',async t=>{
  const r=await inspect(t,header()+'; M104 S400\n(M109 S400)\nM1002 gcode_claim_action : 0\nM960 S5 P1\nM400 U1\nG28\nG1 X-20 Y265\nM104 S250 ; M104 S400\nM142 P1 R35 S40\n');assert.equal(r.maxNozzleTemperature,250);
});
test('credible model nozzle and material metadata are mandatory and contradictions reject',async t=>{
  for(const source of ['M104 S220',header().replace(/; printer_model[^\n]*\n/,''),header().replace(/; nozzle_diameter[^\n]*\n/,''),header().replace(/; filament_type[^\n]*\n/,''),header('H2D'),header()+ '; printer_model = A1\n',header('P1S','UnknownBlend')])
    await assert.rejects(inspect(t,source+'\nM104 S220\n'),/metadata|model|material|nozzle|contradict|unknown/i);
  await assert.rejects(inspect(t,header()+'M104 S220\n',{model:'p1s',nozzleDiameters:[0.6]}),/nozzle/i);
  await assert.rejects(inspect(t,header()+'; curr_bed_type = Textured PEI Plate\nM104 S220\n',{model:'p1s',bedType:'Smooth PEI Plate'}),/bed/i);
});
test('selected plate alone is inspected before dispatch and project metadata can supply headers',async t=>{
  const entries={'Metadata/project_settings.config':{printer_model:'Bambu Lab P1S',nozzle_diameter:['0.4'],filament_type:['PLA','PETG']},'Metadata/plate_1.gcode':header()+'M104 S400\n','Metadata/plate_2.gcode':'T1\nM104 S250\nM140 S60\n','Metadata/plate_2.json':{filament_ids:[1]}};
  const r=await inspect(t,'',{model:'p1s',plateIndex:1},entries);assert.equal(r.plateInternalPath,'Metadata/plate_2.gcode');assert.deepEqual(r.usedFilamentPositions,[1]);
  await assert.rejects(inspect(t,'',{model:'p1s',plateIndex:2},entries),/plate.*3|selected plate/i);
  await assert.rejects(inspect(t,'',{model:'p1s',plateIndex:-1},entries),/plate/i);
  await assert.rejects(inspect(t,'',{model:'p1s'},{...entries,'Metadata/project_settings.config':{printer_model:'A1',nozzle_diameter:['0.4'],filament_type:['PLA']}}),/model|contradict/i);
});
test('checksum artifacts and unsliced archives are never printable',async t=>{
  const {inspectPrintFile}=await load();const file=await fixture(t,'d41d8cd98f00b204e9800998ecf8427e');await fs.rename(file,file+'.md5');
  await assert.rejects(inspectPrintFile(file+'.md5',{model:'p1s'}),/checksum|printable/i);
  await assert.rejects(inspect(t,'',{model:'p1s'},{'Metadata/plate_1.gcode.md5':'d41d8cd98f00b204e9800998ecf8427e'}),/selected plate|printable/i);
  await assert.rejects(inspect(t,header()),/command|empty|printable/i);
});
test('independent material ceilings override editable self-reported maxima',async t=>{
  for(const temp of [300,400]) await assert.rejects(inspect(t,header('H2D')+'; nozzle_temperature_range_high = 500\nM104 S'+temp+'\n',{model:'h2d'}),/material|PLA|temperature/i);
  const r=await inspect(t,header('X1E')+'M109 S290\nM106 P1 S0\nG92 E0\nG1 E50 F200\nM400\nM104 S220\n',{model:'x1e'});assert.equal(r.maxNozzleTemperature,290);
});
test('tool changes and Bambu purge parameters retain positional material ceilings',async t=>{
  await assert.rejects(inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'T0\nM104 S320\n',{model:'h2d'}),/PLA|material/i);
  const r=await inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'T1\nM104 S320\nM620.10 A1 F100 L40 H0.4 T330 P320\n',{model:'h2d'});assert.equal(r.maxNozzleTemperature,330);assert.deepEqual(r.usedFilamentPositions,[1]);
  for(const command of ['T9\nM104 S220','M620.1 E F100 T400','M620.10 A0 F100 L40 H0.4 T400 P220','M620.10 A1 F100 L40 H0.4 T250 P400']) await assert.rejects(inspect(t,header()+command+'\n'),/material|filament|temperature|tool|target|limit/i);
});
test('declared object bounds reject oversize objects while wipe motion is not treated as geometry',async t=>{
  const valid=header('A1 mini')+'; MINX: 10\n; MINY: 10\n; MINZ: 0.2\n; MAXX: 170\n; MAXY: 170\n; MAXZ: 150\nG1 X-12 Y185\nM104 S220\n';await inspect(t,valid,{model:'a1mini'});
  await assert.rejects(inspect(t,valid.replace('MAXX: 170','MAXX: 200'),{model:'a1mini'}),/bounds|volume/i);
});
test('manual temperature validation uses machine component limits and finite numeric targets',async()=>{
  await load();const {validateTemperature,normalizeModel,normalizeMaterial}=await import('../../dist/safety/limits.js');
  assert.equal(normalizeModel('Bambu Lab A1 mini'),'a1mini');assert.equal(normalizeModel('X1 Carbon'),'x1c');assert.equal(normalizeModel('unknown'),undefined);assert.equal(normalizeMaterial('Bambu PLA Basic'),'PLA');assert.equal(normalizeMaterial('PA6-CF'),'PA');
  for(const [model,component,value] of [['p1s','bed',101],['a1mini','bed',81],['h2d','bed',121],['x1c','bed',111],['x1e','chamber',61],['p1s','chamber',1],['p1s','nozzle',301]]) assert.throws(()=>validateTemperature(component,value,model,['PA']),/limit|temperature|chamber/i);
  for(const target of [NaN,Infinity,-1,'NaN','',null,true,{},'2e2']) assert.throws(()=>validateTemperature('nozzle',target,'p1s',['PLA']),/temperature|number|finite|target/i);
  assert.throws(()=>validateTemperature('nozzle',220,'p1s'),/material/i);assert.equal(validateTemperature('nozzle',0,'p1s'),0);assert.equal(validateTemperature('bed','60','p1s'),60);
});
test('H2D vendor startup flags, heater-off targets and unload sentinels remain usable',async t=>{
  const source=header('H2D','PETG','0.4;0.4')+'M620 M\nM620.10 A0 F74.8347 H0.4 T270 P220 S1\nM620 S0A\nT0\nM621 S0A\nM109 S140 A\nM104 S220 A\nM620 S65535\nT65535\nM621 S65535\nM620 S65279\nT65279\nM621 S65279\nM104 S0 T0\nM104 S0 T1\n';
  const result=await inspect(t,source,{model:'h2d',nozzleDiameters:[0.4]});assert.equal(result.maxNozzleTemperature,270);assert.equal(result.selectsAms,true);
});
test('explicit physical heater targets cannot silently select a different filament material',async t=>{
  await assert.rejects(inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'M104 T1 S330\n',{model:'h2d'}),/PLA|material|mapping/i);
});
test('switching to a low-temperature material cannot inherit an unsafe high-temperature target',async t=>{
  await assert.rejects(inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'T1\nM104 S330\nT0\nG1 E10\n',{model:'h2d'}),/PLA|material|temperature/i);
});
test('zero-padded heater commands and concatenated commands cannot bypass inspection',async t=>{
  for(const command of ['M0104 S400','N5M00109 R400','G1X0M104S400','M00104.0 S400','M620.99 T400']) await assert.rejects(inspect(t,header()+command+'\n'),/temperature|unsupported|command|limit/i);
});
test('physical heater targeting cannot borrow a previously selected high-temperature filament',async t=>{
  await assert.rejects(inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'T1\nM104 S320\nM104 T0 S330\n',{model:'h2d'}),/PLA|material|mapping/i);
});
test('optional nozzle type and flow declarations retain per-nozzle positions',async t=>{
  const source=header('H2D','PLA','0.4;0.4')+'; nozzle_type = hardened_steel;stainless_steel\n; nozzle_flow = standard;high_flow\nM104 S220\n';
  const result=await inspect(t,source,{model:'h2d'});assert.deepEqual(result.nozzleTypes,['hardened_steel','stainless_steel']);assert.deepEqual(result.nozzleFlows,['standard','high_flow']);
  await assert.rejects(inspect(t,source.replace('hardened_steel;stainless_steel','hardened_steel'),{model:'h2d'}),/nozzle.*type|metadata/i);
});
test('recognized support-material names remain valid after normalization',async t=>{
  const result=await inspect(t,header('P1S','Support for PLA/PETG')+'M104 S250\n');assert.deepEqual(result.materials,['SUPPORT-PLA']);
});
test('Bambu plate JSON object bounds and bed contradictions are checked',async t=>{
  const entries={'Metadata/plate_1.gcode':header('A1 mini')+'M104 S220\n','Metadata/plate_1.json':{filament_ids:[0],bbox_all:[10,10,200,150],bed_type:'textured_plate'}};
  await assert.rejects(inspect(t,'',{model:'a1mini'},entries),/bounds|volume/i);
  entries['Metadata/plate_1.json'].bbox_all=[10,10,150,150];
  await inspect(t,'',{model:'a1mini',bedType:'textured_plate'},entries);
  await assert.rejects(inspect(t,'',{model:'a1mini',bedType:'hot_plate'},entries),/bed/i);
  entries['Metadata/plate_1.json'].bbox_objects=[{bbox:[0,0,250,100]}];
  await assert.rejects(inspect(t,'',{model:'a1mini'},entries),/bounds|volume/i);
});
test('vendor probing and all-nozzle heating cannot bypass material limits',async t=>{
  await assert.rejects(inspect(t,header()+'G383 O0 M2 T400\n'),/temperature|limit/i);
  await assert.rejects(inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'T1\nM104 S330 A\n',{model:'h2d'}),/PLA|material/i);
  await assert.rejects(inspect(t,header('H2D','PA-CF;PLA','0.4;0.4')+'T0\nM104 S220\nT1\nM620.10 A0 F100 L40 H0.4 T320 P220\n',{model:'h2d'}),/PLA|material/i);
});
test('Bambu nozzle_volume_type is retained and conflicting flow aliases reject',async t=>{
  const entries={'Metadata/plate_1.gcode':header('H2D','PLA','0.4;0.4')+'; nozzle_flow = high_flow;High-Flow\nM104 S220\n','Metadata/project_settings.config':{nozzle_volume_type:['High Flow','high_flow']}};
  const result=await inspect(t,'',{model:'h2d'},entries);assert.deepEqual(result.nozzleFlows,['high_flow','high_flow']);
  entries['Metadata/project_settings.config'].nozzle_volume_type=['Standard','High Flow'];
  await assert.rejects(inspect(t,'',{model:'h2d'},entries),/nozzle.*flow|contradict/i);
});
// OrcaSlicer 2.5.0 (40ecc66f) macOS CLI output: the cache-backed machine
// keeps a singleton volume type, but writes both selected physical variants.
function orcaDualFlowEntries(model='X2D') {
  const extruders=model==='X2D'?['Direct Drive','Bowden']:['Direct Drive','Direct Drive'];
  const variants=extruders.map(type=>`${type} Standard`);
  return {
    'Metadata/project_settings.config':{
      printer_model:`Bambu Lab ${model}`,nozzle_diameter:['0.4','0.4'],filament_type:['PLA'],
      nozzle_volume_type:['Standard'],extruder_type:extruders,
      printer_extruder_id:['1','1','1','2','2','2'],
      printer_extruder_variant:extruders.flatMap(type=>[`${type} Standard`,`${type} High Flow`,`${type} E3D High Flow`]),
      nozzle_type:['undefine','undefine','undefine','undefine','undefine','undefine']
    },
    'Metadata/plate_1.gcode':header(model,'PLA','0.4,0.4')+
      '; nozzle_volume_type = Standard\n; nozzle_type = undefine,undefine\n; printer_extruder_id = 1,2\n'+
      `; printer_extruder_variant = "${variants[0]}";"${variants[1]}"\n; extruder_type = ${extruders.join(',')}\n`+
      '; physical_extruder_map = 1,0\n; filament_map = 1\nM104 S220\n'
  };
}
test('Orca dual-nozzle singleton volume type resolves from both selected physical variants',async t=>{
  for(const model of ['X2D','H2C','H2D']) {
    const entries=orcaDualFlowEntries(model);
    const result=await inspect(t,'',{model:model.toLowerCase()},entries);
    assert.deepEqual(result.nozzleFlows,['standard','standard']);
    assert.deepEqual(result.nozzleTypes,['undefine','undefine']);
    assert.deepEqual(result.filamentNozzleIndices,[1]);
    for(const target of [300,400]) {
      const hot={...entries,'Metadata/plate_1.gcode':entries['Metadata/plate_1.gcode']+`M104 S${target}\n`};
      await assert.rejects(inspect(t,'',{model:model.toLowerCase()},hot),/temperature|limit/i);
    }
  }
});
test('Orca singleton volume never fills missing, conflicting or unordered physical selections',async t=>{
  for(const [before,after] of [
    ['; printer_extruder_id = 1,2\n',''],['printer_extruder_id = 1,2','printer_extruder_id = 2,1'],
    ['printer_extruder_id = 1,2','printer_extruder_id = 1'],
    ['; extruder_type = Direct Drive,Bowden\n',''],
    ['; printer_extruder_variant = "Direct Drive Standard";"Bowden Standard"\n',''],
    ['"Direct Drive Standard";"Bowden Standard"','"Direct Drive Standard"'],
    ['"Bowden Standard"','"Bowden High Flow"'],
    ['nozzle_volume_type = Standard','nozzle_volume_type = Standard,High Flow'],
    ['nozzle_volume_type = Standard','nozzle_volume_type = Standard,Standard,Standard'],
    ['nozzle_volume_type = Standard','nozzle_flow = Standard'],
  ]) {
    const entries=orcaDualFlowEntries();entries['Metadata/plate_1.gcode']=entries['Metadata/plate_1.gcode'].replace(before,after);
    await assert.rejects(inspect(t,'',{model:'x2d'},entries),/metadata|extruder|variant|nozzle.*flow|volume/i,`${before} -> ${after}`);
  }
  const entries=orcaDualFlowEntries();
  entries['Metadata/project_settings.config'].nozzle_volume_type=['Standard','High Flow'];
  await assert.rejects(inspect(t,'',{model:'x2d'},entries),/contradict/i);
});
test('selected plate nozzle diameters must match project metadata with float precision tolerance',async t=>{
  const entries={'Metadata/plate_1.gcode':header('H2D','PLA','0.4;0.4')+'M104 S220\n','Metadata/plate_1.json':{nozzle_diameter:0.4000000059604645}};
  await inspect(t,'',{model:'h2d'},entries);
  entries['Metadata/plate_1.json'].nozzle_diameter=0.8;
  await assert.rejects(inspect(t,'',{model:'h2d'},entries),/plate.*nozzle|nozzle.*contradict/i);
  entries['Metadata/plate_1.json'].nozzle_diameter=[0.4,0.6];
  await assert.rejects(inspect(t,'',{model:'h2d'},entries),/plate.*nozzle|nozzle.*contradict/i);
});

async function h2dGuiData() {
  const base=new URL('../fixtures/h2d_gui_sliced/',import.meta.url);
  return {project:JSON.parse(await fs.readFile(new URL('project_settings.config',base),'utf8')),plate:JSON.parse(await fs.readFile(new URL('plate_1.json',base),'utf8'))};
}
function templateLine(template,command) {
  const line=template.split('\n').map(value=>value.trim()).find(value=>value.startsWith(command+' '));
  assert.ok(line,`checked-in H2D template contains ${command}`);return line;
}
test('checked-in H2D G383.3 probing temperature is inspected with its filament position',async t=>{
  const {project}=await h2dGuiData();
  const probe=templateLine(project.machine_start_gcode,'G383.3')
    .replace('{nozzle_temperature_initial_layer[initial_no_support_extruder]}','255').replace('{initial_no_support_extruder}','0');
  const source=header('H2D','PETG','0.4;0.4')+probe+'\n';
  assert.equal((await inspect(t,source,{model:'h2d'})).maxNozzleTemperature,255);
  for(const command of [probe.replace('255','400'),'G383.3 T-1 L0','G383.3 TNaN L0','G383.3 L0','G383.3 T220 L8','G383.4 T400'])
    await assert.rejects(inspect(t,header('H2D','PETG','0.4;0.4')+command+'\n',{model:'h2d'}),/temperature|limit|target|parameter|unsupported|material|filament/i,command);
  await assert.rejects(inspect(t,header('H2D','PA-CF;PLA','0.4;0.4')+'T0\nG383.3 T300 L1\n',{model:'h2d'}),/PLA|material|temperature/i);
});
test('checked-in H2D project variant nozzle types resolve to two selected physical nozzles',async t=>{
  const {project,plate}=await h2dGuiData();
  assert.equal(project.nozzle_type.length,5);assert.equal(project.nozzle_diameter.length,2);
  const entries={'Metadata/project_settings.config':project,'Metadata/plate_1.json':plate,'Metadata/plate_1.gcode':'G1 X100 Y100\n'};
  const result=await inspect(t,'',{model:'h2d'},entries);
  assert.deepEqual(result.nozzleTypes,['hardened_steel','hardened_steel']);
  assert.deepEqual(result.nozzleFlows,['high_flow','high_flow']);assert.deepEqual(result.usedFilamentPositions,[4]);
  project.nozzle_type=['stainless_steel','hardened_steel','hardened_steel','stainless_steel','hardened_steel'];
  assert.deepEqual((await inspect(t,'',{model:'h2d'},entries)).nozzleTypes,['hardened_steel','stainless_steel']);
  delete project.printer_extruder_id;
  await assert.rejects(inspect(t,'',{model:'h2d'},entries),/nozzle.*type|extruder|variant|metadata/i);
});
test('ambiguous H2D nozzle variant selections and contradictory header types reject',async t=>{
  const {project,plate}=await h2dGuiData();
  const entries={'Metadata/project_settings.config':project,'Metadata/plate_1.json':plate,'Metadata/plate_1.gcode':'; nozzle_type = stainless_steel;hardened_steel\nG1 X100 Y100\n'};
  await assert.rejects(inspect(t,'',{model:'h2d'},entries),/contradict/i);
  entries['Metadata/plate_1.gcode']='G1 X100 Y100\n';
  project.printer_extruder_variant[4]='Direct Drive High Flow';project.nozzle_type[4]='stainless_steel';
  await assert.rejects(inspect(t,'',{model:'h2d'},entries),/nozzle.*type|extruder|variant|metadata/i);
});
// Shape of a Bambu Studio 02.08 P2S GUI slice: the project stores per-variant
// tables, while the plate header records the selected single-extruder values.
const p2sGuiProject=()=>({
  printer_model:'Bambu Lab P2S',nozzle_diameter:['0.6'],filament_type:['PLA'],extruder_type:['Direct Drive'],nozzle_volume_type:['Standard'],
  printer_extruder_id:['1','1','1'],printer_extruder_variant:['Direct Drive Standard','Direct Drive High Flow','Direct Drive E3D High Flow'],
  nozzle_type:['hardened_steel','hardened_steel','hardened_steel']
});
const p2sGuiHeader='; nozzle_type = hardened_steel\n; nozzle_volume_type = Standard\n; printer_extruder_id = 1\n; printer_extruder_variant = "Direct Drive Standard"\n; printer_model = Bambu Lab P2S\n';
const p2sEntries=(project,gcode)=>({'Metadata/project_settings.config':project,'Metadata/plate_1.gcode':gcode});
test('P2S GUI variant tables accept the selected single-extruder header values',async t=>{
  const result=await inspect(t,'',{model:'p2s'},p2sEntries(p2sGuiProject(),p2sGuiHeader+'G1 X100 Y100\n'));
  assert.deepEqual(result.nozzleTypes,['hardened_steel']);assert.deepEqual(result.nozzleFlows,['standard']);assert.deepEqual(result.nozzleDiameters,[0.6]);
  const project=p2sGuiProject();project.nozzle_type=['stainless_steel','hardened_steel','hardened_steel'];
  const gcode=p2sGuiHeader.replace('hardened_steel','stainless_steel')+'G1 X100 Y100\n';
  assert.deepEqual((await inspect(t,'',{model:'p2s'},p2sEntries(project,gcode))).nozzleTypes,['stainless_steel']);
  const uniform=p2sGuiProject();delete uniform.printer_extruder_variant;delete uniform.extruder_type;
  assert.deepEqual((await inspect(t,'',{model:'p2s'},p2sEntries(uniform,p2sGuiHeader.replace(/; printer_extruder_variant[^\n]*\n/,'')+'G1 X100 Y100\n'))).nozzleTypes,['hardened_steel']);
});
test('P2S selected extruder ids and variants cannot contradict the project tables',async t=>{
  const cases=[
    [p2sGuiProject(),p2sGuiHeader.replace('printer_extruder_id = 1','printer_extruder_id = 2')],
    [p2sGuiProject(),p2sGuiHeader.replace('printer_extruder_id = 1','printer_extruder_id = 1;1')],
    [p2sGuiProject(),p2sGuiHeader.replace('printer_extruder_id = 1','printer_extruder_id = x')],
    [{...p2sGuiProject(),printer_extruder_id:['1','1']},p2sGuiHeader],
    [{...p2sGuiProject(),printer_extruder_id:['1','1','2']},p2sGuiHeader],
    [p2sGuiProject(),p2sGuiHeader.replace('nozzle_type = hardened_steel','nozzle_type = brass')],
    [{...p2sGuiProject(),nozzle_type:['stainless_steel','hardened_steel','hardened_steel']},p2sGuiHeader.replace('Direct Drive Standard','Direct Drive High Flow')],
    [{...p2sGuiProject(),nozzle_type:['stainless_steel','hardened_steel','hardened_steel']},p2sGuiHeader.replace('Direct Drive Standard','Direct Drive Standard;Direct Drive High Flow')]
  ];
  for(const [project,header] of cases)
    await assert.rejects(inspect(t,'',{model:'p2s'},p2sEntries(project,header+'G1 X100 Y100\n')),/extruder|variant|nozzle type|contradict|metadata/i,header);
  const project=p2sGuiProject();delete project.printer_extruder_id;
  await assert.rejects(inspect(t,'',{model:'p2s'},p2sEntries(project,p2sGuiHeader.replace(/; printer_extruder_id[^\n]*\n/,'')+'G1 X100 Y100\n')),/extruder/i);
});
test('uniform P2S nozzle materials still require valid selected variant metadata',async t=>{
  for(const variant of ['Direct Drive High Flow','Direct Drive Standard;Direct Drive High Flow','bogus']) {
    const gcode=p2sGuiHeader.replace('"Direct Drive Standard"',`"${variant}"`)+'G1 X100 Y100\n';
    await assert.rejects(inspect(t,'',{model:'p2s'},p2sEntries(p2sGuiProject(),gcode)),/extruder|variant|nozzle type|metadata/i,variant);
  }
  const project=p2sGuiProject();project.printer_extruder_variant=['Direct Drive Standard','Direct Drive High Flow'];
  await assert.rejects(inspect(t,'',{model:'p2s'},p2sEntries(project,p2sGuiHeader+'G1 X100 Y100\n')),/variant|metadata/i);
});
test('P2S plate headers cannot substitute full project extruder tables for selections',async t=>{
  for(const header of [
    p2sGuiHeader.replace('printer_extruder_id = 1','printer_extruder_id = 1;1;1'),
    p2sGuiHeader.replace('"Direct Drive Standard"','"Direct Drive Standard";"Direct Drive High Flow";"Direct Drive E3D High Flow"')
  ]) {
    await assert.rejects(inspect(t,'',{model:'p2s'},p2sEntries(p2sGuiProject(),header+'G1 X100 Y100\n')),/extruder|variant|metadata/i,header);
  }
});
test('H2D selected extruder ids and variants in the plate header must match the project tables',async t=>{
  const {project,plate}=await h2dGuiData();
  project.nozzle_type=['stainless_steel','hardened_steel','hardened_steel','stainless_steel','hardened_steel'];
  const entries={'Metadata/project_settings.config':project,'Metadata/plate_1.json':plate};
  entries['Metadata/plate_1.gcode']='; printer_extruder_id = 1;2\n; printer_extruder_variant = "Direct Drive High Flow";"Direct Drive High Flow"\nG1 X100 Y100\n';
  assert.deepEqual((await inspect(t,'',{model:'h2d'},entries)).nozzleTypes,['hardened_steel','stainless_steel']);
  for(const gcode of ['; printer_extruder_id = 2;1\n','; printer_extruder_id = 1\n','; printer_extruder_variant = "Direct Drive Standard";"Direct Drive High Flow"\n']) {
    entries['Metadata/plate_1.gcode']=gcode+'G1 X100 Y100\n';
    await assert.rejects(inspect(t,'',{model:'h2d'},entries),/extruder|variant|nozzle type|metadata/i,gcode);
  }
});
test('A1 and A1 mini M109 H wait limits are accepted while S stays the checked target',async t=>{
  // Official Bambu Studio 02.08 start G-code: A1 emits M109 S25 H140 and M109 S220 H300; A1 mini emits M109 S100 H170.
  const a1=await inspect(t,header('A1')+'M109 S25 H140\nM109 S220 H300\nG1 X10 Y10 E1\n',{model:'a1'});
  assert.equal(a1.maxNozzleTemperature,220);
  assert.equal((await inspect(t,header('A1 mini')+'M109 S100 H170\n',{model:'a1mini'})).maxNozzleTemperature,100);
  for(const command of ['M109 S25 H301','M109 S25 H-1','M109 S25 H','M109 S400 H140','M109 R400 H140','M104 S220 H140','M190 S60 H140','M109 H140'])
    await assert.rejects(inspect(t,header('A1')+command+'\n',{model:'a1'}),/temperature|unsupported|parameter|limit|target/i,command);
  for(const model of ['P1S','X1C','H2D'])
    await assert.rejects(inspect(t,header(model,'PLA',model==='H2D'?'0.4;0.4':'0.4')+'M109 S25 H140\n',{model:model.toLowerCase()}),/temperature parameter H/,model);
});
test('P2S airduct mode switches are accepted and other M145 forms still reject',async t=>{
  const p2s=header('P2S','PLA','0.6');
  const result=await inspect(t,p2s+'M145 P0 ; cooling\nM106 P2 S255\nM191 S0\nM145 P1 ; heating\nM104 S220\n',{model:'p2s'});
  assert.equal(result.maxNozzleTemperature,220);assert.equal(result.maxChamberTemperature,0);
  for(const command of ['M145 P2','M145 P0 S300','M145 S0 H400','M145','M145 PNaN','M145 P1 T400','M104 S400'])
    await assert.rejects(inspect(t,p2s+command+'\n',{model:'p2s'}),/temperature|unsupported|parameter|limit|target/i,command);
  for(const model of ['P1S','X1C','A1'])
    await assert.rejects(inspect(t,header(model)+'M145 P0\n',{model:model.toLowerCase()}),/M145/,model);
});
test('checked-in H2D M620.15 cooling target uses the incoming filament material',async t=>{
  const {project}=await h2dGuiData();
  const cooling=templateLine(project.change_filament_gcode,'M620.15')
    .replace('{new_filament_temp - filament_cooling_before_tower[next_extruder]}','210');
  const source=header('H2D','PA-CF;PLA','0.4;0.4')+'T0\nM620 S1A\n'+cooling+'\nT1\nM621 S1A\n';
  const result=await inspect(t,source,{model:'h2d'});assert.equal(result.maxNozzleTemperature,210);assert.equal(result.selectsAms,true);
  for(const command of ['M620.15 C300','M620.15 C400','M620.15 C-1','M620.15 CNaN','M620.15 C','M620.15 C210 T400','M620.15'])
    await assert.rejects(inspect(t,header('H2D','PA-CF;PLA','0.4;0.4')+'T0\nM620 S1A\n'+command+'\n',{model:'h2d'}),/temperature|limit|target|parameter|unsupported|PLA|material/i,command);
});
test('complete checked-in H2D project and plate metadata accept their expanded probing and cooling commands',async t=>{
  const {project,plate}=await h2dGuiData();const position=plate.first_extruder;
  const probing=project.machine_start_gcode.split('\n').map(value=>value.trim()).filter(value=>/^G383(?:\.3)? /.test(value))
    .map(value=>value.replace('{nozzle_temperature_initial_layer[initial_no_support_extruder]}','255').replace('{initial_no_support_extruder}',String(position)));
  assert.equal(probing.length,3);
  const change=['M620','M620.15','M621'].map(command=>templateLine(project.change_filament_gcode,command)
    .replace('{new_filament_temp - filament_cooling_before_tower[next_extruder]}','245').replace('[next_extruder]',String(position)));
  const entries={'Metadata/project_settings.config':project,'Metadata/plate_1.json':plate,'Metadata/plate_1.gcode':[...probing,...change,'G1 X100 Y100'].join('\n')};
  const result=await inspect(t,'',{model:'h2d',nozzleDiameters:[0.4],bedType:'textured_plate'},entries);
  assert.equal(result.maxNozzleTemperature,255);assert.deepEqual(result.usedFilamentPositions,[4]);assert.deepEqual(result.nozzleTypes,['hardened_steel','hardened_steel']);
});

// Exact common-flush block from the official X1E machine_start_gcode. The
// fixed E50/F200 purge ends with a normal temperature, before the load line.
const x1eCommonFlush='M109 S290\nM106 P1 S0\nG92 E0\nG1 E50 F200\nM400\nM104 S220\n';
test('PLA normal heating rejects sustained high targets but preserves a bounded vendor startup purge',async t=>{
  const {validateTemperature}=await import('../../dist/safety/limits.js');
  assert.equal(validateTemperature('nozzle',260,'x1e',['PLA']),260);
  assert.throws(()=>validateTemperature('nozzle',290,'x1e',['PLA']),/PLA|material|260/i);
  for(const command of ['M104 S290\nG1 X20 Y20 E10\n','M109 S290\n','M104 S261\n'])
    await assert.rejects(inspect(t,header('X1E')+command,{model:'x1e'}),/PLA|material|260|purge/i);
  const result=await inspect(t,header('X1E')+x1eCommonFlush+';LAYER_CHANGE\nG1 X20 Y20 E1\n',{model:'x1e'});
  assert.equal(result.maxNozzleTemperature,290);
});
test('vendor PLA purge exceptions cannot be extended repeated or moved into printing',async t=>{
  for(const program of [x1eCommonFlush.replace('E50 F200','E5000 F1'),x1eCommonFlush.replace('E50 F200','X20 Y20 E50 F200'),x1eCommonFlush.replace('M104 S220','G4 S3600\nM104 S220'),x1eCommonFlush.replace('M104 S220','M104 S290'),x1eCommonFlush+x1eCommonFlush,';LAYER_CHANGE\n'+x1eCommonFlush,'; layer num/total_layer_count: 1/20\n'+x1eCommonFlush,'G1 X20 Y20 E1\n'+x1eCommonFlush])
    await assert.rejects(inspect(t,header('X1E')+program,{model:'x1e'}),/PLA|material|260|purge/i,program);
  await assert.rejects(inspect(t,header()+x1eCommonFlush),/PLA|material|260|purge/i);
  await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+';LAYER_CHANGE\nM620.10 A0 F74.8347 H0.4 T270 P220 S1\n',{model:'h2d'}),/PLA|material|260|purge/i);
  for(const boundary of [';LAYER_CHANGE','G1 X20 Y20 E10']) await assert.rejects(inspect(t,header('X1E')+'M620.1 E F100 T290\n'+boundary+'\n',{model:'x1e'}),/PLA|material|260|purge/i);
});
test('H2D G150 wipe temperatures cannot bypass the hardware or material policy',async t=>{
  const {project}=await h2dGuiData();
  const wipe=templateLine(project.machine_start_gcode,'G150').replace('{nozzle_temperature_initial_layer[initial_no_support_extruder]}','220');
  assert.equal((await inspect(t,header('H2D','PLA','0.4;0.4')+wipe+'\n',{model:'h2d'})).maxNozzleTemperature,220);
  for(const command of ['G150 T400','G150 T290','G150 TNaN','G150 T-1','G150.3 T400'])
    await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+command+'\n',{model:'h2d'}),/temperature|material|limit|unsupported|target|parameter/i);
});
test('non-FFF job declarations and laser activation commands cannot use the FFF print path',async t=>{
  for(const declaration of ['printer_technology = Laser','printer_technology = SLA','job_type = laser_engraving','plate_type = cutting','laser_mode = 1','cutter_enabled = true'])
    await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+'; '+declaration+'\nG1 X20 Y20\n',{model:'h2d'}),/laser|cut|FFF|technology|unsupported/i);
  for(const command of ['M3 S1000','M04 S100','M452','M3.1 S1000'])
    await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+command+'\n',{model:'h2d'}),/laser|cut|FFF|unsupported/i);
  const entries={'Metadata/project_settings.config':{printer_technology:'FFF'},'Metadata/plate_1.json':{job_type:'laser'},'Metadata/plate_1.gcode':header('H2D','PLA','0.4;0.4')+'G1 X20 Y20\n'};
  await assert.rejects(inspect(t,'',{model:'h2d'},entries),/laser|cut|FFF|unsupported/i);
  delete entries['Metadata/plate_1.json'].job_type;
  entries['Metadata/plate_1.gcode']+='M960 S1 P1 ; ordinary FFF lidar/calibration light\nM960 S1 P0\n';
  await inspect(t,'',{model:'h2d'},entries);
});

test('checked-in H2D prime-tower interface M620.13 validates the active filament temperature',async t=>{
  const {project}=await h2dGuiData();
  const prime=templateLine(project.change_filament_gcode,'M620.13')
    .replace('{filament_tower_interface_purge_volume}','10').replace('{filament_tower_interface_print_temp}','320');
  const result=await inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'T0\nM620 S1A\nT1\n;LAYER_CHANGE\n'+prime+'\n',{model:'h2d'});
  assert.equal(result.maxNozzleTemperature,320);
  // A pending PA tool change must not relabel a still-active PLA filament.
  await assert.rejects(inspect(t,header('H2D','PLA;PA-CF','0.4;0.4')+'T0\nM620 S1A\n'+prime+'\n',{model:'h2d'}),/PLA|material|temperature/i);
  for(const command of ['M620.13 W0 L10 T400 R0','M620.13 W0 L10 T270 R0','M620.13 W0 L10 TNaN R0','M620.13 W0 L10 T-1 R0','M620.13 W0 L10 R0','M620.13 W1 L10 T220 R0','M620.13 W0 L-1 T220 R0','M620.13 W0 L10 T220 R1','M620.13 W0 L10 T220 R0 S400'])
    await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+command+'\n',{model:'h2d'}),/temperature|unsupported|parameter|limit|material/i,command);
});

const h2dRoutines=['machine_start_gcode','change_filament_gcode','machine_end_gcode'];
function expandH2dFamilyLine(line) {
  const value=expression=>/chamber_temperature/.test(expression)?'40':/bed_temperature/.test(expression)?'60':/nozzle_diameter/.test(expression)?'0.4':
    /(?:temperature|temp)/.test(expression)?'220':/filament_type/.test(expression)?'PLA':
    /(?:volumetric|feedrate)/.test(expression)?'100':
    /(?:initial_no_support_extruder|current_extruder|next_extruder|first_non_support_filaments|first_filaments|filament_id|hotend|nozzle_id)/.test(expression)?'0':'10';
  return line.replace(/\{[^{}]*\}/g,value).replace(/\[[^\[\]]*\]/g,value).split(';')[0].trim();
}
async function inspectH2dFamilyInventory(t,profile) {
  const commands=new Set();const forms=new Set();
  for(const key of h2dRoutines) for(const line of (profile[key]??'').split('\n')) {
    if(!/^\s*(?:M62[01]|G383|G150)(?:\.|\s|$)/.test(line)) continue;
    const expanded=expandH2dFamilyLine(line);const command=expanded.match(/^\S+/)[0];commands.add(command);forms.add(expanded);
  }
  for(const expanded of forms) {
    await assert.doesNotReject(inspect(t,header('H2D','PLA','0.4;0.4')+expanded+'\n',{model:'h2d'}),expanded);
    const command=expanded.match(/^\S+/)[0];
    const thermalKeys=command==='M620.10'?['T','P']:command==='M620.13'?['T']:command==='M620.15'?['C']:command==='M620.17'?['S']:['G383','G383.3','G150'].includes(command)?['T']:[];
    for(const key of thermalKeys) {
      const target=new RegExp(`\\b${key}[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)`);
      if(!target.test(expanded)) continue;
      const unsafe=expanded.replace(target,key+'400');
      await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+unsafe+'\n',{model:'h2d'}),/temperature|limit|material/i,unsafe);
    }
  }
  return [...commands].sort();
}
test('every M620 G383 and G150 form in the checked-in H2D templates is parsed and its thermal targets checked',async t=>{
  const {project}=await h2dGuiData();
  assert.deepEqual(await inspectH2dFamilyInventory(t,project),['G150','G150.1','G150.2','G150.3','G383','G383.3','M620','M620.10','M620.11','M620.13','M620.15','M620.17','M620.6','M621']);
});
test('every M620 G383 and G150 form in installed H2D templates is parsed and its thermal targets checked',async t=>{
  const base='/Applications/BambuStudio.app/Contents/Resources/profiles/BBL/machine';
  let names;try {names=(await fs.readdir(base)).filter(name=>/^Bambu Lab H2D(?: |\.json)/.test(name));}catch {t.skip('installed BambuStudio H2D profiles unavailable');return;}
  if(!names.length) {t.skip('installed BambuStudio H2D profiles unavailable');return;}
  const commands=new Set();
  for(const name of names) for(const command of await inspectH2dFamilyInventory(t,JSON.parse(await fs.readFile(path.join(base,name),'utf8')))) commands.add(command);
  assert.ok(commands.has('G383'));assert.ok(commands.has('M620.10'));assert.ok(commands.has('G150'));
  // G383.4 exists in some releases but is absent from newer installed templates.
  await inspect(t,header('H2D','PLA','0.4;0.4')+'G383.4\n',{model:'h2d'});
  await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+'G383.4 T400\n',{model:'h2d'}),/unsupported/i);
});

test('checked-in H2D SYNC T is a nonnegative duration rather than a heater target',async t=>{
  const {project}=await h2dGuiData();
  const sync=templateLine(project.change_filament_gcode,'SYNC').replace('{ceil(flush_length / 125) * 5}','5');
  const result=await inspect(t,header('H2D','PLA','0.4;0.4')+'M104 S220\n'+sync+'\n',{model:'h2d'});
  assert.equal(result.maxNozzleTemperature,220);
  for(const command of ['SYNC T-1','SYNC TNaN','SYNC TInfinity','SYNC T','SYNC S5','SYNC T5 S400','SYNC T5 T10','SYNC T5 M104 S400'])
    await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+command+'\n',{model:'h2d'}),/syntax|parameter|unsupported|duration|target/i,command);
});
test('all literal H2D startup change and end template commands retain numeric format compatibility',async t=>{
  const {project}=await h2dGuiData();
  const profiles=[project];const base='/Applications/BambuStudio.app/Contents/Resources/profiles/BBL/machine';
  try {for(const name of (await fs.readdir(base)).filter(name=>/^Bambu Lab H2D(?: |\.json)/.test(name))) profiles.push(JSON.parse(await fs.readFile(path.join(base,name),'utf8')));}catch(error) {if(error.code!=='ENOENT') throw error;}
  const nonGmt=new Set();
  for(const profile of profiles) for(const key of h2dRoutines) for(const line of (profile[key]??'').split('\n')) {
    const literal=line.trim().match(/^([A-Za-z][A-Za-z0-9.]*)/);
    if(literal && !/^(?:[GMT]\d|T$)/.test(literal[1])) nonGmt.add(literal[1]);
  }
  assert.deepEqual([...nonGmt].sort(),['SYNC']);
  // This is command-format coverage: substitute safe numeric examples into every
  // literal command, including both conditional branches. It is not macro/firmware
  // execution or a claim that the substituted values reproduce a real sliced job.
  for(const profile of profiles) {
    const lines=h2dRoutines.flatMap(key=>(profile[key]??'').split('\n')).filter(line=>/^\s*(?:[GM]\d|T[\d[{]|SYNC\s)/.test(line)).map(expandH2dFamilyLine);
    if(!lines.length) continue;
    await assert.doesNotReject(inspect(t,header('H2D','PLA','0.4;0.4')+lines.join('\n'),{model:'h2d'}));
    t.diagnostic(`Parsed ${lines.length} literal H2D startup/change/end lines with safe example substitutions`);
  }
});

test('M620 startup setup cannot authorize above-normal PLA heat with dwell repetition or missing cooldown',async t=>{
  const setup=['M620.1 E F100 T290','M620.10 A0 F74.8347 H0.4 T290 P220 S1'];
  for(const command of setup) for(const suffix of ['','\nG4 S3600','\n'+command,'\nM104 S220']) {
    await assert.rejects(inspect(t,header('H2D','PLA','0.4;0.4')+command+suffix+'\n',{model:'h2d'}),/PLA|material|260/i,command+suffix);
  }
});
test('actual H2D startup setup forms preserve declared PLA240 and PETG270 targets without a purge exception',async t=>{
  const {project}=await h2dGuiData();
  const pair=project.machine_start_gcode.split('\n').filter(line=>/^M620\.10 /.test(line)).slice(-2);
  assert.equal(pair.length,2);
  for(const [material,position,normal] of [['PLA',7,220],['PETG',4,245]]) {
    assert.equal(project.filament_type[position],material);
    const target=Number(project.nozzle_temperature_range_high[position]);
    assert.equal(target,material==='PLA'?240:270);
    const program=pair.map(line=>line.replace(/\{[^{}]*\}/g,expression=>/nozzle_diameter/.test(expression)?'0.4':/flush_temperatures/.test(expression)?String(target):/nozzle_temperature_initial_layer/.test(expression)?String(normal):'100')).join('\n');
    const result=await inspect(t,header('H2D',material,'0.4;0.4')+program+'\nM104 S'+normal+'\n',{model:'h2d'});
    assert.equal(result.maxNozzleTemperature,target);
  }
});

test('all-nozzle and physical-heater warmups do not add unused project filament slots',async t=>{
  const project=JSON.parse(await fs.readFile(new URL('../fixtures/h2d_gui_sliced/project_settings.config',import.meta.url),'utf8'));
  const plate=JSON.parse(await fs.readFile(new URL('../fixtures/h2d_gui_sliced/plate_1.json',import.meta.url),'utf8'));
  assert.equal(project.filament_type.length,8);assert.deepEqual(plate.filament_ids,[4]);
  for(const warmup of ['M104 S140 A','M104 S140 T0','M109 S140 T1','M104 S140']) {
    const result=await inspect(t,'',{model:'h2d'},{'Metadata/project_settings.config':project,'Metadata/plate_1.json':plate,'Metadata/plate_1.gcode':warmup+'\nM140 S60\nT4\nM104 S220\n'});
    assert.deepEqual(result.usedFilamentPositions,[4],warmup);
  }
});

test('ambiguous heater candidates still enforce every possible material temperature ceiling',async t=>{
  const entries={'Metadata/project_settings.config':{printer_model:'h2d',nozzle_diameter:['0.4','0.4'],filament_type:['PLA','PA']},'Metadata/plate_1.json':{filament_ids:[1]}};
  for(const heater of ['M104 S300 A','M104 S300 T0','M109 R300 T1'])
    await assert.rejects(inspect(t,'',{model:'h2d'},{...entries,'Metadata/plate_1.gcode':'T1\n'+heater+'\n'}),/PLA|material.*limit/i);
  for(const unknownSelection of ['M104 S300','M104 S140 A\nM104 S300','M104 T0 S140\nM109 R300'])
    await assert.rejects(inspect(t,'',{model:'h2d'},{...entries,'Metadata/plate_1.gcode':unknownSelection+'\n'}),/PLA|material.*limit/i);
  const selected=await inspect(t,'',{model:'h2d'},{...entries,'Metadata/plate_1.gcode':'T1\nM104 S300\n'});
  assert.deepEqual(selected.usedFilamentPositions,[1]);
});

// Official X2D start/change/end templates use a bare B selector and I<filament> P1 auto-purge.
test('X2D vendor switches and runout purge retain declared filament and heater checks', async t => {
  const base=header('X2D','PLA;PETG','0.4;0.4');
  const routine='M620 S0A H-1 B\nM620.22 I0 P1\nM104 S220\nM621 S0A B\nM620 S1A B H0\nM620.22 I1 P1\nM109 S240\nM621 S1A B\nM620 S65279 B\nM621 S65279 B\nM620 S65535 B\nM621 S65535 B\n';
  const result=await inspect(t,base+routine,{model:'x2d'});
  assert.equal(result.maxNozzleTemperature,240);
  assert.deepEqual(result.usedFilamentPositions,[0,1]);
  for(const command of ['M620 S0A B1','M621 S0A B1','M620 S2A B','M620.22 I2 P1','M620.22 I0 P2','M620.22 I0','M620.22 I0 P1 T400','M620.22 I0 P1 S400','M620.22 I0 P1\nM104 S400','M620 S0A B\nM620.10 A1 T400'])
    await assert.rejects(inspect(t,base+command+'\n',{model:'x2d'}),/unsupported|parameter|position|mapping|temperature|limit/i,command);
  for(const model of ['P1S','A1','H2D']) for(const command of ['M620 S0A B','M620.22 I0 P1'])
    await assert.rejects(inspect(t,header(model,'PLA',model==='H2D'?'0.4;0.4':'0.4')+command+'\n',{model:model.toLowerCase()}),/parameter|unsupported/i);
});

const h2cHeader=()=>header('H2C','PLA','0.4;0.4')+'; nozzle_temperature_initial_layer = 220\n';
const h2cStartup = 'M620 N\nM104 O-80 A\nM140 D55\nM620.14 X95.5 Y336\nM190 D55\nG383.3 U140 L0\nG383.7 U140 J0\n========== record data ==========\nM104 S220\n';
test('BambuStudio 02.08 H2C startup commands pass without losing independent temperature checks',async t=>{
  const r=await inspect(t,h2cHeader()+'; EXECUTABLE_BLOCK_START\n'+h2cStartup+'; MACHINE_START_GCODE_END\nG1 X10 Y10 E1\n',{model:'h2c'});
  assert.equal(r.maxNozzleTemperature,220);assert.equal(r.maxBedTemperature,55);
  assert.deepEqual(r.usedFilamentPositions,[0]);
});
test('H2C startup forms reject other models, late commands, extra parameters and unsafe targets',async t=>{
  const forms=['M620 N','M104 O-80 A','M140 D55','M190 D55','M620.14 X95.5 Y336','G383.3 U140 L0','G383 O2 U140 L0','G383.7 U140 J0','========== record data =========='];
  for(const command of forms) {
    await assert.rejects(inspect(t,header()+'; EXECUTABLE_BLOCK_START\n'+command+'\n',{model:'p1s'}),/unsupported|syntax|missing/i,command);
    await assert.rejects(inspect(t,h2cHeader()+'; EXECUTABLE_BLOCK_START\nM104 S220\n; MACHINE_START_GCODE_END\n'+command+'\n',{model:'h2c'}),/unsupported|syntax|missing|startup/i,command);
  }
  for(const command of ['M140 D130','M190 D130','M140 D55 S400','M104 O20 A','M104 O-80 A S330','G383.3 U400 L0','G383.3 U140 L8','G383.7 U140 J1','M620 N1','M620.14 X95 Y336 T400','M104 S330'])
    await assert.rejects(inspect(t,h2cHeader()+'; EXECUTABLE_BLOCK_START\n'+command+'\n; MACHINE_START_GCODE_END\n',{model:'h2c'}),/unsupported|parameter|temperature|limit|material|declared/i,command);
  await assert.rejects(inspect(t,h2cHeader().replace('= 220','= 400')+'; EXECUTABLE_BLOCK_START\nM104 O-80 A\n; MACHINE_START_GCODE_END\n',{model:'h2c'}),/temperature|limit/i);
  await assert.rejects(inspect(t,header('H2C','PLA','0.4;0.4')+'; EXECUTABLE_BLOCK_START\nM104 O-80 A\n; MACHINE_START_GCODE_END\n',{model:'h2c'}),/metadata|temperature/i);
});
test('config layer_change_gcode does not close startup but a real layer marker does',async t=>{
  const config='; CONFIG_BLOCK_START\n; layer_change_gcode = ; layer num/total_layer_count: {layer_num+1}/[total_layer_count]\\nM104 S220\n; CONFIG_BLOCK_END\n';
  await inspect(t,h2cHeader()+config+'; EXECUTABLE_BLOCK_START\n'+h2cStartup+'; MACHINE_START_GCODE_END\n',{model:'h2c'});
  for(const marker of ['; LAYER_CHANGE','; layer num/total_layer_count: 1/50','G1 X10 Y10 E1'])
    await assert.rejects(inspect(t,h2cHeader()+'; EXECUTABLE_BLOCK_START\nM104 S220\n'+marker+'\nM104 O-80 A\n',{model:'h2c'}),/unsupported|startup/i);
});

test('pinned official H2C 02.08 template thermal command inventory is inspected',async t=>{
  const bytes=await fs.readFile(new URL('../fixtures/h2c-02.08/machine_start_gcode.json',import.meta.url));
  // BambuStudio v02.08.02.61, resources/profiles/BBL/machine/
  // Bambu Lab H2C 0.4 nozzle template machine_start_gcode.json (issue #48).
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),'b473d17fe7af0f2e431f8003782d0ab1f74b7a1e2ce73e265b3d7716e9ec8ce5');
  const template=JSON.parse(bytes).machine_start_gcode;
  const commands=template.split('\n').map(l=>l.trim()).filter(l=>/^(?:M104|M109|M140|M190|M620|M621|G383)(?:\.|\s|$)/.test(l) || l==='========== record data ==========');
  const expand=line=>{
    // Substitute normal declared PLA fixture values; this is offline template
    // inspection, not a claim that a slicer or physical printer executed it.
    for(let pass=0;pass<3;pass++) line=line.replace(/\{[^{}]*\}|\[[^\[\]]*\]/g,expr=>/nozzle_temperature/.test(expr)?'220':/flush_temperatures/.test(expr)?'240':/bed_temperature/.test(expr)?'55':/nozzle_diameter/.test(expr)?'0.4':'0');
    return line;
  };
  const r=await inspect(t,h2cHeader()+'; EXECUTABLE_BLOCK_START\n'+commands.map(expand).join('\n')+'\n; MACHINE_START_GCODE_END\n',{model:'h2c'});
  assert.equal(r.maxNozzleTemperature,240);assert.equal(r.maxBedTemperature,55);
});
test('H2C all-hotend preheat checks unused declared materials without adding AMS positions',async t=>{
  const source=header('H2C','PLA;PETG','0.4;0.4')+'; nozzle_temperature_initial_layer = 220;250\n; EXECUTABLE_BLOCK_START\nM104 O-80 A\nT0\nM104 S220\n; MACHINE_START_GCODE_END\n';
  const r=await inspect(t,source,{model:'h2c'});assert.deepEqual(r.usedFilamentPositions,[0]);
  await assert.rejects(inspect(t,source.replace('220;250','220;340'),{model:'h2c'}),/PETG|temperature|limit/i);
});

test('unrecognized G383 U targets cannot bypass other models thermal checks',async t=>{
  for(const model of ['P1S','H2D','X2D']) await assert.rejects(inspect(t,header(model)+'G383 O2 U400 L0\n',{model:model.toLowerCase()}),/unsupported|temperature/i);
});

for(const model of ['X2D','H2D','H2D Pro']) test(`${model} Orca single-filament startup preheats the unused nozzle without claiming a filament`, async t => {
  const result=await inspect(t,header(model,'PLA','0.4;0.4')+'M620.17 T0 S220 L0\nM620.17 T1 S220 L-1\nG1 X10 Y10 E1\n',{model:model.toLowerCase()});
  assert.deepEqual(result.usedFilamentPositions,[0]);
  assert.equal(result.maxNozzleTemperature,220);
  assert.deepEqual(result.nozzleDiameters,[0.4,0.4]);
});
for(const model of ['X2D','H2D','H2D Pro']) test(`${model} L-1 preheat keeps every declared material and hardware limit wherever it appears`, async t => {
  for(const [materials,command,pattern] of [
    ['PLA;PLA','M620.17 T0 S270 L-1',/PLA nozzle temperature 270/],
    ['PETG;PLA','M620.17 T1 S270 L-1',/PLA nozzle temperature 270/],
    ['PLA;PLA','; CHANGE_LAYER\nG1 X5 Y5 E1\nM620.17 T0 S270 L-1',/PLA nozzle temperature 270/],
    ['PETG;PETG','M620.17 T0 S360 L-1',/hardware limit/],
    ['PETG;PETG','M620.17 T2 S230 L-1',/nozzle\/material temperature mapping/],
    ['PETG;PETG','M620.17 T0 S230 L-2',/position -2 has no declared material/],
    ['PETG;PETG','M620.17 T0 L-1',/nozzle\/material temperature mapping/],
    ['PETG;PETG','M620.17 T0 S230 L-1 P1',/unsupported M620.17 parameter P/],
  ]) await assert.rejects(inspect(t,header(model,materials,'0.4;0.4')+command+'\n',{model:model.toLowerCase()}),pattern,command);
  // A file declaring more nozzles cannot widen T beyond the two physical nozzles.
  await assert.rejects(inspect(t,header(model,'PETG;PETG;PETG','0.4;0.4;0.4')+'M620.17 T2 S230 L-1\n',{model:model.toLowerCase()}),/nozzle\/material temperature mapping/,'T2 with three declared nozzles');
  // The all-material bound is never looser than an accepted L<position>, so a later idle preheat is checked, not refused.
  const later=await inspect(t,header(model,'PETG;PETG','0.4;0.4')+'; CHANGE_LAYER\nG1 X5 Y5 E1\nM620.17 T0 S240 L-1\n',{model:model.toLowerCase()});
  assert.equal(later.maxNozzleTemperature,240);
});
test('H2C still rejects unassigned-nozzle preheat without a verified vendor form', async t => {
  await assert.rejects(inspect(t,header('H2C','PETG;PETG','0.4;0.4')+'M620.17 T0 S230 L-1\n',{model:'h2c'}),/position -1 has no declared material/);
});
for(const model of ['X2D','H2D','H2D Pro']) test(`${model} Bambu Studio startup M620.17 L0 fallback does not require unused filament 0`, async t => {
  const normalized=model.toLowerCase();
  const baseEntries=(filamentTypes=['PETG','PETG','PETG','PETG','PLA'],filamentIds=[4],nozzles=['0.4','0.4'])=>({
    'Metadata/project_settings.config':{printer_model:`Bambu Lab ${model}`,nozzle_diameter:nozzles,filament_type:filamentTypes},
    'Metadata/plate_1.json':{filament_ids:filamentIds},
  });
  for(const [label,startup] of [
    ['T1 unused', 'M620.17 T0 S220 L4\nM620.17 T1 S250 L0\nG383 O1 T220 L4\nM620.17 T0 S220 L4\nM620.17 T1 S250 L0\nG383.3 T220 L4\n'],
    ['T0 unused', 'M620.17 T0 S250 L0\nM620.17 T1 S220 L4\nG383 O1 T220 L4\n'],
  ]) {
    const result=await inspect(t,'',{model:normalized},{...baseEntries(),'Metadata/plate_1.gcode':startup+'T4\nM104 S220\n; MACHINE_START_GCODE_END\nG1 X10 Y10 E1\n'});
    assert.deepEqual(result.usedFilamentPositions,[4],`${model} ${label}`);
    assert.equal(result.maxNozzleTemperature,250,`${model} ${label}`);
  }
  await assert.rejects(
    inspect(t,'',{model:normalized},{...baseEntries(['PETG','PETG','PETG','PETG','PLA'],[4]),'Metadata/plate_1.gcode':'M620.17 T0 S220 L4\nM620.17 T1 S270 L0\nT4\nG1 X10 Y10 E1\n'}),
    /PLA nozzle temperature 270/,
    'startup L0 fallback checks every declared material',
  );
  await assert.rejects(
    inspect(t,'',{model:normalized},{...baseEntries(['PETG','PETG','PETG','PETG','PETG'],[4]),'Metadata/plate_1.gcode':'M620.17 T0 S250 L4\nM620.17 T1 S360 L0\nT4\nG1 X10 Y10 E1\n'}),
    /hardware limit/,
    'startup L0 fallback keeps hardware ceiling',
  );
  await assert.rejects(
    inspect(t,'',{model:normalized},{...baseEntries(['PETG','PETG','PETG','PETG','PLA'],[4],['0.4','0.4','0.4']),'Metadata/plate_1.gcode':'M620.17 T2 S220 L0\nT4\nG1 X10 Y10 E1\n'}),
    /nozzle\/material temperature mapping/,
    'T2 with three declared nozzles stays rejected',
  );
  for(const closer of ['; MACHINE_START_GCODE_END', '; CHANGE_LAYER', 'G1 X10 Y10 E1']) {
    const after=await inspect(t,'',{model:normalized},{...baseEntries(),'Metadata/plate_1.gcode':`T4\n${closer}\nM620.17 T1 S250 L0\nG1 X20 Y20 E2\n`});
    assert.deepEqual(after.usedFilamentPositions,[0,4],`after ${closer}`);
  }
  const nonzeroL=await inspect(t,'',{model:normalized},{...baseEntries(),'Metadata/plate_1.gcode':'M620.17 T1 S250 L1\nT4\nG1 X10 Y10 E1\n'});
  assert.deepEqual(nonzeroL.usedFilamentPositions,[1,4],'non-zero L still marks spool used');
  const explicitT0=await inspect(t,'',{model:normalized},{...baseEntries(),'Metadata/plate_1.gcode':'M620.17 T1 S250 L0\nT0\nT4\nG1 X10 Y10 E1\n'});
  assert.deepEqual(explicitT0.usedFilamentPositions,[0,4],'explicit T0 still marks filament 0 used');
  const rawGcode=await inspect(t,header(model,'PETG;PETG;PETG;PETG;PLA','0.4;0.4')+'M620.17 T0 S220 L4\nM620.17 T1 S250 L0\nT4\nG1 X10 Y10 E1\n',{model:normalized});
  assert.deepEqual(rawGcode.usedFilamentPositions,[0,4],'without plate filament_ids metadata, L0 still marks filament 0 used');
  const bothUsed=await inspect(t,'',{model:normalized},{...baseEntries(['PETG','PETG','PETG','PETG','PLA'],[0,4]),'Metadata/plate_1.gcode':'M620.17 T0 S270 L0\nM620.17 T1 S220 L4\nT0\nT4\nG1 X10 Y10 E1\n'});
  assert.deepEqual(bothUsed.usedFilamentPositions,[0,4],'when plate uses filament 0, L0 keeps filament 0 thermal binding (PETG 270 C)');
});
test('H2C does not exempt startup M620.17 L0 from required filament mapping', async t => {
  const h2c=await inspect(t,'',{model:'h2c'},{
    'Metadata/project_settings.config':{printer_model:'Bambu Lab H2C',nozzle_diameter:['0.4','0.4'],filament_type:['PETG','PLA']},
    'Metadata/plate_1.json':{filament_ids:[1]},
    'Metadata/plate_1.gcode':'M620.17 T0 S220 L1\nM620.17 T1 S240 L0\nT1\nG1 X10 Y10 E1\n',
  });
  assert.deepEqual(h2c.usedFilamentPositions,[0,1]);
});

// Studio v02.09.01.70, GCodeWriter::set_temperature: LayerChange emits
// M104 M S<target> with an optional T tool. The bare M is not a heat target.
test('Studio 2.9 layer-change M104 M retains independent temperature checks',async t=>{
  for(const [name,model,nozzles,command] of [
    ['P1S','p1s','0.4','M104 M S210'],
    ['A1','a1','0.4','M104 M S210'],
    ['X2D','x2d','0.4;0.4','M104 M S210 T1'],
  ]) {
    const result=await inspect(t,header(name,'PLA',nozzles)+command+'\n',{model});
    assert.equal(result.maxNozzleTemperature,210);
  }
  await assert.rejects(inspect(t,header()+'M104 M S400\n'),/temperature|limit/i);
  await assert.rejects(inspect(t,header('X2D','ABS;PLA','0.4;0.4')+'T0\nM104 M S290 T1\n',{model:'x2d'}),/PLA|temperature|limit/i);
});
test('Studio layer-change marker rejects numeric flags, extra forms and missing targets',async t=>{
  for(const command of ['M104 M1 S210','M104 M0 S210','M104 M','M104 M R210','M104 M S210 R220','M104 M M S210','M104 M S210 A','M104 M S210 N0','M109 M S210','M140 M S60','M104 M S210 T4'])
    await assert.rejects(inspect(t,header()+command+'\n'),/temperature|parameter|target|nozzle|command/i,command);
});

test('H2C vendor per-variant first-layer temperatures resolve for a single filament',async t=>{
  const project={
    printer_model:'Bambu Lab H2C',nozzle_diameter:['0.4','0.4'],filament_type:['PLA'],
    filament_extruder_variant:['Direct Drive Standard','Direct Drive High Flow','Direct Drive E3D High Flow'],
    filament_self_index:['1','1','1'],
    nozzle_temperature_initial_layer:['220','220','220'],
  };
  const entries={'Metadata/project_settings.config':project,
    'Metadata/plate_1.gcode':h2cHeader()+'; filament_self_index = 1\n; filament_extruder_variant = \"Direct Drive Standard\"\n; EXECUTABLE_BLOCK_START\n'+h2cStartup+'; MACHINE_START_GCODE_END\nG1 X10 Y10 E1\n'};
  const result=await inspect(t,'',{model:'h2c'},entries);
  assert.equal(result.maxNozzleTemperature,220);
});
// Bambu Studio v02.08.02.61 (926a7192574bcb9b3a732e1ec59a46d79cb45466):
// PrintConfig.cpp get_filament_config_idx and Print.cpp full_print_config.
// The project rows are keyed by filament_self_index + filament_extruder_variant.
const h2cVariantFixture=(materials=['PLA'],selected=['Direct Drive Standard'],targets=[220])=>({
  'Metadata/project_settings.config':{
    printer_model:'Bambu Lab H2C',nozzle_diameter:['0.4','0.4'],filament_type:materials,
    filament_self_index:materials.flatMap((_,i)=>[String(i+1),String(i+1),String(i+1)]),
    filament_extruder_variant:materials.flatMap(()=>['Direct Drive Standard','Direct Drive High Flow','Direct Drive E3D High Flow']),
    nozzle_temperature_initial_layer:materials.flatMap((_,i)=>[String(targets[i]),String(targets[i]+5),String(targets[i]+10)]),
  },
  'Metadata/plate_1.gcode':header('H2C',materials.join(';'),'0.4;0.4')+
    '; filament_self_index = '+materials.map((_,i)=>i+1).join(';')+'\n'+
    '; filament_extruder_variant = '+selected.map(v=>JSON.stringify(v)).join(';')+'\n'+
    '; nozzle_temperature_initial_layer = '+targets.map((v,i)=>v+(selected[i]==='Direct Drive Standard'?0:selected[i]==='Direct Drive High Flow'?5:10)).join(';')+'\n'+
    '; EXECUTABLE_BLOCK_START\nM104 O-80 A\n; MACHINE_START_GCODE_END\n',
});
test('H2C resolves distinct variant temperatures by filament index and selected variant',async t=>{
  for(const selected of ['Direct Drive Standard','Direct Drive High Flow','Direct Drive E3D High Flow']) {
    const result=await inspect(t,'',{model:'h2c'},h2cVariantFixture(['PLA'],[selected]));
    assert.equal(result.maxNozzleTemperature,selected==='Direct Drive Standard'?140:selected==='Direct Drive High Flow'?145:150);
  }
  const entries=h2cVariantFixture(['PLA','PA-CF'],['Direct Drive High Flow','Direct Drive E3D High Flow'],[220,310]);
  const result=await inspect(t,'',{model:'h2c'},entries);
  assert.equal(result.maxNozzleTemperature,240);
  assert.deepEqual(result.materials,['PLA','PA']);
  // Row order is not a filament index. Reorder all three parallel arrays.
  const project=entries['Metadata/project_settings.config'];
  for(const key of ['filament_self_index','filament_extruder_variant','nozzle_temperature_initial_layer']) project[key].reverse();
  assert.equal((await inspect(t,'',{model:'h2c'},entries)).maxNozzleTemperature,240);
});
test('H2C rejects missing ambiguous contradictory or malformed variant temperature evidence',async t=>{
  const mutations=[
    p=>delete p.filament_self_index,
    p=>delete p.filament_extruder_variant,
    p=>p.filament_self_index[0]='0',
    p=>p.filament_self_index[0]='2',
    p=>p.filament_extruder_variant[0]='unknown',
    p=>p.filament_extruder_variant[1]='Direct Drive Standard',
    p=>p.filament_extruder_variant[0]='Direct Drive High Flow',
    p=>p.nozzle_temperature_initial_layer.pop(),
    p=>p.nozzle_temperature_initial_layer[0]='NaN',
    p=>p.nozzle_temperature_initial_layer[0]='221',
  ];
  for(const mutate of mutations) {
    const entries=h2cVariantFixture();mutate(entries['Metadata/project_settings.config']);
    await assert.rejects(inspect(t,'',{model:'h2c'},entries),/temperature|variant|index|metadata/i);
  }
  for(const key of ['filament_self_index','filament_extruder_variant']) {
    const entries=h2cVariantFixture();entries['Metadata/plate_1.gcode']=entries['Metadata/plate_1.gcode'].replace(new RegExp('; '+key+'[^\\n]*\\n'),'');
    await assert.rejects(inspect(t,'',{model:'h2c'},entries),/variant|index|metadata/i);
  }
});
test('H2C selected variant agrees with supplied logical extruder and flow mapping',async t=>{
  for(const [volume,variant] of [['0','Direct Drive Standard'],['1','Direct Drive High Flow'],['2','Direct Drive Standard'],['5','Direct Drive E3D High Flow']]) {
    const entries=h2cVariantFixture(['PLA'],[variant]);
    entries['Metadata/plate_1.gcode']='; filament_map = 2\n; physical_extruder_map = 1,0\n; extruder_type = Bowden,Direct Drive\n; filament_volume_map = '+volume+'\n'+entries['Metadata/plate_1.gcode'];
    await assert.doesNotReject(inspect(t,'',{model:'h2c'},entries));
    for(const bad of ['4','99','-1',volume==='0'?'5':'0']) {
      if(volume==='2' && bad==='0') continue; // Both select Standard.
      const conflicting={...entries,'Metadata/plate_1.gcode':entries['Metadata/plate_1.gcode'].replace('filament_volume_map = '+volume,'filament_volume_map = '+bad)};
      await assert.rejects(inspect(t,'',{model:'h2c'},conflicting),/variant|mapping/);
    }
  }
});
test('H2C selected variant bases retain independent material and hardware ceilings',async t=>{
  // Derived target is safe (200), but the PLA base (280) is not.
  for(const [materials,selected,targets] of [
    [['PLA'],['Direct Drive Standard'],[280]],
    [['PLA','PA-CF'],['Direct Drive High Flow','Direct Drive Standard'],[280,310]],
    [['PA-CF'],['Direct Drive Standard'],[400]],
    [['PLA'],['Direct Drive Standard'],[-1]],
  ]) await assert.rejects(inspect(t,'',{model:'h2c'},h2cVariantFixture(materials,selected,targets)),/temperature|limit|material/i);
});

// Bambu Studio 02.08.02.61 names each plate three ways: project_settings / G-code header curr_bed_type
// uses the enum key (libslic3r/PrintConfig.cpp:437-445), plate_N.json bed_type the G-code string
// (PrintConfig.hpp:437-456 bed_type_to_gcode_string), and this server's bed_type its own token.
const STUDIO_PLATES=[
  ['Cool Plate','cool_plate','cool_plate'],
  ['Engineering Plate','eng_plate','engineering_plate'],
  ['High Temp Plate','hot_plate','hot_plate'],
  ['Textured PEI Plate','textured_plate','textured_plate'],
  ['Supertack Plate','supertack_plate','supertack_plate'],
];
test('every Bambu Studio plate agrees across its enum key, plate_N.json token and the selected bed type',async t=>{
  for(const [key,token,selected] of STUDIO_PLATES) {
    const entries={'Metadata/project_settings.config':{printer_model:'Bambu Lab P1S',nozzle_diameter:['0.4'],filament_type:['PLA'],curr_bed_type:key},
      'Metadata/plate_1.json':{bed_type:token,filament_ids:[0]},'Metadata/plate_1.gcode':header()+`; curr_bed_type = ${key}\nM104 S220\n`};
    await inspect(t,'',{model:'p1s',bedType:selected},entries);
    // The GUI's label for the plate means the same plate.
    for(const other of STUDIO_PLATES.filter(plate=>plate[0]!==key))
      await assert.rejects(inspect(t,'',{model:'p1s',bedType:other[2]},entries),/bed/i,`${key} selected as ${other[2]}`);
  }
  // "Smooth PEI Plate / High Temp Plate" is the GUI label of High Temp Plate (PrintConfig.cpp:1309).
  const hot={'Metadata/project_settings.config':{printer_model:'Bambu Lab P1S',nozzle_diameter:['0.4'],filament_type:['PLA'],curr_bed_type:'High Temp Plate'},
    'Metadata/plate_1.json':{bed_type:'hot_plate',filament_ids:[0]},'Metadata/plate_1.gcode':header()+'M104 S220\n'};
  await inspect(t,'',{model:'p1s',bedType:'Smooth PEI Plate / High Temp Plate'},hot);
  // Two different plates in one file still contradict.
  hot['Metadata/plate_1.json'].bed_type='eng_plate';
  await assert.rejects(inspect(t,'',{model:'p1s'},hot),/contradictory bed type/);
});
test('real Bambu Studio 02.08.02.61 slices on the Engineering and SuperTack plates pass inspection with their bed type',async ()=>{
  // macOS CLI slices of a 20 mm cube (Nov 6 2026): plate_1.json bed_type eng_plate / supertack_plate,
  // curr_bed_type "Engineering Plate" / "Supertack Plate".
  const {inspectPrintFile}=await load();
  const file=name=>new URL(`../fixtures/studio-02.08.02.61/${name}`,import.meta.url).pathname;
  for(const [name,bed,other] of [['p1s-engineering-plate-petg.3mf','engineering_plate','textured_plate'],['p1s-supertack-plate-pla.3mf','supertack_plate','cool_plate']]) {
    const result=await inspectPrintFile(file(name),{model:'p1s',nozzleDiameters:[0.4],plateIndex:0,bedType:bed});
    assert.equal(result.model,'p1s');
    await assert.rejects(inspectPrintFile(file(name),{model:'p1s',nozzleDiameters:[0.4],plateIndex:0,bedType:other}),/bed type/);
  }
});

// Studio v02.09.01.70, GCodeProcessor.cpp add_M104_lines: a print that uses both
// extruders gets `M104 T<heater> S<target> N0 W|C` lines ("Multi extruder pre heating"
// and "Multi extruder pre cooling"). The bare W or C marks heating or cooling and is
// not a heat target. The lines below are from H2C, H2D and X2D slices of one project.
test('Studio 2.9.1 multi-extruder pre-heating W and pre-cooling C markers retain independent temperature checks',async t=>{
  for(const [name,model] of [['H2C','h2c'],['H2D','h2d'],['H2D Pro','h2dpro'],['X2D','x2d']]) {
    const result=await inspect(t,header(name,'PLA;PLA','0.4;0.4')+'M104 T1 S25 N0 C ;Multi extruder pre cooling\nM104 T0 S184 N0 W ;Multi extruder pre heating\nM104 T1 S159 N0 C\nM104 S220\n',{model});
    assert.equal(result.maxNozzleTemperature,220,name);
  }
  // The marker never relaxes a hardware or material ceiling.
  await assert.rejects(inspect(t,header('H2C','PLA;PLA','0.4;0.4')+'M104 T1 S400 N0 W\n',{model:'h2c'}),/temperature|limit/i);
  await assert.rejects(inspect(t,header('H2C','ABS;PLA','0.4;0.4')+'M104 T1 S290 N0 W\n',{model:'h2c'}),/PLA|temperature|limit/i);
});
test('Studio multi-extruder markers reject numeric flags, other forms and single-nozzle C',async t=>{
  for(const command of ['M104 T1 S25 N0 C1','M104 T1 S25 N0 W0','M104 T1 S25 N0 C W','M104 T1 S25 N0 C C','M104 T1 S25 C','M104 S25 N0 C','M104 T1 N0 C','M104 T1 R25 N0 C','M104 T1 S25 N-0 W','M104 T1 S25 N+0 W','M104 T1 S25 N0.0 W','M104 T1 S25 N00 W','M104 T1 S25 N1 W','M104 T1 S25 N2 W','M104 T2 S25 N0 W','M104 T1 S25 N0 C A','M104 M S210 T1 C','M109 T1 S25 N0 C','M109 T1 S220 N0 W','M140 S55 C','M191 S40 W','M104 S220 W'])
    await assert.rejects(inspect(t,header('H2C','PLA;PLA','0.4;0.4')+command+'\n',{model:'h2c'}),/unsupported|parameter|target|nozzle|duplicate/i,command);
  for(const [name,nozzle] of [['P1S','0.4'],['H2S','0.4'],['A1','0.4'],['P2S','0.4']]) for(const command of ['M104 T0 S25 N0 C','M104 S220 C','M104 S220 W','M104 S220 N0','M104 T0 S225 N0','M104 T0 S225 W','M104 T0 S225 N0 W0','M104 T0 S225 N0 W A','M104 T0 R225 N0 W','M104 T0 S225 N-0 W','M104 T0 S225 N+0 W','M104 T0 S225 N0.0 W','M104 T0 S225 N00 W','M109 T0 S225 N0 W'])
    await assert.rejects(inspect(t,header(name,'PLA',nozzle)+command+'\n',{model:name.toLowerCase()}),/unsupported|parameter|target/i,name+' '+command);
});
// Studio v02.09.02.65 adds `M104 T0 S<target> N0 W ;Wipe tower reheat before wipe`
// to P2S multi-filament slices. The bare W is still a mode marker, not a target.
test('Studio 2.9.2 single-nozzle prime-tower reheat W marker retains temperature checks',async t=>{
  for(const [name,nozzle] of [['P1S','0.4'],['H2S','0.4'],['A1','0.4'],['P2S','0.4']]) {
    const result=await inspect(t,header(name,'PLA',nozzle)+'M104 T0 S225 N0 W ;Wipe tower reheat before wipe\n',{model:name.toLowerCase()});
    assert.equal(result.maxNozzleTemperature,225,name);
  }
  await assert.rejects(inspect(t,header('P2S','PLA','0.4')+'M104 T0 S400 N0 W\n',{model:'p2s'}),/temperature|limit/i);
  await assert.rejects(inspect(t,header('P2S','ABS;PLA','0.4')+'M104 T0 S290 N0 W\n',{model:'p2s'}),/PLA|temperature|limit/i);
  await assert.rejects(inspect(t,header('P2S','ABS;PLA','0.4')+'T0\nM104 T0 S290 N0 W\n',{model:'p2s'}),/PLA|temperature|limit/i);
  await assert.rejects(inspect(t,header('P2S','PLA','0.4')+'M104 T0 S25 N1 W\n',{model:'p2s'}),/unsupported|parameter|nozzle/i);
  await assert.rejects(inspect(t,header('P2S','PLA','0.4')+'M104 T1 S25 N0 W\n',{model:'p2s'}),/nozzle/i);
});

// Bambu Studio and OrcaSlicer start templates on X2D, H2D, H2D Pro, H2C, H2S and P2S
// fill both startup M620.10 lines from initial_no_support_filament_id:
// T is flush_temperatures and P is nozzle_temperature_initial_layer of the filament
// the following M620 S<id>A loads (Bambu fork #184/#185).
const x2dStartupFlush = (first, flush=270, print=245) =>
  `M620.10 A0 F523.843 H0.4 T${flush} P${print} S1\nM620.10 A1 F523.843 H0.4 T${flush} P${print} S1\nM620.11 P0 L0 I${first} B1 E0\nM620.11 K0 I${first} B1 R0\nM620 S${first}A H1 B\nM620.22 I${first} P1\n`;
test('X2D startup flush targets bind to the initial filament, not every declared material', async t => {
  const base=header('X2D','PETG;PLA','0.4;0.4');
  const change='M621 S0A B\nM620 S1A B H0\nM620.10 A0 F523.843 L100 H0.4 T270 P245 S1\nM620.10 A1 F523.843 L100 H0.4 T240 P220 S1\nM620.22 I1 P1\nM104 S220\nM621 S1A B\n';
  const result=await inspect(t,base+x2dStartupFlush(0)+'T0 H1\nM109 S245\n'+change,{model:'x2d'});
  assert.equal(result.maxNozzleTemperature,270);
  assert.deepEqual(result.usedFilamentPositions,[0,1]);
  const petgSecond=await inspect(t,header('X2D','PLA;PETG','0.4;0.4')+x2dStartupFlush(1)+'T1 H1\nM621 S1A B\nM104 S245\n',{model:'x2d'});
  assert.equal(petgSecond.maxNozzleTemperature,270);
  assert.deepEqual(petgSecond.usedFilamentPositions,[1]);
  await assert.rejects(inspect(t,base+x2dStartupFlush(0,310),{model:'x2d'}),/300 C (?:hardware|material policy) limit/,'over-limit flush target for the initial PETG');
  await assert.rejects(inspect(t,base+x2dStartupFlush(0,270,305),{model:'x2d'}),/300 C (?:hardware|material policy) limit/,'over-limit print target for the initial PETG');
  await assert.rejects(inspect(t,header('X2D','PLA;PETG','0.4;0.4')+x2dStartupFlush(0),{model:'x2d'}),/PLA.*260/i,'initial PLA cannot flush at 270');
  await assert.rejects(inspect(t,base+x2dStartupFlush(0).replace(/M620 S0A.*\n/,''),{model:'x2d'}),/PLA.*260/i,'no following selection keeps every declared material');
  await assert.rejects(inspect(t,base+x2dStartupFlush(0)+change.replace('T240','T270'),{model:'x2d'}),/PLA.*260/i,'filament-change flush target for the incoming PLA');
});

test('startup M620.10 binding spans official startup models and rejects intervening or spoofed forms', async t => {
  const cases=[
    ['H2D','h2d','0.4;0.4','T1001\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620.11 P0 I0 B1 E0\nM628 S1\nM620.11 S1 L0 I0 B1 R10 D8 E-18 F400\nM629\nM620 S0A H1\nT0 H1\nM621 S0A\n'],
    ['H2D Pro','h2dpro','0.4;0.4','T1001\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620.11 P0 I0 E0\nM628 S1\nM620.11 S1 L0 I0 R10 D8 E-18 F400\nM629\nM620 S0A\nT0\nM621 S0A\n'],
    ['H2C','h2c','0.4;0.4','T1000\nT1001\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620.11 P1 I0 B1 E0\nM628 S1\nM620.11 S1 L0 I0 B1 R10 D8 E-18 F400\nM629\nM620 S0A H1\nT0 H1\nM621 S0A\n'],
    ['H2S','h2s','0.4','T1000 O0\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620.11 P0 I0 E0\nM620 S0A\nT0\nM621 S0A\n'],
    ['P2S','p2s','0.4','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620.11 P0 L0 I0 E0\nM620.11 K0 I0 R0\nM620 S0A\nT0\nM621 S0A\n'],
  ];
  for(const [label,model,nozzle,routine] of cases) {
    const result=await inspect(t,header(label,'PETG;PLA',nozzle)+routine,{model});
    assert.equal(result.maxNozzleTemperature,270,label);
    assert.deepEqual(result.usedFilamentPositions,[0],label);
  }
  for(const [label,model] of [['P1S','p1s'],['A1','a1'],['X1C','x1c']]) {
    await assert.rejects(
      inspect(t,header(label,'PETG;PLA','0.4')+'M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A\n',{model}),
      /PLA.*260/i,label);
  }
  const base=header('X2D','PETG;PLA','0.4;0.4');
  const blocked=[
    ['intervening extrusion','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nG1 X10 Y10 E5\nM620 S0A H1 B\n'],
    ['intervening dwell','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nG4 S60\nM620 S0A H1 B\n'],
    ['intervening heater','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM104 S200\nM620 S0A H1 B\n'],
    ['standalone A0 without A1','M620.10 A0 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['standalone A1 without A0','M620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['mismatched A0/A1 targets','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T280 P245 S1\nM620 S0A H1 B\n'],
    ['toolchange L parameter in startup','M620.10 A0 F400 L100 H0.4 T270 P245 S1\nM620.10 A1 F400 L100 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['mismatched M620.11 filament','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620.11 P0 L0 I1 B1 E0\nM620 S0A H1 B\n'],
    ['unclosed M628 before M620','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM628 S1\nM620 S0A H1 B\n'],
    ['bare T0 instead of M620 S0A','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nT0\n'],
    ['unload sentinel after pair','M620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S65535A B\n'],
    ['re-entry after unload','T1\nM104 S220\nT65535\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['after layer change',';LAYER_CHANGE\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['after startup end marker','; MACHINE_START_GCODE_END\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['high P carried into PLA load','M620.10 A0 F400 H0.4 T270 P270 S1\nM620.10 A1 F400 H0.4 T270 P270 S1\nM620 S0A H1 B\nT1 H0\n'],
    ['repeated startup pair after failed lookahead','M620.10 A0 F400 H0.4 T245 P220 S1\nM620.10 A1 F400 H0.4 T245 P220 S1\nG4 S1\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['earlier startup A0 before pair','M620.10 A0 F400 H0.4 T245 P220 S1\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
    ['earlier non-startup A0 with L before pair','M620.10 A0 F400 L100 H0.4 T245 P220 S1\nM620.10 A0 F400 H0.4 T270 P245 S1\nM620.10 A1 F400 H0.4 T270 P245 S1\nM620 S0A H1 B\n'],
  ];
  for(const [name,program] of blocked) {
    await assert.rejects(inspect(t,base+program,{model:'x2d'}),/PLA.*260|material|limit/i,name);
  }
});

test('installed startup templates pass two-material PETG-first PLA-second inspection', async t => {
  const base='/Applications/BambuStudio.app/Contents/Resources/profiles/BBL/machine/';
  const models=[['X2D','x2d','0.4;0.4'],['H2D','h2d','0.4;0.4'],['H2D Pro','h2dpro','0.4;0.4'],['H2C','h2c','0.4;0.4'],['H2S','h2s','0.4'],['P2S','p2s','0.4']];
  for(const [label,model,nozzle] of models) {
    let profile;
    try {profile=JSON.parse(await fs.readFile(path.join(base,`Bambu Lab ${label} 0.4 nozzle template machine_start_gcode.json`),'utf8'));}
    catch {t.skip('installed BambuStudio profiles unavailable');return;}
    const replace=expression=>/flush_temperatures/.test(expression)?'270'
      :/nozzle_temperature_initial_layer|first_layer_temperature/.test(expression)?'245'
      :/nozzle_temperature/.test(expression)?'250'
      :/chamber_temperature/.test(expression)?'0'
      :/bed_temperature/.test(expression)?'70'
      :/nozzle_diameter/.test(expression)?'0.4'
      :/filament_type/.test(expression)?'PETG'
      :/(?:volumetric|feedrate)/.test(expression)?'400'
      :/(?:extruder|filament_id|first.*filaments|hotend|nozzle_id)/.test(expression)?'0'
      :/filament_map/.test(expression)?'1'
      :'1';
    const start=profile.machine_start_gcode
      .replace(/\{if [^\n]*nozzle_diameter[^\n]*== 0\.2\)\}[\s\S]*?\{else\}/g,'')
      .replace(/^[ \t]*\{[\s\S]*?\}[^\n]*$/gm,'')
      .replace(/\{[^{}]*\}/g,replace)
      .replace(/\[[^\[\]]*\]/g,replace);
    const prefix=model==='h2c'
      ? '; EXECUTABLE_BLOCK_START\n; nozzle_temperature_initial_layer = 245,220\n'
      : '';
    const suffix=model==='h2c' ? '\n; MACHINE_START_GCODE_END\n' : '';
    const result=await inspect(t,header(label,'PETG;PLA',nozzle)+prefix+start+suffix,{model});
    assert.equal(result.maxNozzleTemperature,270,label);
  }
});
