// set_ams_slot's spool_name: a person's name for a spool, kept by the server only while the slot reports exactly the
// filament it was verified with. Mocked reports and a private folder; no printer is contacted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { trackedMkdtempSync } from "./support/temp.mjs";
import { buildAmsSlotPayload, buildAmsSlotRequest } from "../dist/ams-slot.js";
import { hasSpoolTag } from "../dist/counterpart/tray-presence.js";
import { beginSpoolDeclaration, manualSpoolName, observeSpoolReport, stampSpoolReport } from "../dist/counterpart/manual-spool.js";
import { inventorySpool, NO_COLOUR_NAMES, spoolIdentity } from "../dist/counterpart/spool-identity.js";
import { activeSpool } from "../dist/counterpart/active-filament.js";
import { BambuImplementation } from "../dist/printers/bambu.js";

process.env.BAMBU_RESUME_STATE_DIR = trackedMkdtempSync(path.join(os.tmpdir(), "manual-spool-"));
const store = () => path.join(process.env.BAMBU_RESUME_STATE_DIR, "manual-spools");
const files = () => fs.existsSync(store()) ? fs.readdirSync(store(), { recursive: true }).filter(name => /\.(json|tmp)$/.test(name)) : [];
const recordOf = serial => files().map(name => path.join(store(), name)).find(name => fs.readFileSync(name, "utf8").includes(`"${serial}"`));
let printers = 0;
/** A printer of its own per test, so one test's names are never another's. */
const newSerial = () => `01PSPOOL${++printers}`;

const NAME = "Polymaker Army Green, opened May";
const PLA = { filamentId: "GFL00", filamentType: "PLA", settingId: "GFSL19", tempLow: 190, tempHigh: 230 };
const SLOT = { ams_id: 0, tray_id: 2, color: "#808080" };
const FAST = { readBackMs: 60, readBackIntervalMs: 5 };
const OLD = { tray_info_idx: "GFA00", tray_type: "PLA", tray_color: "FFFFFFFF", nozzle_temp_min: "190", nozzle_temp_max: "230", tag_uid: "0000000000000000", tray_uuid: "0".repeat(32) };
const NEW = { ...OLD, tray_info_idx: "GFL00", tray_color: "808080FF" };
const tray = (fields = NEW) => ({ id: "2", ...fields });
const amsReport = (fields = NEW, bits = "f") => ({ tray_exist_bits: bits, ams: [{ id: "0", tray: [{ id: "0" }, { id: "1" }, tray(fields), { id: "3" }] }] });
const status = (raw, model = "P1S") => ({ connected: true, model, status: "IDLE", raw: { gcode_state: "IDLE", print_error: 0, hms: [], ...raw } });
const ams = (fields, bits) => status({ ams: amsReport(fields, bits) });
const request = (args = {}) => buildAmsSlotRequest({ ...SLOT, spool_name: NAME, ...args }, PLA);

async function declare(serial, reports, asked = request(), onPublish = () => {}) {
  const bambu = new BambuImplementation();
  const published = [];
  let reads = 0;
  bambu.getSafetyStatus = async () => reports[Math.min(reads++, reports.length - 1)];
  bambu.getPrinter = async () => ({ publish: async message => { published.push(message); await onPublish(); } });
  const result = await bambu.setAmsSlot("127.0.0.1", serial, "token", asked, FAST);
  return { result, published, reads };
}
/** A printer whose A3 has a verified name. */
async function named() {
  const serial = newSerial();
  const { result } = await declare(serial, [ams(OLD), ams()]);
  assert.equal(result.spool_name_saved, true, result.spool_name_note);
  return serial;
}
test("conflicting rows cannot display or erase the one confirmed manual name", async () => {
  const serial = await named();
  const conflicting = tray({...NEW, tag_uid:"0102030405060708"});
  for (const units of [
    [{id:0,tray:[conflicting,tray()]}],
    [{id:"0",tray:[conflicting]},{id:0,tray:[tray()]}],
  ]) {
    const obs = {serial,ams:{ams:units},unit:0,local:2,slot:2};
    assert.equal(spoolIdentity(conflicting,obs,NO_COLOUR_NAMES),undefined);
    assert.equal(nameOf(serial),NAME);
    assert.equal(inventorySpool(conflicting,obs),undefined);
  }
});

