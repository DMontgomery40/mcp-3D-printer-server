import {trackedMkdtemp} from './support/temp.mjs';
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import JSZip from "jszip";
import { PrusaImplementation } from "../dist/printers/prusa.js";
import { inspectFuluOrcaSetup, invokeFuluBridgeRpc, linuxPluginLibraryEnv } from "../dist/fulu-orca.js";
import { analyze3MFPlateObjects } from "../dist/3mf_parser.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_ENTRY = path.join(REPO_ROOT, "dist", "index.js");
const SAMPLE_STL = path.join(REPO_ROOT, "test", "sample_cube.stl");

function createClient() {
  return new Client({
    name: "mcp-3d-printer-server-behavior-tests",
    version: "0.0.1",
  });
}

function createRecordingApiClient(responseData = { ok: true }) {
  const calls = [];
  return {
    calls,
    async get(url, config) {
      calls.push({ method: "get", url, config });
      return { data: responseData };
    },
    async post(url, data, config) {
      calls.push({ method: "post", url, data, config });
      return { data: responseData };
    },
  };
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      if (!address || typeof address !== "object") {
        server.close(() => reject(new Error("Unable to resolve free port")));
        return;
      }

      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(address.port);
      });
    });
  });
}

async function waitForHttpServerReady(endpoint, attempts = 40, delayMs = 150) {
  let lastStatus = "unreachable";

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(endpoint, { method: "PUT" });
      lastStatus = String(response.status);

      if (response.status === 405 || response.status === 400) {
        return;
      }
    } catch {
      lastStatus = "unreachable";
    }

    await sleep(delayMs);
  }

  throw new Error(`HTTP server did not become ready in time (last status: ${lastStatus})`);
}

async function closeTransport(transport) {
  try {
    await transport.close();
  } catch {
    // Ignore cleanup errors.
  }
}

async function terminateChildProcess(childProcess) {
  if (childProcess.exitCode !== null) {
    return;
  }

  childProcess.kill("SIGTERM");
  await Promise.race([
    once(childProcess, "exit"),
    sleep(2000).then(() => {
      if (childProcess.exitCode === null) {
        childProcess.kill("SIGKILL");
      }
    }),
  ]);
}

