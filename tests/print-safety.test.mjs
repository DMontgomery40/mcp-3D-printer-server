import {trackedMkdtemp} from './support/temp.mjs';
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const serial = "01PTESTSAFETY";

// Every server runs from an empty directory with every printer variable set
// explicitly, so a developer .env (which may name a real printer) is never read.
async function server(t, env = {}, { preload, elicitation } = {}) {
  const cwd = await trackedMkdtemp(path.join(os.tmpdir(), "print-safety-cwd-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const client = new Client({ name: "print-safety-test", version: "1" }, elicitation ? { capabilities: { elicitation: { form: {} } } } : undefined);
  if (elicitation) client.setRequestHandler(ElicitRequestSchema, elicitation);
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [...(preload ? ["--import", preload] : []), path.join(root, "dist/index.js")], cwd,
    env: {
      ...process.env, MCP_TRANSPORT: "stdio", PRINTER_TYPE: "bambu", PRINTER_HOST: "127.0.0.1", API_KEY: "",
      BAMBU_MODEL: "", BAMBU_SERIAL: "", BAMBU_TOKEN: "", PRINT_CONFIRMATION_TIMEOUT_MS: "", BAMBU_DISPATCH_CHECK_MS: "0",
      PRINTER_MAX_NOZZLE_TEMP: "", PRINTER_MAX_BED_TEMP: "", PRINTER_MAX_CHAMBER_TEMP: "", ...env,
    },
    stderr: "pipe",
  }));
  return client;
}

