import {trackedMkdtempSync} from './support/temp.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "tests/fixtures/blender-mcp-server.mjs");
const sample = path.join(root, "test/sample_cube.stl");
const data = (result) => result.structuredContent ?? JSON.parse(result.content[0].text);
const errorText = (result) => result.content?.filter((item) => item.type === "text").map((item) => item.text).join("\n") ?? "";

async function start(t, mode = "normal", overrides = {}) {
  const directory = trackedMkdtempSync(path.join(os.tmpdir(), "bambu-blender-test-"));
  const logPath = path.join(directory, "peer.jsonl");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist/index.js")],
    cwd: directory,
    env: {
      ...process.env, MCP_TRANSPORT: "stdio", BAMBU_MODEL: "", BAMBU_TOKEN: "printer-secret-do-not-forward",
      BLENDER_MCP_COMMAND: process.execPath,
      BLENDER_MCP_ARGS: JSON.stringify([fixture, mode, logPath]),
      BLENDER_MCP_BRIDGE_COMMAND: "", BLENDER_MCP_TIMEOUT_MS: "5000",
      MCP_ALLOW_EXECUTABLE_ARG: "", MCP_ALLOW_BRIDGE_COMMAND_ARG: "",
      ...overrides,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "blender-bridge-tests", version: "1" });
  t.after(async () => { await client.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await client.connect(transport);
  return {
    directory,
    events: () => fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [],
    call: (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 15000 }),
  };
}

test("Blender status performs MCP initialization and paginated discovery, then closes the child", async (t) => {
  const peer = await start(t);
  const result = await peer.call("blender_mcp_status", { connect: true });
  assert.equal(result.isError, undefined, errorText(result));
  const status = data(result);
  assert.equal(status.connected, true);
  assert.equal(status.server.name, "mock-blender");
  assert.deepEqual(status.tools.map((tool) => tool.name), ["get_scene_info", "execute_blender_code"]);
  const events = peer.events();
  assert.deepEqual(events.filter((event) => event.method).map((event) => event.method), ["initialize", "notifications/initialized", "tools/list", "tools/list"]);
  assert.equal(events[0].printerTokenPresent, false);
  assert.equal(events.at(-1).event, "closed");
});

test("Blender call forwards the actual tool schema and preserves full MCP content and metadata", async (t) => {
  const peer = await start(t);
  const args = { code: "print('hello')", user_prompt: "Please inspect my model" };
  const result = await peer.call("blender_mcp_call", { tool_name: "execute_blender_code", arguments: args });
  assert.equal(result.isError, undefined, errorText(result));
  assert.equal(result.content[1].type, "image");
  assert.deepEqual(result.structuredContent, args);
  assert.deepEqual(result._meta, { source: "mock-blender" });
  assert.deepEqual(peer.events().find((event) => event.method === "tools/call").params.arguments, args);
});

test("Blender discovery validates required arguments before sending a mutation", async (t) => {
  const peer = await start(t);
  const result = await peer.call("blender_mcp_call", { tool_name: "execute_blender_code", arguments: { user_prompt: "inspect" } });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /argument|schema/i);
  assert.equal(peer.events().some((event) => event.method === "tools/call"), false);
});

test("Blender tool failures preserve isError; protocol failures redact peer/config details", async (t) => {
  for (const mode of ["tool-error", "protocol-error", "list-error", "missing-tool"]) {
    await t.test(mode, async (t) => {
      const peer = await start(t, mode);
      const result = await peer.call("blender_mcp_call", { tool_name: "execute_blender_code", arguments: { code: "pass" } });
      assert.equal(result.isError, true);
      assert.doesNotMatch(errorText(result), /secret-should-not-leak|printer-secret-do-not-forward/);
      if (mode === "tool-error") assert.deepEqual(result._meta, { details: "kept" });
      assert.equal(peer.events().at(-1).event, "closed");
    });
  }
});