async function assertStreamableHttpEntrypoint(t, entryFile, portEnvName, execArgv = []) {
  const port = await getFreePort();
  const endpoint = `http://127.0.0.1:${port}/mcp`;
  const env = {
    ...process.env,
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PATH: "/mcp",
  };
  delete env.MCP_TRANSPORT;
  delete env.MCP_HTTP_PORT;
  env[portEnvName] = String(port);

  const childProcess = spawn(process.execPath, [...execArgv, entryFile], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderrOutput = "";
  childProcess.stderr?.on("data", (chunk) => {
    stderrOutput += chunk.toString();
  });

  t.after(async () => {
    await terminateChildProcess(childProcess);
  });

  const transport = new StreamableHTTPClientTransport(new URL(endpoint));
  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await waitForHttpServerReady(endpoint);
  await client.connect(transport);
  const listToolsResult = await client.listTools();
  assertCommonToolPresence(listToolsResult);
  assert.ok(
    !stderrOutput.includes("startup failed"),
    `entrypoint should not report startup failure, got: ${stderrOutput}`
  );
}

function parseJsonResult(toolResult) {
  const text = toolResult.content?.[0]?.text;
  assert.equal(typeof text, "string", "Expected text result payload");
  return JSON.parse(text);
}

async function readCallToolHandlerNames() {
  const source = await fs.readFile(path.join(REPO_ROOT, "src", "index.ts"), "utf8");
  const switchStart = source.indexOf("switch (name) {");
  assert.notEqual(switchStart, -1, "CallTool switch must exist");
  const defaultStart = source.indexOf("default:", switchStart);
  assert.notEqual(defaultStart, -1, "CallTool switch must have a default case");

  return [...source.slice(switchStart, defaultStart).matchAll(/case "([^"]+)":/g)]
    .map((match) => match[1])
    .sort();
}

function assertCommonToolPresence(listToolsResult) {
  const names = listToolsResult.tools.map((tool) => tool.name);

  assert.ok(names.includes("get_printer_status"));
  assert.ok(names.includes("list_printer_files"), "list_printer_files tool must be registered");
  assert.ok(names.includes("upload_gcode"), "upload_gcode tool must be registered");
  assert.ok(names.includes("start_print"), "start_print tool must be registered");
  assert.ok(names.includes("cancel_print"), "cancel_print tool must be registered");
  assert.ok(names.includes("set_printer_temperature"), "set_printer_temperature tool must be registered");
  assert.ok(names.includes("get_stl_info"));
  assert.ok(names.includes("blender_mcp_edit_model"));
  assert.ok(names.includes("print_3mf"), "print_3mf tool must be registered");
  assert.ok(names.includes("slice_stl"), "slice_stl tool must be registered");
  assert.ok(names.includes("check_fulu_orca_setup"), "check_fulu_orca_setup tool must be registered");
  assert.ok(names.includes("fulu_bambu_network_rpc"), "fulu_bambu_network_rpc tool must be registered");
  assert.ok(names.includes("list_3mf_plate_objects"), "list_3mf_plate_objects tool must be registered");
  assert.ok(names.includes("counterpart_make_3mf"), "counterpart_make_3mf tool must be registered");
  assertAnthropicCompatibleToolSchemas(listToolsResult);
  assertPrinterControlSchemas(listToolsResult);
}

function assertAnthropicCompatibleToolSchemas(listToolsResult) {
  const topLevelCompositionKeywords = ["anyOf", "oneOf", "allOf"];

  for (const tool of listToolsResult.tools) {
    assert.equal(tool.inputSchema?.type, "object", `${tool.name} inputSchema must be a root object`);

    for (const keyword of topLevelCompositionKeywords) {
      assert.equal(
        Object.hasOwn(tool.inputSchema ?? {}, keyword),
        false,
        `${tool.name} inputSchema must not expose top-level ${keyword}`
      );
    }
  }
}

function assertBambuProjectSlicerSupport(listToolsResult) {
  const sliceTool = listToolsResult.tools.find((t) => t.name === "slice_stl");
  assert.ok(sliceTool, "slice_stl tool must exist");
  const desc = sliceTool.inputSchema?.properties?.slicer_type?.description || "";
  assert.ok(
    desc.includes("bambustudio"),
    `slice_stl slicer_type description must mention bambustudio, got: ${desc}`
  );
  assert.ok(
    desc.includes("orcaslicer-bambulab"),
    `slice_stl slicer_type description must mention orcaslicer-bambulab, got: ${desc}`
  );
  assert.ok(
    sliceTool.inputSchema?.properties?.slicer_type?.enum?.includes("fulu_orca"),
    "slice_stl slicer_type enum must include FULU alias"
  );
  assert.ok(
    sliceTool.inputSchema?.properties?.filament_profile,
    "slice_stl must expose filament_profile for OrcaSlicer"
  );
}

function assertPrinterControlSchemas(listToolsResult) {
  const uploadTool = listToolsResult.tools.find((t) => t.name === "upload_gcode");
  assert.ok(uploadTool, "upload_gcode tool must exist");
  assert.ok(
    uploadTool.inputSchema?.properties?.gcode_path,
    "upload_gcode must expose gcode_path for large local files"
  );
  assert.ok(
    uploadTool.inputSchema?.properties?.gcode,
    "upload_gcode must keep gcode content upload support"
  );

  const startTool = listToolsResult.tools.find((t) => t.name === "start_print");
  assert.deepEqual(startTool?.inputSchema?.required, ["filename"]);

  const setTemperatureTool = listToolsResult.tools.find((t) => t.name === "set_printer_temperature");
  assert.deepEqual(setTemperatureTool?.inputSchema?.required, ["component", "temperature"]);
}

async function createFakeBambuProjectSlicer(t) {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "fake-fulu-orca-"));
  const executableDir = path.join(dir, "FakeOrca.app", "Contents", "MacOS");
  const bblDir = path.join(dir, "FakeOrca.app", "Contents", "Resources", "profiles", "BBL");
  await fs.mkdir(executableDir, { recursive: true });
  for (const kind of ["machine", "process", "filament"]) {
    await fs.mkdir(path.join(bblDir, kind), { recursive: true });
  }
  const executable = path.join(executableDir, "fake-fulu-orca.mjs");
  // Minimal complete BBL tree: inherited machine preset, CLI config, and defaults.
  const writeProfile = (kind, value) =>
    fs.writeFile(path.join(bblDir, kind, `${value.name}.json`), JSON.stringify(value));
  await fs.writeFile(path.join(bblDir, "cli_config.json"), JSON.stringify({
    printer: { "Bambu Lab P1S": { downward_check: { "Bambu Lab P1S 0.4 nozzle": ["Bambu Lab P1P 0.4 nozzle"] } } },
  }));
  await writeProfile("machine", { name: "fake_machine_common", nozzle_diameter: ["0.4"], machine_start_gcode: "; generic" });
  await writeProfile("machine", {
    name: "Bambu Lab P1S 0.4 nozzle", inherits: "fake_machine_common", from: "system", printer_model: "Bambu Lab P1S",
    machine_start_gcode: "; machine: P1S", default_print_profile: "0.20mm Fake @BBL", default_filament_profile: ["Fake PLA @BBL"],
  });
  await writeProfile("process", { name: "0.20mm Fake @BBL", from: "system", layer_height: "0.2" });
  await writeProfile("filament", { name: "Fake PLA @BBL", from: "system", filament_type: ["PLA"] });
  // The fake cannot import jszip; it copies a real sliced-project archive.
  const zip = new JSZip();
  zip.file("Metadata/plate_1.gcode", "; machine: P1S\nG28\n");
  const slicedFixture = path.join(dir, "fixture_sliced.3mf");
  await fs.writeFile(slicedFixture, await zip.generateAsync({ type: "nodebuffer" }));

  await fs.writeFile(
    executable,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
function fail(message) {
  console.error(message);
  process.exit(11);
}
if (!args.includes("--slice")) fail("missing --slice");
const exportIndex = args.indexOf("--export-3mf");
const outputDirIndex = args.indexOf("--outputdir");
if (exportIndex < 0 || !args[exportIndex + 1] || outputDirIndex < 0) fail("missing --outputdir/--export-3mf output");
const loadSettingsIndex = args.indexOf("--load-settings");
const [machinePath, processPath] = (args[loadSettingsIndex + 1] || "").split(";");
if (loadSettingsIndex < 0 || !machinePath || !processPath) fail("missing machine;process settings");
if (!fs.existsSync(machinePath) || !fs.existsSync(processPath)) fail("settings path does not exist");
const machine = JSON.parse(fs.readFileSync(machinePath, "utf8"));
if (machine.printer_settings_id !== "Bambu Lab P1S 0.4 nozzle" || machine.machine_start_gcode !== "; machine: P1S") {
  fail("machine preset was not resolved for P1S");
}
fs.copyFileSync(${JSON.stringify(slicedFixture)}, path.join(args[outputDirIndex + 1], args[exportIndex + 1]));
`,
    { mode: 0o755 }
  );

  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  return executable;
}

async function createFakeOrcaSlicer(t) {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "fake-orcaslicer-"));
  const executable = path.join(dir, "fake-orcaslicer.mjs");

  await fs.writeFile(
    executable,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
function fail(message) {
  console.error(message);
  process.exit(11);
}
if (args.includes("--output")) fail("OrcaSlicer does not support --output");
const sliceIndex = args.indexOf("--slice");
if (sliceIndex < 0 || args[sliceIndex + 1] !== "0") fail("missing --slice 0");
const outputDirIndex = args.indexOf("--outputdir");
if (outputDirIndex < 0 || !args[outputDirIndex + 1]) fail("missing --outputdir");
const hasProcessSettings = args.some((arg, index) => args[index - 1] === "--load-settings" && arg.endsWith("process.json"));
if (!hasProcessSettings) {
  fail("missing process settings");
}
const hasFilament = args.some((arg, index) => args[index - 1] === "--load-filaments" && arg.endsWith("nylon.json"));
if (!hasFilament) {
  fail("missing filament profile");
}
const inputPath = args[args.length - 1];
if (!fs.existsSync(inputPath)) fail("input STL missing");
fs.mkdirSync(args[outputDirIndex + 1], { recursive: true });
fs.writeFileSync(path.join(args[outputDirIndex + 1], "plate_1.gcode"), "; fake orca gcode\\n");
`,
    { mode: 0o755 }
  );

  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  return { dir, executable };
}

async function createFakeFuluBundle(t) {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "fake-fulu-bundle-"));
  const pluginDir = path.join(dir, "OrcaSlicer.app", "Contents", "MacOS");
  const runtimeDir = path.join(dir, "runtime");
  const slicerPath = path.join(pluginDir, "OrcaSlicer");
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.mkdir(runtimeDir, { recursive: true });

  const pluginFiles = [
    "install_runtime_macos.sh",
    "verify_runtime_macos.sh",
    "pjarczak_lima_instance.txt",
    "pjarczak-bambu-linux-host-wrapper",
    "libpjarczak_bambu_networking_bridge.dylib",
    "pjarczak_bambu_linux_host",
    "pjarczak_bambu_linux_host_abi1",
    "pjarczak_bambu_linux_host_abi0",
    "libbambu_networking.so",
    "libBambuSource.so",
    "ca-certificates.crt",
    "slicer_base64.cer",
  ];
  const runtimeFiles = [
    "pjarczak_bambu_linux_host",
    "pjarczak_bambu_linux_host_abi1",
    "pjarczak_bambu_linux_host_abi0",
    "libbambu_networking.so",
    "libBambuSource.so",
    "ca-certificates.crt",
    "slicer_base64.cer",
  ];

  for (const name of pluginFiles) {
    await fs.writeFile(path.join(pluginDir, name), `${name}\n`, { mode: 0o755 });
  }
  for (const name of runtimeFiles) {
    await fs.writeFile(path.join(runtimeDir, name), `${name}\n`, { mode: 0o755 });
  }
  await fs.writeFile(slicerPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  return { pluginDir, runtimeDir, slicerPath };
}