test("only one explicitly addressed tray can confirm or change a manual name", () => {
  const zero = request({tray_id:0}), tray0 = {id:"0", ...NEW};
  const report = (trays, id="0") => ({ams:{tray_exist_bits:"1", ams:[{id, tray:trays}]}});
  const confirm = (serial,raw) => {
    const saving = beginSpoolDeclaration(serial,zero,"P1S");
    try { return saving.remember(raw); } finally { saving.end(); }
  };
  for (const id of [null,"",undefined,"00",false]) {
    const serial = newSerial();
    const missing = {...tray0,id};
    assert.ok(confirm(serial,report([missing])));
    assert.ok(confirm(serial,{ams:{ams:[{id, tray:[tray0]}]}}));
    assert.ok(confirm(serial,report([tray0,tray0])));
    assert.equal(confirm(serial,report([missing,tray0])),undefined);
    assert.equal(manualSpoolName(serial,0,tray0,true),NAME);
    observeSpoolReport(serial,report([missing,{...tray0,tag_uid:"12345678"}]));
    assert.equal(manualSpoolName(serial,0,tray0,true),undefined);
  }
});

test("AMS HT B always identifies its own tray zero, even beside a placeholder", () => {
  for (const other of [{id:null},{id:"1",tray_type:"ABS"}]) {
    const raw = {ams:{tray_now:"129",ams:[{id:"129",tray:[other,{id:"0",...NEW}]}]}};
    for (const device of [undefined, {extruder:{state:0, info:[{id:0,snow:0x8101}]}}]) {
      const active = activeSpool({...raw,device},"P1S");
      assert.equal(active?.slot,"129");
      assert.equal(active?.material,"PLA");
      assert.equal(active?.label,"AMS HT B");
    }
  }
});

const nameOf = (serial, fields = NEW, present = true) => manualSpoolName(serial, 2, tray(fields), present);

test("spool_name is one line of 1 to 128 characters and never part of the command", () => {
  assert.equal(request({ spool_name: "  Army Green  " }).spoolName, "Army Green");
  assert.equal(request({ spool_name: "🟢".repeat(64) }).spoolName, "🟢".repeat(64));
  assert.throws(() => request({ spool_name: "🟢".repeat(65) }), /spool_name must/);
  for (const bad of ["", "   ", "a\nb", "a\n", "a\u2028b", "a\u0000", "x".repeat(129), 7, null, {}, ["a"]])
    assert.throws(() => request({ spool_name: bad }), /spool_name must be a single line of 1 to 128/, JSON.stringify(bad));
  assert.equal("spoolName" in buildAmsSlotRequest(SLOT, PLA), false);
  assert.throws(() => buildAmsSlotRequest({ ams_id: 0, tray_id: 2, clear: true, spool_name: NAME }), /do not also pass spool_name/);
  assert.deepEqual(buildAmsSlotPayload(request(), "P1S", "1"), buildAmsSlotPayload(buildAmsSlotRequest(SLOT, PLA), "P1S", "1"));
});