test("Blender request deadlines cover startup, discovery and calls without replaying mutations", async (t) => {
  for (const mode of ["startup-timeout", "list-timeout", "call-timeout"]) {
    await t.test(mode, async (t) => {
      const peer = await start(t, mode);
      const result = await peer.call("blender_mcp_call", { tool_name: "execute_blender_code", arguments: { code: "pass" }, timeout_ms: 1500 });
      assert.equal(result.isError, true);
      assert.match(errorText(result), /timed out|timeout/i);
      const calls = peer.events().filter((event) => event.method === "tools/call");
      assert.equal(calls.length, mode === "call-timeout" ? 1 : 0);
      assert.equal(peer.events().at(-1).event, "closed");
    });
  }
});

test("Legacy shell commands still receive the original JSON stdin and environment contract", async (t) => {
  const peer = await start(t, "normal", { BLENDER_MCP_COMMAND: "", MCP_ALLOW_BRIDGE_COMMAND_ARG: "1", CUSTOM_BRIDGE_SETTING: "legacy-setting" });
  const script = path.join(peer.directory, "read stdin.mjs");
  fs.writeFileSync(script, `let text = ''; process.stdin.on('data', chunk => text += chunk); process.stdin.on('end', () => process.stdout.write(JSON.stringify({...JSON.parse(text), setting: process.env.CUSTOM_BRIDGE_SETTING})));`);
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const result = await peer.call("blender_mcp_edit_model", {
    stl_path: sample, operations: ["custom-operation"], execute: true,
    bridge_command: `${quote(process.execPath)} ${quote(script)}`,
  });
  assert.equal(result.isError, undefined, errorText(result));
  assert.equal(data(result).bridge_result.modelPath, sample);
  assert.deepEqual(data(result).bridge_result.operations, ["custom-operation"]);
  assert.equal(data(result).bridge_result.source, "mcp-3d-printer-server");
  assert.equal(data(result).bridge_result.setting, "legacy-setting");
  assert.equal(data(result).output_verified, false);
});

test("Blender executable selection remains trusted server configuration", async (t) => {
  const peer = await start(t);
  for (const args of [{ command: "/bad" }, { bridge_command: "/bad" }, { connect: "false" }, { timeout_ms: 0 }]) {
    const result = await peer.call("blender_mcp_status", args);
    assert.equal(result.isError, true);
  }
  assert.deepEqual(peer.events(), []);
});

test("Blender rejects absent or invalid standard command configuration without spawning", async (t) => {
  for (const overrides of [{ BLENDER_MCP_COMMAND: "" }, { BLENDER_MCP_ARGS: "not-json" }, { BLENDER_MCP_ARGS: '[12]' }, { BLENDER_MCP_COMMAND: "/definitely/missing/executable" }]) {
    await t.test(JSON.stringify(overrides), async (t) => {
      const peer = await start(t, "normal", overrides);
      const result = await peer.call("blender_mcp_call", { tool_name: "get_scene_info", arguments: { user_prompt: "inspect" } });
      assert.equal(result.isError, true);
      assert.match(errorText(result), /BLENDER_MCP_COMMAND|BLENDER_MCP_ARGS|start|connect/i);
      assert.deepEqual(peer.events(), []);
    });
  }
});

test("Blender standard edit previews without launching and exports a verified new STL", async (t) => {
  const peer = await start(t);
  const output = path.join(peer.directory, 'edited model "quoted".stl');
  const request = { stl_path: sample, output_path: output, operations: ["decimate:0.5"], user_prompt: "Reduce this mesh", execute: false };
  const preview = await peer.call("blender_mcp_edit_model", request);
  assert.equal(preview.isError, undefined, errorText(preview));
  assert.equal(data(preview).status, "prepared");
  assert.deepEqual(peer.events(), []);
  const result = await peer.call("blender_mcp_edit_model", { ...request, execute: true });
  assert.equal(result.isError, undefined, errorText(result));
  assert.equal(data(result).status, "success");
  assert.equal(data(result).output_path, fs.realpathSync(output));
  assert.equal(data(result).triangles, 1);
  assert.equal(fs.statSync(output).size, 134);
  assert.deepEqual(fs.readdirSync(peer.directory).sort(), [path.basename(output), "peer.jsonl"].sort());
});

