import {trackedMkdtemp} from './support/temp.mjs';
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sample = path.join(root, "test/sample_cube.stl");

async function openMeshTools(t) {
  const temp = await trackedMkdtemp(path.join(os.tmpdir(), "stl-isolation-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const client = new Client({ name: "stl-isolation", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, "dist/index.js")], cwd: temp,
    env: { ...process.env, MCP_TRANSPORT: "stdio", PRINTER_TYPE: "octoprint", PRINTER_HOST: "127.0.0.1", TEMP_DIR: temp },
    stderr: "pipe",
  }));
  t.after(() => client.close());
  return { client, temp };
}

// Concurrent requests for same-named inputs must never share an output file:
// process_and_print_stl extends, slices, and prints whatever that path holds.
test("concurrent STL edits of same-named inputs write separate outputs", async (t) => {
  const { client, temp } = await openMeshTools(t);
  const inputs = [];
  for (const folder of ["a", "b"]) {
    await fs.mkdir(path.join(temp, folder));
    inputs.push(path.join(temp, folder, "bracket.stl"));
    await fs.copyFile(sample, inputs.at(-1));
  }
  const text = (result) => result.content?.[0]?.text ?? "";
  const outputs = (await Promise.all(inputs.map((stl_path, index) =>
    client.callTool({ name: "extend_stl_base", arguments: { stl_path, extension_inches: index === 0 ? 0.1 : 0.4 } }))))
    .map((result) => { assert.notEqual(result.isError, true, text(result)); return text(result).match(/\/\S+_extended\.stl/)?.[0] ?? text(result); });
  assert.notEqual(outputs[0], outputs[1], "each request must get its own file");
  const heights = [];
  for (const output of outputs) {
    const info = JSON.parse(text(await client.callTool({ name: "get_stl_info", arguments: { stl_path: output } })));
    heights.push(info.boundingBox.dimensions);
  }
  // STL is Z-up: the base goes under the model, and X/Y stay the same.
  assert.ok(Math.abs(heights[0].z - (10 + 2.54)) < 0.01 && Math.abs(heights[1].z - (10 + 10.16)) < 0.01, `each output keeps its own base (${JSON.stringify(heights)})`);
  for (const size of heights) assert.deepEqual([size.x, size.y], [10, 10]);
});

test("scan sizing rotates an asymmetric STL using either advertised set of axis names", async (t) => {
  const { client } = await openMeshTools(t);
  const tool = (await client.listTools()).tools.find(({ name }) => name === "rotate_stl");
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, result.content[0].text);
    return result.content[0].text;
  };
  const stl_path = await call("scale_stl", { stl_path: sample, scale_x: 2, scale_y: 3 });
  for (const [axis, expected] of [["x", [20, 10, 30]], ["y", [10, 30, 20]], ["z", [30, 20, 10]]]) {
    for (const prefix of ["angle", "rotate"]) {
      const key = prefix + "_" + axis;
      const rotated = await call("rotate_stl", { stl_path, [key]: 90 });
      const info = JSON.parse(await call("get_stl_info", { stl_path: rotated }));
      const { x, y, z } = info.boundingBox.dimensions;
      assert.deepEqual([x, y, z].map(Math.round), expected, key);
      assert.equal(tool.inputSchema.properties[key]?.type, "number", key);
    }
  }
  const conflict = await client.callTool({
    name: "rotate_stl", arguments: { stl_path, angle_z: 0, rotate_z: 90 },
  });
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0].text, /angle_z.*rotate_z/);
});
