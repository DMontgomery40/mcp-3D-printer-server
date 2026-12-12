import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import {
  isConfiguredDefaultHost,
  isConfiguredDefaultTarget,
  normalizeHostIdentity,
  resolvePrinterHostCredentials,
} from "../dist/host-credentials.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "../dist/index.js");

test("normalizeHostIdentity, isConfiguredDefaultHost, and isConfiguredDefaultTarget enforce origin and port bounds", () => {
  assert.equal(isConfiguredDefaultHost(undefined, "192.168.1.50"), true);
  assert.equal(isConfiguredDefaultHost(" 192.168.1.50 ", "192.168.1.50"), true);
  assert.equal(isConfiguredDefaultHost("https://connect.prusa3d.com/api", "https://connect.prusa3d.com"), true);
  assert.equal(isConfiguredDefaultHost("http://connect.prusa3d.com", "https://connect.prusa3d.com"), false, "HTTPS downgrade must not match");
  assert.equal(isConfiguredDefaultHost("https://connect.prusa3d.com@evil.com", "https://connect.prusa3d.com"), false);
  assert.equal(isConfiguredDefaultHost("192.168.1.50@evil.com", "192.168.1.50"), false);
  assert.equal(normalizeHostIdentity("http://user:pass@192.168.1.50"), null);

  assert.equal(isConfiguredDefaultTarget("192.168.1.50", undefined, "192.168.1.50", "5000"), true);
  assert.equal(isConfiguredDefaultTarget("192.168.1.50", "5000", "192.168.1.50", "5000"), true);
  assert.equal(isConfiguredDefaultTarget("192.168.1.50", "9999", "192.168.1.50", "5000"), false);
  assert.equal(isConfiguredDefaultTarget("192.168.1.99", "5000", "192.168.1.50", "5000"), false);
});

test("resolvePrinterHostCredentials never leaks env API_KEY or BAMBU_TOKEN onto another host or HTTP port", () => {
  const defaults = {
    defaultHost: "192.168.1.50",
    defaultPort: "5000",
    defaultApiKey: "ENV_API_KEY",
    defaultBambuSerial: "01P00A000000000",
    defaultBambuToken: "ENV_BAMBU_TOKEN",
  };

  assert.deepEqual(
    resolvePrinterHostCredentials({
      ...defaults,
      requestedHost: undefined,
      requestedPort: undefined,
      requestedApiKey: undefined,
      requestedBambuSerial: undefined,
      requestedBambuToken: undefined,
    }),
    {
      host: "192.168.1.50",
      port: "5000",
      apiKey: "ENV_API_KEY",
      bambuSerial: "01P00A000000000",
      bambuToken: "ENV_BAMBU_TOKEN",
      sameDefaultHost: true,
      sameDefaultHttpTarget: true,
    },
  );

  // Different host drops all env credentials.
  const otherHost = resolvePrinterHostCredentials({
    ...defaults,
    requestedHost: "192.168.1.99",
    requestedPort: "5000",
    requestedApiKey: undefined,
    requestedBambuSerial: undefined,
    requestedBambuToken: undefined,
  });
  assert.equal(otherHost.apiKey, "");
  assert.equal(otherHost.bambuSerial, "");
  assert.equal(otherHost.bambuToken, "");

  // Same host, different HTTP port drops API_KEY while explicit api_key still works.
  const otherPort = resolvePrinterHostCredentials({
    ...defaults,
    requestedHost: "192.168.1.50",
    requestedPort: "9999",
    requestedApiKey: undefined,
    requestedBambuSerial: undefined,
    requestedBambuToken: undefined,
  });
  assert.equal(otherPort.apiKey, "");
  assert.equal(otherPort.bambuToken, "ENV_BAMBU_TOKEN");

  // Explicit credentials for a second printer pass through.
  const explicit = resolvePrinterHostCredentials({
    ...defaults,
    requestedHost: "192.168.1.99",
    requestedPort: "8080",
    requestedApiKey: "SECOND_KEY",
    requestedBambuSerial: "01P00B111111111",
    requestedBambuToken: "SECOND_TOKEN",
  });
  assert.equal(explicit.apiKey, "SECOND_KEY");
  assert.equal(explicit.bambuSerial, "01P00B111111111");
  assert.equal(explicit.bambuToken, "SECOND_TOKEN");
});