async function createFakeFuluBridge(t) {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "fake-fulu-bridge-"));
  const executable = path.join(dir, "fake-fulu-bridge.mjs");

  await fs.writeFile(
    executable,
    `#!/usr/bin/env node
const MAGIC = 0x52424a50;
const JSON_RESPONSE = 2;
function writeFrame(id, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(16);
  header.writeUInt32LE(MAGIC, 0);
  header.writeUInt32LE(JSON_RESPONSE, 4);
  header.writeUInt32LE(id, 8);
  header.writeUInt32LE(body.length, 12);
  process.stdout.write(Buffer.concat([header, body]));
}
const mode = process.argv[2] || "ok";
// Like FULU's host: answer each frame as it arrives, a little later, and exit
// on stdin EOF, dropping any request not yet answered.
let buffer = Buffer.alloc(0);
process.stdin.on("end", () => { if (mode !== "hang-after-handshake") process.exit(0); });
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  let offset = 0;
  while (offset + 16 <= buffer.length) {
    const magic = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    const id = buffer.readUInt32LE(offset + 8);
    const size = buffer.readUInt32LE(offset + 12);
    const payloadStart = offset + 16;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > buffer.length) break;
    if (magic !== MAGIC || type !== 1) process.exit(12);
    const request = JSON.parse(buffer.subarray(payloadStart, payloadEnd).toString("utf8"));
    let response = { ok: true, value: 0, method: request.method, payload: request.payload };
    if (request.method === "bridge.handshake") {
      response = mode === "file-open-failed"
        // FULU v1.0.0 opens the libraries from its working directory (FULU #51).
        ? { ok: true, protocol_version: 1, bridge_version: "fake-fulu-bridge", network_loaded: false, network_status: "validate failed: file open failed", source_loaded: false }
        : { ok: true, protocol_version: 1, bridge_version: "fake-fulu-bridge", network_loaded: true, source_loaded: true };
    } else if (request.method === "bridge.capabilities") {
      response = { ok: true, agent_count: 1, auth_capabilities: ["fake"] };
    } else if (request.method === "bridge.runtime_info") {
      response = { ok: true, plugin_dir: "/fake/plugin", network_so: "/fake/libbambu_networking.so", source_so: "/fake/libBambuSource.so",
        env_network_so: process.env.PJARCZAK_BAMBU_NETWORK_SO ?? null, env_source_so: process.env.PJARCZAK_BAMBU_SOURCE_SO ?? null };
    } else if (request.method === "bridge.ping") {
      response = { ok: true, value: "pong" };
    }
    if (mode === "hang-after-handshake" && request.method !== "bridge.handshake") {
      if (request.method === "bridge.capabilities") process.stderr.write("host stuck in capabilities\\n");
      offset = payloadEnd;
      continue;
    }
    setTimeout(() => writeFrame(id, response), 50);
    offset = payloadEnd;
  }
  buffer = buffer.subarray(offset);
});
`,
    { mode: 0o755 }
  );

  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  return `${process.execPath} ${executable}`;
}

test("bambu defaults: FULU Orca project slicer type and auto-slice on unsliced 3MF", async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_SERIAL: "TEST_SERIAL",
      BAMBU_TOKEN: "TEST_TOKEN",
      BAMBU_MODEL: "", // Explicitly empty to override dotenv
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);

  const listToolsResult = await client.listTools();
  assertBambuProjectSlicerSupport(listToolsResult);

  // print_3mf without bambu_model should error about model, not crash
  const noModelResult = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: "/tmp/nonexistent_test.3mf" },
  });
  assert.equal(noModelResult.isError, true);
  const noModelError = noModelResult.content?.[0]?.text || "";
  assert.ok(
    noModelError.toLowerCase().includes("bambu_model") || noModelError.toLowerCase().includes("model"),
    `Error must mention model is required, got: ${noModelError}`
  );

  // print_3mf with invalid model should reject
  const badModelResult = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: "/tmp/nonexistent_test.3mf", bambu_model: "ender3" },
  });
  assert.equal(badModelResult.isError, true);
  const badModelError = badModelResult.content?.[0]?.text || "";
  assert.ok(
    badModelError.toLowerCase().includes("invalid") || badModelError.toLowerCase().includes("valid models"),
    `Error must reject invalid model, got: ${badModelError}`
  );

  // print_3mf with valid model should get past model validation (error about file instead)
  const validModelResult = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: "/tmp/nonexistent_test.3mf", bambu_model: "p1s" },
  });
  assert.equal(validModelResult.isError, true);
  const validModelError = validModelResult.content?.[0]?.text || "";
  assert.ok(
    !validModelError.toLowerCase().includes("bambu_model"),
    `With valid model, error should be about file not model, got: ${validModelError}`
  );

  // slice_stl description should include both Bambu project slicer paths
  const sliceTool = listToolsResult.tools.find((t) => t.name === "slice_stl");
  assert.ok(
    sliceTool.inputSchema.properties.slicer_type.description.includes("bambustudio"),
    "bambustudio must appear in slice_stl slicer_type description"
  );
  assert.ok(
    sliceTool.inputSchema.properties.slicer_type.description.includes("orcaslicer-bambulab"),
    "orcaslicer-bambulab must appear in slice_stl slicer_type description"
  );

  // print_3mf tool schema should include ams_mapping and bambu_model
  const print3mfTool = listToolsResult.tools.find((t) => t.name === "print_3mf");
  assert.ok(print3mfTool, "print_3mf tool must exist");
  assert.ok(
    print3mfTool.inputSchema.properties.ams_mapping,
    "print_3mf must have ams_mapping property"
  );
  assert.ok(
    print3mfTool.inputSchema.properties.bambu_model,
    "print_3mf must have bambu_model property"
  );
  assert.ok(
    print3mfTool.inputSchema.properties.slicer_type,
    "print_3mf must expose slicer_type for auto-slicing"
  );
  assert.ok(
    print3mfTool.inputSchema.required.includes("bambu_model"),
    "bambu_model must be required in print_3mf schema"
  );
  assert.deepEqual(
    print3mfTool.inputSchema.properties.bambu_model.enum,
    ["p1s", "p1p", "x1c", "x1e", "a1", "a1mini", "h2d", "h3c"],
    "bambu_model enum must list all valid models"
  );
});