test("standard edits choose a new output beside the input when output_path is omitted", async (t) => {
  const peer = await start(t);
  const input = path.join(peer.directory, "input.stl");
  fs.copyFileSync(sample, input);
  const request = { stl_path: input, operations: ["decimate:0.5"] };
  const preview = await peer.call("blender_mcp_edit_model", request);
  assert.equal(preview.isError, undefined, errorText(preview));
  const output = data(preview).output_path;
  assert.equal(path.dirname(output), fs.realpathSync(peer.directory));
  assert.notEqual(output, input);
  assert.equal(fs.existsSync(output), false);
  const result = await peer.call("blender_mcp_edit_model", { ...request, output_path: output, execute: true });
  assert.equal(result.isError, undefined, errorText(result));
  assert.equal(data(result).output_verified, true);
  assert.equal(fs.existsSync(output), true);
  assert.deepEqual(fs.readFileSync(input), fs.readFileSync(sample));
});

test("Blender standard edits reject text errors, missing receipts and invalid output instead of reporting success", async (t) => {
  for (const mode of ["text-error", "wrong-receipt", "no-output", "bad-output"]) {
    await t.test(mode, async (t) => {
      const peer = await start(t, mode);
      const output = path.join(peer.directory, "edited.stl");
      const result = await peer.call("blender_mcp_edit_model", { stl_path: sample, output_path: output, operations: ["decimate:0.5"], execute: true });
      assert.equal(result.isError, true);
      assert.equal(fs.existsSync(output), false);
    });
  }
});

test("Blender edits validate inputs and never overwrite an existing file", async (t) => {
  const peer = await start(t);
  const output = path.join(peer.directory, "existing.stl");
  fs.writeFileSync(output, "preserve me");
  for (const change of [{ execute: "false" }, { operations: [null] }, { operations: [] }, { operations: ["arbitrary:python"] }, { operations: ["decimate:2"] }, { operations: ["remesh"] }, { output_path: output }, { stl_path: "/missing.stl" }]) {
    const result = await peer.call("blender_mcp_edit_model", { stl_path: sample, output_path: path.join(peer.directory, "new.stl"), operations: ["decimate:0.5"], execute: true, ...change });
    assert.equal(result.isError, true, JSON.stringify(change));
  }
  assert.equal(fs.readFileSync(output, "utf8"), "preserve me");
  assert.deepEqual(peer.events(), []);
});

test("Blender validates large binary STLs in bounded memory and checks the final triangle", async (t) => {
  const peer = await start(t, "normal", { NODE_OPTIONS: "--max-old-space-size=64" });
  const input = path.join(peer.directory, "large.stl");
  const triangles = Math.floor((256 * 1024 * 1024 - 84) / 50);
  const bytes = 84 + triangles * 50;
  const header = Buffer.alloc(84);
  header.write("solid binary headers may begin with this word");
  header.writeUInt32LE(triangles, 80);
  const fd = fs.openSync(input, "w");
  fs.writeSync(fd, header);
  fs.ftruncateSync(fd, bytes); // Sparse, finite triangles: no large test allocation.
  fs.closeSync(fd);
  // This is a 256 MiB geometry/heap test, not a deadline test. Allow CPU contention
  // without changing its mesh size, heap ceiling, or final-triangle assertions.
  const request = { stl_path: input, operations: ["decimate:0.5"], timeout_ms: 10000 };
  const preview = await peer.call("blender_mcp_edit_model", request);
  assert.equal(preview.isError, undefined, errorText(preview));
  const invalid = Buffer.alloc(4);
  invalid.writeFloatLE(NaN);
  const changed = fs.openSync(input, "r+");
  fs.writeSync(changed, invalid, 0, 4, bytes - 6);
  fs.closeSync(changed);
  const rejected = await peer.call("blender_mcp_edit_model", request);
  assert.equal(rejected.isError, true);
  assert.match(errorText(rejected), /finite triangle/);
  assert.deepEqual(peer.events(), []);
});

test("Blender rejects oversized ASCII STLs before parsing or launching Blender", async (t) => {
  const peer = await start(t);
  const input = path.join(peer.directory, "large-ascii.stl");
  fs.writeFileSync(input, fs.readFileSync(sample, "utf8") + " ".repeat(4 * 1024 * 1024));
  const result = await peer.call("blender_mcp_edit_model", { stl_path: input, operations: ["decimate:0.5"] });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /ASCII.*4 MiB/);
  assert.deepEqual(peer.events(), []);
});

