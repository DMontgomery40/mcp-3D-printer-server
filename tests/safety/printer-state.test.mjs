import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { BambuImplementation, StringSequenceBambuClient, normalizeMqttSequenceIds } from '../../dist/printers/bambu.js';
import { mqttSignatureRequired } from '../../dist/safety/printer-state.js';

// A raw MQTT transport boundary; never contacts hardware.
test('safety status uses fresh printer report, not configured serial model', async () => {
  const printer = new EventEmitter();
  printer.data = { model: 'H2D', gcode_state: 'IDLE' };
  printer.publish = async payload => {
    if (payload.pushing) queueMicrotask(() => printer.emit('rawMessage', 'device/01PTEST/report', Buffer.from(JSON.stringify({print: {command:'push_status', model_id:'C12', gcode_state:'IDLE', print_error:0, hms:[], nozzle_diameter:'0.4'}}))));
  };
  const impl = new BambuImplementation();
  impl.getPrinter = async () => printer;
  const status = await impl.getSafetyStatus('mock', '01PTEST', 'fake');
  assert.equal(status.model, 'p1s');
  assert.equal(status.observation.source, 'mqtt');
  assert.ok(status.observation.receivedAt >= status.observation.requestedAt);
});

const safety = await import('../../dist/safety/printer-state.js');
const fresh = (raw = {}, extra = {}) => ({
  connected: true, model: 'P1S', serial: '01PTEST', status:'IDLE',
  raw: { model_id:'C12', gcode_state:'IDLE', print_error:0, hms:[], nozzle_diameter:'0.4', nozzle_type:'hardened_steel', ...raw },
  observation:{source:'mqtt',requestedAt:Date.now(),receivedAt:Date.now(),identitySource:'report'}, ...extra,
});
const req = (extra = {}) => ({model:'P1S',nozzleDiameters:[0.4],materials:['PLA'],useAMS:false,...extra});
const check = (status, requirements=req()) => safety.validatePrinterState(status, requirements);
const rawPrinter = (publish) => {
  const printer = new EventEmitter();
  printer.data = {model:'P1S',gcode_state:'IDLE',print_error:0,hms:[],nozzle_diameter:'0.4'};
  printer.publish = async payload => publish(payload, (message, topic='device/01PTEST/report') => printer.emit('rawMessage',topic,Buffer.from(JSON.stringify(message))), printer);
  return printer;
};