/** Replaces every Bambu transport boundary in the server process and records attempts. */
async function bambuBoundaries(t, { status = {}, slice, afterPublish, nativeResult } = {}) {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "bambu-boundaries-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const eventsPath = path.join(dir, "events.jsonl");
  const preload = path.join(dir, "boundaries.mjs");
  const href = (file) => JSON.stringify(pathToFileURL(path.join(root, file)).href);
  await fs.writeFile(preload, `
    import fs from "node:fs";
    import { BambuImplementation } from ${href("dist/printers/bambu.js")};
    import { STLManipulator } from ${href("dist/stl/stl-manipulator.js")};
    import { SlicerError } from ${href("dist/slicer/slicer-error.js")};
    import { SlicerStalled } from ${href("dist/refusal.js")};
    const log = (event) => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(event) + "\\n");
    BambuImplementation.prototype.ftpUpload = async (_host, _token, file, remote) => log({ action: "upload", remote, bytes: fs.readFileSync(file).toString("base64") });
    BambuImplementation.prototype.ftpDownload = async () => { throw new Error("Remote artifact unavailable for inspection"); };
    BambuImplementation.prototype.getStatus = async () => { throw new Error("unexpected display status read in test"); };
    let published = false;
    const listeners = new Set();
    BambuImplementation.prototype.getPrinter = async () => ({
      on: (event, listener) => { if (event === "rawMessage") listeners.add(listener); },
      off: (event, listener) => listeners.delete(listener),
      publish: async (payload) => {
        published = true;
        log({ action: "publish", payload });
        const pushed = ${JSON.stringify(afterPublish ?? null)};
        // Like the printer, push only the changed fields after a command.
        if (pushed && Object.keys(pushed).length) setTimeout(() => {
          for (const listener of listeners) listener("device/${serial}/report", Buffer.from(JSON.stringify({ print: { command: "push_status", ...pushed } })));
        }, 50);
      },
    });
    BambuImplementation.prototype.getSafetyStatus = async () => {
      log({ action: "status" });
      const now = Date.now();
      return { connected: true, model: "p1s", status: "IDLE", serial: ${JSON.stringify(serial)},
        raw: { model: "p1s", gcode_state: "IDLE", nozzle_diameter: "0.4", print_error: 0, hms: [], ...${JSON.stringify(status)},
          ...(published ? ${JSON.stringify(afterPublish ?? {})} : {}) },
        observation: { source: "mqtt", requestedAt: now, receivedAt: now, identitySource: "report" } };
    };
    STLManipulator.prototype.sliceSTLWithResult = async (input, ...rest) => {
      log({ action: "slice", input, bambuOptions: rest[6] ?? null });
      ${slice === "fail" ? 'throw new Error("Simulated slicer failure");'
        : slice === "slicer-error" ? 'throw new SlicerError("execution", "BambuStudio exited with code 206", { slicerType: "bambustudio", exitCode: 206 });'
        : slice === "aborted" ? 'throw new DOMException("Slice preparation cancelled", "AbortError");'
        : slice === "stalled" ? 'throw new SlicerStalled("Bambu Studio stopped slicing; nothing was sent to the printer.");'
        : `return {path:${JSON.stringify(slice ?? "")} || input,slicer_result:${JSON.stringify(nativeResult)}};`}
    };
  `);
  const events = async () => (await fs.readFile(eventsPath, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { preload, events };
}

async function bambuProject(t, { gcode = "M104 S220\nM140 S60\nG1 X10 Y10 Z1\n", plateEntry = "Metadata/plate_1.gcode", name = "job.3mf" } = {}) {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "bambu-project-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  const zip = new JSZip();
  zip.file("3D/3dmodel.model", '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices/><triangles/></mesh></object></resources><build><item objectid="1"/></build></model>');
  if (plateEntry) zip.file(plateEntry, `; printer_model = Bambu Lab P1S\n; nozzle_diameter = 0.4\n; filament_type = PLA\n; curr_bed_type = Textured PEI Plate\n${gcode}`);
  zip.file("Metadata/plate_1.json", JSON.stringify({ filament_ids: [0] }));
  await fs.writeFile(file, await zip.generateAsync({ type: "nodebuffer" }));
  return file;
}

const errorText = (result) => result.content.map((item) => item.text ?? "").join(" ");
const accept = async () => ({ action: "accept", content: { confirmed: true } });
const decline = async () => ({ action: "decline" });
const bambuEnv = { BAMBU_SERIAL: serial, BAMBU_TOKEN: "TEST_TOKEN", BAMBU_MODEL: "p1s" };

test("all raw Bambu print entrypoints require a valid model before upload or MQTT", async (t) => {
  const client = await server(t);
  const tools = (await client.listTools()).tools;
  for (const name of ["start_print", "upload_gcode"]) {
    assert.ok(tools.find((tool) => tool.name === name).inputSchema.properties.bambu_model);
    for (const model of [undefined, "unknown-machine"]) {
      const result = await client.callTool({ name, arguments: {
        filename: "safety-test.gcode", ...(name === "upload_gcode" ? { gcode: "G28", print: true } : {}),
        ...(model === undefined ? {} : { bambu_model: model }),
      } });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /model/i);
      assert.doesNotMatch(result.content[0].text.split("\nSuggestion:")[0], /credentials|connect|ECONNREFUSED/i);
    }
    const validModel = await client.callTool({ name, arguments: {
      filename: "safety-test.gcode", bambu_model: "p1s",
      ...(name === "upload_gcode" ? { gcode: "G28", print: true } : {}),
    } });
    assert.equal(validModel.isError, true);
    assert.match(validModel.content[0].text, /credentials/i);
  }
  const uploadOnly = await client.callTool({ name: "upload_gcode", arguments: { filename: "test.gcode", gcode: "G28", print: false } });
  assert.match(uploadOnly.content[0].text, /credentials/i);
});

test("inline upload filenames cannot overwrite or delete files outside the scratch directory", async (t) => {
  const directory = await trackedMkdtemp(path.join(os.tmpdir(), "printer-upload-safety-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sentinel = path.join(directory, "keep.gcode");
  await fs.writeFile(sentinel, "user content");
  const temp = path.join(directory, "scratch");
  const client = await server(t, { TEMP_DIR: temp });
  const result = await client.callTool({ name: "upload_gcode", arguments: {
    filename: "../keep.gcode", gcode: "G28", print: false,
  } });
  assert.equal(result.isError, true); // Empty credentials prevent all hardware access.
  assert.equal(await fs.readFile(sentinel, "utf8"), "user content");
  assert.deepEqual(await fs.readdir(temp), []);
});

test("concurrent inline multipart uploads retain distinct requested filenames and bytes", async (t) => {
  const uploads = [];
  const http = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    uploads.push(Buffer.concat(chunks).toString());
    response.writeHead(201, { "Content-Type": "application/json" });
    response.end('{"done":true}');
  });
  t.after(() => new Promise((resolve) => http.close(resolve)));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const client = await server(t);
  const names = ["one.gcode", "two.gcode"];
  const results = await Promise.all(names.map((filename, i) => client.callTool({ name: "upload_gcode", arguments: {
    type: "octoprint", host: "127.0.0.1", port: String(http.address().port),
    filename, gcode: `G28\n; unique-${i}`, print: false,
  } })));
  for (const result of results) assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(uploads.length, 2);
  for (const [i, filename] of names.entries()) {
    const upload = uploads.find((body) => body.includes(`filename="${filename}"`));
    assert.ok(upload, `file part must carry ${filename}`);
    assert.ok(upload.includes(`unique-${i}`));
  }
});

test("set_printer_temperature rejects nonfinite and string targets before any printer connection", async (t) => {
  const { preload, events } = await bambuBoundaries(t);
  const client = await server(t, bambuEnv, { preload, elicitation: accept });
  for (const temperature of ["not-a-number", "220", -1, null, { value: 220 }]) {
    const result = await client.callTool({ name: "set_printer_temperature", arguments: { component: "nozzle", temperature, material: "PLA" } });
    assert.equal(result.isError, true, JSON.stringify(temperature));
    assert.match(errorText(result), /finite|temperature/i);
  }
  const overBed = await client.callTool({ name: "set_printer_temperature", arguments: { component: "bed", temperature: 300 } });
  assert.match(errorText(overBed), /exceeds the 100 C hardware limit/);
  const noMaterial = await client.callTool({ name: "set_printer_temperature", arguments: { component: "nozzle", temperature: 220 } });
  assert.match(errorText(noMaterial), /material/i);
  assert.deepEqual(await events(), [], "no status read, connection or publish may happen");

  const off = await client.callTool({ name: "set_printer_temperature", arguments: { component: "nozzle", temperature: 0 } });
  assert.notEqual(off.isError, true, errorText(off));
  assert.deepEqual((await events()).map(({ action }) => action), ["publish"], "heater-off is never gated");
});

test("print_3mf starts without a server prompt, with or without elicitation support", async (t) => {
  const file = await bambuProject(t);
  for (const [name, options, extraEnv] of [
    ["client with elicitation", { elicitation: true }, {}],
    ["client that declines every prompt", { elicitation: decline }, {}],
    ["client without elicitation support", {}, {}],
    ["removed confirmation settings are ignored", {}, { PRINT_REQUIRE_CONFIRMATION: "1", BAMBU_REQUIRE_CONFIRMATION: "1" }],
  ]) {
    await t.test(name, async (t) => {
      const prompts = [];
      const elicitation = options.elicitation
        ? async (request) => { prompts.push(request.params.message); return options.elicitation === true ? accept() : options.elicitation(); }
        : undefined;
      const { preload, events } = await bambuBoundaries(t);
      const client = await server(t, { ...bambuEnv, ...extraEnv }, { preload, elicitation });
      const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } });
      assert.notEqual(result.isError, true, errorText(result));
      assert.deepEqual((await events()).map(({ action }) => action), ["status", "status", "upload", "status", "publish"]);
      assert.deepEqual(prompts, [], "no confirmation or bed-clearance prompt");
    });
  }
});