test("a verified name is saved privately, stays off the wire and costs no extra read", async () => {
  const serial = newSerial();
  const { result, published, reads } = await declare(serial, [ams(OLD), ams()]);
  assert.deepEqual([result.status, result.spool_name, result.spool_name_saved, result.spool_name_note], ["applied", NAME, true, undefined]);
  assert.equal(reads, 2);
  assert.equal(published.length, 1);
  assert.equal(JSON.stringify([published, result.requested]).includes("Army Green"), false);
  assert.equal(nameOf(serial), NAME);
  assert.equal(nameOf(` ${serial.toLowerCase()} `), NAME, "a serial is the same however it was typed");
  assert.equal(nameOf(newSerial()), undefined);
  assert.equal(manualSpoolName(serial, 3, tray(), true), undefined);
  for (const [printer, slot] of [[undefined, 2], ["", 2], [serial, NaN], [serial, -1], [serial, 2.5], [serial, "2"]])
    assert.equal(manualSpoolName(printer, slot, tray(), true), undefined);
  assert.equal(nameOf(serial), NAME, "an unusable question forgets nothing");
  const saved = recordOf(serial);
  assert.equal(saved.includes(serial), false, "the path shows no serial");
  if (process.platform !== "win32") assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
});

test("a progress update that only names the active slot cannot clear a saved name", async () => {
  const serial = await named();
  assert.deepEqual(activeSpool({ams:{tray_now: "2"}}, "P1S", serial), {slot:"2"});
  assert.equal(activeSpool({ams:{...amsReport(), tray_now:"2"}}, "P1S", serial).name, NAME);
  observeSpoolReport(serial, {ams:{tray_exist_bits:"b"}});
  assert.equal(nameOf(serial), undefined);
});