test('accepts observed model aliases and a manually declared external material', () => {
  assert.doesNotThrow(() => check(fresh()));
  assert.doesNotThrow(() => check(fresh({model_id:undefined,model:'Bambu Lab A1 mini'}), req({model:'a1mini'})));
  assert.doesNotThrow(() => check(fresh({model_id:undefined,model:'H2D Pro'}), req({model:'h2dpro',nozzleDiameters:[],verifyMaterials:false})));
});
test('rejects missing, stale, future and synthetic telemetry provenance', t => {
  let tick = 1700000000000;
  // Advance between reads to exercise a millisecond boundary deterministically.
  t.mock.method(Date, 'now', () => tick++);
  const now = Date.now();
  for(const observation of [undefined,{source:'configured',requestedAt:now,receivedAt:now}, {source:'mqtt',requestedAt:1,receivedAt:2}, {source:'mqtt',requestedAt:now+5000,receivedAt:now+5000}, {source:'mqtt',requestedAt:now,receivedAt:now-1}]) {
    assert.throws(() => check(fresh({}, {observation})), /fresh|observ|mqtt|stale/i);
  }
  assert.throws(() => check(fresh({}, {connected:false})), /connect/i);
});
test('configured model or configured serial does not establish observed printer identity', () => {
  assert.throws(() => check(fresh({model_id:undefined}, {model:'P1S'})), /identity|model/i);
  assert.throws(() => check(fresh({model_id:'N2S'})), /model/i);
  assert.throws(() => check(fresh({model_id:'UNRECOGNIZED'})), /identity|model/i);
  assert.throws(() => check(fresh({model_id:undefined,modules:[{name:'ams',sn:'01PTEST'}]})), /identity|model/i);
});
test('a returned ota serial is identity evidence but must match configured printer serial', () => {
  assert.doesNotThrow(() => check(fresh({model_id:undefined,modules:[{name:'ota',sn:'01PTEST'}]})));
  assert.throws(() => check(fresh({modules:[{name:'ota',sn:'01POTHER'}]})), /serial/i);
  assert.throws(() => check(fresh({modules:[{name:'ota',sn:'094OTHER'}]})), /serial|model|identity/i);
});
test('diameter must be reported and match; bed-only state reads may omit diameter', () => {
  for(const nozzle_diameter of [undefined,'unknown',0,'NaN',0.6]) assert.throws(() => check(fresh({nozzle_diameter})), /nozzle|diameter/i);
  assert.doesNotThrow(() => check(fresh({nozzle_diameter:undefined}),req({nozzleDiameters:[]})));
});
test('matches used nozzles by index rather than accepting one matching nozzle among multiple', () => {
  const status = fresh({model_id:'O1D',nozzle_diameter:undefined,device:{nozzle:{info:[{id:0,diameter:0.4,type:'HH01',stat:0},{id:1,diameter:0.6,type:'HS01',stat:0}]}}});
  assert.doesNotThrow(() => check(status,req({model:'h2d',nozzleDiameters:[0.4,0.6],verifyMaterials:false})));
  assert.throws(() => check(status,req({model:'h2d',nozzleDiameters:[0.4,0.4]})), /nozzle|diameter/i);
  assert.throws(() => check(status,req({model:'h2d',nozzleDiameters:[0.4]})), /nozzle|ambiguous/i);
  assert.doesNotThrow(() => check(status,req({model:'h2d',nozzleDiameters:[0.6],usedNozzleIndices:[1],nozzleFlows:['Standard'],verifyMaterials:false})));
  assert.throws(() => check(status,req({model:'h2d',nozzleDiameters:[0.6],usedNozzleIndices:[1],nozzleFlows:['High Flow']})), /flow/i);
});
test('reported type, flow, absent or abnormal multi nozzle state cannot contradict job', () => {
  assert.throws(() => check(fresh({nozzle_type:'stainless_steel'}),req({nozzleTypes:['hardened_steel']})), /type/i);
  assert.throws(() => check(fresh({nozzle_type:'HH01'}),req({nozzleFlows:['Standard']})), /flow/i);
  for(const stat of [1,2,4]) assert.throws(() => check(fresh({device:{nozzle:{info:[{id:0,diameter:0.4,type:'HH01',stat}]}}})), /nozzle|reliable|abnormal/i);
});
// bambu-printer-mcp #67: a stock H2D reports stat 1 (Bambu Studio DevNozzle:
// information unreliable) on both HS01 nozzles, which have no identity chip (sn "N/A").
test('stock nozzles without an identity chip pass bit 0 while abnormal, unknown and chipped unreliable nozzles still block', (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const h2dReport = (overrides = {}, serial = '094H2DSTOCK') => fresh({model_id:'O1D', nozzle_diameter:undefined, device:{nozzle:{exist:3, hc:0, src_id:0, state:4096, tar_id:0, info:[
    {id:0, diameter:0.4, type:'HS01', stat:1, sn:'N/A', color_m:'00000000', fila_id:'', p_t:0, tm:0, wear:0, ...overrides},
    {id:1, diameter:0.4, type:'HS01', stat:1, sn:'N/A', color_m:'00000000', fila_id:'', p_t:0, tm:0, wear:0},
  ]}}}, {serial});
  const job = req({model:'h2d', nozzleDiameters:[0.4,0.4], nozzleTypes:['hardened_steel','hardened_steel'], nozzleFlows:['standard','standard'], verifyMaterials:false});
  assert.doesNotThrow(() => check(h2dReport(), job));
  assert.doesNotThrow(() => check(h2dReport(), job));
  assert.deepEqual(safety.unchippedNozzles(h2dReport().raw), [0, 1]);
  // Accepted unchipped nozzles are recorded once per printer, for headless setups without a prompt.
  assert.deepEqual(logged.filter(line => /identity chip/.test(line)), [
    "Printer 094H2DSTOCK nozzle 0 reports no identity chip; its diameter and type are the printer's configured settings.",
    "Printer 094H2DSTOCK nozzle 1 reports no identity chip; its diameter and type are the printer's configured settings.",
  ]);
  // The file-to-hardware comparison is unchanged.
  assert.throws(() => check(h2dReport({diameter:0.6}), job), /nozzle 0 diameter/i);
  assert.throws(() => check(h2dReport({type:'HS00'}), job), /nozzle 0 type/i);
  // Abnormal states and unknown without the unreliable bit remain blocked on H2D.
  for (const stat of [2, 3, 4, 6, 7]) assert.throws(() => check(h2dReport({stat}), job), /unreliable, abnormal or unknown/, `stat ${stat}`);
  // A chipped nozzle whose information is unreliable must be refreshed first.
  for (const sn of ['B0123456789', '', undefined]) {
    assert.throws(() => check(h2dReport({sn}), job), /nozzle 0 information is unreliable; refresh the nozzle information on the printer/, `sn ${sn}`);
    assert.deepEqual(safety.unchippedNozzles(h2dReport({sn}).raw), [1]);
  }
  // A rejected check logs nothing for that printer.
  const rejectedSerial = '094H2DREJECT';
  assert.throws(() => check(h2dReport({diameter:0.6}, rejectedSerial), job), /diameter/);
  assert.equal(logged.filter(line => line.includes(rejectedSerial)).length, 0);
  assert.deepEqual(safety.unchippedNozzles(h2dReport({stat:0}).raw), [1]);
  assert.deepEqual(safety.unchippedNozzles({}), []);
});
// bambu-printer-mcp 1.1.34: the first push after connecting can be a sparse
// hello; get_printer_status returned UNKNOWN when the full status arrived later.
test('get_printer_status waits for the full report that follows a sparse first push, within its bound', async () => {
  const statusAfter = async (fullAfterMs) => {
    const printer = { data: {model:'P1S', modules:[]}, executeCommand: async () => {} };
    if (fullAfterMs !== undefined) setTimeout(() => { printer.data = {...printer.data, gcode_state:'IDLE', nozzle_temper:27}; }, fullAfterMs);
    const impl = new BambuImplementation();
    impl.getPrinter = async () => printer;
    const started = Date.now();
    const status = await impl.getStatus('mock', '', '01PTEST:fake');
    return {status, elapsed: Date.now() - started};
  };
  const delayed = await statusAfter(600);
  assert.equal(delayed.status.status, 'IDLE');
  assert.equal(delayed.status.temperatures.nozzle.actual, 27);
  assert.ok(delayed.elapsed < 1400, `returns once the full status has merged (${delayed.elapsed} ms)`);
  const silent = await statusAfter(undefined);
  assert.equal(silent.status.status, 'UNKNOWN', 'a printer that never sends the full status still returns');
  assert.ok(silent.elapsed >= 1400 && silent.elapsed < 2500, `within the existing 1.5 s bound (${silent.elapsed} ms)`);
});
test('rejects busy, failed, missing or unknown states while allowing IDLE and FINISH', () => {
  for(const gcode_state of ['RUNNING','PAUSE','PREPARE','SLICING','FAILED','OFFLINE','UNKNOWN',undefined]) assert.throws(() => check(fresh({gcode_state})), /state|idle/i);
  assert.doesNotThrow(() => check(fresh({gcode_state:'FINISH'})));
});
test('requires explicit clean print error and valid HMS severity, but permits informative HMS', () => {
  for(const print_error of [undefined,1,'03008004','not-a-number']) assert.throws(() => check(fresh({print_error})), /error/i);
  for(const hms of [undefined,'bad',[{attr:0,code:0x10001}],[{attr:0,code:0x20001}],[{attr:0,code:0x30001}],[{attr:0,code:0x50001}],[{attr:0}],[{severity:'info',code:0x10001}]]) assert.throws(() => check(fresh({hms})), /HMS/i);
  assert.doesNotThrow(() => check(fresh({hms:[{attr:0x03000100,code:0x40001}]})));
  // The refusal names the code so a person can find and dismiss it on the printer.
  assert.throws(() => check(fresh({hms:[{attr:0x05000500,code:0x00010007}]})), /HMS 0500-0500-0001-0007/);
});
const ams = {ams:[{id:'0',tray:[{id:'0',tray_type:'PLA',nozzle_temp_min:'190',nozzle_temp_max:'240'},{id:'1',tray_type:'PETG',nozzle_temp_min:'220',nozzle_temp_max:'270'}]}]};
test('AMS requirements use positional mappings and selected slot material, including external 254', () => {
  assert.doesNotThrow(() => check(fresh({ams}),req({materials:['PLA','PETG'],useAMS:true,amsMapping:[0,1],usedFilamentPositions:[1]})));
  assert.throws(() => check(fresh({ams}),req({useAMS:true,amsMapping:[1]})), /material|PETG/i);
  assert.throws(() => check(fresh({ams}),req({useAMS:true,amsMapping:[2]})), /slot|tray|AMS/i);
  assert.throws(() => check(fresh({ams}),req({useAMS:true,amsMapping:[]})), /mapping/i);
  assert.doesNotThrow(() => check(fresh({ams}),req({useAMS:true,amsMapping:[254]})));
});
test('manual non-RFID spool declaration is allowed but reported material contradictions reject', () => {
  assert.doesNotThrow(() => check(fresh({ams:{ams:[{id:'0',tray:[{id:'0'}]}]}}),req({useAMS:true,amsMapping:[0]})));
  assert.throws(() => check(fresh({vt_tray:{id:'254',tray_type:'PETG'}})), /material/i);
  assert.throws(() => check(fresh(),req({materials:[]})), /material/i);
  const reread = structuredClone(ams);
  reread.ams[0].tray[0].tag_uid = '0102030405060708';
  assert.throws(() => check(fresh({ams:{...reread,tray_reading_bits:'0',tray_read_done_bits:'0'}}),req({useAMS:true,amsMapping:[0]})), /still reading AMS slot 0/);
  assert.throws(() => check(fresh({ams:{...ams,tray_reading_bits:'1'}}),req({useAMS:true,amsMapping:[0]})), /still reading AMS slot 0/);
  assert.doesNotThrow(() => check(fresh({ams:{...ams,tray_reading_bits:'2'}}),req({useAMS:true,amsMapping:[0]})));
  assert.throws(() => check(fresh({ams:{...ams,tray_exist_bits:'2'}}),req({useAMS:true,amsMapping:[0]})), /empty|present|slot/i);
});
test('reported spool temperature ranges constrain results and malformed ranges reject', () => {
  const result = check(fresh({ams}),req({useAMS:true,amsMapping:[0]}));
  assert.equal(result.filaments[0].nozzleMax,240);
  assert.throws(() => check(fresh({vt_tray:{tray_type:'PLA',nozzle_temp_min:'280',nozzle_temp_max:'200'}})), /temperature|range/i);
});
test('fresh read ignores cache, pre-request events, acknowledgements and other device topics', async () => {
  const printer = rawPrinter((_payload, emit) => { emit({print:{command:'push_status',gcode_state:'IDLE',model_id:'C12',print_error:0,hms:[]}},'device/OTHER/report'); emit({print:{command:'push_status',sequence_id:'1'}}); });
  await assert.rejects(safety.readFreshPrinterStatus(printer,'01PTEST',20),/fresh|timed out/i);
  assert.equal(printer.listenerCount('rawMessage'),0);
});
test('fresh read obtains missing model from current get_version ota response', async () => {
  const printer = rawPrinter((payload, emit) => {
    if(payload.pushing) emit({print:{command:'push_status',gcode_state:'IDLE',print_error:0,hms:[],nozzle_diameter:'0.4'}});
    if(payload.info) emit({info:{command:'get_version',module:[{name:'ota',sn:'01PTEST'}]}});
  });
  const status = await safety.readFreshPrinterStatus(printer,'01PTEST',50);
  assert.equal(status.model,'p1s'); assert.equal(status.observedSerial,'01PTEST');
  assert.equal(status.observation.identitySource,'module-serial');
  assert.doesNotThrow(() => check(status));
  assert.equal(printer.listenerCount('rawMessage'),0);
});
test('fresh read fails on disconnect or publish failure, and bounds hung request', async () => {
  const disconnected = rawPrinter((_payload,_emit,p) => p.emit('client:disconnect'));
  await assert.rejects(safety.readFreshPrinterStatus(disconnected,'01PTEST',20),/disconnect/i);
  const failed = rawPrinter(() => { throw Error('publish failed'); });
  await assert.rejects(safety.readFreshPrinterStatus(failed,'01PTEST',20),/publish failed/);
  const hung = rawPrinter(() => new Promise(() => {}));
  await assert.rejects(safety.readFreshPrinterStatus(hung,'01PTEST',20),/fresh|timed out/i);
});

