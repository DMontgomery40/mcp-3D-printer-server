import test from "node:test";
import assert from "node:assert/strict";
import { trayPresent } from "../dist/counterpart/tray-presence.js";
import { proposeFilaments } from "../dist/counterpart/filaments.js";

const report = (unit, tray, mask, local) => ({
  tray_exist_bits: mask, ams: [{id: String(unit), tray_exist_bits: local, tray: [{id: String(tray)}]}],
});

test("presence agrees with dispatch on numeric masks, hexadecimal strings and HT's local slot", () => {
  for (const empty of [0, "0", "0x00", "0X00"]) {
    assert.equal(trayPresent(report(1, 0, empty), 1, 0), false);
    assert.equal(trayPresent(report(129, 0, "20000", empty), 129, 0), false);
    assert.equal(trayPresent(report(129, 0, empty, 1), 129, 0), true);
  }
  for (const set of [16, "10", "0x10", "0X10"])
    assert.equal(trayPresent(report(1, 0, set), 1, 0), true);
  assert.equal(trayPresent(report(129, 0, "20000"), 129, 0), true);
  assert.equal(trayPresent(report(32, 8, "1ff0000000"), 32, 8), true);
  assert.equal(trayPresent(report(32, 8, "ff0000000"), 32, 8), false);
  for (const unknown of [-1, 1.25, true, "bad data", null, undefined, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(trayPresent(report(1, 0, unknown), 1, 0), undefined);
  assert.equal(trayPresent(report(254, 0, "0"), 254, 0), undefined);
});

test("requested or sliced PETG with an unidentified colour is present and needs details", () => {
  const incomplete = [{slot: 3, label: "A4", material: "PETG", feed: "ams", filamentId: "GFG00"}];
  const pla = {slot: 0, label: "A1", feed: "ams", name: "Black PLA", colour: "#000000", material: "PLA",
    filamentId: "GFA00", profile: "/profiles/black.json", sliceable: true};
  for (const trays of [[], [pla]]) {
    for (const request of [{single:{material:"petg", feed:"ams"}, filaments:[]},
      {sliced:true, filaments:[{index:1, material:"PETG", colour:"#FA90CC"}]}]) {
      const result = proposeFilaments({...request, trays, incomplete});
      assert.equal(result.mapping, undefined);
      assert.equal(result.problems[0].code, "spool-unidentified");
      assert.match(result.problems[0].message, /A4/);
      assert.match(result.problems[0].message, /colour/);
    }
  }
  const external = proposeFilaments({single:{material:"petg", feed:"external"}, filaments:[], trays:[], incomplete});
  assert.equal(external.problems[0].code, "material-not-loaded");
});

test("a missing feed never borrows the problem of an unrelated spool", () => {
  const incomplete = [{slot: 3, label: "A4", material: "PETG", feed: "ams", filamentId: "GFG00"}];
  const trays = [{slot: 0, label: "A1", feed: "ams", name: "Black PLA", colour: "#000000", material: "PLA",
    filamentId: "GFA00", profile: "/profiles/black.json", sliceable: true}, {...incomplete[0], slot:2, label:"A3",
      colour:"#00FF00", name:"Green PETG", sliceable:false}];
  const reply = (feed, rows) => proposeFilaments({single:{feed}, filaments:[], trays:rows, incomplete});
  for (const rows of [trays, []])
    assert.equal(reply("external", rows).problems[0].code, "no-spools");
  const partial = reply("ams", []).problems[0];
  assert.equal(partial.code, "spool-unidentified");
  assert.match(partial.message, /A4/);
});

test("the painted material names an incomplete spool on this feed only", () => {
  const tray = {slot: 0, label: "A1", feed: "ams", name: "Black PLA", colour: "#000000", material: "PLA", filamentId: "GFA00", sliceable: true};
  const input = {sliced: true, trays: [tray], filaments: [{index: 1, material: "PLA", colour: "#000000"}],
    painted: [{index: 2, material: "PETG", colour: "#FEC600"}]};
  for (const feed of ["external", "ams"]) {
    const answer = proposeFilaments({...input, incomplete: [{slot: 3, label: "A4", material: "PETG", feed, filamentId: "GFG00"}]});
    assert.equal(answer.mapping, undefined);
    assert.equal(answer.problems[0].code, feed === "ams" ? "spool-unidentified" : "painted-material");
    if (feed === "ams") assert.match(answer.problems[0].message, /A4.*colour/);
  }
});
