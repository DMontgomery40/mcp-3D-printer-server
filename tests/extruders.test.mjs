import assert from "node:assert/strict";
import { test } from "node:test";
import { activeNozzleTemperature, nozzleTemperatures } from "../dist/printers/extruders.js";
import { BambuImplementation } from "../dist/printers/bambu.js";

// device.extruder payloads captured from an H2D (serial prefix 094, firmware 01.04.20.00, #212).
const IDLE_H2D = {
  info: [
    { filam_bak: [], hnow: 0, hpre: 0, htar: 0, id: 0, info: 1032, snow: 65535, spre: 65535, star: 65535, stat: 0, temp: 30, z_bias: 0 },
    { filam_bak: [], hnow: 1, hpre: 1, htar: 1, id: 1, info: 1054, snow: 65024, spre: 65024, star: 65024, stat: 393216, temp: 30, z_bias: 0 },
  ],
  state: 32770,
};
// Before layer 0 while extruder 0 was at 170 C / target 140 C and legacy nozzle_temper still read 32 / 0.
const PREPARE_H2D = {
  info: [
    { filam_bak: [], hnow: 0, hpre: 0, htar: 0, id: 0, info: 1134, snow: 0, spre: 0, star: 0, stat: 197376, temp: 9175210, z_bias: 0 },
    { filam_bak: [], hnow: 1, hpre: 1, htar: 1, id: 1, info: 1054, snow: 65024, spre: 65024, star: 65024, stat: 196608, temp: 32, z_bias: 0 },
  ],
  state: 2,
};
const report = (extruder) => ({ device: { extruder } });
const packed = (actual, target) => target * 65536 + actual;

test("an idle H2D report lists both nozzles, main first, with the right one active", () => {
  assert.deepEqual(nozzleTemperatures(report(IDLE_H2D)), [
    { id: 0, nozzle: "main", actual: 30, target: 0, active: true },
    { id: 1, nozzle: "deputy", actual: 30, target: 0, active: false },
  ]);
  assert.deepEqual(activeNozzleTemperature(report(IDLE_H2D)), { actual: 30, target: 0 });
});

test("real H2D preparation and printing packed temperatures decode current and target accurately", () => {
  assert.deepEqual(nozzleTemperatures(report(PREPARE_H2D)), [
    { id: 0, nozzle: "main", actual: 170, target: 140, active: true },
    { id: 1, nozzle: "deputy", actual: 32, target: 0, active: false },
  ]);
  assert.deepEqual(activeNozzleTemperature(report(PREPARE_H2D)), { actual: 170, target: 140 });

  // Layer 0 (14418135 = 220 << 16 | 215) and layer 1 (14418140 = 220 << 16 | 220) captures.
  const layer0 = { info: [{ id: 0, temp: 14418135 }, { id: 1, temp: 33 }], state: 2 };
  assert.deepEqual(nozzleTemperatures(report(layer0)), [
    { id: 0, nozzle: "main", actual: 215, target: 220, active: true },
    { id: 1, nozzle: "deputy", actual: 33, target: 0, active: false },
  ]);
  const layer1 = { info: [{ id: 0, temp: 14418140 }, { id: 1, temp: 33 }], state: 2 };
  assert.deepEqual(activeNozzleTemperature(report(layer1)), { actual: 220, target: 220 });
});

test("packed temperatures split into current and target, and state bits 4-7 name the active nozzle", () => {
  const heating = { info: [{ id: 0, temp: packed(215, 220) }, { id: 1, temp: packed(38, 0) }], state: 0x8012 };
  assert.deepEqual(nozzleTemperatures(report(heating)), [
    { id: 0, nozzle: "main", actual: 215, target: 220, active: false },
    { id: 1, nozzle: "deputy", actual: 38, target: 0, active: true },
  ]);
  assert.deepEqual(activeNozzleTemperature(report(heating)), { actual: 38, target: 0 });
});

test("the main nozzle comes first whatever order the firmware reports, and numeric strings are read", () => {
  const reversed = { info: [{ id: "1", temp: String(packed(250, 260)) }, { id: 0, temp: 27 }], state: "2" };
  assert.deepEqual(nozzleTemperatures(report(reversed)), [
    { id: 0, nozzle: "main", actual: 27, target: 0, active: true },
    { id: 1, nozzle: "deputy", actual: 250, target: 260, active: false },
  ]);
  assert.deepEqual(activeNozzleTemperature(report(reversed)), { actual: 27, target: 0 });
});

test("an active id outside 0..1 marks neither nozzle active and leaves activeNozzleTemperature undefined", () => {
  const noneActive = { info: [{ id: 0, temp: 30 }, { id: 1, temp: 31 }], state: 0x80f2 };
  assert.deepEqual(nozzleTemperatures(report(noneActive)), [
    { id: 0, nozzle: "main", actual: 30, target: 0, active: false },
    { id: 1, nozzle: "deputy", actual: 31, target: 0, active: false },
  ]);
  assert.equal(activeNozzleTemperature(report(noneActive)), undefined);
});