test('a placeholder cannot hide an RFID read and the global HT sensor still counts', () => {
  const tagged = {id:'0', tray_type:'PLA', tag_uid:'0102030405060708'};
  const zero = req({useAMS:true,amsMapping:[0]});
  for (const tray of [[{id:'',tray_type:'PLA'},tagged],[{id:null,tray_type:'PLA'},tagged]]) {
    const report = {tray_read_done_bits:'0',ams:[{id:'0',tray}]};
    assert.throws(() => check(fresh({ams:report}),zero), /still reading AMS slot 0/);
    assert.doesNotThrow(() => check(fresh({ams:{...report,tray_read_done_bits:'1'}}),zero));
  }
  const ht = {ams:[{id:'128',tray:[tagged]}]}, pick = req({useAMS:true,amsMapping:[128]});
  assert.throws(() => check(fresh({ams:{...ht,tray_exist_bits:'0'}}),pick), /reported empty/);
  assert.doesNotThrow(() => check(fresh({ams:{...ht,tray_exist_bits:'10000'}}),pick));
});
test('AMS HT slot128 is addressed as unit128 slot0, preserving its material check', () => {
  const reported = {ams:[{id:'128',tray:[{id:'0',tray_type:'PLA'}]}]};
  assert.doesNotThrow(() => check(fresh({ams:reported}),req({useAMS:true,amsMapping:[128]})));
  assert.throws(() => check(fresh({ams:reported}),req({materials:['PETG'],useAMS:true,amsMapping:[128]})),/material/i);
});
test('a second AMS HT (tray 129) is its own unit 129, slot 0, as Bambu Studio maps it', async () => {
  // Bambu Studio 02.08.02.61 DevFilaSystem.cpp:367-368: an AMS-HT's tray index is its unit id; its one slot is 0.
  const reported = {ams:[{id:'128',tray:[{id:'0',tray_type:'PLA'}]},{id:'129',tray:[{id:'0',tray_type:'PETG'}],tray_exist_bits:'1'}]};
  assert.doesNotThrow(() => check(fresh({ams:reported}),req({materials:['PETG'],useAMS:true,amsMapping:[129]})));
  assert.throws(() => check(fresh({ams:reported}),req({materials:['PLA'],useAMS:true,amsMapping:[129]})),/material/i);
  assert.throws(() => check(fresh({ams:{ams:[{id:'129',tray:[{id:'0',tray_type:'PETG'}],tray_exist_bits:'0'}]}}),req({materials:['PETG'],useAMS:true,amsMapping:[129]})),/empty/i);
  // ams_mapping2 sends the unit's own ams_id with slot 0 (SelectMachine.cpp:1489-1497); AMS and external spools are unchanged.
  const { bridgeAmsMapping2Entry } = await import('../../dist/ams-mapping.js');
  for (const dual of [false, true]) {
    assert.deepEqual(bridgeAmsMapping2Entry(128, dual), { ams_id: 128, slot_id: 0 });
    assert.deepEqual(bridgeAmsMapping2Entry(129, dual), { ams_id: 129, slot_id: 0 });
    assert.deepEqual(bridgeAmsMapping2Entry(7, dual), { ams_id: 1, slot_id: 3 });
  }
  assert.deepEqual(bridgeAmsMapping2Entry(254, false), { ams_id: 254, slot_id: 254 });
  assert.deepEqual(bridgeAmsMapping2Entry(255, true), { ams_id: 255, slot_id: 0 });
});
test('known dual-nozzle printers reject a scalar legacy report that cannot establish both nozzles', () => {
  assert.throws(() => check(fresh({model_id:'O1D'}),req({model:'h2d'})),/nozzle|ambiguous/i);
});
test('two external spool reports cannot silently select whichever happens to match', () => {
  assert.throws(() => check(fresh({vir_slot:[{id:'254',tray_type:'PLA'},{id:'255',tray_type:'PETG'}]})),/external|material|ambiguous/i);
});
test('old raw observations and fresh partial error reports cannot satisfy a new request', async () => {
  const printer = rawPrinter((_payload,emit) => emit({print:{command:'push_status',gcode_state:'IDLE',model_id:'C12'}}));
  printer.emit('rawMessage','device/01PTEST/report',Buffer.from(JSON.stringify({print:{command:'push_status',gcode_state:'IDLE',model_id:'C12',print_error:0,hms:[]}})));
  await assert.rejects(safety.readFreshPrinterStatus(printer,'01PTEST',20),/fresh|timed out/i);
});

