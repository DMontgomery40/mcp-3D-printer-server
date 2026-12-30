import assert from "node:assert/strict";
import {test} from "node:test";
import {writeFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {trackedMkdtempSync} from "./support/temp.mjs";
import {resolveStudioPrintOptions} from "../dist/studio-print-options.js";

// The project inventory may include spools assigned only to another plate.
const plate = {materials: ["PLA", "TPU", "TPU", "PLA"], filamentTypes: ["PLA", "TPU", "TPU", "PLA-AERO"],
  usedFilamentPositions: [1], filamentNozzleIndices: [0, 0, 0, 0]};

test("use Studio's flow default for the mapped plate, even in a mixed project", () => {
  for (const used of [[1], [1,2], [1,3], [3]]) {
    const selected = {...plate, usedFilamentPositions: used};
    const opts = resolveStudioPrintOptions("h3c", {}, {plate: selected, configPath: undefined});
    assert.equal(opts.task_flow_cali, false);
    assert.equal(opts.auto_flow_cali, 0);
    assert.equal(opts.values.flow_cali, "off");
    assert.equal(opts.sources.flow_cali, "studio-default");
  }
  // An unresolved or mixed set of selections is not an all-TPU plate.
  for (const used of [[], [0], [0,1], [1,8]]) {
    const opts = resolveStudioPrintOptions("h3c", {}, {plate: {...plate, usedFilamentPositions: used}, configPath: undefined});
    assert.equal(opts.auto_flow_cali, 2);
  }
});

test("remapping changes the default without overriding a deliberate choice or saving it globally", t => {
  const folder = trackedMkdtempSync(join(tmpdir(), "plate-flow-"));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const configPath = join(folder, "BambuStudio.conf");
  writeFileSync(configPath, JSON.stringify({N10: {flow_cali: "on"}}));
  const defaults = resolveStudioPrintOptions("h3c", {}, {configPath, plate});
  assert.equal(defaults.auto_flow_cali, 0);
  const alternate = resolveStudioPrintOptions("h3c", {}, {configPath, plate: {...plate, usedFilamentPositions: [0,1]}});
  assert.equal(alternate.values.flow_cali, "on");
  assert.equal(alternate.sources.flow_cali, "studio-config");
  for (const [caller, expected] of [[{flowCalibration: true}, 1], [{autoFlowCali: 2}, 2], [{flowCalibration: false}, 0]]) {
    const override = resolveStudioPrintOptions("h3c", caller, {configPath,plate});
    assert.equal(override.sources.flow_cali, "caller");
    assert.equal(override.auto_flow_cali, expected);
  }
});

test("only a shown option and matched material types change the flow default", () => {
  const forType = (model, type, projectType) => resolveStudioPrintOptions(model, {}, {
    configPath: undefined, plate: {materials: [type], usedFilamentPositions: [0],
      ...(projectType ? {projectFilaments: [{type:projectType}]} : {})},
  }).auto_flow_cali;
  assert.equal(forType("h3c","TPU285"), 0);
  assert.equal(forType("h3c","TPU for AMS"), 0);
  assert.equal(forType("h2d","PLA","PLA Aero"), 0);
  assert.equal(forType("h3c","PLA","AEROSPACE"), 2);
  assert.equal(forType("h3c","OUTPUT"), 2);
  assert.equal(forType("p1s","TPU"), 2);
  assert.equal(forType("unrecognized","TPU"), 2);
});