test("prompts that remain wait for a slow human and report a timeout as a timeout", async () => {
  const { confirmationTimeoutMs, confirmationTimedOut } = await import(pathToFileURL(path.join(root, "dist/safety/confirmation.js")).href);
  const saved = process.env.PRINT_CONFIRMATION_TIMEOUT_MS;
  try {
    delete process.env.PRINT_CONFIRMATION_TIMEOUT_MS;
    assert.equal(confirmationTimeoutMs(), 600_000, "default must outlast the SDK's 60 s request timeout");
    process.env.PRINT_CONFIRMATION_TIMEOUT_MS = "1000";
    assert.equal(confirmationTimeoutMs(), 1000);
    process.env.PRINT_CONFIRMATION_TIMEOUT_MS = "999";
    assert.equal(confirmationTimeoutMs(), 600_000, "out-of-range values fall back to the default");
  } finally {
    if (saved === undefined) delete process.env.PRINT_CONFIRMATION_TIMEOUT_MS;
    else process.env.PRINT_CONFIRMATION_TIMEOUT_MS = saved;
  }
  assert.match(confirmationTimedOut(1000), /No confirmation was received within 1 seconds; nothing was sent/);
  assert.doesNotMatch(confirmationTimedOut(1000), /elicitation support|REQUIRE_CONFIRMATION/);
});