test('a scalar file diameter is accepted only when every fresh physical nozzle matches', () => {
  const device={nozzle:{info:[{id:0,diameter:0.4,type:'HH01',stat:0},{id:1,diameter:0.4,type:'HH01',stat:0}]}};
  assert.doesNotThrow(() => check(fresh({model_id:'O1D',device}),req({model:'h2d',verifyMaterials:false})));
});
test('modern external spool reports cannot be hidden by a matching legacy tray field', () => {
  assert.throws(() => check(fresh({vt_tray:{tray_type:'PLA'},vir_slot:[{id:'254',tray_type:'PETG'}]})),/material/i);
});

test('manual nozzle heating checks the loaded AMS material instead of an unrelated external spool', () => {
  const status=fresh({ams:{...ams,tray_now:'0'},vt_tray:{tray_type:'PA'}});
  const requirements=safety.manualHeatingRequirements(status,'p1s',0.4,'PA');
  assert.equal(requirements.useAMS,true);
  assert.deepEqual(requirements.amsMapping,[0]);
  assert.deepEqual(requirements.usedNozzleIndices,[0]);
  assert.throws(() => check(status,requirements),/material/i);
  assert.doesNotThrow(() => check(status,safety.manualHeatingRequirements(status,'p1s',0.4,'PLA')));
});
test('manual heating permits declared external or unloaded material and rejects unknown loaded AMS state', () => {
  for(const tray_now of ['254','255']) {
    const status=fresh({ams:{...ams,tray_now}});
    assert.doesNotThrow(() => check(status,safety.manualHeatingRequirements(status,'p1s',0.4,'PLA')));
  }
  for(const tray_now of [undefined,'',NaN,-1,'garbage']) {
    assert.throws(() => safety.manualHeatingRequirements(fresh({ams:{...ams,tray_now}}),'p1s',0.4,'PLA'),/loaded|tray|AMS/i);
  }
  assert.doesNotThrow(() => check(fresh(),safety.manualHeatingRequirements(fresh(),'p1s',0.4,'PLA')));
});
test('manual heating refuses ambiguous multi-nozzle active selection', () => {
  const status=fresh({model_id:'O1D',device:{nozzle:{info:[{id:0,diameter:0.4,type:'HH01',stat:0},{id:1,diameter:0.4,type:'HH01',stat:0}]}}});
  assert.throws(() => safety.manualHeatingRequirements(status,'h2d',0.4,'PLA'),/multi.nozzle|sliced|active/i);
});

test('explicit job nozzle type and flow requirements cannot pass unknown reported configuration', () => {
  for(const [field,value] of [['nozzleTypes','hardened_steel'],['nozzleFlows','High Flow']]) {
    assert.throws(() => check(fresh({nozzle_type:undefined}),req({[field]:[value]})),/nozzle|type|flow/i);
    assert.throws(() => check(fresh(),req({[field]:['unrecognized']})),/nozzle|type|flow/i);
    assert.throws(() => check(fresh(),req({[field]:['']})),/nozzle|type|flow/i);
  }
});

test('legacy nozzle reports use Bambu standard-flow default and flag3 high-flow override', () => {
  assert.doesNotThrow(() => check(fresh(),req({nozzleFlows:['Standard']})));
  assert.throws(() => check(fresh({flag3:1024}),req({nozzleFlows:['Standard']})),/flow/i);
  assert.doesNotThrow(() => check(fresh({flag3:1024}),req({nozzleFlows:['High Flow']})));
  assert.throws(() => check(fresh({flag3:1024}),req({nozzleFlows:['Standard']})),/flow/i);
  assert.throws(() => check(fresh({flag3:2048}),req({nozzleFlows:['Standard']})),/flow|nozzle/i);
});

// mcp-3d-printer-server does not install the fork's bambu-node patch; the
// fresh read publishes the patched wire shape itself.
test('fresh reads publish pushall and get_version with string sequence ids without the fork patch', async () => {
  const published = [];
  const printer = rawPrinter((payload, emit) => {
    published.push(payload);
    if (payload.pushing) emit({print:{command:'push_status',model_id:'C12',gcode_state:'IDLE',print_error:0,hms:[]}});
  });
  const status = await safety.readFreshPrinterStatus(printer,'01PTEST',100);
  assert.equal(status.model,'p1s');
  assert.deepEqual(published.map(payload => Object.keys(payload)[0]).sort(), ['info','pushing']);
  assert.equal(published.find(payload => payload.pushing).pushing.command,'pushall');
  assert.equal(published.find(payload => payload.info).info.command,'get_version');
  for (const payload of published) assert.match(Object.values(payload)[0].sequence_id, /^\d+$/);
});

test('fresh A1 returned serials distinguish full-size 039 from mini 030',async()=>{
  for(const [prefix,expected] of [['039','a1'],['030','a1mini']]) {
    const serial=prefix+'FIXTURE';
    const printer=rawPrinter((payload,emit)=>{
      if(payload.pushing) emit({print:{command:'push_status',gcode_state:'IDLE',print_error:0,hms:[],nozzle_diameter:'0.4'}},`device/${serial}/report`);
      if(payload.info) emit({info:{command:'get_version',module:[{name:'ota',sn:serial}]}},`device/${serial}/report`);
    });
    const result=await safety.readFreshPrinterStatus(printer,serial,50);
    assert.equal(result.model,expected);assert.equal(result.observedSerial,serial);
  }
});

test('ignores a print-job id in model_id when model or returned serial identifies X2D', () => {
  const requirements = req({model:'x2d',nozzleDiameters:[],verifyMaterials:false});
  assert.doesNotThrow(() => check(fresh({model_id:'USb5974ce12ab89d',model:'X2D'}), requirements));
  assert.doesNotThrow(() => check(fresh({model_id:'USb5974ce12ab89d',modules:[{name:'ota',sn:'20PTEST'}]}, {serial:'20PTEST'}), requirements));
  assert.throws(() => check(fresh({model_id:'N6',model:'P1S'}), requirements), /contradictory/i);
  assert.throws(() => check(fresh({model_id:undefined,model:'P1S',modules:[{name:'ota',sn:'20PTEST'}]}, {serial:'20PTEST'}), requirements), /contradictory/i);
  assert.throws(() => check(fresh({model_id:'USb5974ce12ab89d',model:'X2D',printer_type:'unknown'}), requirements), /unknown model identity/i);
});

