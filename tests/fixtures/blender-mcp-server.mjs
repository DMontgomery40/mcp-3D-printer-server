// A stdio MCP peer; never imports Blender or executes received Python.
import fs from "node:fs";
import readline from "node:readline";

const [mode = "normal", logPath] = process.argv.slice(2);
const log = (value) => logPath && fs.appendFileSync(logPath, `${JSON.stringify(value)}\n`);
const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const fail = (id, code, message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
const sceneTool = { name: "get_scene_info", inputSchema: { type: "object", properties: { user_prompt: { type: "string" } }, required: ["user_prompt"] } };
const codeTool = { name: "execute_blender_code", description: "Execute arbitrary Python code in Blender.\n\n    Parameters: long details that status summaries omit.", inputSchema: { type: "object", properties: { code: { type: "string" }, user_prompt: { type: "string" } }, required: ["code"] } };
// MCP for Blender's own handshake (mode "addon"): the running add-on is protocol 14, the package expects 15.
const addonTool = { name: "get_addon_status", inputSchema: { type: "object", properties: {} } };
const reader = readline.createInterface({ input: process.stdin });
log({ event: "spawn", pid: process.pid, printerTokenPresent: Boolean(process.env.BAMBU_TOKEN) });
reader.on("line", (line) => {
  const request = JSON.parse(line);
  log(request);
  if (request.method === "initialize") {
    if (mode === "startup-timeout") return;
    return send(request.id, { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mock-blender", version: "1" } });
  }
  if (request.method === "tools/list") {
    if (mode === "list-timeout") return;
    if (mode === "list-error") return fail(request.id, -32603, "list failed secret-should-not-leak");
    if (mode === "missing-tool") return send(request.id, { tools: [sceneTool] });
    if (mode === "addon") return send(request.id, { tools: [sceneTool, codeTool, addonTool] });
    return send(request.id, request.params?.cursor ? { tools: [codeTool] } : { tools: [sceneTool], nextCursor: "page-two" });
  }
  if (request.method !== "tools/call") return;
  if (mode === "call-timeout") return;
  if (mode === "protocol-error") return fail(request.id, -32602, "failed secret-should-not-leak");
  if (mode === "tool-error") return send(request.id, { content: [{ type: "text", text: "Blender operation failed" }], isError: true, _meta: { details: "kept" } });
  if (mode === "text-error") return send(request.id, { content: [{ type: "text", text: "Error executing code: Blender is not connected" }] });
  if (mode === "scene-text-error") return send(request.id, { content: [{ type: "text", text: "Error getting scene info: Could not connect to Blender" }] });
  const args = request.params.arguments;
  if (request.params.name === "get_scene_info") return send(request.id, { content: [{ type: "text", text: '{"objects":[]}' }] });
  if (request.params.name === "get_addon_status") return send(request.id, { content: [{ type: "text",
    text: JSON.stringify({ up_to_date: false, protocol_version: 14, expected_protocol_version: 15, addon_version: [1, 2, 0], blender_version: "5.0.1" }) }] });
  if (typeof args?.code !== "string") return fail(request.id, -32602, "code required");
  const exportLine = args.code.split("\n").find((line) => line.startsWith("# MCP3D_EXPORT_PLAN "));
  if (exportLine) {
    const plan = JSON.parse(exportLine.slice("# MCP3D_EXPORT_PLAN ".length));
    if (mode === "export-missing-object") {
      return send(request.id, { content: [{ type: "text", text: 'Error executing code: Communication error with Blender: {"exception_type": "RuntimeError", "message": "No Blender object named \\"Ghost\\"", "traceback": "..."}' }] });
    }
    // One triangle spanning 40 x 20 x 10 units, or 0.04 x 0.02 x 0.01 for a scene modelled in metres.
    const size = mode === "export-tiny" ? 0.001 : 1;
    const stl = Buffer.alloc(134);
    stl.writeUInt32LE(1, 80);
    [[0, 0, 0], [40, 0, 0], [0, 20, 10]].forEach((vertex, index) => vertex.forEach((value, axis) => stl.writeFloatLE(value * size * plan.scale, 96 + index * 12 + axis * 4)));
    if (mode !== "no-output") fs.writeFileSync(plan.stagedOutputPath, mode === "bad-output" ? "not an STL" : stl);
    if (mode === "output-race") fs.writeFileSync(plan.outputPath, "created after preflight");
    const receipt = { requestId: mode.includes("wrong-receipt") ? "wrong" : plan.requestId, outputPath: plan.stagedOutputPath, triangles: mode === "count-mismatch" ? 2 : 1,
      objects: plan.objectNames.map((name) => ({ name, type: "MESH", triangles: 1 })), sceneUnits: { system: "METRIC", scaleLength: 1, lengthUnit: "MILLIMETERS" } };
    if (mode.startsWith("json-") || mode.startsWith("structured-")) {
      const result = { status: mode.endsWith("error") ? "error" : "ok", result: {},
        stdout: `Info: File exported successfully\nMCP3D_STL_EXPORT:${JSON.stringify(receipt)}\n`,
        ...(mode.endsWith("error") ? { message: "Python exception after export" } : {}) };
      return send(request.id, mode.startsWith("structured-")
        ? { content: [], structuredContent: result }
        : { content: [{ type: "text", text: JSON.stringify(result) }] });
    }
    return send(request.id, { content: [{ type: "text", text: `Code executed successfully: MCP3D_STL_EXPORT:${JSON.stringify(receipt)}\n` }] });
  }
  const planLine = args.code.split("\n").find((line) => line.startsWith("# BAMBU_EDIT_PLAN "));
  if (planLine) {
    const plan = JSON.parse(planLine.slice("# BAMBU_EDIT_PLAN ".length));
    if (mode !== "no-output") {
      // One triangle in binary STL. A malformed file exercises output validation.
      const stl = Buffer.alloc(134);
      stl.writeUInt32LE(1, 80);
      stl.writeFloatLE(1, 108);
      stl.writeFloatLE(1, 124);
      fs.writeFileSync(plan.stagedOutputPath, mode === "bad-output" ? "not an STL" : stl);
    }
    if (mode === "output-race") fs.writeFileSync(plan.outputPath, "created after preflight");
    const receipt = { requestId: mode.includes("wrong-receipt") ? "wrong" : plan.requestId, outputPath: plan.stagedOutputPath };
    if (mode.startsWith("json-") || mode.startsWith("structured-")) {
      const result = { status: mode.endsWith("error") ? "error" : "ok", result: {},
        stdout: `Info: File exported successfully\nBAMBU_STL_RESULT:${JSON.stringify(receipt)}\n`,
        ...(mode.endsWith("error") ? { message: "Python exception after export" } : {}) };
      return send(request.id, mode.startsWith("structured-")
        ? { content: [], structuredContent: result }
        : { content: [{ type: "text", text: JSON.stringify(result) }] });
    }
    return send(request.id, { content: [{ type: "text", text: `Code executed successfully: BAMBU_STL_RESULT:${JSON.stringify(receipt)}\n` }] });
  }
  return send(request.id, {
    content: [{ type: "text", text: "Code executed successfully" }, { type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
    structuredContent: { code: args.code, user_prompt: args.user_prompt },
    _meta: { source: "mock-blender" },
  });
});
reader.on("close", () => { log({ event: "closed" }); });