test("print_3mf never uploads the original project when auto-slicing fails or the selected plate is missing", async (t) => {
  for (const [name, fileOptions, slice, error] of [
    ["slicer failure", { plateEntry: null }, "fail", /Auto-slicing failed; nothing was uploaded or started: Simulated slicer failure/],
    ["stray non-plate G-code", { plateEntry: "Metadata/other.gcode" }, "fail", /Auto-slicing failed/],
    ["slicer output without the selected plate", { plateEntry: "Metadata/plate_2.gcode" }, undefined, /selected plate 1 has no printable/],
  ]) {
    await t.test(name, async (t) => {
      const file = await bambuProject(t, fileOptions);
      const { preload, events } = await bambuBoundaries(t, { slice });
      const client = await server(t, bambuEnv, { preload, elicitation: accept });
      const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } });
      assert.equal(result.isError, true);
      assert.match(errorText(result), error);
      assert.deepEqual((await events()).filter(({ action }) => action !== "slice"), [], "nothing may reach the printer");
    });
  }
});

test("print_3mf reports cancellation even when its message is read-only", async t => {
  const file = await bambuProject(t, { plateEntry: null });
  const { preload, events } = await bambuBoundaries(t, { slice: "aborted" });
  const client = await server(t, bambuEnv, { preload, elicitation: accept });
  const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /Slice preparation cancelled/);
  assert.equal(result.structuredContent?.printOutcome, "not-sent");
  assert.deepEqual((await events()).filter(({ action }) => action !== "slice"), []);
});

test("print_3mf auto-slice failures keep slicer advice instead of printer-connectivity advice", async (t) => {
  const file = await bambuProject(t, { plateEntry: null });
  const { preload, events } = await bambuBoundaries(t, { slice: "slicer-error" });
  const client = await server(t, bambuEnv, { preload, elicitation: accept });
  const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /Auto-slicing failed; nothing was uploaded or started: BambuStudio exited with code 206/);
  assert.equal(result.structuredContent?.slicer?.phase, "execution");
  assert.equal(result.structuredContent?.retryable, false);
  assert.match(result.structuredContent?.suggestion ?? "", /slicer process failed/i);
  assert.doesNotMatch(result.structuredContent?.suggestion ?? "", /connectivity|credentials/i);
  assert.deepEqual((await events()).filter(({ action }) => action !== "slice"), [], "nothing may reach the printer");
});

// A slicer that waits on a dialog during print_3mf's auto-slice stopped before anything reached the printer, so the
// error must say structuredContent.printOutcome "not-sent" (mcp-3D-printer-server #87): Counterpart reads that field,
// never the slicer-waiting-on-dialog code (#93). Skipped until printOutcome is on main; whichever of #87 and #93 merges
// second makes it run, and it must pass then.
const { printOutcome: printOutcomeOnMain } = await import(pathToFileURL(path.join(root, "dist/refusal.js")).href);
test("print_3mf reports a slicer that waits on a dialog as not sent", {
  skip: typeof printOutcomeOnMain !== "function" && "structuredContent.printOutcome is not on main yet (mcp-3D-printer-server #87)",
}, async (t) => {
  const file = await bambuProject(t, { plateEntry: null });
  const { preload, events } = await bambuBoundaries(t, { slice: "stalled" });
  const client = await server(t, bambuEnv, { preload, elicitation: accept });
  const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.code, "slicer-waiting-on-dialog");
  assert.equal(result.structuredContent?.printOutcome, "not-sent", JSON.stringify(result.structuredContent));
  assert.deepEqual((await events()).filter(({ action }) => action !== "slice"), [], "nothing may reach the printer");
});