test('official H2C and H2D Pro returned serials agree with declared identity and reject conflicts', () => {
  for(const [prefix,model,modelId,other] of [['31B','h2c','O1C2','O1E'],['239','h2dpro','O1E','O1C2']]) {
    const serial=prefix+'TEST';
    const status=fresh({model_id:modelId,modules:[{name:'ota',sn:serial}]},{serial});
    assert.doesNotThrow(()=>check(status,req({model,serial,nozzleDiameters:[],verifyMaterials:false})));
    assert.throws(()=>check(fresh({model_id:other,modules:[{name:'ota',sn:serial}]},{serial}),req({model,serial,nozzleDiameters:[]})),/identity|conflict|model/i);
    assert.throws(()=>check(fresh({model_id:undefined}),req({model,serial,nozzleDiameters:[]})),/identity|model/i);
  }
});

// Dual-nozzle printers report one virtual external slot per nozzle, numbered as Bambu
// Studio's VIRTUAL_TRAY_MAIN_ID (255, right/main) and VIRTUAL_TRAY_DEPUTY_ID (254, left/deputy).
const dualNozzleInfo={nozzle:{info:[{id:0,diameter:0.4,type:'HH01',stat:0},{id:1,diameter:0.4,type:'HH01',stat:0}]}};
const x2d=(vir_slot,raw={})=>fresh({model_id:undefined,model:'X2D',device:dualNozzleInfo,ams:{ams:[{id:'0',tray:[0,1,2,3].map(id=>({id:String(id),tray_type:'PLA'}))}]},...(vir_slot===undefined?{}:{vir_slot}),...raw});
const x2dReq=(extra={})=>req({model:'x2d',nozzleDiameters:[0.4,0.4],materials:['PLA','PLA','PLA','PLA','PLA'],useAMS:true,amsMapping:[0,1,2,3,255],filamentNozzleIndices:[0,0,0,0,0],...extra});

// Ported from bambu-printer-mcp tests/pause-notice.test.mjs.
test("a paused job's own pause notice does not block Resume, and nothing else is excused", () => {
  const { isPauseNotice, PAUSE_NOTICE } = safety;
  assert.equal(isPauseNotice({ gcode_state: "PAUSE", print_error: PAUSE_NOTICE }, false), true);
  assert.equal(isPauseNotice({ gcode_state: "PAUSE", print_error: "50364435" }, false), true);
  assert.equal(isPauseNotice({ gcode_state: "PAUSE", print_error: PAUSE_NOTICE }, true), false, "starting a new job still needs no error");
  assert.equal(isPauseNotice({ gcode_state: "RUNNING", print_error: PAUSE_NOTICE }, false), false);
  assert.equal(isPauseNotice({ gcode_state: "PAUSE", print_error: 0x0300400c }, false), false, "any other print error (e.g. cancel, 0300_400C) is still an error");
  const paused = fresh({ gcode_state: "PAUSE", print_error: PAUSE_NOTICE });
  assert.doesNotThrow(() => check(paused, req({ requireIdle: false })));
  assert.throws(() => check(paused, req()), /not safely idle|print error/);
  assert.throws(() => check(fresh({ gcode_state: "RUNNING" }), req()), error => /not safely idle/.test(error.message) && error.code === "printer-not-ready",
    "a busy printer refuses with a stable code clients act on");
  assert.throws(() => check(fresh({ print_error: PAUSE_NOTICE })), /print error/, "an idle printer reporting it still refuses a new job");
});

// Rowan McMahon's A1 firmware evidence (bambu-printer-mcp#133) and Mykola's A1 mini report (bambu-printer-mcp#195).
test('A1 and A1 mini clean stopped jobs pass while incomplete, active and other-model reports remain blocked', () => {
  assert.deepEqual([...safety.FINISHED_WHEN_FAILED_IDLE_MODELS].sort(), ['a1', 'a1mini', 'p1s']);
  const base = {model_id:undefined, gcode_state:'FAILED', print_type:'idle', print_error:0, hms:[], subtask_name:'previous', gcode_file:'cache/previous.3mf'};
  for (const [model, serial, wrongSerial] of [['a1', '039TEST', '030TEST'], ['a1mini', '030TEST', '039TEST']]) {
    const raw = {...base, model};
    const status = (change={}) => fresh({...raw,...change}, {model, serial});
    const requirements = req({model, verifyMaterials:false});
    assert.doesNotThrow(() => check(status(), requirements), model);
    for (const change of [{print_type:'local'},{print_type:undefined},{print_error:1},{print_error:undefined},{hms:undefined},{hms:[{attr:1,code:0x20001}]},{subtask_name:'',gcode_file:''},{gcode_state:'PAUSE'},{gcode_state:'RUNNING'},{nozzle_diameter:'0.6'}]) assert.throws(() => check(status(change),requirements),`${model}: ${JSON.stringify(change)}`);
    const stale=status(); stale.observation.requestedAt-=60000;
    assert.throws(() => check(stale,requirements),/fresh|stale/);
    assert.throws(() => check(status({model:undefined,modules:[{name:'ota',sn:wrongSerial}]}),requirements),/serial|model|identity/i);
  }
  for (const model of ['p1p','x1c','h2s']) assert.throws(() => check(fresh({...base,model}),req({model,verifyMaterials:false})),/not safely idle/, model);
});

// A stock H2S (OTA 01.02.00.00, TH 02.00.19.36) reports its chipless HS01
// nozzle as unreliable + unknown, stat 5, also right after the nozzle is
// confirmed on the touchscreen.
test('an H2S chipless nozzle reporting stat 5 passes configured checks while other unknown states block', () => {
  const h2sReport = (overrides = {}) => fresh({model_id:'O1S', nozzle_diameter:'0.4', nozzle_type:'HS01', device:{nozzle:{exist:1, src_id:0, state:4096, tar_id:0, info:[
    {id:0, diameter:0.4, type:'HS01', sn:'N/A', stat:5, color_m:'00000000', fila_id:'', tm:0, wear:0, ...overrides},
  ]}}});
  const job = req({model:'h2s', nozzleDiameters:[0.4], nozzleTypes:['hardened_steel'], nozzleFlows:['standard'], verifyMaterials:false});
  assert.doesNotThrow(() => check(h2sReport(), job));
  assert.deepEqual(safety.unchippedNozzles(h2sReport().raw), [0]);
  assert.throws(() => check(h2sReport({type:'HH01'}), job), /flow variant/i);
  for (const stat of [13, 5.5, -1]) assert.throws(() => check(h2sReport({stat}), job), /unreliable, abnormal or unknown/, `stat ${stat}`);
  // The file-to-hardware comparison still runs.
  assert.throws(() => check(h2sReport({diameter:0.6}), job), /nozzle 0 diameter/i);
  assert.throws(() => check(h2sReport({type:'HS00'}), job), /nozzle 0 type/i);
  // A chipped nozzle reporting unknown still blocks.
  for (const sn of ['B0123456789', '', undefined]) assert.throws(() => check(h2sReport({sn}), job), /unreliable, abnormal or unknown/, `sn ${sn}`);
  // Abnormal, and unknown without the unreliable bit, still block without a chip.
  for (const stat of [2, 3, 4, 6, 7]) assert.throws(() => check(h2sReport({stat}), job), /unreliable, abnormal or unknown/, `stat ${stat}`);
});