test("FULU Orca slicer aliases export Bambu project 3MF with model preset", async (t) => {
  const fakeSlicer = await createFakeBambuProjectSlicer(t);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_SERIAL: "TEST_SERIAL",
      BAMBU_TOKEN: "TEST_TOKEN",
      BAMBU_MODEL: "",
      MCP_ALLOW_EXECUTABLE_ARG: "1",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);

  for (const slicerType of ["orcaslicer-bambulab", "fulu_orca"]) {
    const result = await client.callTool({
      name: "slice_stl",
      arguments: {
        stl_path: SAMPLE_STL,
        slicer_type: slicerType,
        slicer_path: fakeSlicer,
        bambu_model: "p1s",
      },
    });

    assert.equal(result.isError, undefined, `${slicerType} should slice successfully`);
    const outputPath = result.content?.[0]?.text || "";
    assert.ok(
      outputPath.endsWith("_sliced.3mf"),
      `${slicerType} should export a sliced 3MF, got: ${outputPath}`
    );
  }
});

test("OrcaSlicer slice_stl uses outputdir, filament profile, and plate output rename", async (t) => {
  const { dir, executable } = await createFakeOrcaSlicer(t);
  const tempDir = await trackedMkdtemp(path.join(os.tmpdir(), "orca-slice-output-"));
  const machineProfile = path.join(dir, "machine.json");
  const processProfile = path.join(dir, "process.json");
  const filamentProfile = path.join(dir, "nylon.json");
  await fs.writeFile(machineProfile, "{}\n");
  await fs.writeFile(processProfile, "{}\n");
  await fs.writeFile(filamentProfile, "{}\n");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      TEMP_DIR: tempDir,
      MCP_ALLOW_EXECUTABLE_ARG: "1",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  await client.connect(transport);

  for (const [label, profileArgs] of [
    [
      "explicit filament_profile",
      {
        slicer_profile: `${machineProfile};${processProfile}`,
        filament_profile: filamentProfile,
      },
    ],
    [
      "encoded filament profile",
      {
        slicer_profile: `${machineProfile};${processProfile}|${filamentProfile}`,
      },
    ],
  ]) {
    const result = await client.callTool({
      name: "slice_stl",
      arguments: {
        stl_path: SAMPLE_STL,
        slicer_type: "orcaslicer",
        slicer_path: executable,
        ...profileArgs,
      },
    });

    assert.equal(result.isError, undefined, `orcaslicer should slice successfully with ${label}`);
    const outputPath = result.content?.[0]?.text || "";
    // Each operation writes into its own folder inside TEMP_DIR.
    assert.equal(path.dirname(path.dirname(outputPath)), tempDir);
    assert.equal(path.basename(outputPath), "sample_cube.gcode");
    assert.equal(await fs.readFile(outputPath, "utf8"), "; fake orca gcode\n");
  }

  const tempEntries = await fs.readdir(tempDir);
  assert.ok(
    !tempEntries.some((entry) => entry.endsWith("-orca-output")),
    "temporary OrcaSlicer output directory should be cleaned up"
  );
});

test("tool registry advertises every implemented call handler", async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);
  const listToolsResult = await client.listTools();
  const names = listToolsResult.tools.map((tool) => tool.name);
  assert.ok(!names.includes("cad_read_source"), "ordinary connections have no staged source");

  const cwd = await trackedMkdtemp(path.join(os.tmpdir(), "revision-tools-"));
  const file = path.join(cwd, "design", "touched.py");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, "width = 12\n");
  const revision = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    cwd,
    env: { ...process.env, MCP_TRANSPORT: "stdio", COUNTERPART_DESIGN_PASS: "code", COUNTERPART_PASS_SOURCE: file },
    stderr: "pipe",
  });
  const designer = createClient();
  t.after(() => closeTransport(revision));
  await designer.connect(revision);
  const revisionNames = (await designer.listTools()).tools.map((tool) => tool.name);
  assert.ok(revisionNames.includes("cad_read_source"), "the revision can read its own staged source");
  const listedNames = [...new Set([...names, ...revisionNames])].sort();
  const handlerNames = await readCallToolHandlerNames();

  assert.deepEqual(
    handlerNames.filter((name) => !listedNames.includes(name)),
    [],
    "Every CallTool handler must be registered in tools/list"
  );
  assert.deepEqual(
    listedNames.filter((name) => !handlerNames.includes(name)),
    [],
    "Every registered tool must have a CallTool handler"
  );
});

test("Prusa adapter normalizes Prusa Connect HTTPS URLs", async () => {
  for (const { host, port, expectedUrl } of [
    {
      host: "connect.prusa3d.com",
      port: "443",
      expectedUrl: "https://connect.prusa3d.com/api/v1/status",
    },
    {
      host: "https://connect.prusa3d.com",
      port: "443",
      expectedUrl: "https://connect.prusa3d.com/api/v1/status",
    },
    {
      host: "connect.prusa3d.com",
      port: "",
      expectedUrl: "https://connect.prusa3d.com/api/v1/status",
    },
    {
      host: "192.168.1.50",
      port: "8080",
      expectedUrl: "http://192.168.1.50:8080/api/v1/status",
    },
  ]) {
    const apiClient = createRecordingApiClient();
    const implementation = new PrusaImplementation(apiClient);

    await implementation.getStatus(host, port, "TEST_KEY");

    assert.equal(apiClient.calls[0].url, expectedUrl);
    assert.equal(apiClient.calls[0].config.headers["X-Api-Key"], "TEST_KEY");
    assert.equal(apiClient.calls[0].config.headers.Authorization, "Bearer TEST_KEY");
    assert.equal(apiClient.calls[0].config.headers.Accept, "application/json");
  }
});

test("FULU setup check validates macOS runtime payload and probes bridge", async (t) => {
  const bundle = await createFakeFuluBundle(t);
  const bridgeCommand = await createFakeFuluBridge(t);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      BAMBU_MODEL: "",
      MCP_ALLOW_BRIDGE_COMMAND_ARG: "1",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);

  const result = await client.callTool({
    name: "check_fulu_orca_setup",
    arguments: {
      platform: "darwin",
      slicer_path: bundle.slicerPath,
      plugin_dir: bundle.pluginDir,
      runtime_dir: bundle.runtimeDir,
      bridge_command: bridgeCommand,
      run_bridge_probe: true,
    },
  });

  assert.equal(result.isError, undefined);
  const payload = parseJsonResult(result);
  assert.equal(payload.status, "ready");
  assert.equal(payload.platform, "darwin");
  assert.deepEqual(payload.missingRequiredFiles, []);
  assert.equal(payload.bridgeProbe.ok, true);
  assert.equal(payload.bridgeProbe.handshake.bridge_version, "fake-fulu-bridge");
  assert.ok(
    payload.commands.some((command) => command.command.includes("install_runtime_macos.sh")),
    "macOS setup check should return the concrete install command"
  );
  assert.ok(
    payload.commands.some((command) => command.command.includes("pjarczak-bambu-linux-host-wrapper")),
    "macOS setup check should return the concrete bridge command shape"
  );
  assert.equal(payload.mcpEnv.SLICER_TYPE, "orcaslicer-bambulab");
});