async function octoPrintMock(t, flags = { operational: true, ready: true }) {
  const requests = [];
  const http = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString() });
    response.writeHead(request.method === "GET" ? 200 : 201, { "Content-Type": "application/json" });
    response.end(JSON.stringify(request.url === "/api/printer" ? { state: { text: "Operational", flags } } : { done: true }));
  });
  t.after(() => new Promise((resolve) => http.close(resolve)));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return { requests, env: { PRINTER_TYPE: "octoprint", PRINTER_HOST: "127.0.0.1", PRINTER_PORT: String(http.address().port) } };
}

test("generic upload_gcode print, start_print and heating go through the gate end to end", async (t) => {
  const mock = await octoPrintMock(t);
  const prompts = [];
  const client = await server(t, mock.env, { elicitation: async (request) => { prompts.push(request.params.message); return accept(); } });
  const pla = "; filament_type = PLA\nM140 S60\nM104 S215\nM109 S215\nG1 X1 Y1 E1\n";

  const noMaterial = await client.callTool({ name: "upload_gcode", arguments: { filename: "a.gcode", gcode: "M104 S215\nG1 X1\n", print: true } });
  assert.match(errorText(noMaterial), /declared material/);
  const unsafe = await client.callTool({ name: "upload_gcode", arguments: { filename: "a.gcode", gcode: "M104 S220\nM104 S400\nM109 R450\n", material: "PLA", print: true } });
  assert.match(errorText(unsafe), /Print safety line 2/);
  const nan = await client.callTool({ name: "set_printer_temperature", arguments: { component: "extruder", temperature: "not-a-number", material: "PLA" } });
  assert.match(errorText(nan), /finite/);
  assert.deepEqual(mock.requests, [], "refusals happen before any printer request");

  const printed = await client.callTool({ name: "upload_gcode", arguments: { filename: "a.gcode", gcode: pla, print: true } });
  assert.notEqual(printed.isError, true, errorText(printed));
  const upload = mock.requests.find((request) => request.method === "POST");
  assert.ok(upload.body.includes('filename="a.gcode"') && upload.body.includes("M109 S215") && upload.body.includes('name="print"'));

  const heat = await client.callTool({ name: "set_printer_temperature", arguments: { component: "extruder", temperature: 210, material: "PLA" } });
  assert.notEqual(heat.isError, true, errorText(heat));
  assert.deepEqual(JSON.parse(mock.requests.at(-1).body), { command: "target", targets: { tool0: 210 } });
  assert.deepEqual(prompts, [], "neither the print nor the heating command asks");
});

test("generic remote start on an adapter without a download route is refused before contacting it", async (t) => {
  const client = await server(t, { PRINTER_TYPE: "prusa", PRINTER_HOST: "192.0.2.1", PRINTER_PORT: "9" }, { elicitation: accept });
  const result = await client.callTool({ name: "start_print", arguments: { filename: "stored.gcode" } });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /cannot inspect files already stored on Prusa/);
});

test("process_and_print_stl on a generic printer refuses the audit G-code before upload", async (t) => {
  const mock = await octoPrintMock(t);
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "generic-process-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, gcode, args, expectation] of [
    ["audit S220/S400/R450", "; filament_type = PLA\nM104 S220\nM104 S400\nM109 R450\nG1 X1 Y1 E1\n", { extruder_temp: 220 }, /Print safety line 3/],
    ["R target above expected peak", "; filament_type = PLA\nM104 S220\nM109 R240\nG1 X1 Y1 E1\n", { extruder_temp: 220 }, /highest nozzle target is 240 C/],
    ["matching peak", "; filament_type = PLA\nM104 S220\nM109 R220\nG1 X1 Y1 E1\n", { extruder_temp: 220 }, "print"],
  ]) {
    await t.test(name, async (t) => {
      mock.requests.length = 0;
      const sliced = path.join(dir, `${name.replace(/\W+/g, "-")}.gcode`);
      await fs.writeFile(sliced, gcode);
      const { preload } = await bambuBoundaries(t, { slice: sliced });
      const client = await server(t, { ...mock.env, SLICER_TYPE: "prusaslicer", TEMP_DIR: dir }, { preload, elicitation: accept });
      const result = await client.callTool({ name: "process_and_print_stl", arguments: { stl_path: path.join(root, "test/sample_cube.stl"), extension_inches: 0, ...args } });
      if (expectation === "print") {
        assert.notEqual(result.isError, true, errorText(result));
        assert.equal(mock.requests.filter((request) => request.method === "POST").length, 1);
      } else {
        assert.equal(result.isError, true);
        assert.match(errorText(result), expectation);
        assert.deepEqual(mock.requests, [], "nothing may reach the printer");
      }
    });
  }
});