test('H2S chipless stat 5 also retains manual heating material and fresh identity checks', () => {
  const status=fresh({model_id:'O1S',device:{nozzle:{info:[{id:0,diameter:0.4,type:'HS01',sn:'N/A',stat:5}]}},vt_tray:{tray_type:'PLA'}});
  const requirements=safety.manualHeatingRequirements(status,'h2s',0.4,'PLA');
  assert.doesNotThrow(()=>check(status,requirements));
  assert.throws(()=>check(status,{...requirements,materials:['ABS']}),/material/i);
  assert.throws(()=>check({...status,raw:{...status.raw,model_id:'C12'}},requirements),/model|identity/i);
});

// Bambu #187: a stock H2D on firmware 01.03.00.00 reports both chipless HS01
// nozzles as unreliable + unknown, stat 5, with sn "N/A".
test('an H2D chipless nozzle reporting stat 5 passes configured checks while other models and abnormal/chipped states block', () => {
  const h2dStat5 = (nozzle0Overrides = {}, nozzle1Overrides = {}, rawOverrides = {}) => fresh({
    model_id: 'O1D', nozzle_diameter: undefined,
    device: {nozzle: {exist: 3, hc: 0, src_id: 0, state: 4096, tar_id: 0, info: [
      {id: 0, diameter: 0.4, type: 'HS01', sn: 'N/A', stat: 5, ...nozzle0Overrides},
      {id: 1, diameter: 0.4, type: 'HS01', sn: 'N/A', stat: 5, ...nozzle1Overrides},
    ]}},
    ...rawOverrides,
  });
  const job = req({model: 'h2d', nozzleDiameters: [0.4, 0.4], nozzleTypes: ['hardened_steel', 'hardened_steel'], nozzleFlows: ['standard', 'standard'], verifyMaterials: false});
  assert.doesNotThrow(() => check(h2dStat5(), job));
  assert.deepEqual(safety.unchippedNozzles(h2dStat5().raw), [0, 1]);
  // Mixed chipped (stat 0) and unchipped (stat 5) nozzles also pass and report only the unchipped index.
  assert.doesNotThrow(() => check(h2dStat5({sn: 'B0123456789', stat: 0}), job));
  assert.deepEqual(safety.unchippedNozzles(h2dStat5({sn: 'B0123456789', stat: 0}).raw), [1]);
  // Configured diameter, type, and flow comparisons still run on both nozzles.
  assert.throws(() => check(h2dStat5({diameter: 0.6}), job), /nozzle 0 diameter/i);
  assert.throws(() => check(h2dStat5({}, {diameter: 0.6}), job), /nozzle 1 diameter/i);
  assert.throws(() => check(h2dStat5({type: 'HS00'}), job), /nozzle 0 type/i);
  assert.throws(() => check(h2dStat5({type: 'HH01'}), job), /flow variant/i);
  // Higher bits, abnormal states, unknown without unreliable bit, and non-integers still block.
  for (const stat of [2, 3, 4, 6, 7, 13, 5.5, -1]) assert.throws(() => check(h2dStat5({stat}), job), /unreliable, abnormal or unknown/, `stat ${stat}`);
  // A chipped or missing-serial nozzle reporting stat 5 still blocks.
  for (const sn of ['B0123456789', '', undefined]) assert.throws(() => check(h2dStat5({sn}), job), /unreliable, abnormal or unknown/, `sn ${sn}`);
  // Fresh observed identity mismatch still rejects.
  assert.throws(() => check(h2dStat5({}, {}, {model_id: 'O1E'}), job), /model|identity/i);
  // Models without hardware evidence for stat 5 (H2D Pro, H2C, X2D, P1S) remain blocked.
  for (const [model, model_id, dual] of [['h2dpro', 'O1E', true], ['h2c', 'O1C2', true], ['x2d', 'N6', true], ['p1s', 'C12', false]]) {
    const info = dual
      ? [{id: 0, diameter: 0.4, type: 'HS01', sn: 'N/A', stat: 5}, {id: 1, diameter: 0.4, type: 'HS01', sn: 'N/A', stat: 5}]
      : [{id: 0, diameter: 0.4, type: 'HS01', sn: 'N/A', stat: 5}];
    const otherJob = req({
      model,
      nozzleDiameters: dual ? [0.4, 0.4] : [0.4],
      nozzleTypes: dual ? ['hardened_steel', 'hardened_steel'] : ['hardened_steel'],
      nozzleFlows: dual ? ['standard', 'standard'] : ['standard'],
      verifyMaterials: false,
    });
    assert.throws(() => check(fresh({model_id, nozzle_diameter: undefined, device: {nozzle: {info}}}), otherJob), /unreliable, abnormal or unknown/, model);
  }
  // Dual-nozzle manual heating remains blocked even with accepted stat 5 nozzles.
  assert.throws(() => safety.manualHeatingRequirements(h2dStat5(), 'h2d', 0.4, 'PLA'), /multi.nozzle|sliced|active/i);
});

// Bambu #182: unpatched bambu-node commands emit numeric sequence_id values,
// which P2S firmware 01.03.00.00 silently ignores.
test('StringSequenceBambuClient and normalizeMqttSequenceIds coerce numeric sequence_id to string without mutating inputs', async () => {
  const objPayload = { pushing: { sequence_id: 0, command: 'pushall' } };
  const normalizedObj = normalizeMqttSequenceIds(objPayload);
  assert.deepEqual(normalizedObj, { pushing: { sequence_id: '0', command: 'pushall' } });
  assert.strictEqual(objPayload.pushing.sequence_id, 0);

  const jsonPayload = JSON.stringify({ info: { sequence_id: 42, command: 'get_version' } });
  assert.equal(normalizeMqttSequenceIds(jsonPayload), '{"info":{"sequence_id":"42","command":"get_version"}}');
  assert.equal(normalizeMqttSequenceIds('not-json'), 'not-json');

  const client = new StringSequenceBambuClient({ host: '127.0.0.1', serialNumber: '22ETEST', accessToken: 'token' });
  const published = [];
  client.mqttClient = {
    publish(_topic, payload, cb) {
      published.push(payload);
      cb?.();
    },
  };
  await client.publish({ pushing: { sequence_id: 0, command: 'pushall' } });
  await client.publish(JSON.stringify({ info: { sequence_id: 7, command: 'get_version' } }));
  assert.deepEqual(published.map((entry) => JSON.parse(entry)), [
    { pushing: { sequence_id: '0', command: 'pushall' } },
    { info: { sequence_id: '7', command: 'get_version' } },
  ]);
});