// bambu-printer-mcp 1.1.34 / #68: FULU's v1.0.0 Linux host bugs (FULU #50, #51).
test("FULU Linux host: plug-in library paths, exit 101 and file-open failures are explained", async (t) => {
  const pluginDir = "/opt/OrcaSlicer/plugins";
  assert.deepEqual(linuxPluginLibraryEnv({ PJARCZAK_BAMBU_PLUGIN_DIR: pluginDir }, "linux"), {
    PJARCZAK_BAMBU_NETWORK_SO: "/opt/OrcaSlicer/plugins/libbambu_networking.so",
    PJARCZAK_BAMBU_SOURCE_SO: "/opt/OrcaSlicer/plugins/libBambuSource.so",
  });
  assert.deepEqual(linuxPluginLibraryEnv({ PJARCZAK_BAMBU_PLUGIN_DIR: pluginDir, PJARCZAK_BAMBU_NETWORK_SO: "/custom/net.so" }, "linux"),
    { PJARCZAK_BAMBU_SOURCE_SO: "/opt/OrcaSlicer/plugins/libBambuSource.so" }, "explicit library paths are kept");
  assert.deepEqual(linuxPluginLibraryEnv({ PJARCZAK_BAMBU_PLUGIN_DIR: pluginDir }, "darwin"), {}, "macOS wrappers run the host in a Linux guest");
  assert.deepEqual(linuxPluginLibraryEnv({}, "linux"), {});

  const bridgeCommand = await createFakeFuluBridge(t);
  const saved = Object.fromEntries(["PJARCZAK_BAMBU_PLUGIN_DIR", "PJARCZAK_BAMBU_NETWORK_SO", "PJARCZAK_BAMBU_SOURCE_SO"].map((name) => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  process.env.PJARCZAK_BAMBU_PLUGIN_DIR = pluginDir;
  delete process.env.PJARCZAK_BAMBU_NETWORK_SO;
  delete process.env.PJARCZAK_BAMBU_SOURCE_SO;
  const info = await invokeFuluBridgeRpc({ bridgeCommand, method: "bridge.runtime_info" });
  assert.equal(info.response.env_network_so, process.platform === "linux" ? "/opt/OrcaSlicer/plugins/libbambu_networking.so" : null);
  assert.equal(info.response.env_source_so, process.platform === "linux" ? "/opt/OrcaSlicer/plugins/libBambuSource.so" : null);
  assert.equal(info.hints, undefined);

  const exited = await invokeFuluBridgeRpc({ bridgeCommand: "exit 101", method: "bridge.handshake" });
  assert.equal(exited.ok, false);
  assert.match(exited.hints.join(" "), /Exit code 101.*FULU-Foundation\/OrcaSlicer-bambulab\/issues\/50.*through cat/);

  const probe = await inspectFuluOrcaSetup({ platform: "linux", slicerPath: process.execPath, bridgeCommand: `${bridgeCommand} file-open-failed`, runBridgeProbe: true });
  assert.equal(probe.bridgeProbe.ok, false, "a host that cannot load the plug-in is not a ready bridge");
  assert.equal(probe.status, "needs_setup");
  assert.match(probe.bridgeProbe.hints.join(" "), /could not open its networking library \(validate failed: file open failed\)\. Set PJARCZAK_BAMBU_PLUGIN_DIR/);
  const ready = await inspectFuluOrcaSetup({ platform: "linux", slicerPath: process.execPath, bridgeCommand, runBridgeProbe: true });
  assert.equal(ready.bridgeProbe.ok, true);
  assert.equal(ready.status, "ready");

  // A host that stops answering is bounded by the timeout and still diagnosed from what it said.
  await assert.rejects(
    inspectFuluOrcaSetup({ platform: "linux", slicerPath: process.execPath, bridgeCommand: `${bridgeCommand} hang-after-handshake`, runBridgeProbe: true, probeTimeoutMs: 1500 }),
    /timed out after 1500ms with 2 of 3 request\(s\) unanswered\. Host stderr: host stuck in capabilities/
  );

  // Library paths the user set are reported as they reach the host.
  process.env.PJARCZAK_BAMBU_NETWORK_SO = "/custom/net.so";
  const explicit = await inspectFuluOrcaSetup({ platform: "linux", slicerPath: process.execPath, bridgeCommand });
  assert.equal(explicit.pluginLibraries.PJARCZAK_BAMBU_NETWORK_SO, "/custom/net.so");
});

test("FULU setup suggests platform-specific bridge commands only where they apply", async (t) => {
  const dir = await trackedMkdtemp(path.join(os.tmpdir(), "fake-fulu-linux-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const slicerPath = path.join(dir, "orca-slicer");
  await fs.writeFile(slicerPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(path.join(dir, "pjarczak_bambu_linux_host"), "", { mode: 0o755 });
  const savedCommand = process.env.FULU_BAMBU_BRIDGE_COMMAND;
  delete process.env.FULU_BAMBU_BRIDGE_COMMAND;
  t.after(() => { if (savedCommand !== undefined) process.env.FULU_BAMBU_BRIDGE_COMMAND = savedCommand; });

  const linux = await inspectFuluOrcaSetup({ platform: "linux", slicerPath, pluginDir: dir });
  assert.equal(linux.bridgeCommand, `'${path.join(dir, "pjarczak_bambu_linux_host")}' | cat`, "the default Linux host avoids FULU #50 through cat");
  assert.ok(linux.pluginLibraries, "Linux setup reports the library paths passed to the host");
  assert.ok(linux.commands.some((command) => /\| cat.*PJARCZAK_BAMBU_PLUGIN_DIR/.test(command.command)));
  assert.equal(linux.notes.some((note) => /macOS release bundles/.test(note)), false);
  assert.ok(linux.notes.some((note) => /FULU #50.*FULU #51/.test(note)));

  // A macOS bundle without FULU's wrapper gets no wrapper command.
  const darwin = await inspectFuluOrcaSetup({ platform: "darwin", slicerPath, pluginDir: dir, runtimeDir: dir });
  assert.equal(darwin.bridgeCommand, null);
  assert.equal(darwin.commands.some((command) => /pjarczak-bambu-linux-host-wrapper/.test(command.command)), false);
  assert.equal("pluginLibraries" in darwin, false);
  assert.ok(darwin.notes.some((note) => /macOS release bundles/.test(note)));
});

test("FULU bridge RPC allows read-only methods and gates mutating print methods", async (t) => {
  const bridgeCommand = await createFakeFuluBridge(t);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_MODEL: "",
      MCP_ALLOW_BRIDGE_COMMAND_ARG: "1",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);

  const ping = await client.callTool({
    name: "fulu_bambu_network_rpc",
    arguments: {
      bridge_command: bridgeCommand,
      method: "bridge.ping",
    },
  });
  assert.equal(ping.isError, undefined);
  const pingPayload = parseJsonResult(ping);
  assert.equal(pingPayload.readOnly, true);
  assert.equal(pingPayload.response.value, "pong");

  // A raw printer message could carry an unchecked print or heater command.
  for (const allow of [false, true]) {
    const blockedMutation = await client.callTool({
      name: "fulu_bambu_network_rpc",
      arguments: {
        bridge_command: bridgeCommand,
        method: "net.send_message",
        allow_mutating_method: allow,
        payload: { dev_id: "printer", msg: '{"print":{"command":"gcode_line","param":"M104 S400"}}' },
      },
    });
    assert.equal(blockedMutation.isError, true);
    assert.match(blockedMutation.content?.[0]?.text || "", /allowlist|safety/i);
  }

  // Raw print RPC methods are disabled even with a model and the mutation flag:
  // they would start an uninspected job without printer-state checks.
  for (const method of ["net.start_print", "net.start_local_print", "net.start_sdcard_print", "net.start_send_gcode_to_sdcard", "net.start_local_print_with_record"]) {
    for (const extra of [{}, { bambu_model: "p1s" }]) {
      const printRpc = await client.callTool({
        name: "fulu_bambu_network_rpc",
        arguments: {
          bridge_command: bridgeCommand,
          method,
          allow_mutating_method: true,
          ...extra,
          payload: { params: { dev_id: "printer" } },
        },
      });
      assert.equal(printRpc.isError, true, `${method} must be refused`);
      assert.match(printRpc.content?.[0]?.text || "", /Print safety.*disabled.*print_3mf/is);
    }
  }

  // Allowlisted agent/session setup still requires the explicit mutation flag.
  const sessionWithoutFlag = await client.callTool({
    name: "fulu_bambu_network_rpc",
    arguments: { bridge_command: bridgeCommand, method: "net.set_country_code", payload: { country_code: "US" } },
  });
  assert.equal(sessionWithoutFlag.isError, true);
  assert.match(sessionWithoutFlag.content?.[0]?.text || "", /allow_mutating_method=true/);
  const sessionWithFlag = await client.callTool({
    name: "fulu_bambu_network_rpc",
    arguments: { bridge_command: bridgeCommand, method: "net.set_country_code", allow_mutating_method: true, payload: { country_code: "US" } },
  });
  assert.equal(sessionWithFlag.isError, undefined);
  assert.equal(parseJsonResult(sessionWithFlag).response.method, "net.set_country_code");
});

test("bridge_command argument is rejected by default and the env var still works", async (t) => {
  const bridgeCommand = await createFakeFuluBridge(t);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_MODEL: "",
      FULU_BAMBU_BRIDGE_COMMAND: bridgeCommand,
      // Empty rather than "0" so this exercises the shipped default.
      MCP_ALLOW_EXECUTABLE_ARG: "",
      MCP_ALLOW_BRIDGE_COMMAND_ARG: "",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);

  // The argument is refused on every tool that reaches a bridge spawn.
  for (const call of [
    { name: "check_fulu_orca_setup", arguments: { bridge_command: bridgeCommand, run_bridge_probe: true } },
    { name: "fulu_bambu_network_rpc", arguments: { bridge_command: bridgeCommand, method: "bridge.ping" } },
    {
      name: "blender_mcp_edit_model",
      arguments: {
        stl_path: SAMPLE_STL,
        operations: ["remesh"],
        execute: true,
        bridge_command: bridgeCommand,
      },
    },
  ]) {
    const rejected = await client.callTool(call);
    assert.equal(rejected.isError, true, `${call.name} must reject bridge_command by default`);
    assert.match(
      rejected.content?.[0]?.text || "",
      /MCP_ALLOW_EXECUTABLE_ARG/,
      `${call.name} must name the opt-in env var so the fix is discoverable`
    );
  }

  // The capability itself is untouched: the env var still drives the bridge.
  const viaEnv = await client.callTool({
    name: "fulu_bambu_network_rpc",
    arguments: { method: "bridge.ping" },
  });
  assert.equal(viaEnv.isError, undefined, "FULU_BAMBU_BRIDGE_COMMAND must still reach the bridge");
  assert.equal(parseJsonResult(viaEnv).response.value, "pong");
});

test("bridge probes reject every per-call executable path selector by default", async (t) => {
  const bundle = await createFakeFuluBundle(t);
  const markerPath = path.join(path.dirname(bundle.pluginDir), "unexpected-bridge-execution");
  await fs.writeFile(
    path.join(bundle.pluginDir, "pjarczak-bambu-linux-host-wrapper"),
    `#!/bin/sh\nprintf executed > '${markerPath}'\nexit 0\n`,
    { mode: 0o755 }
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_MODEL: "",
      FULU_BAMBU_BRIDGE_COMMAND: "",
      FULU_ORCA_PLUGIN_DIR: "",
      ORCASLICER_BAMBULAB_PLUGIN_DIR: "",
      MCP_ALLOW_EXECUTABLE_ARG: "",
      MCP_ALLOW_BRIDGE_COMMAND_ARG: "",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);

  for (const [argumentName, argumentValue] of [
    ["slicer_path", bundle.slicerPath],
    ["plugin_dir", bundle.pluginDir],
    ["runtime_dir", bundle.runtimeDir],
  ]) {
    const rejected = await client.callTool({
      name: "check_fulu_orca_setup",
      arguments: {
        platform: "darwin",
        [argumentName]: argumentValue,
        run_bridge_probe: true,
      },
    });
    assert.equal(
      rejected.isError,
      true,
      `${argumentName} must not select a spawned executable without the explicit opt-in`
    );
    assert.match(rejected.content?.[0]?.text || "", new RegExp(argumentName));
    assert.match(rejected.content?.[0]?.text || "", /MCP_ALLOW_EXECUTABLE_ARG/);
  }

  assert.equal(
    await fs.access(markerPath).then(() => true, () => false),
    false,
    "a rejected path override must not execute the derived bridge command"
  );

  const inspection = await client.callTool({
    name: "check_fulu_orca_setup",
    arguments: {
      platform: "darwin",
      slicer_path: bundle.slicerPath,
      plugin_dir: bundle.pluginDir,
      runtime_dir: bundle.runtimeDir,
      run_bridge_probe: false,
    },
  });
  assert.equal(inspection.isError, undefined, "path overrides remain available for non-executing inspection");
  assert.equal(parseJsonResult(inspection).status, "ready");
});

test("slicer_path cannot select an executable without explicit opt-in", async (t) => {
  const tempDir = await trackedMkdtemp(path.join(os.tmpdir(), "slicer-selector-gate-"));
  const executable = path.join(tempDir, "unexpected-slicer");
  const markerPath = path.join(tempDir, "executed");
  await fs.writeFile(
    executable,
    `#!/bin/sh\nprintf executed > '${markerPath}'\nexit 17\n`,
    { mode: 0o755 }
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_MODEL: "",
      MCP_ALLOW_EXECUTABLE_ARG: "",
      MCP_ALLOW_BRIDGE_COMMAND_ARG: "1",
    },
    stderr: "pipe",
  });
  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  await client.connect(transport);
  const rejected = await client.callTool({
    name: "slice_stl",
    arguments: {
      stl_path: SAMPLE_STL,
      slicer_type: "orcaslicer",
      slicer_path: executable,
    },
  });

  assert.equal(rejected.isError, true);
  assert.match(rejected.content?.[0]?.text || "", /slicer_path/);
  assert.match(rejected.content?.[0]?.text || "", /MCP_ALLOW_EXECUTABLE_ARG/);
  assert.equal(
    await fs.access(markerPath).then(() => true, () => false),
    false,
    "the rejected slicer_path must never execute"
  );
});

test("empty slicer_path preserves env fallback without enabling executable arguments", async (t) => {
  const fakeSlicer = await createFakeBambuProjectSlicer(t);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_SERIAL: "TEST_SERIAL",
      BAMBU_TOKEN: "TEST_TOKEN",
      BAMBU_MODEL: "",
      SLICER_PATH: fakeSlicer,
      MCP_ALLOW_EXECUTABLE_ARG: "",
      MCP_ALLOW_BRIDGE_COMMAND_ARG: "",
    },
    stderr: "pipe",
  });
  const client = createClient();
  t.after(async () => { await closeTransport(transport); });

  await client.connect(transport);
  const result = await client.callTool({
    name: "slice_stl",
    arguments: {
      stl_path: SAMPLE_STL,
      slicer_type: "orcaslicer-bambulab",
      slicer_path: "",
      bambu_model: "p1s",
    },
  });

  assert.equal(result.isError, undefined);
});