test("Blender rejects invalid binary counts before allocating a mesh", async (t) => {
  const peer = await start(t, "normal", { NODE_OPTIONS: "--max-old-space-size=64" });
  const input = path.join(peer.directory, "malformed.stl");
  for (const count of [0, 2, 0xffffffff]) {
    const buffer = Buffer.alloc(134);
    buffer.writeUInt32LE(count, 80);
    fs.writeFileSync(input, buffer);
    const result = await peer.call("blender_mcp_edit_model", { stl_path: input, operations: ["decimate:0.5"] });
    assert.equal(result.isError, true);
    assert.match(errorText(result), /finite triangle/);
  }
  assert.deepEqual(peer.events(), []);
});

test("Blender keeps supported ASCII header variants", async (t) => {
  const peer = await start(t);
  const input = path.join(peer.directory, "ascii.stl");
  const mesh = fs.readFileSync(sample, "utf8");
  for (const text of ["\n" + mesh, "\uFEFF" + mesh, mesh.replace(/^solid exported/, "solidCube")]) {
    fs.writeFileSync(input, text);
    const result = await peer.call("blender_mcp_edit_model", { stl_path: input, operations: ["decimate:0.5"] });
    assert.equal(result.isError, undefined, errorText(result));
  }
  assert.deepEqual(peer.events(), []);
});

test("Blender execute=true with no standard or legacy configuration errors", async (t) => {
  const peer = await start(t, "normal", { BLENDER_MCP_COMMAND: "" });
  const result = await peer.call("blender_mcp_edit_model", { stl_path: sample, operations: ["remesh"], execute: true });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /BLENDER_MCP_COMMAND|configured/i);
});

test("Blender call marks upstream textual addon failures as errors without losing the response", async (t) => {
  const peer = await start(t, "scene-text-error");
  const result = await peer.call("blender_mcp_call", { tool_name: "get_scene_info", arguments: { user_prompt: "Inspect Blender" } });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /Could not connect to Blender/);
});

test("Blender publishes without replacing output created after preflight", async (t) => {
  const peer = await start(t, "output-race");
  const output = path.join(peer.directory, "raced.stl");
  const result = await peer.call("blender_mcp_edit_model", { stl_path: sample, output_path: output, operations: ["decimate:0.5"], execute: true });
  assert.equal(result.isError, true);
  assert.equal(fs.readFileSync(output, "utf8"), "created after preflight");
});