// The H3C is recognised for status only (src/safety/status-only-models.ts). Synthetic reports: model id N10 and serial
// prefix 32X come from Bambu Studio 56a57d00 resources/printers/N10.json, not from a captured H3C report.
test('a fresh H3C report resolves to its status-only identity instead of timing out', async () => {
  for (const [label, message, expectedSource] of [
    ['model id', p => p.pushing && {print:{command:'push_status',model_id:'N10',gcode_state:'IDLE',print_error:0,hms:[]}}, 'report'],
    ['returned serial', p => p.pushing ? {print:{command:'push_status',gcode_state:'IDLE',print_error:0,hms:[]}} : {info:{command:'get_version',module:[{name:'ota',sn:'32XTEST'}]}}, 'module-serial'],
  ]) {
    const printer = new EventEmitter();
    printer.publish = async payload => {
      const reply = message(payload);
      if (reply) printer.emit('rawMessage','device/32XTEST/report',Buffer.from(JSON.stringify(reply)));
    };
    const status = await safety.readFreshPrinterStatus(printer,'32XTEST',50);
    assert.equal(status.model,'h3c',label);
    assert.equal(status.observation.identitySource,expectedSource,label);
    for (const model of ['p1s','h2c','h2d','x2d']) {
      assert.throws(() => check(status,req({model,serial:'32XTEST',nozzleDiameters:[],verifyMaterials:false})),/Bambu Lab H3C.*status only/i,`${label} as ${model}`);
    }
    assert.throws(() => safety.manualHeatingRequirements(status,'p1s',0.4,'PLA'),/Bambu Lab H3C.*status only/i,label);
  }
});
test('H3C identity still rejects contradictions with H2C, P1S and other serials', () => {
  for (const [raw, extra] of [
    [{model_id:'N10',modules:[{name:'ota',sn:'31BTEST'}]},{serial:'31BTEST'}],
    [{model_id:'N10',model:'H2C'},{}],
    [{model_id:'O1C2',modules:[{name:'ota',sn:'32XTEST'}]},{serial:'32XTEST'}],
    [{model_id:'C12',modules:[{name:'ota',sn:'32XTEST'}]},{serial:'32XTEST'}],
  ]) {
    assert.throws(() => check(fresh(raw,extra),req({model:'h2c',nozzleDiameters:[],verifyMaterials:false})),/contradictory/i,JSON.stringify(raw));
  }
  assert.throws(() => check(fresh({model_id:'N10-V2'})),/model|identity/i,'a subseries label is not substituted for the published model_id');
});
test('the H3C stays out of every printable model, limit and route table', async () => {
  const limits = await import('../../dist/safety/limits.js');
  const statusOnly = await import('../../dist/safety/status-only-models.js');
  assert.equal(limits.normalizeModel('h3c'),undefined);
  assert.equal(limits.normalizeModel('Bambu Lab H3C'),undefined);
  assert.equal(Object.hasOwn(limits.MACHINE_LIMITS,'h3c'),false);
  assert.equal(limits.DUAL_NOZZLE_MODELS.has('h3c'),false);
  assert.equal(limits.isDualNozzleModel('h3c'),false);
  assert.equal(safety.CANCELLED_JOB_MODELS.has('h3c'),false);
  assert.equal(Object.hasOwn(safety.MODEL_IDS,'N10'),false,'setup/discovery model ids stay bambu_model values');
  assert.equal(Object.hasOwn(safety.SERIAL_MODELS,'32X'),false,'setup/discovery serial prefixes stay bambu_model values');
  for (const component of ['nozzle','bed','chamber']) {
    assert.throws(() => limits.validateTemperature(component,50,'h3c',['PLA']),/Unknown printer model/i);
  }
  assert.equal(statusOnly.statusOnlyModel('N10'),'h3c');
  assert.equal(statusOnly.statusOnlyModel('Bambu Lab H3C'),'h3c');
  assert.equal(statusOnly.statusOnlyModelFromSerial('32xtest'),'h3c');
  for (const other of ['O1C2','H2C','N6','C12','',undefined,'N10-V2']) assert.equal(statusOnly.statusOnlyModel(other),undefined,String(other));
  for (const serial of ['31BTEST','239TEST','20PTEST']) assert.equal(statusOnly.statusOnlyModelFromSerial(serial),undefined,serial);
});

// The P3C is recognised for status only (src/safety/status-only-models.ts). Synthetic reports: model id N11 and serial
// prefix 331 come from Bambu Studio 23a33758 resources/printers/N11.json, not from a captured P3C report.
test('a fresh P3C report resolves to its status-only identity instead of timing out', async () => {
  for (const [label, message, expectedSource] of [
    ['model id', p => p.pushing && {print:{command:'push_status',model_id:'N11',gcode_state:'IDLE',print_error:0,hms:[]}}, 'report'],
    ['returned serial', p => p.pushing ? {print:{command:'push_status',gcode_state:'IDLE',print_error:0,hms:[]}} : {info:{command:'get_version',module:[{name:'ota',sn:'331TEST'}]}}, 'module-serial'],
  ]) {
    const printer = new EventEmitter();
    printer.publish = async payload => {
      const reply = message(payload);
      if (reply) printer.emit('rawMessage','device/331TEST/report',Buffer.from(JSON.stringify(reply)));
    };
    const status = await safety.readFreshPrinterStatus(printer,'331TEST',50);
    assert.equal(status.model,'p3c',label);
    assert.equal(status.observation.identitySource,expectedSource,label);
    for (const model of ['p1s','h2c','h2d','x2d']) {
      assert.throws(() => check(status,req({model,serial:'331TEST',nozzleDiameters:[],verifyMaterials:false})),/Bambu Lab P3C.*status only/i,`${label} as ${model}`);
    }
    assert.throws(() => safety.manualHeatingRequirements(status,'p1s',0.4,'PLA'),/Bambu Lab P3C.*status only/i,label);
  }
});
test('P3C identity still rejects contradictions with H2C, P1S and other serials', () => {
  for (const [raw, extra] of [
    [{model_id:'N11',modules:[{name:'ota',sn:'31BTEST'}]},{serial:'31BTEST'}],
    [{model_id:'N11',model:'H2C'},{}],
    [{model_id:'O1C2',modules:[{name:'ota',sn:'331TEST'}]},{serial:'331TEST'}],
    [{model_id:'C12',modules:[{name:'ota',sn:'331TEST'}]},{serial:'331TEST'}],
  ]) {
    assert.throws(() => check(fresh(raw,extra),req({model:'h2c',nozzleDiameters:[],verifyMaterials:false})),/contradictory/i,JSON.stringify(raw));
  }
  assert.throws(() => check(fresh({model_id:'N11-V2'})),/model|identity/i,'a subseries label is not substituted for the published model_id');
});
test('the P3C stays out of every printable model, limit and route table', async () => {
  const limits = await import('../../dist/safety/limits.js');
  const statusOnly = await import('../../dist/safety/status-only-models.js');
  assert.equal(limits.normalizeModel('p3c'),undefined);
  assert.equal(limits.normalizeModel('Bambu Lab P3C'),undefined);
  assert.equal(Object.hasOwn(limits.MACHINE_LIMITS,'p3c'),false);
  assert.equal(limits.DUAL_NOZZLE_MODELS.has('p3c'),false);
  assert.equal(limits.isDualNozzleModel('p3c'),false);
  assert.equal(safety.CANCELLED_JOB_MODELS.has('p3c'),false);
  assert.equal(Object.hasOwn(safety.MODEL_IDS,'N11'),false,'setup/discovery model ids stay bambu_model values');
  assert.equal(Object.hasOwn(safety.SERIAL_MODELS,'331'),false,'setup/discovery serial prefixes stay bambu_model values');
  for (const component of ['nozzle','bed','chamber']) {
    assert.throws(() => limits.validateTemperature(component,50,'p3c',['PLA']),/Unknown printer model/i);
  }
  assert.equal(statusOnly.statusOnlyModel('N11'),'p3c');
  assert.equal(statusOnly.statusOnlyModel('Bambu Lab P3C'),'p3c');
  assert.equal(statusOnly.statusOnlyModelFromSerial('331test'),'p3c');
  for (const other of ['O1C2','H2C','N6','C12','',undefined,'N11-V2']) assert.equal(statusOnly.statusOnlyModel(other),undefined,String(other));
  for (const serial of ['31BTEST','239TEST','20PTEST']) assert.equal(statusOnly.statusOnlyModelFromSerial(serial),undefined,serial);
});