test("print_3mf ignores slicer_path when the archive already contains gcode", async (t) => {
  const tempDir = await trackedMkdtemp(path.join(os.tmpdir(), "ready-3mf-selector-"));
  const threeMFPath = path.join(tempDir, "ready.gcode.3mf");
  const executable = path.join(tempDir, "unexpected-slicer");
  const markerPath = path.join(tempDir, "executed");
  const zip = new JSZip();
  zip.file("Metadata/plate_1.gcode", "; ready to print\n");
  await fs.writeFile(threeMFPath, await zip.generateAsync({ type: "nodebuffer" }));
  await fs.writeFile(
    executable,
    `#!/bin/sh\nprintf executed > '${markerPath}'\nexit 17\n`,
    { mode: 0o755 }
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_SERIAL: "TEST_SERIAL",
      BAMBU_TOKEN: "TEST_TOKEN",
      BAMBU_MODEL: "",
      MCP_ALLOW_EXECUTABLE_ARG: "",
      MCP_ALLOW_BRIDGE_COMMAND_ARG: "",
    },
    stderr: "pipe",
  });
  const client = createClient();
  t.after(async () => {
    await closeTransport(transport);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  await client.connect(transport);
  const result = await client.callTool({
    name: "print_3mf",
    arguments: {
      three_mf_path: threeMFPath,
      bambu_model: "p1s",
      slicer_path: executable,
    },
  });
  const resultText = result.content?.[0]?.text || "";
  assert.doesNotMatch(resultText, /MCP_ALLOW_EXECUTABLE_ARG/);
  assert.equal(
    await fs.access(markerPath).then(() => true, () => false),
    false,
    "a slicer selector supplied with a ready-to-print archive must not execute"
  );
});

