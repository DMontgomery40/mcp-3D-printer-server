import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import JSZip from "jszip";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { trackedMkdtempSync } from "./support/temp.mjs";
import {
  BAMBU_NATIVE_CERTIFICATES,
  OPEN_BAMBOO_NETWORKING_PINNED,
  hasOpenBambooNetworkingSlicerCredentials,
  isOpenBambooNetworkingPlatform,
  openBambooNetworkingTarget,
  sha256Hex as sha256,
} from "../dist/bambu-native.js";
import { BAMBU_NETWORK_CERTIFICATES } from "../dist/bambu-network-certs.js";
import { bambuPrintAdvisory } from "../dist/counterpart/progress.js";
import {
  extractTarGzPlugin,
  installOpenBambooNetworking,
  verifyOpenBambooNetworking,
} from "../scripts/setup-bambu-native.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ENTRY = path.join(ROOT, "dist/index.js");
const PRINTER_MODULE = new URL("../dist/printers/bambu.js", import.meta.url).href;
const quiet = () => {};

function tempDir(t, prefix) {
  const dir = trackedMkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTarGz(entries) {
  const blocks = [];
  for (const { name, content = "", typeFlag = "0" } of entries) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(name.length, 100), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = typeFlag.charCodeAt(0);
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const rem = body.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

test("OPEN_BAMBOO_NETWORKING_PINNED and tar.gz installer work across macOS and Linux targets", async (t) => {
  assert.equal(OPEN_BAMBOO_NETWORKING_PINNED.repository, "ClusterM/open-bamboo-networking");
  assert.equal(isOpenBambooNetworkingPlatform("linux", "arm64"), true);
  assert.equal(isOpenBambooNetworkingPlatform("darwin", "arm64"), true);

  for (const [platform, arch] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "arm64"], ["darwin", "x64"]]) {
    const dir = tempDir(t, `mcp3d-obn-${platform}-${arch}-`);
    const home = path.join(dir, "home");
    const target = openBambooNetworkingTarget(platform, arch);
    const ext = platform === "darwin" ? ".dylib" : ".so";
    const prefix = `obn-${target}/lib/v02.09.02/`;
    const pluginName = `libbambu_networking${ext}`;
    const sourceName = `libBambuSource${ext}`;
    const pluginBytes = Buffer.from(`PLUGIN-${target}`);
    const sourceBytes = Buffer.from(`SOURCE-${target}`);
    const archive = makeTarGz([
      { name: `${prefix}${pluginName}`, content: pluginBytes },
      { name: `${prefix}${sourceName}`, content: sourceBytes },
    ]);
    const pinned = {
      ...OPEN_BAMBOO_NETWORKING_PINNED,
      targets: {
        [target]: {
          asset: `obn-${target}.tar.gz`,
          url: `https://downloads.invalid/obn-${target}.tar.gz`,
          sha256: sha256(archive),
          memberPrefix: prefix,
          members: { [pluginName]: sha256(pluginBytes), [sourceName]: sha256(sourceBytes) },
        },
      },
    };
    const extracted = extractTarGzPlugin(archive, prefix, pinned.targets[target].members);
    assert.equal(extracted.get(pluginName).toString("utf8"), `PLUGIN-${target}`);

    const macHelper = path.join(dir, "mac-helper");
    if (platform === "darwin") fs.writeFileSync(macHelper, "#!/bin/sh\necho plugin=ok\n", { mode: 0o755 });
    const checked = [];
    await installOpenBambooNetworking({
      home,
      pinned,
      fetchBytes: async () => archive,
      build: (out) => fs.writeFileSync(out, "#!/bin/sh\necho plugin=ok\n", { mode: 0o755 }),
      check: (paths) => checked.push(paths.plugin),
      log: quiet,
      platform,
      arch,
      macHelperCandidates: platform === "darwin" ? [macHelper] : [],
    });
    assert.equal(checked.length, 1);
    for (const cert of BAMBU_NATIVE_CERTIFICATES) {
      assert.equal(sha256(fs.readFileSync(path.join(home, "cert", cert))), BAMBU_NETWORK_CERTIFICATES[cert].sha256);
    }
    const report = verifyOpenBambooNetworking({
      home,
      pinned,
      check: (paths) => checked.push(paths.plugin),
      platform,
      arch,
      macHelperCandidates: platform === "darwin" ? [macHelper] : [],
    });
    assert.equal(report.ok, true, JSON.stringify(report));
  }
});