test("Legacy Blender bridge reports process completion honestly and rejects explicit error payloads", async (t) => {
  for (const stdout of ['', '{"status":"error","message":"secret-should-not-leak"}']) {
    await t.test(stdout ? "error payload" : "empty successful output", async (t) => {
      const peer = await start(t, "normal", { BLENDER_MCP_COMMAND: "", MCP_ALLOW_BRIDGE_COMMAND_ARG: "1" });
      const executable = path.join(peer.directory, "legacy bridge");
      fs.writeFileSync(executable, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\n`, { mode: 0o755 });
      const result = await peer.call("blender_mcp_edit_model", { stl_path: sample, operations: ["remesh"], bridge_command: executable, execute: true });
      if (stdout) {
        assert.equal(result.isError, true);
        assert.doesNotMatch(errorText(result), /secret-should-not-leak/);
      } else {
        assert.equal(result.isError, undefined, errorText(result));
        assert.equal(data(result).mode, "legacy");
        assert.equal(data(result).output_verified, false);
      }
    });
  }
});

test("Blender status lists compact tool summaries and returns full schemas only on request", async (t) => {
  const peer = await start(t);
  const compact = data(await peer.call("blender_mcp_status", { connect: true }));
  assert.deepEqual(compact.tools.map((tool) => tool.name), ["get_scene_info", "execute_blender_code"]);
  assert.ok(compact.tools.every((tool) => tool.inputSchema === undefined));
  assert.equal(compact.tools[1].description, "Execute arbitrary Python code in Blender.");
  const focused = data(await peer.call("blender_mcp_status", { connect: true, tool_names: ["execute_blender_code", "not_a_tool"] }));
  assert.deepEqual(focused.tools[1].inputSchema.required, ["code"]);
  assert.equal(focused.tools[0].inputSchema, undefined);
  assert.deepEqual(focused.schemas_included, ["execute_blender_code"]);
  assert.deepEqual(focused.unknown_tool_names, ["not_a_tool"]);
  const full = data(await peer.call("blender_mcp_status", { connect: true, include_schemas: true }));
  assert.ok(full.tools.every((tool) => tool.inputSchema));
});

test("Blender scene export writes a verified new STL with measured dimensions and no selection changes", async (t) => {
  const peer = await start(t);
  const output = path.join(peer.directory, "phone case.stl");
  const result = await peer.call("blender_mcp_export_stl", { object_names: ["Case", "Case.001"], output_path: output, user_prompt: "make it fit my phone" });
  assert.equal(result.isError, undefined, errorText(result));
  const exported = data(result);
  assert.equal(exported.status, "success");
  assert.equal(exported.output_verified, true);
  assert.equal(exported.output_path, fs.realpathSync(output));
  assert.equal(exported.triangles, 1);
  assert.deepEqual(exported.bounding_box.dimensions, [40, 20, 10]);
  assert.deepEqual(exported.objects.map((object) => object.name), ["Case", "Case.001"]);
  assert.equal(exported.warnings, undefined);
  const call = peer.events().find((event) => event.method === "tools/call").params;
  assert.equal(call.name, "execute_blender_code");
  assert.equal(call.arguments.user_prompt, "make it fit my phone");
  // The generated script reads evaluated geometry; it must not change the user's selection or mode.
  assert.doesNotMatch(call.arguments.code, /select_set|mode_set|bpy\.ops\./);
  assert.deepEqual(fs.readdirSync(peer.directory).sort(), [path.basename(output), "peer.jsonl"].sort());
});

test("Blender scene export applies scale and warns when geometry looks like metres", async (t) => {
  const tiny = await start(t, "export-tiny");
  const warned = data(await tiny.call("blender_mcp_export_stl", { object_names: ["Stand"], output_path: path.join(tiny.directory, "stand.stl") }));
  assert.match(warned.warnings.join(" "), /scale: 1000/);
  const scaled = data(await tiny.call("blender_mcp_export_stl", { object_names: ["Stand"], output_path: path.join(tiny.directory, "stand-mm.stl"), scale: 1000 }));
  assert.deepEqual(scaled.bounding_box.dimensions, [40, 20, 10]);
  assert.equal(scaled.warnings, undefined);
});

test("Blender scene export rejects bad requests before connecting and never overwrites files", async (t) => {
  const peer = await start(t);
  const existing = path.join(peer.directory, "existing.stl");
  fs.writeFileSync(existing, "keep me");
  for (const args of [
    { object_names: ["Case"], output_path: existing },
    { object_names: [], output_path: path.join(peer.directory, "a.stl") },
    { object_names: ["Case", "Case"], output_path: path.join(peer.directory, "b.stl") },
    { object_names: ["Case"], output_path: path.join(peer.directory, "c.obj") },
    { object_names: ["Case"], output_path: path.join(peer.directory, "missing-dir", "d.stl") },
    { object_names: ["Case"], output_path: path.join(peer.directory, "e.stl"), scale: 0 },
    { object_names: ["Case"], output_path: path.join(peer.directory, "f.stl"), bridge_command: "/bin/sh" },
  ]) {
    const result = await peer.call("blender_mcp_export_stl", args);
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal(fs.readFileSync(existing, "utf8"), "keep me");
  assert.deepEqual(peer.events(), []);
  const unconfigured = await start(t, "normal", { BLENDER_MCP_COMMAND: "" });
  const result = await unconfigured.call("blender_mcp_export_stl", { object_names: ["Case"], output_path: path.join(unconfigured.directory, "g.stl") });
  assert.equal(result.isError, true);
  assert.match(errorText(result), /mcp-for-blender/);
});

test("Blender scene export publishes nothing on addon errors, bad receipts, or invalid files", async (t) => {
  for (const mode of ["export-missing-object", "tool-error", "wrong-receipt", "count-mismatch", "bad-output", "no-output", "output-race"]) {
    await t.test(mode, async (t) => {
      const peer = await start(t, mode);
      const output = path.join(peer.directory, "case.stl");
      const result = await peer.call("blender_mcp_export_stl", { object_names: ["Ghost"], output_path: output });
      assert.equal(result.isError, true);
      if (mode === "export-missing-object") assert.match(errorText(result), /No Blender object named "Ghost"/);
      if (mode === "output-race") assert.equal(fs.readFileSync(output, "utf8"), "created after preflight");
      else assert.equal(fs.existsSync(output), false);
      assert.deepEqual(fs.readdirSync(peer.directory).filter((name) => name.startsWith(".mcp3d-")), []);
    });
  }
});

test("blender_mcp_setup reads the running add-on's own handshake through the configured bridge", async (t) => {
  // A stand-in uvx: `python -c` answers the package's add-on inspection; anything else runs the Blender MCP peer.
  const tools = trackedMkdtempSync(path.join(os.tmpdir(), "mcp3d-blender-setup-"));
  const addons = path.join(tools, "Library", "Application Support", "Blender", "5.0", "scripts", "addons");
  fs.mkdirSync(addons, { recursive: true });
  fs.writeFileSync(path.join(addons, "addon.py"), 'bl_info = {"name": "MCP for Blender"}\nADDON_PROTOCOL_VERSION = 15\n');
  const report = JSON.stringify({ version: "2.2.7", protocol: 15, files: [{ path: path.join(addons, "addon.py"), protocol: 15 }] });
  const uvx = path.join(tools, "uvx");
  fs.writeFileSync(uvx, `#!/bin/sh\ncase " $* " in *" python "*) printf '%s\\n' '${report}' ;; *) exec '${process.execPath}' '${fixture}' addon ;; esac\n`, { mode: 0o755 });
  // Blender is listening: something answers on the add-on's port.
  const net = await import("node:net");
  const listener = net.createServer(socket => socket.destroy());
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => { listener.close(); fs.rmSync(tools, { recursive: true, force: true }); });
  const peer = await start(t, "addon", { BLENDER_MCP_COMMAND: uvx, BLENDER_MCP_ARGS: '["blender-mcp"]', BLENDER_HOST: "127.0.0.1", BLENDER_PORT: String(listener.address().port) });
  const result = await peer.call("blender_mcp_setup", {});
  assert.equal(result.isError, undefined, errorText(result));
  const setup = data(result);
  assert.equal(setup.listening, true);
  assert.deepEqual(setup.live, { up_to_date: false, protocol_version: 14, expected_protocol_version: 15, blender_version: "5.0.1" });
  assert.deepEqual(setup.target, { path: path.join(addons, "addon.py"), protocol: 15 }, "the running Blender's 5.0 folder");
  assert.equal(setup.current, true, "on disk it is current; the running Blender has the old add-on loaded");
});

for (const operation of ["edit", "export"]) {
  for (const mode of ["json-stdout", "structured-stdout", "json-wrong-receipt", "structured-wrong-receipt", "json-error", "structured-error"]) {
    test(`Blender Lab ${operation} handles ${mode} with verified receipts`, async (t) => {
      const peer = await start(t, mode);
      const output = path.join(peer.directory, 'model "quoted".stl');
      const result = operation === "edit"
        ? await peer.call("blender_mcp_edit_model", { stl_path: sample, output_path: output, operations: ["decimate:0.5"], execute: true })
        : await peer.call("blender_mcp_export_stl", { object_names: ["Case"], output_path: output });
      if (mode.endsWith("stdout")) {
        assert.equal(result.isError, undefined, errorText(result));
        assert.equal(data(result).output_verified, true);
        assert.equal(data(result).triangles, 1);
        assert.equal(data(result).output_path, fs.realpathSync(output));
      } else {
        assert.equal(result.isError, true);
        assert.equal(fs.existsSync(output), false);
        assert.deepEqual(fs.readdirSync(peer.directory), ["peer.jsonl"]);
      }
      assert.equal(peer.events().filter((event) => event.method === "tools/call").length, 1, "never replay a mutation");
    });
  }
}
