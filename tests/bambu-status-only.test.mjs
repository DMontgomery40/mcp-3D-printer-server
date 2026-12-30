import assert from "node:assert/strict";
import { test } from "node:test";
import { BambuImplementation } from "../dist/printers/bambu.js";

// Synthetic reports: the H3C's model id N10 and serial prefix 32X come from Bambu Studio's resources/printers/N10.json.
test("printer status names an H3C by its reported model id, as a display name only", async () => {
  for (const [reportData, serial] of [[{ gcode_state: "IDLE" }, "32XTEST"], [{ gcode_state: "IDLE", model_id: "N10" }, "ZZZTEST"], [{ gcode_state: "IDLE", model: "H3C" }, "32XTEST"]]) {
    const bambu = new BambuImplementation();
    bambu.getPrinter = async () => ({ data: reportData, publish: async () => {} });
    const status = await bambu.getStatus("127.0.0.1", "8883", serial + ":TEST_TOKEN");
    assert.equal(status.model, "H3C");
  }
});

// Synthetic reports: the P3C's model id N11 and serial prefix 331 come from Bambu Studio's resources/printers/N11.json.
test("printer status names an P3C by its reported model id, as a display name only", async () => {
  for (const [reportData, serial] of [[{ gcode_state: "IDLE" }, "331TEST"], [{ gcode_state: "IDLE", model_id: "N11" }, "ZZZTEST"], [{ gcode_state: "IDLE", model: "P3C" }, "331TEST"]]) {
    const bambu = new BambuImplementation();
    bambu.getPrinter = async () => ({ data: reportData, publish: async () => {} });
    const status = await bambu.getStatus("127.0.0.1", "8883", serial + ":TEST_TOKEN");
    assert.equal(status.model, "P3C");
    assert.equal(status.toolRack, undefined, "a sparse P3C report without rack telemetry omits toolRack");
  }
});

// Ported from bambu-printer-mcp 1.1.124 (contributed by @Fzhiyu1 in bambu-printer-mcp#226). The live P3C report
// observed on 2026-12-20 contained seven device.nozzle.info entries, a calibrated B rack holder and a seven-tray
// AMS-B unit. Values below are sanitized data.
const P3C_NOZZLE_REPORT = {
  gcode_state: "IDLE", model_id: "N11",
  device: {
    holder: { stat: 0, info: 1, info2: 4069, pos: 2, job: 0, step: [0] },
    nozzle: {
      exist: (1 << 0) | (1 << 16) | (1 << 17) | (1 << 18) | (1 << 19) | (1 << 21) | (1 << 22),
      src_id: 20, tar_id: 20,
      info: [
        { id: 16, addr_id: 0, diameter: 0.4, temp: 38, stat: 160, snow: (33 << 8) | 0, type: "HS01", bind_ams: [33], sn: "P3C-N0", fila_id: "GFA20" },
        { id: 17, addr_id: 1, diameter: 0.4, temp: 38, stat: 160, snow: (33 << 8) | 1, type: "HS01", sn: "P3C-N1", fila_id: "GFA20" },
        { id: 18, addr_id: 2, diameter: 0.4, temp: 37, stat: 161, snow: (33 << 8) | 2, type: "HS01", sn: "P3C-N2", fila_id: "GFA20" },
        { id: 19, addr_id: 3, diameter: 0.4, temp: 37, stat: 161, snow: (33 << 8) | 3, type: "HS01", sn: "P3C-N3", fila_id: "GFA20" },
        { id: 0, addr_id: 4, diameter: 0.4, temp: 14418140, stat: 176, snow: (33 << 8) | 4, type: "HS01", sn: "P3C-N4", fila_id: "GFA20" },
        { id: 21, addr_id: 5, diameter: 0.4, temp: 37, stat: 1, snow: (250 << 8) | 255, type: "HT01", sn: "P3C-N5" },
        { id: 22, addr_id: 6, diameter: 0.4, temp: 37, stat: 1, snow: (249 << 8) | 255, type: "HS01", sn: "P3C-N6" },
      ],
    },
  },
  ams: { ams: [{ id: "33", info: "140001007", tray: [{}, {}, {}, {}, {}, {}, {}] }] },
};