for (const [name, raw] of [
  ["no report", undefined],
  ["no extruder block", { nozzle_temper: 30 }],
  ["a single-nozzle report", report({ info: [{ id: 0, temp: 30 }], state: 1 })],
  ["a third extruder", report({ info: [{ id: 0, temp: 30 }, { id: 1, temp: 30 }, { id: 2, temp: 30 }], state: 3 })],
  ["an extruder id other than 0 or 1", report({ info: [{ id: 0, temp: 30 }, { id: 2, temp: 30 }], state: 2 })],
  ["a repeated extruder id", report({ info: [{ id: 1, temp: 30 }, { id: 1, temp: 31 }], state: 2 })],
  ["a missing temperature", report({ info: [{ id: 0, temp: 30 }, { id: 1 }], state: 2 })],
  ["a fractional temperature", report({ info: [{ id: 0, temp: 30.5 }, { id: 1, temp: 30 }], state: 2 })],
  ["a negative temperature", report({ info: [{ id: 0, temp: -1 }, { id: 1, temp: 30 }], state: 2 })],
  ["a temperature wider than 32 bits", report({ info: [{ id: 0, temp: 2 ** 32 }, { id: 1, temp: 30 }], state: 2 })],
  ["a missing state", report({ info: [{ id: 0, temp: 30 }, { id: 1, temp: 30 }] })],
  ["a state wider than 32 bits", report({ info: [{ id: 0, temp: 30 }, { id: 1, temp: 30 }], state: 2 ** 32 })],
  ["info that is not a list", report({ info: { id: 0, temp: 30 }, state: 2 })],
  ["null entries in info", report({ info: [null, { id: 1, temp: 30 }], state: 2 })],
]) {
  test(`${name} gives no nozzle list rather than a partial or guessed one`, () => {
    assert.equal(nozzleTemperatures(raw), undefined);
  });
}

test("activeNozzleTemperature refuses ambiguous duplicate ids and invalid packed temps", () => {
  assert.equal(activeNozzleTemperature(report({ info: [{ id: 0, temp: 30 }, { id: 0, temp: 40 }], state: 2 })), undefined);
  assert.equal(activeNozzleTemperature(report({ info: [{ id: 0, temp: -1 }], state: 1 })), undefined);
  assert.equal(activeNozzleTemperature(report({ info: [{ id: 0, temp: 30 }], state: -1 })), undefined);
  assert.deepEqual(activeNozzleTemperature(report({ info: [{ id: 0, temp: packed(215, 220) }], state: 1 })), { actual: 215, target: 220 });
});

// ---- status integration ----

async function status(data) {
  const bambu = new BambuImplementation();
  bambu.getPrinter = async () => ({ data, publish: async () => {} });
  return bambu.getStatus("127.0.0.1", "990", "094TEST:TEST_TOKEN");
}

test("printer status adds both nozzles for an H2D and follows the active extruder when legacy fields lag", async () => {
  const idle = await status({ gcode_state: "FINISH", nozzle_temper: 30, nozzle_target_temper: 0, device: { extruder: IDLE_H2D } });
  assert.deepEqual(idle.temperatures.nozzle, { actual: 30, target: 0 });
  assert.deepEqual(idle.temperatures.nozzles, [
    { id: 0, nozzle: "main", actual: 30, target: 0, active: true },
    { id: 1, nozzle: "deputy", actual: 30, target: 0, active: false },
  ]);

  // Real H2D capture: legacy nozzle_temper/nozzle_target_temper still read 32 / 0 while extruder 0 was at 170 / 140.
  const preparing = await status({ gcode_state: "PREPARE", nozzle_temper: 32, nozzle_target_temper: 0, device: { extruder: PREPARE_H2D } });
  assert.deepEqual(preparing.temperatures.nozzle, { actual: 170, target: 140 });
  assert.deepEqual(preparing.temperatures.nozzles, [
    { id: 0, nozzle: "main", actual: 170, target: 140, active: true },
    { id: 1, nozzle: "deputy", actual: 32, target: 0, active: false },
  ]);
});

test("printer status prefers a zero packed active nozzle reading over legacy fields, and falls back when extruder data is absent or invalid", async () => {
  const zeroPacked = await status({
    gcode_state: "IDLE",
    nozzle_temper: 35,
    nozzle_target_temper: 200,
    device: { extruder: { info: [{ id: 0, temp: 0 }], state: 1 } },
  });
  assert.deepEqual(zeroPacked.temperatures.nozzle, { actual: 0, target: 0 });
  assert.equal(Object.hasOwn(zeroPacked.temperatures, "nozzles"), false);

  const fallback = await status({
    gcode_state: "IDLE",
    nozzle_temper: 27,
    nozzle_target_temper: 0,
    device: { extruder: { info: [{ id: 0, temp: -1 }, { id: 1, temp: 30 }], state: 2 } },
  });
  assert.deepEqual(fallback.temperatures.nozzle, { actual: 27, target: 0 });
  assert.equal(Object.hasOwn(fallback.temperatures, "nozzles"), false);
});

test("printer status of a single-nozzle printer has no nozzles key", async () => {
  const result = await status({ gcode_state: "IDLE", nozzle_temper: 27, nozzle_target_temper: 0 });
  assert.deepEqual(result.temperatures.nozzle, { actual: 27, target: 0 });
  assert.equal(Object.hasOwn(result.temperatures, "nozzles"), false);
});