test("another server process reads the name after a restart, and forgets it for this one too", async () => {
  const serial = await named();
  const ask = fields => execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { manualSpoolName } from ${JSON.stringify(new URL("../dist/counterpart/manual-spool.js", import.meta.url).href)};
     process.stdout.write(String(manualSpoolName(${JSON.stringify(serial)}, 2, ${JSON.stringify(tray(fields))}, true)));`], { encoding: "utf8" });
  assert.equal(ask(NEW), NAME);
  assert.equal(ask(OLD), "undefined");
  assert.equal(nameOf(serial), undefined);
});

test("any change to what the slot reports forgets the name for good", async () => {
  const { nozzle_temp_max: _max, ...noMax } = NEW;
  const original = await named();
  for (const part of [noMax, {remain: 87}, {}, {state: 11}]) {
    const update = {ams:{...amsReport(part), tray_now:"2"}};
    observeSpoolReport(original, update);
    assert.equal(activeSpool(update, "P1S", original)?.name, undefined);
    assert.equal(nameOf(original), NAME, "an inconclusive update hides the name only for that report");
  }
  const changes = {
    product: { ...NEW, tray_info_idx: "GFL99" }, type: { ...NEW, tray_type: "PETG" }, colour: { ...NEW, tray_color: "808081FF" },
    alpha: { ...NEW, tray_color: "80808080" }, "dropped alpha": { ...NEW, tray_color: "808080" }, temperature: { ...NEW, nozzle_temp_max: "240" },
    cleared: {tray_info_idx:""}, "RFID tag": { ...NEW, tag_uid: "5A3B00C100000100" }, "tray UUID": { ...NEW, tray_uuid: "0".repeat(31) + "1" },
  };
  for (const [change, fields] of Object.entries(changes)) {
    const serial = await named();
    assert.equal(nameOf(serial, fields), undefined, change);
    assert.equal(nameOf(serial), undefined, `${change}: the old name must not return with the old settings`);
  }
  for (const [change, ...seen] of [["empty report", tray({}), undefined], ["removed", tray(), false], ["no tray", undefined, undefined]]) {
    const serial = await named();
    assert.equal(manualSpoolName(serial, 2, ...seen), undefined, change);
    assert.equal(nameOf(serial), undefined, change);
  }
  const serial = await named();
  assert.equal(manualSpoolName(serial, 2, tray({ ...NEW, tray_color: "808080ff", nozzle_temp_min: 190 })), NAME, "the same values in another notation, without a sensor");
});

test("only positive evidence is an RFID tag", () => {
  for (const none of [undefined, {}, { tag_uid: "" }, { tag_uid: "0000000000000000", tray_uuid: "0".repeat(32) }, { tag_uid: null }, { tag_uid: 5 }, { tag_uid: "N/A" }])
    assert.equal(hasSpoolTag(none), false, JSON.stringify(none));
  assert.equal(hasSpoolTag({ tag_uid: "0000000000000A00" }), true);
  assert.equal(hasSpoolTag({ tag_uid: "0000000000000000", tray_uuid: "1".padEnd(32, "0") }), true);
});

test("a name is saved only when one report proves the whole declaration", async () => {
  const reading = ams(); reading.raw.ams.tray_reading_bits = "4";
  const twice = ams(); twice.raw.ams.ams[0].tray.push(tray());
  for (const [reports, expected, why] of [
    [[ams(OLD)], "mismatch", /exactly the declared filament/],
    [[status({})], "unconfirmed", /exactly the declared filament/],
    [[ams(OLD), ams({ ...NEW, tray_color: "808080" })], "applied", /full colour/],
    [[ams(OLD), ams({ ...NEW, tray_color: "80808000" })], "applied", /full colour/],
    [[ams(OLD), twice], "unconfirmed", /exactly the declared filament/],
    [[ams(OLD), ams({ ...NEW, tag_uid: "5A3B00C100000100" })], "applied", /RFID tag/],
    [[ams(OLD), ams(NEW, "b")], "applied", /empty or still being read/],
    [[ams(OLD), reading], "applied", /empty or still being read/],
  ]) {
    const serial = newSerial(), before = files().length;
    const { result, published } = await declare(serial, reports);
    assert.equal(result.status, expected);
    assert.equal(result.spool_name_saved, false);
    assert.match(result.spool_name_note, why);
    assert.equal(published.length, 1);
    assert.equal(nameOf(serial), undefined);
    assert.equal(files().length, before, "nothing is left behind");
  }
});

test("a name can be given to a slot that already reports its filament", async () => {
  const serial = newSerial();
  const { result } = await declare(serial, [ams()]);
  assert.deepEqual([result.status, result.spool_name_saved, nameOf(serial)], ["unchanged", true, NAME]);
  await declare(serial, [ams()], request({ spool_name: "Second spool" }));
  assert.equal(nameOf(serial), "Second spool");
});

test("a sent command ends the slot's earlier name; a refused one keeps it", async () => {
  const kept = await named();
  await assert.rejects(declare(kept, [status({ ams: amsReport(), gcode_state: "RUNNING" })]), error => error.code === "printer-not-ready");
  assert.equal(nameOf(kept), NAME);

  const cleared = await named();
  const reset = { tray_info_idx: "", tray_type: "", tray_color: "00000000", nozzle_temp_min: "0", nozzle_temp_max: "0" };
  const { result } = await declare(cleared, [ams(), ams(reset)], buildAmsSlotRequest({ ams_id: 0, tray_id: 2, clear: true }));
  assert.equal("spool_name" in result, false);
  assert.equal(nameOf(cleared), undefined);

  const unnamed = await named();
  await declare(unnamed, [ams()], buildAmsSlotRequest(SLOT, PLA));
  assert.equal(nameOf(unnamed), undefined, "the same settings declared again are for another spool");

  const failed = await named(), before = files().length;
  await assert.rejects(declare(failed, [ams()], request(), () => { throw new Error("connection lost"); }), /connection lost/);
  assert.equal(nameOf(failed), undefined, "the command may have arrived");
  assert.equal(files().length, before - 1);
});

test("external spools: 254 on one nozzle however it is reported, and one name per nozzle on two", async () => {
  const external = args => request({ ams_id: undefined, tray_id: undefined, slot: "external", ...args });
  const single = newSerial();
  assert.equal((await declare(single, [status({ vir_slot: [{ ...NEW, id: "255" }] }, "X1C")], external())).result.spool_name_saved, true);
  assert.equal(manualSpoolName(single, 254, { ...NEW, id: "255" }), NAME);
  assert.equal(manualSpoolName(single, 255, { ...NEW, id: "255" }), undefined);
  observeSpoolReport(single, { vt_tray: { ...OLD, id: "254" } });
  assert.equal(manualSpoolName(single, 254, { ...NEW, id: "255" }), undefined);

  const dual = newSerial();
  const both = status({ vir_slot: [{ ...NEW, id: "255" }, { ...NEW, id: "254" }] }, "H2D");
  for (const [nozzle, slot] of [["main", 255], ["deputy", 254]]) {
    await declare(dual, [both], external({ nozzle, spool_name: nozzle }));
    assert.equal(manualSpoolName(dual, slot, NEW), nozzle);
  }
  assert.equal(manualSpoolName(dual, 255, OLD), undefined);
  assert.equal(manualSpoolName(dual, 254, NEW), "deputy");
});

test("a pushed report forgets a spool that was pulled out between two reads, but not one it leaves out", async () => {
  for (const [says, update, keeps] of [
    ["nothing about spools", { nozzle_temper: 30 }, true],
    ["the same spool", { ams: amsReport() }, true],
    ["another unit", { ams: { ams: [{ id: "1", tray: [{ id: "2", ...OLD }] }] } }, true],
    ["humidity only", { ams: { ams: [{ id: "0", humidity: "3" }], tray_exist_bits: "f" } }, true],
    ["one field of the same spool", { ams: { ams: [{ id: "0", tray: [{ id: "2", remain: 40 }] }] } }, true],
    ["an external spool", { vt_tray: { id: "254", ...OLD } }, true],
    ["an empty slot", { ams: amsReport(NEW, "b") }, false],
    ["an empty slot without its unit", { ams: { tray_exist_bits: "b" } }, false],
    ["the slot's ID alone", { ams: { ams: [{ id: "0", tray: [{ id: "2" }] }] } }, false],
    ["a slot being read", { ams: { ...amsReport(), tray_reading_bits: "4" } }, false],
    ["one changed field", { ams: { ams: [{ id: "0", tray: [{ id: "2", tray_color: "000000FF" }] }] } }, false],
    ["a tag", { ams: amsReport({ ...NEW, tag_uid: "5A3B00C100000100" }) }, false],
  ]) {
    const serial = await named();
    observeSpoolReport(serial, update);
    assert.equal(nameOf(serial), keeps ? NAME : undefined, says);
  }
});

test("reports that arrive while a declaration is under way", async () => {
  const settling = newSerial();
  const old = await declare(settling, [ams(OLD), ams()], request(), () => {
    observeSpoolReport(settling, { ams: amsReport(OLD) });
    assert.equal(nameOf(settling, OLD), undefined);
    assert.equal(nameOf(settling), undefined, "not shown before it is verified");
  });
  assert.equal(old.result.spool_name_saved, true, "the slot still showing its old filament is expected");

  const pulled = newSerial();
  const gone = await declare(pulled, [ams(OLD), ams()], request(), () => observeSpoolReport(pulled, { ams: amsReport(NEW, "b") }));
  assert.equal(gone.result.status, "applied");
  assert.match(gone.result.spool_name_note, /changed again/);
  assert.equal(nameOf(pulled), undefined);

  // Another server declares the same slot while this one waits for its read-back: only the later one's name counts.
  const shared = newSerial();
  const first = await declare(shared, [ams(OLD), ams()], request(), () => declare(shared.toLowerCase(), [ams()], request({ spool_name: "Later" })));
  assert.match(first.result.spool_name_note, /changed again/);
  assert.equal(nameOf(shared), "Later");
});

test("a fresh read that began before the declaration can't forget its name", async () => {
  const serial = newSerial();
  const printer = new EventEmitter();
  printer.publish = async () => {};
  const send = print => printer.emit("rawMessage", `device/${serial}/report`, Buffer.from(JSON.stringify({ print: { command: "push_status", ...print } })));
  const pause = () => new Promise(resolve => setTimeout(resolve, 5));
  const reader = new BambuImplementation();
  reader.getPrinter = async () => printer;
  const early = reader.getSafetyStatus("127.0.0.1", serial, "token");
  await pause();
  send({ printer_type: "C12", gcode_state: "IDLE", ams: amsReport(OLD) });
  assert.equal((await declare(serial, [ams(OLD), ams()])).result.spool_name_saved, true);
  send({ print_error: 0, hms: [] });
  const stale = (await early).raw.ams.ams[0].tray[2];
  assert.equal(stale.tray_info_idx, "GFA00");
  assert.equal(manualSpoolName(serial, 2, stale, true), undefined, "it doesn't get the new name either");
  assert.equal(nameOf(serial), NAME);

  await pause();
  const later = reader.getSafetyStatus("127.0.0.1", serial, "token");
  await pause();
  send({ printer_type: "C12", gcode_state: "IDLE", print_error: 0, hms: [], ams: amsReport(OLD) });
  assert.equal(manualSpoolName(serial, 2, (await later).raw.ams.ams[0].tray[2], true), undefined);
  assert.equal(nameOf(serial), undefined, "a read from after the declaration does");
});

test("a clock that moved back can't keep a wrong name alive", async () => {
  const serial = await named();
  const file = recordOf(serial);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), at: Date.now() + 3_600_000 }));
  const raw = { ams: amsReport(OLD) };
  stampSpoolReport(raw, Date.now());
  assert.equal(manualSpoolName(serial, 2, raw.ams.ams[0].tray[2], true), undefined);
  assert.equal(nameOf(serial), undefined);
});

test("a damaged or foreign record is no name", async () => {
  const serial = await named();
  const file = recordOf(serial);
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  const { spool } = record;
  const wrong = [{ version: 2 }, { serial: "01POTHER" }, { slot: 3 }, { model: "H2D", target: { kind: "external" } }, { target: { kind: "ams", amsId: 0, trayId: 1 } }, { target: null },
    { spool: null }, { spool: { ...spool, name: "a\nb" } }, { spool: { ...spool, identity: undefined } }, { spool: { ...spool, identity: { ...spool.identity, color: "808080" } } }];
  for (const bad of ["", "{", "null", "[]", ...wrong.map(change => JSON.stringify({ ...record, ...change }))]) {
    fs.writeFileSync(file, bad);
    assert.equal(nameOf(serial), undefined, bad);
    assert.doesNotThrow(() => observeSpoolReport(serial, { ams: amsReport() }), bad);
  }
  assert.equal((await declare(serial, [ams()])).result.spool_name_saved, true, "a new declaration replaces it");
});

test("a folder that can't be written changes nothing about the command", async t => {
  const folder = process.env.BAMBU_RESUME_STATE_DIR;
  t.after(() => { process.env.BAMBU_RESUME_STATE_DIR = folder; });
  const blocked = path.join(folder, "a-file");
  fs.writeFileSync(blocked, "");
  process.env.BAMBU_RESUME_STATE_DIR = blocked;
  const serial = newSerial();
  const { result, published } = await declare(serial, [ams(OLD), ams()]);
  assert.deepEqual([result.status, published.length, result.spool_name_saved], ["applied", 1, false]);
  assert.match(result.spool_name_note, /could not be saved/);
  assert.equal(nameOf(serial), undefined);
});

test("the printer connection checks saved names against every report it receives", async () => {
  const serial = await named();
  const reports = new BambuImplementation().printerStore;
  // As bambu-node reports it: the merged report, and what this message changed.
  let merged = {};
  const push = print => { merged = { ...merged, ...print }; reports.reportMerged("key", "127.0.0.1", serial, merged, { command: "push_status", ...print }); };
  push({ gcode_state: "IDLE", ams: amsReport() });
  push({ nozzle_temper: 25 });
  assert.equal(nameOf(serial), NAME);
  push({ ams: amsReport(NEW, "b") });
  push({ ams: amsReport() });
  assert.equal(nameOf(serial), undefined);
});