test("printer model safety: BAMBU_MODEL env var accepted as default", async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      BAMBU_SERIAL: "TEST_SERIAL",
      BAMBU_TOKEN: "TEST_TOKEN",
      BAMBU_MODEL: "p1s",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);

  // With BAMBU_MODEL=p1s env, print_3mf without explicit model should
  // get past model validation (error about file, not model)
  const result = await client.callTool({
    name: "print_3mf",
    arguments: { three_mf_path: "/tmp/nonexistent_test.3mf" },
  });
  assert.equal(result.isError, true);
  const errorText = result.content?.[0]?.text || "";
  assert.ok(
    !errorText.toLowerCase().includes("bambu_model"),
    `With BAMBU_MODEL env, error should be about file not model, got: ${errorText}`
  );
});

test("stdio transport: initialize, list tools, call success + structured failure", async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
    },
    stderr: "pipe",
  });

  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await client.connect(transport);
  assert.equal(client.getServerVersion()?.name, "mcp-3d-printer-server");

  const listToolsResult = await client.listTools();
  assertCommonToolPresence(listToolsResult);

  const success = await client.callTool({
    name: "get_stl_info",
    arguments: {
      stl_path: SAMPLE_STL,
    },
  });

  assert.equal(success.isError, undefined);
  const successPayload = parseJsonResult(success);
  assert.equal(successPayload.fileName, "sample_cube.stl");
  assert.equal(successPayload.faceCount, 12);

  const failure = await client.callTool({
    name: "get_stl_info",
    arguments: {},
  });

  assert.equal(failure.isError, true);
  assert.equal(failure.structuredContent?.status, "error");
  assert.equal(typeof failure.structuredContent?.suggestion, "string");
});