test("printer status decodes the P3C seven-nozzle report through the shared read-only tool-rack decoder", async () => {
  const bambu = new BambuImplementation();
  bambu.getPrinter = async () => ({ data: P3C_NOZZLE_REPORT, publish: async () => {} });
  const { model, toolRack } = await bambu.getStatus("127.0.0.1", "8883", "331TEST:TEST_TOKEN");
  assert.equal(model, "P3C");
  assert.match(toolRack.source, /P3C.*DevNozzleSystem V2/);
  assert.deepEqual(toolRack.holder, { status: "idle", job: 0, steps: [0], type: "B", calibrated: true });
  assert.equal(toolRack.sourceId, 20);
  assert.equal(toolRack.targetId, 20);
  assert.equal(toolRack.nozzles.length, 7);
  assert.deepEqual(toolRack.nozzles[0], {
    id: 16, nozzleId: 0, onRack: true, addrId: 0, dockCalibrated: true, present: true,
    diameter: 0.4, type: "HS01", temperature: { actual: 38, target: 0 }, filamentLoaded: true,
    feedingSlot: { amsId: 33, slotId: 0 }, boundAms: [33], serial: "P3C-N0", filamentId: "GFA20",
  });
  assert.deepEqual(toolRack.nozzles[4], {
    id: 0, nozzleId: 0, onRack: false, addrId: 4, dockCalibrated: true, present: true,
    diameter: 0.4, type: "HS01", temperature: { actual: 220, target: 220 }, filamentLoaded: true,
    feedingSlot: { amsId: 33, slotId: 4 }, serial: "P3C-N4", filamentId: "GFA20",
  });
  assert.equal(toolRack.nozzles[5].type, "HT01");
  assert.equal(toolRack.nozzles[5].filamentLoaded, false);
  assert.equal(toolRack.nozzles[5].feedingSlot, undefined);
  assert.deepEqual(toolRack.rackAms, [{ id: "33", type: "AMS-B", trays: 7 }]);

  // The P3C stays status-only: a decoded rack never makes it a printable model.
  const { isStatusOnlyModel } = await import("../dist/safety/status-only-models.js");
  assert.equal(isStatusOnlyModel("N11"), true);
});

// Synthetic report shaped as Bambu Studio 02.09.01.70 parses it (DevNozzleRack/DevNozzleSystem/DevFilaSystem); no H3C
// report has been captured. info2 = calibrated (bit 0) | rack type A (bits 1-4 = 1) | docks 0 and 2 calibrated (bits 5, 7).
const H3C_RACK_REPORT = {
  gcode_state: "IDLE", model_id: "N10",
  device: {
    holder: { stat: 9, job: 1, step: [1, 2, "x"], info2: 1 | (1 << 1) | (1 << 5) | (1 << 7), pos: 2 },
    nozzle: { exist: (1 << 0) | (1 << 16), info: [
      { id: 0, addr_id: 2, diameter: 0.4, type: "HS01", temp: (220 << 16) | 215, stat: 1 << 5, snow: (6 << 8) | 3, bind_ams: [6, 99], sn: "NZ0", fila_id: "GFL99", color_m: "#FF0000FF" },
      { id: 16, addr_id: 0, diameter: "0.2", type: "HH01", temp: 0, stat: 0, snow: 0xffff },
      { id: 17, addr_id: 1, diameter: 0.6, stat: 2 << 6 },
      { addr_id: 4 },
      { id: "18", addr_id: 3 },
    ] },
  },
  ams: { ams: [ { id: "6", info: "e06", tray: [{ id: "0" }, { id: "1" }, { id: "2" }] }, { id: "0", info: "1001", tray: [{ id: "0" }] } ] },
};

test("printer status decodes an H3C's tool rack, nozzles and AMS-3H as Bambu Studio reads them", async () => {
  const bambu = new BambuImplementation();
  bambu.getPrinter = async () => ({ data: H3C_RACK_REPORT, publish: async () => {} });
  const { model, toolRack } = await bambu.getStatus("127.0.0.1", "8883", "32XTEST" + ":TEST_TOKEN");
  assert.equal(model, "H3C");
  assert.match(toolRack.source, /status fields compared with a live H3C report/);
  assert.deepEqual(toolRack.holder, { status: "pick-hotend", job: 1, steps: [1, 2], type: "A", calibrated: true },
    "a directly connected rack reports no position");
  assert.deepEqual(toolRack.nozzles, [
    { id: 0, nozzleId: 0, onRack: false, addrId: 2, dockCalibrated: true, present: true, diameter: 0.4, type: "HS01", temperature: { actual: 215, target: 220 },
      filamentLoaded: true, feedingSlot: { amsId: 6, slotId: 3 }, boundAms: [6], serial: "NZ0", filamentId: "GFL99", colour: "#FF0000FF" },
    { id: 16, nozzleId: 0, onRack: true, addrId: 0, dockCalibrated: true, present: true, diameter: 0.2, type: "HH01", temperature: { actual: 0, target: 0 }, filamentLoaded: false },
    { id: 17, nozzleId: 1, onRack: true, addrId: 1, dockCalibrated: false, present: false, diameter: 0.6, filamentLoaded: true },
  ], "entries without an integer id are skipped; a rack nozzle keeps its own id apart from its dock address; bound AMS ids the report doesn't list are dropped");
  assert.deepEqual(toolRack.rackAms, [{ id: "6", type: "AMS-3H", trays: 3 }], "only rack AMS units, with the trays they report");
});