test("process_and_print_stl refuses an expected-temperature mismatch before upload (was only a warning)", async (t) => {
  // Original defect: confirmTemperatures missed R targets and a mismatch only logged.
  for (const [name, gcode, args, expectation] of [
    ["audit case S220/S400/R450", "M104 S220\nM104 S400\nM109 R450\nM140 S60\n", { extruder_temp: 220 }, /temperature|limit/i],
    ["R target above the expected peak", "M104 S220\nM109 R240\nM140 S60\n", { extruder_temp: 220 }, /highest nozzle target is 240 C.*220 C was expected/],
    ["bed mismatch", "M104 S220\nM190 R70\n", { bed_temp: 60 }, /highest bed target is 70 C/],
    ["matching peaks", "M104 S220\nM109 R220\nM140 S60\n", { extruder_temp: 220, bed_temp: 60 }, "print"],
  ]) {
    await t.test(name, async (t) => {
      const sliced = await bambuProject(t, { gcode });
      const { preload, events } = await bambuBoundaries(t, { slice: sliced });
      const temp = await trackedMkdtemp(path.join(os.tmpdir(), "process-print-"));
      t.after(() => fs.rm(temp, { recursive: true, force: true }));
      const client = await server(t, { ...bambuEnv, TEMP_DIR: temp }, { preload, elicitation: accept });
      const result = await client.callTool({ name: "process_and_print_stl", arguments: {
        stl_path: path.join(root, "test/sample_cube.stl"), extension_inches: 0, ...args,
      } });
      const actions = (await events()).map(({ action }) => action).filter((action) => action !== "slice");
      if (expectation === "print") {
        assert.notEqual(result.isError, true, errorText(result));
        assert.deepEqual(actions, ["status", "status", "upload", "status", "publish"]);
      } else {
        assert.equal(result.isError, true);
        assert.match(errorText(result), expectation);
        assert.deepEqual(actions, [], "inspection must refuse before any printer connection");
      }
    });
  }
});

test("credential rejections and safety refusals get actionable, non-retry advice", async (t) => {
  const { preload } = await bambuBoundaries(t);
  const client = await server(t, bambuEnv, { preload, elicitation: accept });
  // Heating over the model limit is a safety refusal before any connection.
  const refused = await client.callTool({ name: "set_printer_temperature", arguments: { component: "bed", temperature: 300 } });
  assert.equal(refused.structuredContent?.retryable, false);
  assert.match(refused.structuredContent?.suggestion ?? "", /safety check stopped this/i);
  // An FTPS 530 from list_printer_files names the access code instead of "retry".
  const ftpDenied = path.join(await trackedMkdtemp(path.join(os.tmpdir(), "ftp-denied-")), "deny.mjs");
  await fs.writeFile(ftpDenied, `
    import { BambuImplementation } from ${JSON.stringify(pathToFileURL(path.join(root, "dist/printers/bambu.js")).href)};
    BambuImplementation.prototype.getFiles = async () => { throw new Error("530 Login incorrect."); };
  `);
  const denied = await server(t, bambuEnv, { preload: ftpDenied });
  const result = await denied.callTool({ name: "list_printer_files", arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.retryable, false);
  assert.match(result.structuredContent?.suggestion ?? "", /Access Code.*BAMBU_TOKEN/);
});

test("print_3mf reports what the printer did after the command, including firmware rejection", async (t) => {
  const file = await bambuProject(t);
  const rejected = { hms: [{ attr: 0x05000500, code: 0x00010007, action: 0, timestamp: 1790665533 }] };
  for (const [name, afterPublish, expectation] of [
    ["firmware rejects unsigned command", rejected, /rejected the print command.*0500-0500-0001-0007.*Developer Mode/s],
    ["printer starts", { gcode_state: "PREPARE" }, "started"],
    ["no acknowledgement", {}, "unconfirmed"],
  ]) {
    await t.test(name, async (t) => {
      const { preload } = await bambuBoundaries(t, { afterPublish });
      const client = await server(t, { ...bambuEnv, BAMBU_DISPATCH_CHECK_MS: "2000" }, { preload, elicitation: accept });
      const result = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } }, undefined, { timeout: 30000 });
      if (expectation instanceof RegExp) {
        assert.equal(result.isError, true);
        assert.match(errorText(result), expectation);
        assert.equal(result.structuredContent?.retryable, false);
        assert.equal(result.structuredContent?.code, "printer-command-rejected", "clients act on the code, not the HMS wording");
      } else {
        assert.notEqual(result.isError, true, errorText(result));
        const body = JSON.parse(result.content[0].text);
        assert.equal(body.dispatch, expectation);
        if (expectation === "unconfirmed") assert.match(body.message, /has not reported starting/);
      }
    });
  }
});