test("streamable-http transport: initialize, list tools, call success + origin rejection", async (t) => {
  const port = await getFreePort();
  const endpoint = `http://127.0.0.1:${port}/mcp`;

  const childProcess = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      MCP_TRANSPORT: "streamable-http",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_PORT: String(port),
      MCP_HTTP_PATH: "/mcp",
      MCP_HTTP_ALLOWED_ORIGINS: "http://localhost",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderrOutput = "";
  childProcess.stderr?.on("data", (chunk) => {
    stderrOutput += chunk.toString();
  });

  t.after(async () => {
    await terminateChildProcess(childProcess);
  });

  const transport = new StreamableHTTPClientTransport(new URL(endpoint));
  const client = createClient();

  t.after(async () => {
    await closeTransport(transport);
  });

  await waitForHttpServerReady(endpoint);
  await client.connect(transport);

  assert.equal(client.getServerVersion()?.name, "mcp-3d-printer-server");

  const listToolsResult = await client.listTools();
  assertCommonToolPresence(listToolsResult);

  const success = await client.callTool({
    name: "get_stl_info",
    arguments: {
      stl_path: SAMPLE_STL,
    },
  });

  const successPayload = parseJsonResult(success);
  assert.equal(successPayload.fileName, "sample_cube.stl");

  await t.test("malformed JSON returns 400 without breaking the active MCP session", async () => {
    for (const body of ["{", '{"jsonrpc":"2.0",}']) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 400);
      assert.match(response.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual(await response.json(), { error: "Invalid JSON body" });
      assertCommonToolPresence(await client.listTools());
    }
  });

  const forbiddenOriginResponse = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://malicious.local",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-05",
        capabilities: {},
        clientInfo: {
          name: "origin-test-client",
          version: "1.0.0",
        },
      },
    }),
  });

  assert.equal(
    forbiddenOriginResponse.status,
    403,
    `Expected 403 for forbidden origin. stderr: ${stderrOutput}`
  );

  const wrongPathResponse = await fetch(`http://127.0.0.1:${port}/not-mcp`, {
    method: "POST",
  });
  assert.equal(wrongPathResponse.status, 404);
});

test("legacy HTTP and SSE entrypoints delegate to maintained streamable HTTP runtime", async (t) => {
  await assertStreamableHttpEntrypoint(t, path.join(REPO_ROOT, "dist", "http-server.js"), "HTTP_PORT");
  await assertStreamableHttpEntrypoint(t, path.join(REPO_ROOT, "dist", "sse-server.js"), "SSE_PORT");
});

test("streamable HTTP entrypoints work without a global Web Crypto API, as on Node.js 18", async (t) => {
  // Node.js 18 exposes Web Crypto only as node:crypto's webcrypto. The SDK's
  // HTTP transport calls the global, which @hono/node-server 2.x no longer installs.
  const withoutWebCrypto = ["--import", "data:text/javascript,delete globalThis.crypto"];
  await assertStreamableHttpEntrypoint(t, path.join(REPO_ROOT, "dist", "http-server.js"), "HTTP_PORT", withoutWebCrypto);
  await assertStreamableHttpEntrypoint(t, path.join(REPO_ROOT, "dist", "sse-server.js"), "SSE_PORT", withoutWebCrypto);
});

test("skip-object listing gives every copy its own identify_id from slice_info, never paired by position", async () => {
  // Bambu Studio's GUI slice (h2d_gui_sliced): 20 copies of two objects, so names repeat and
  // plate_1.json's bbox_objects carry internal ids (6495, 6476, ...) the printer doesn't know.
  const fixture = path.join(REPO_ROOT, "tests/fixtures/h2d_gui_sliced");
  const sliceInfo = await fs.readFile(path.join(fixture, "slice_info.config"), "utf8");
  const zip = new JSZip();
  zip.file("Metadata/plate_1.json", await fs.readFile(path.join(fixture, "plate_1.json"), "utf8"));
  zip.file("Metadata/slice_info.config", sliceInfo);
  const tempPath = path.join(os.tmpdir(), `plate-objects-${Date.now()}.3mf`);
  await fs.writeFile(tempPath, await zip.generateAsync({ type: "nodebuffer" }));
  try {
    const plateObjects = await analyze3MFPlateObjects(tempPath, 0);
    const expected = [...sliceInfo.matchAll(/<object identify_id="(\d+)" name="([^"]+)"/g)].map(m => [Number(m[1]), m[2]]);
    assert.equal(expected.length, 20);
    assert.deepEqual(plateObjects.objects.map(o => [o.id, o.name]), expected);
    assert.equal(plateObjects.labelObjectEnabled, true);
    // Copies share a name, so no first-layer box can be told apart for them.
    assert.ok(plateObjects.objects.every(o => o.area === null && o.bbox === null && o.skipped === false));
    // Plate 2 was not sliced in this file: no ids, rather than plate 1's.
    await assert.rejects(analyze3MFPlateObjects(tempPath, 1), /Plate 2 was not sliced/);
  } finally {
    await fs.rm(tempPath, { force: true });
  }
});

test("skip-object listing of a Bambu Studio CLI slice with three copies", async () => {
  // Bambu Studio 02.08.02.61 CLI slice of three cube copies (Nov 6 2026): slice_info identify_ids 15, 26, 37;
  // plate_1.json bbox_objects ids 50, 51, 52 are internal object ids.
  const file = path.join(REPO_ROOT, "tests/fixtures/studio-02.08.02.61/p1s-three-copies.3mf");
  const plateObjects = await analyze3MFPlateObjects(file, 0);
  assert.deepEqual(plateObjects.objects.map(o => [o.id, o.name, o.area]), [[15, "cube.stl_1", 400], [26, "cube.stl_2", 400], [37, "cube.stl_3", 400]]);
  assert.ok(plateObjects.objects.every(o => Array.isArray(o.bbox) && o.bbox.length === 4));
  // The wipe tower's box is never a skippable object, even when plate_N.json lists one.
  const zip = await JSZip.loadAsync(await fs.readFile(file));
  const plate = JSON.parse(await zip.file("Metadata/plate_1.json").async("string"));
  plate.bbox_objects.push({ id: 1001, name: "wipe_tower", area: 100, bbox: [0, 0, 10, 10] });
  zip.file("Metadata/plate_1.json", JSON.stringify(plate));
  const withTower = path.join(os.tmpdir(), `plate-objects-tower-${Date.now()}.3mf`);
  await fs.writeFile(withTower, await zip.generateAsync({ type: "nodebuffer" }));
  try {
    assert.deepEqual((await analyze3MFPlateObjects(withTower, 0)).objects.map(o => o.id), [15, 26, 37]);
  } finally {
    await fs.rm(withTower, { force: true });
  }
});

test("skip-object listing refuses a 3MF without slice_info instead of offering internal bbox ids", async () => {
  const fixture = path.join(REPO_ROOT, "tests/fixtures/h2d_gui_sliced");
  const zip = new JSZip();
  zip.file("Metadata/plate_1.json", await fs.readFile(path.join(fixture, "plate_1.json"), "utf8"));
  const tempPath = path.join(os.tmpdir(), `plate-objects-bbox-${Date.now()}.3mf`);
  await fs.writeFile(tempPath, await zip.generateAsync({ type: "nodebuffer" }));
  try {
    await assert.rejects(analyze3MFPlateObjects(tempPath, 0), /slice_info\.config/);
  } finally {
    await fs.rm(tempPath, { force: true });
  }
});