test("stdio OctoPrint server never sends env API_KEY to an overridden host, overridden port, or foreign resource URI", async (t) => {
  const seenHeaders = [];
  const server = http.createServer((req, res) => {
    seenHeaders.push({ url: req.url, apiKey: req.headers["x-api-key"] ?? "", auth: req.headers.authorization ?? "" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ state: { text: "Operational", flags: { operational: true } }, temperature: {} }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = String(addr.port);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "octoprint",
      PRINTER_HOST: "192.0.2.10",
      PRINTER_PORT: "5000",
      API_KEY: "ENV_SUPER_SECRET_KEY",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "host-credentials-octoprint-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);

  // Overriding host must not attach ENV_SUPER_SECRET_KEY.
  await client.callTool({ name: "get_printer_status", arguments: { host: "127.0.0.1", port } });
  assert.equal(seenHeaders.length, 1);
  assert.notEqual(seenHeaders[0].apiKey, "ENV_SUPER_SECRET_KEY");
  assert.equal(seenHeaders[0].apiKey, "");

  // Explicit api_key for a second printer still works.
  await client.callTool({ name: "get_printer_status", arguments: { host: "127.0.0.1", port, api_key: "EXPLICIT_SECOND_KEY" } });
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[1].apiKey, "EXPLICIT_SECOND_KEY");

  // Foreign printer:// resource URI is rejected before hitting HTTP.
  const countBeforeResource = seenHeaders.length;
  await assert.rejects(
    client.readResource({ uri: "printer://127.0.0.1/status" }),
    /configured host|environment credentials/i,
  );
  assert.equal(seenHeaders.length, countBeforeResource);
});

test("stdio Bambu server blocks host override without explicit credentials before dialing", async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_TYPE: "bambu",
      PRINTER_HOST: "192.0.2.10",
      BAMBU_SERIAL: "01P00A000000000",
      BAMBU_TOKEN: "ENV_BAMBU_SECRET",
      BAMBU_MODEL: "p1s",
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "host-credentials-bambu-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);

  const statusRes = await client.callTool({ name: "get_printer_status", arguments: { host: "127.0.0.1" } });
  assert.equal(statusRes.isError, true);
  assert.match(JSON.stringify(statusRes), /credentials|bambu_token|serial:token/i);

  const amsRes = await client.callTool({ name: "set_ams_slot", arguments: { host: "127.0.0.1", ams_id: 0, tray_id: 0, clear: true } });
  assert.equal(amsRes.isError, true);
  assert.match(JSON.stringify(amsRes), /bambu_token|configured default host/i);
});

test("a configured web printer's API key stays on its own port and case-sensitive instance path", () => {
  const key = (requestedHost, defaultHost = "http://pi.local:80/Shop/") => resolvePrinterHostCredentials({
    requestedHost, defaultHost, defaultPort: "5000", defaultApiKey: "first", defaultBambuSerial: "", defaultBambuToken: "",
  }).apiKey;
  assert.equal(key("http://PI.local:80/Shop"), "first");
  assert.equal(key("http://pi.local:80/shop"), "");
  assert.equal(key("http://pi.local:80/Shop/Other"), "");
  assert.equal(key("http://pi.local:80/"), "");
  assert.equal(key("http://pi.local/Shop"), "", "the separate 5000 port applies to only one address");
  assert.equal(key("http://pi.local:80/Shop", "http://pi.local:80/"), "");
  assert.equal(key(undefined), "first");
});