test("bambuPrintAdvisory handles open_bamboo_networking with and without user slicer credentials", (t) => {
  const dir = tempDir(t, "mcp3d-obn-creds-");
  assert.equal(hasOpenBambooNetworkingSlicerCredentials({ BAMBU_OBN_CONFIG_DIR: dir }), false);
  const cloudPrinter = { fun: "44029FD1B30F9CB7", gcode_state: "IDLE" };
  const advisory = bambuPrintAdvisory(cloudPrinter, { connectionMode: "open_bamboo_networking", obnSlicerCredentials: false });
  assert.equal(advisory?.code, "authorization-control-active");
  assert.match(advisory?.message ?? "", /Open Bamboo Networking/);
  assert.equal(bambuPrintAdvisory(cloudPrinter, { connectionMode: "open_bamboo_networking", obnSlicerCredentials: true }), undefined);
});

test("mcp-3D-printer-server routes print_3mf, controls, status, and counterpart_print_route through open_bamboo_networking", async (t) => {
  const dir = tempDir(t, "mcp3d-obn-stdio-");
  const obnHome = path.join(dir, "obn-home");
  const eventsFile = path.join(dir, "events.jsonl");
  const helper = path.join(dir, "helper.mjs");
  const threeMf = path.join(dir, "cube.3mf");
  fs.writeFileSync(eventsFile, "");
  fs.writeFileSync(helper, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const e = process.env;
const mode = process.argv[2];
appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({
  mode,
  plugin: e.BAMBU_NATIVE_PLUGIN,
  tryEmmc: e.BAMBU_NATIVE_TRY_EMMC_PRINT,
  command: e.BAMBU_NATIVE_COMMAND_JSON ? JSON.parse(e.BAMBU_NATIVE_COMMAND_JSON) : undefined,
}) + "\\n");
if (mode === "--check-plugin") {
  console.error("[obn] Loaded Open Bamboo Networking plugin, version v2.4.1, ABI 02.09.02.99");
  console.log("plugin_version=02.09.02.99");
  console.log("plugin=ok");
  process.exit(0);
}
if (mode === "--print-authorized" || mode === "--command-authorized") {
  const rl = createInterface({ input: process.stdin });
  const line = new Promise(resolve => rl.once("line", resolve));
  console.log("native_dispatch_request=1");
  if (await line !== "native_dispatch_authorized=1") process.exit(21);
  rl.close();
}
console.log(mode.startsWith("--command") ? "native_command result=0" : "native_print result=0");
`, { mode: 0o755 });

  const ext = process.platform === "darwin" ? ".dylib" : ".so";
  fs.mkdirSync(path.join(obnHome, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(obnHome, "cert"), { recursive: true });
  fs.mkdirSync(path.join(obnHome, "config"), { recursive: true });
  fs.writeFileSync(path.join(obnHome, "plugins", `libbambu_networking${ext}`), "PLACEHOLDER");
  fs.writeFileSync(path.join(obnHome, "plugins", `libBambuSource${ext}`), "PLACEHOLDER");
  for (const cert of BAMBU_NATIVE_CERTIFICATES) fs.writeFileSync(path.join(obnHome, "cert", cert), "CERT");

  const zip = new JSZip();
  zip.file("3D/3dmodel.model", '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources/><build/></model>');
  zip.file("Metadata/plate_1.gcode", "; printer_model = Bambu Lab P1S\n; nozzle_diameter = 0.4\n; filament_type = PLA\n; curr_bed_type = Textured PEI Plate\n; filament_colour = #FFFFFF\nM104 S220\nM140 S60\nG1 X10 Y10 Z0.2\n");
  zip.file("Metadata/plate_1.json", JSON.stringify({ filament_ids: [0] }));
  zip.file("Metadata/project_settings.config", JSON.stringify({ printer_model: "p1s", nozzle_diameter: ["0.4"], filament_type: ["PLA"], filament_colour: ["#FFFFFF"], filament_ids: ["GFL99"], curr_bed_type: "Textured PEI Plate" }));
  fs.writeFileSync(threeMf, await zip.generateAsync({ type: "nodebuffer" }));
  fs.writeFileSync(path.join(dir, ".env"), "BAMBU_SERIAL=01PTESTSERIAL\nBAMBU_DEFAULT_CONNECTION_MODE=lan_mqtt_ftps\nBAMBU_DEFAULT_CONNECTION_TYPE=lan\n", { mode: 0o600 });

  const preload = `
    import { BambuImplementation } from ${JSON.stringify(PRINTER_MODULE)};
    BambuImplementation.prototype.disconnectAll = async () => {};
    BambuImplementation.prototype.getPrinter = async () => { throw new Error("Direct MQTT must not be used for open_bamboo_networking"); };
    BambuImplementation.prototype.getSafetyStatus = async () => ({
      connected: true, model: "p1s", status: "IDLE", serial: "01PTESTSERIAL",
      raw: {
        model: "p1s", gcode_state: "IDLE", nozzle_diameter: "0.4", print_error: 0, hms: [],
        sdcard: true, home_flag: 0x100,
        ams: { ams: [{ id: "0", tray: [{ id: "0", tray_type: "PLA", tray_color: "FFFFFFFF" }] }] },
      },
      observation: { source: "mqtt", receivedAt: Date.now(), requestedAt: Date.now() - 1, identitySource: "report" },
    });
  `;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, ENTRY],
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: path.join(dir, "user-home"),
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      PRINTER_HOST: "192.0.2.10",
      BAMBU_SERIAL: "01PTESTSERIAL",
      BAMBU_TOKEN: "secret-code-1234",
      BAMBU_MODEL: "p1s",
      BAMBU_STUDIO_CONFIG: "",
      BAMBU_OBN_HOME: obnHome,
      BAMBU_NATIVE_HELPER: helper,
      BAMBU_NATIVE_ALLOW_UNPINNED_PLUGIN: "1",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "mcp3d-obn-test", version: "1" });
  t.after(async () => { await client.close(); });
  await client.connect(transport);
  await client.listTools();

  const status = JSON.parse((await client.callTool({ name: "open_bamboo_networking_status", arguments: { check_plugin: true } })).content[0].text);
  assert.equal(status.available, true);
  assert.equal(status.pluginCheck.status, "ok");

  const badSetup = await client.callTool({ name: "counterpart_print_route", arguments: { route: "developer", setup: true } });
  assert.equal(badSetup.isError, true);

  const switched = JSON.parse((await client.callTool({ name: "counterpart_print_route", arguments: { route: "open_bamboo_networking", setup: true } })).content[0].text);
  assert.deepEqual([switched.route, switched.mode, switched.type], ["open_bamboo_networking", "open_bamboo_networking", "lan"]);
  assert.equal(switched.options.find(o => o.id === "open_bamboo_networking")?.canSetUp, undefined);
  assert.match(fs.readFileSync(path.join(dir, ".env"), "utf8"), /BAMBU_DEFAULT_CONNECTION_MODE=open_bamboo_networking/);

  const printed = await client.callTool({ name: "print_3mf", arguments: { three_mf_path: threeMf, ams_slots: [0], use_ams: true } });
  assert.notEqual(printed.isError, true, printed.content?.[0]?.text);
  const body = JSON.parse(printed.content[0].text);
  assert.equal(body.connectionMode, "open_bamboo_networking");
  assert.equal(body.route, "open-bamboo-networking");

  const paused = await client.callTool({ name: "pause_print", arguments: {} });
  assert.notEqual(paused.isError, true, paused.content?.[0]?.text);

  const ev = fs.readFileSync(eventsFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  assert.ok(ev.some(e => e.mode === "--print-authorized" && e.tryEmmc === "false"));
  const pauseEv = ev.find(e => e.mode === "--command" && e.command?.print?.command === "pause");
  assert.ok(pauseEv);
  assert.ok(Number(pauseEv.command.print.sequence_id) >= 20_000 && Number(pauseEv.command.print.sequence_id) <= 29_999);
});
