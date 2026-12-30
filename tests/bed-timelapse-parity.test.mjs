import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { inspectPrintFile } from "../dist/safety/print-file.js";
import { BAMBU_CLI_BED_TYPES } from "../dist/slicer/bambu-cli.js";
import { resolveTimelapse } from "../dist/printers/bambu.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp3d-bed-timelapse-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

async function buildMinimal3mf(dir, name, { currBedType, plateBedType }) {
  const zip = new JSZip();
  zip.file(
    "Metadata/project_settings.config",
    JSON.stringify({
      printer_model: "Bambu Lab P1S",
      nozzle_diameter: ["0.4"],
      filament_type: ["PLA"],
      curr_bed_type: currBedType,
      printable_area: ["0x0", "256x0", "256x256", "0x256"],
      printable_height: "256",
    })
  );
  zip.file(
    "Metadata/plate_1.json",
    JSON.stringify({
      bed_type: plateBedType,
      filament_ids: [0],
      bbox_all: [10, 10, 50, 50],
    })
  );
  zip.file(
    "Metadata/plate_1.gcode",
    [
      "; printer_model = Bambu Lab P1S",
      "; nozzle_diameter = 0.4",
      "; filament_type = PLA",
      "; filament_colour = #FFFFFF",
      `; curr_bed_type = ${currBedType}`,
      "M104 S200",
      "M140 S55",
      "G28",
      "G1 X20 Y20 Z0.2 E1",
      "M104 S0",
      "M140 S0",
    ].join("\n")
  );
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, await zip.generateAsync({ type: "nodebuffer" }));
  return filePath;
}

test("3d_effect_plate is accepted by inspectPrintFile and mapped for Bambu Studio CLI", async () => {
  assert.equal(BAMBU_CLI_BED_TYPES["3d_effect_plate"], "3D Effect Plate");
  await withTempDir(async dir => {
    const filePath = await buildMinimal3mf(dir, "effect.3mf", {
      currBedType: "3D Effect Plate",
      plateBedType: "3d_effect_plate",
    });
    const inspected = await inspectPrintFile(filePath, {
      model: "p1s",
      plateIndex: 0,
      bedType: "3d_effect_plate",
      bedTypeSource: "bed_type argument",
    });
    assert.equal(inspected.bedType, "3d_effect_plate");
  });
});

test("bed_type mismatch error identifies file plate and whether the expected plate came from default", async () => {
  await withTempDir(async dir => {
    const hotFile = await buildMinimal3mf(dir, "hot.3mf", {
      currBedType: "High Temp Plate",
      plateBedType: "hot_plate",
    });
    await assert.rejects(
      inspectPrintFile(hotFile, {
        model: "p1s",
        plateIndex: 0,
        bedType: "textured_plate",
        bedTypeSource: "default",
      }),
      /default \(textured_plate\) contradicts the sliced file \(hot_plate\); pass bed_type: "hot_plate"/
    );

    const customFile = await buildMinimal3mf(dir, "satin.3mf", {
      currBedType: "Satin Plate",
      plateBedType: "satin_plate",
    });
    await assert.rejects(
      inspectPrintFile(customFile, {
        model: "p1s",
        plateIndex: 0,
        bedType: "textured_plate",
        bedTypeSource: "default",
      }),
      err => /contradicts the sliced file \(satin plate\); re-slice with the intended bed/.test(err.message) && !/pass bed_type:/.test(err.message)
    );
  });
});

test("resolveTimelapse honors explicit argument over BAMBU_DEFAULT_TIMELAPSE and rejects invalid env", () => {
  assert.equal(resolveTimelapse(undefined, {}), false);
  assert.equal(resolveTimelapse(undefined, { BAMBU_DEFAULT_TIMELAPSE: "true" }), true);
  assert.equal(resolveTimelapse(false, { BAMBU_DEFAULT_TIMELAPSE: "true" }), false);
  assert.equal(resolveTimelapse(true, { BAMBU_DEFAULT_TIMELAPSE: "false" }), true);
  assert.throws(() => resolveTimelapse("true", {}), /timelapse must be a boolean/);
  assert.throws(() => resolveTimelapse(undefined, { BAMBU_DEFAULT_TIMELAPSE: "invalid" }), /Invalid BAMBU_DEFAULT_TIMELAPSE/);
});