test("tool-rack decoding keeps unknown values unknown and reads an AB rack's position", async () => {
  const { decodeToolRack } = await import("../dist/printers/tool-rack.js");
  assert.equal(decodeToolRack({ gcode_state: "IDLE" }), undefined);
  assert.equal(decodeToolRack(null), undefined);
  // Synthetic inputs below, shaped by Bambu Studio's parsers; none is a captured report.
  assert.deepEqual(decodeToolRack({ device: { holder: { stat: 99 } } }).holder,
    { status: "unknown", job: 0, steps: [], type: "unknown", calibrated: "unknown" });
  assert.deepEqual(decodeToolRack({ device: { holder: { stat: -1, info: 0, pos: 3 } } }).holder,
    { status: "unknown", job: 0, steps: [], type: "AB", calibrated: false, position: "centre" });
  assert.deepEqual(decodeToolRack({ device: { holder: { stat: "9", info2: "3" } } }).holder,
    { status: "unknown", job: 0, steps: [], type: "unknown", calibrated: "unknown" }, "numeric strings are not integers, as Studio's get<int> reads them");
  const undocumented = decodeToolRack({ device: { holder: { info2: 15 << 1, pos: 1 }, nozzle: { info: [{ id: 2, stat: 1 << 5 }] } } });
  assert.equal(undocumented.holder.type, "unknown", "an undocumented rack type stays unknown");
  assert.equal(Object.hasOwn(undocumented.holder, "position"), false, "Studio reads no position from a rack type above AB");
  assert.equal(undocumented.nozzles[0].filamentLoaded, true, "and reads filament presence as a directly connected rack");
  const sparse = decodeToolRack({ device: { nozzle: { info: [{ id: 1, stat: 1 << 5 }] } } });
  assert.equal(sparse.holder, undefined);
  assert.deepEqual(sparse.nozzles, [{ id: 1, nozzleId: 1, onRack: false }], "filament presence is read only on a directly connected rack");
  const virtualExternal = decodeToolRack({ device: { nozzle: { info: [{ id: 16, snow: (255 << 8) | 0 }] } } });
  assert.deepEqual(virtualExternal.nozzles[0].feedingSlot, { amsId: 255, slotId: 0 }, "AMS id 255 is a valid virtual external tray when slot 0 is reported");
  const wideId = decodeToolRack({ device: { holder: { info2: 0xffffffff }, nozzle: { exist: 0xffffffff, src_id: -1, tar_id: -1, info: [{ id: 32, addr_id: 27 }] } } });
  assert.equal(Object.hasOwn(wideId.nozzles[0], "present"), false, "presence bits above 31 are not inferred from a 32-bit field");
  assert.equal(Object.hasOwn(wideId.nozzles[0], "dockCalibrated"), false, "dock calibration bits above 31 are not inferred from a 32-bit field");
  assert.equal(Object.hasOwn(wideId, "sourceId"), false, "negative src_id sentinels are omitted");
  assert.equal(Object.hasOwn(wideId, "targetId"), false, "negative tar_id sentinels are omitted");
  assert.match(decodeToolRack({ device: { nozzle: { info: [{ id: 1 }] } } }).source, /H3C/, "the default decoder keeps the H3C source");
  assert.deepEqual(decodeToolRack({ ams: { ams: [{ id: "1", info: "zz" }, { info: "6", tray: [{}] }, { id: "2", info: "7", tray: [] }] } }).rackAms,
    [{ id: "2", type: "AMS-B", trays: 0 }], "a unit without an id is skipped");
});

test("printer status leaves other printers' reports without a toolRack, even with a rack", async () => {
  for (const reportData of [{ ...H3C_RACK_REPORT, model_id: "O1C2" }, { ...H3C_RACK_REPORT, model_id: "C12" }]) {
    const bambu = new BambuImplementation();
    bambu.getPrinter = async () => ({ data: reportData, publish: async () => {} });
    const status = await bambu.getStatus("127.0.0.1", "8883", "01PTEST" + ":TEST_TOKEN");
    assert.equal(Object.hasOwn(status, "toolRack"), false, reportData.model_id);
  }
});

test("a returned P1S model id takes precedence over a stale status-only serial for display", async () => {
  const printer = new BambuImplementation();
  printer.getPrinter = async () => ({data: {gcode_state:"IDLE", model_id:"C12", model:"H3C", device:{holder:{stat:9}}}, publish:async()=>{}});
  const status = await printer.getStatus("127.0.0.1", "8883", "32XTEST:TEST_TOKEN");
  assert.equal(status.model, "P1S");
  assert.equal(status.toolRack, undefined);
});

test("a returned device model and P2S id also take precedence over a stale monitoring serial for display", async () => {
  for (const [data, name] of [[{device:{devModel:"C12"}}, "P1S"], [{model_id:"N7"}, "P2S"], [{device:{dev_model:"N11"}}, "P3C"]]) {
    const printer = new BambuImplementation();
    printer.getPrinter = async () => ({data: {gcode_state:"IDLE", ...data}, publish:async()=>{}});
    const status = await printer.getStatus("127.0.0.1", "8883", "32XTEST:TEST_TOKEN");
    assert.equal(status.model, name);
    assert.equal(status.toolRack, undefined);
  }
});