test("a stop during the dispatch check is reported as cancelled, never as started", async (t) => {
  const file = await bambuProject(t);
  const { preload, events } = await bambuBoundaries(t, { afterPublish: {} });
  const client = await server(t, { ...bambuEnv, BAMBU_DISPATCH_CHECK_MS: "5000" }, { preload, elicitation: accept });
  const printing = client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } }, undefined, { timeout: 30000 });
  // Wait until the print command is out, then stop.
  for (let tries = 0; !(await events()).some(({ action, payload }) => action === "publish" && payload?.print?.command === "project_file"); tries++) {
    assert.ok(tries < 200, "print command was never published");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const stop = await client.callTool({ name: "cancel_print", arguments: {} });
  assert.notEqual(stop.isError, true, errorText(stop));
  const result = await printing;
  assert.equal(result.isError, true);
  assert.match(errorText(result), /cancelled it before the printer confirmed the start/);
});

test("process_and_print_stl slices Bambu jobs for the requested nozzle and plate", async (t) => {
  const sliced = await bambuProject(t, { gcode: "M104 S220\nM109 R220\nM140 S60\n" });
  const { preload, events } = await bambuBoundaries(t, { slice: sliced });
  const temp = await trackedMkdtemp(path.join(os.tmpdir(), "process-nozzle-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const client = await server(t, { ...bambuEnv, TEMP_DIR: temp, SLICER_TYPE: "bambustudio" }, { preload, elicitation: accept });
  await client.callTool({ name: "process_and_print_stl", arguments: {
    stl_path: path.join(root, "test/sample_cube.stl"), extension_inches: 0, nozzle_type: "hardened_steel", bed_type: "cool_plate",
  } });
  const slice = (await events()).find(({ action }) => action === "slice");
  assert.ok(slice, "the job must be sliced");
  assert.deepEqual(slice.bambuOptions, { bedType: "cool_plate", nozzleType: "hardened_steel" });
});

test("print_3mf and process_and_print_stl carry the warning from the actual automatic slice",async t=>{
  const warning="There is a floating cantilever. Enable support or reorient.";
  const nativeResult={return_code:0,sliced_plates:[{id:1,warning_message:warning}]};
  for(const operation of ["print_3mf","process_and_print_stl"]){
    const source=await bambuProject(t,{plateEntry:null});
    const output=await bambuProject(t,{});
    const {preload,events}=await bambuBoundaries(t,{slice:output,nativeResult});
    const seen=[];
    const client=await server(t,bambuEnv,{preload,elicitation:async r=>{seen.push(r.params.message);return decline()}});
    const args=operation==="print_3mf"?{three_mf_path:source}:{stl_path:path.join(root,"test/sample_cube.stl"),extension_inches:0};
    const result=await client.callTool({name:operation,arguments:args});
    assert.deepEqual(seen,[warning],result.content?.[0]?.text);
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent.code,"slicer-warning");
    assert.equal(result.structuredContent.printOutcome,"not-sent");
    assert.deepEqual(result.structuredContent.slicer_result,nativeResult);
    assert.equal(result.structuredContent.slicer_report.failed,false);
    assert.deepEqual((await events()).map(e=>e.action),["slice"]);
  }
});