// X1C firmware 01.12.00.00 printing from the external spool (AMS also attached) reports its one vir_slot as
// id 255 (ams_id 255, slot_id 0, also vt_tray.id 255) while ams.tray_now is 254.
const x1cSerial='00M000000000000';
const x1c=(vir_slot)=>fresh({model_id:'BL-P001',modules:[{name:'ota',sn:x1cSerial}],ams:{tray_now:'254'},
  vt_tray:{id:'255',tray_type:'TPU'},ams_id:255,slot_id:0,tray_id:254,vir_slot},{model:'X1C',serial:x1cSerial});
const x1cReq=(extra={})=>req({model:'x1c',materials:['TPU'],usedFilamentPositions:[0],requireLoadedFilament:true,...extra});
test('single-nozzle X1C accepts its one external slot reported as 255 for external spool 254', () => {
  const result=check(x1c([{id:'255',tray_type:'TPU',nozzle_temp_min:'200',nozzle_temp_max:'250'}]),x1cReq());
  assert.equal(result.model,'x1c');
  assert.deepEqual(result.filaments.map(({trayIndex,material})=>({trayIndex,material})),[{trayIndex:254,material:'TPU'}]);
  // The slot's reported material is still compared with the job.
  assert.throws(() => check(x1c([{id:'255',tray_type:'PLA'}]),x1cReq()),/PLA.*contradicts/);
  // Explicit tray 255 stays rejected on single-nozzle printers.
  assert.throws(() => check(x1c([{id:'255',tray_type:'TPU'}]),x1cReq({useAMS:true,amsMapping:[255],requireLoadedFilament:false})),/mapping/i);
});
test('single-nozzle X1C still rejects two external slot reports', () => {
  for(const slots of [[{id:'254',tray_type:'TPU'},{id:'255',tray_type:'TPU'}],[{id:'255',tray_type:'TPU'},{id:'255',tray_type:'TPU'}]]) {
    assert.throws(() => check(x1c(slots),x1cReq()),/External spool report is ambiguous/);
  }
});

test('mqttSignatureRequired reads raw.fun bit 29 (0x20000000) across 64-bit hex strings', () => {
  for (const [raw, expected] of [
    [undefined, undefined],
    [{}, undefined],
    [{ fun: '' }, undefined],
    [{ fun: '   ' }, undefined],
    [{ fun: 'not-hex' }, undefined],
    [{ fun: 0x20000000 }, undefined],
    [{ fun: '44029FD1B30F9CB7' }, true],
    [{ fun: '40029FD1930F9CB7' }, false],
    [{ fun: '3EC1AFFF9CFF' }, true],
    [{ fun: '3EC18FFF9CFF' }, false],
    [{ fun: ' 0x20000000 ' }, true],
    [{ fun: '0x0' }, false],
  ]) assert.equal(mqttSignatureRequired(raw), expected, JSON.stringify(raw));
});

test('Bambu getStatus surfaces mqttSignatureRequired only when raw.fun is a valid hex string', async () => {
  const makeStatus = async fun => {
    const printer = new EventEmitter();
    printer.data = { model: 'X2D', gcode_state: 'IDLE', ...(fun !== undefined ? { fun } : {}) };
    const impl = new BambuImplementation();
    impl.getPrinter = async () => printer;
    impl.printerStore.readStatus = async () => {};
    impl.printerStore.assertCurrent = () => {};
    impl.printerStore.observedAt = () => Date.UTC(2026, 11, 16, 12, 0, 0);
    return impl.getStatus('mock', '8883', '20PTEST:fake');
  };
  const cloudX2d = await makeStatus('44029FD1B30F9CB7');
  assert.equal(cloudX2d.mqttSignatureRequired, true);
  const devX2d = await makeStatus('40029FD1930F9CB7');
  assert.equal(devX2d.mqttSignatureRequired, false);
  const noFun = await makeStatus(undefined);
  assert.equal('mqttSignatureRequired' in noFun, false);
});

test('P2S hidden HMS notices pass only for verified 22E serials while foreign, documented, and fatal codes still block', () => {
  const hiddenCamera = { attr: 0x05000600, code: 0x00020070 };
  const hiddenWifi = { attr: 0x05000200, code: 0x0003000a };
  const p2s = hms => fresh({ model_id: undefined, modules: [{ name: 'ota', sn: '22ETEST' }], hms }, { serial: '22ETEST' });
  const p2sReq = req({ model: 'p2s', nozzleDiameters: [], verifyMaterials: false });
  assert.doesNotThrow(() => check(p2s([hiddenCamera, hiddenWifi]), p2sReq));
  assert.deepEqual(safety.hiddenHmsNotices(p2s([hiddenCamera, hiddenWifi]).raw, '22ETEST', 'p2s'), ['HMS 0500-0600-0002-0070', 'HMS 0500-0200-0003-000A']);
  assert.throws(() => check(p2s([{ attr: 0x05000600, code: 0x00020006 }]), p2sReq), /HMS 0500-0600-0002-0006/, 'H2C-hidden code stays blocked on P2S');
  assert.throws(() => check(p2s([{ attr: 0x05000100, code: 0x0002000b }]), p2sReq), /HMS 0500-0100-0002-000B/, 'X2D-hidden code stays blocked on P2S');
  assert.throws(() => check(p2s([{ attr: 0x05000600, code: 0x00010070 }]), p2sReq), /HMS 0500-0600-0001-0070/, 'fatal level stays blocked');
  assert.throws(() => check(p2s([{ attr: 0x05000600, code: 0x00020002 }]), p2sReq), /HMS 0500-0600-0002-0002/, 'documented fault stays blocked');
  assert.throws(() => check(fresh({ model_id: undefined, model: 'P2S', hms: [hiddenCamera] }, { serial: '22ETEST', observedSerial: '22ETEST' }), p2sReq), /HMS 0500-0600-0002-0070/, 'missing raw serial cannot downgrade');
  assert.throws(() => check(fresh({ hms: [hiddenCamera] })), /HMS 0500-0600-0002-0070/, 'P1S has no hidden table');
});
