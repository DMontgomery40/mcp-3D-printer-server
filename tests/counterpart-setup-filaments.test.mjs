import {trackedMkdtempSync} from './support/temp.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { colourDistance, matchColours, proposeFilaments, loadColourNames, bambuTrayLabel, spoolName, PROPOSE_FILAMENTS_OUTPUT_SCHEMA } from "../dist/counterpart/filaments.js";
import { parseBambuAdvert, modelFromSerial, modelFromDevModel, parseZoneLine, parseAvahiLine, discoverPrinters, DISCOVER_OUTPUT_SCHEMA } from "../dist/counterpart/discovery.js";
import { genericSetupFields, SETUP_FIELDS_OUTPUT_SCHEMA, slicerSetup } from "../dist/counterpart/setup.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const validator = new AjvJsonSchemaValidator();
const validate = (schema, value) => { const result = validator.getValidator(schema)(value); assert.ok(result.valid, result.errorMessage); return value; };
const tray = (slot, colour, material, extra = {}) => ({ slot, label: `S${slot}`, name: `${material} spool`, colour, material, filamentId: "GFA00", feed: slot >= 254 ? "external" : "ams", sliceable: true, ...extra });
// PETG black, PLA Bambu yellow, external PLA white: the trays the companion's colour tests used.
const TRAYS = [tray(0, "#000000", "PETG"), tray(1, "#FEC600", "PLA"), tray(254, "#FFFFFF", "PLA")];

test("OKLab distance: identical is zero, black to white is about one, near colours are near", () => {
  assert.equal(colourDistance("#FEC600", "#FEC600"), 0);
  const blackWhite = colourDistance("#000000", "#FFFFFF");
  assert.ok(blackWhite > 0.9 && blackWhite < 1.1, `black-white ${blackWhite}`);
  assert.ok(colourDistance("#FFD200", "#FEC600") < 0.1);
  assert.ok(colourDistance("#FFD200", "#0000FF") > 0.5);
  assert.equal(colourDistance("#fec600ff", "#FEC600"), 0);
});

test("matching keeps the companion's behaviour: nearest spool, shared colours, material preference and the one-feed rule", () => {
  const pick = matchColours([{ colour: "#111111" }, { colour: "#FFD200" }], TRAYS);
  assert.deepEqual(pick.map(match => match.slot), [0, 1]);
  assert.deepEqual(matchColours([{ colour: "#FEFEFE" }, { colour: "#FFFFFF" }], TRAYS).map(m => m.slot), [254, 254]);
  const [black] = matchColours([{ colour: "#000000", material: "PLA" }], TRAYS);
  assert.equal(black.slot, 0); assert.equal(black.materialMismatch, true);
  const [same] = matchColours([{ colour: "#000000", material: "PLA" }], [tray(0, "#000000", "PETG"), tray(2, "#010101", "PLA")]);
  assert.equal(same.slot, 2);
  const guesses = matchColours([{ material: "PLA" }, {}], TRAYS);
  assert.equal(guesses[0].slot, 1); assert.equal(guesses[0].guessed, true); assert.notEqual(guesses[1].slot, guesses[0].slot);
  assert.deepEqual(matchColours([{ colour: "#000000" }, {}], []), [undefined, undefined]);
  const [sliced] = matchColours([{ colour: "#000000", material: "PLA" }], TRAYS, { requireMaterial: true });
  assert.notEqual(sliced.slot, 0);
  assert.deepEqual(matchColours([{ colour: "#000000", material: "ASA" }], TRAYS, { requireMaterial: true }), [undefined]);
  assert.deepEqual(matchColours([{ colour: "#000000" }, { colour: "#404040" }], [tray(0, "#101010", "PLA"), tray(1, "#202020", "PLA")]).map(m => m.slot), [0, 1]);
  const mixed = matchColours([{ colour: "#111111" }, { colour: "#FFFFFF" }], TRAYS).map(m => m.slot);
  assert.deepEqual(mixed, [0, 1], "white follows the nearest AMS spool rather than the external one");
  assert.deepEqual(matchColours([{ colour: "#111111" }], [TRAYS[2]]).map(m => m.slot), [254]);
  assert.equal(matchColours([{ colour: "yellow" }], TRAYS)[0].guessed, true);
});

// The live AMS on the P1S and the caliper card's filaments, read from the Mac companion on 2026-11-05.
const P1S = [
  tray(0, "#000000", "PLA", { label: "A1", name: "Black PLA Basic" }), tray(1, "#FEC600", "PLA", { label: "A2", name: "Sunflower Yellow PLA Basic" }),
  tray(2, "#77EDD7", "PETG", { label: "A3", name: "Translucent Teal PETG Translucent", filamentId: "GFG01" }), tray(3, "#5B6579", "PLA", { label: "A4", name: "Blue Gray PLA Basic" }),
];
const names = { spool: () => undefined, colour: hex => ({ "#FFFFFF": "White", "#000000": "Black" })[hex.toUpperCase()] };

test("the caliper card: white isn't loaded, and the proposal says so instead of quietly printing yellow", () => {
  const result = validate(PROPOSE_FILAMENTS_OUTPUT_SCHEMA, proposeFilaments({ trays: P1S, names, filaments: [
    { index: 1, name: "VERNIER-METRIC-BICOLOR-2.STEP", colour: "#000000", material: "PLA" }, { index: 2, colour: "#000000", material: "PLA" },
    { index: 3, colour: "#FFFFFF", material: "PLA" }, { index: 4, colour: "#2850E0", material: "PETG" }, { index: 5, colour: "#2850E0", material: "PETG" }] }));
  assert.deepEqual(result.proposal.map(row => [row.index, row.slot, row.verdict]),
    [[1, 0, "same-colour"], [2, 0, "same-colour"], [3, 1, "closest"], [4, 3, "closest"], [5, 3, "closest"]]);
  assert.equal(result.proposal[2].note, "White isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic.");
  assert.match(result.proposal[3].note, /^#2850E0 isn’t loaded\. Closest loaded: A4 Blue Gray PLA Basic\. Prints in PLA, not PETG\.$/);
  assert.equal(result.proposal[0].note, undefined);
  assert.deepEqual(result.mapping, [1, 2, 3, 4, 5].map((index, i) => ({ index, slot: [0, 0, 1, 3, 3][i] })));
  assert.deepEqual(result.problems, []);
});

test("the accepted guitar pick (black body, yellow letters) maps exactly as on Nov 4", () => {
  const result = proposeFilaments({ trays: P1S, names, filaments: [{ index: 1, name: "body", colour: "#000000", material: "PLA" }, { index: 2, name: "letters", colour: "#FEC600", material: "PLA" }] });
  assert.deepEqual(result.proposal.map(row => [row.slot, row.verdict, row.distance]), [[0, "same-colour", 0], [1, "same-colour", 0]]);
  assert.deepEqual(result.mapping, [{ index: 1, slot: 0 }, { index: 2, slot: 1 }]);
});

test("the person's choices are checked against what's loaded now, and painted slots follow the chosen feed", () => {
  const filaments = [{ index: 1, colour: "#000000", material: "PLA" }, { index: 2, colour: "#FEC600", material: "PLA" }];
  const ok = proposeFilaments({ trays: P1S, filaments, painted: [{ index: 3, colour: "#5B6579" }, { index: 4 }], chosen: [{ index: 1, slot: 3 }, { index: 2, slot: 1, colour: "#FEC600", material: "PLA", filamentId: "GFA00" }] });
  assert.deepEqual(ok.mapping, [{ index: 1, slot: 3 }, { index: 2, slot: 1 }, { index: 3, slot: 3 }, { index: 4, slot: 0 }]);
  const changed = proposeFilaments({ trays: P1S, filaments, chosen: [{ index: 1, slot: 0 }, { index: 2, slot: 1, colour: "#FFFFFF" }] });
  assert.deepEqual(changed.problems.map(problem => problem.code), ["spool-changed"]); assert.equal(changed.mapping, undefined);
  assert.equal(proposeFilaments({ trays: P1S, filaments, chosen: [{ index: 1, slot: 0 }] }).problems[0].code, "choices-incomplete");
  assert.deepEqual(proposeFilaments({ trays: P1S, filaments, chosen: [{ index: 1, slot: 0, material: "pla" }, { index: 2, slot: 1, colour: "#fec600" }] }).problems, [], "case is not a change of spool");
  const sliced = proposeFilaments({ trays: P1S, filaments, sliced: true, chosen: [{ index: 1, slot: 2 }, { index: 2, slot: 1 }] });
  assert.equal(sliced.problems[0].code, "sliced-material");
  const mixed = proposeFilaments({ trays: [...P1S, tray(254, "#FFFFFF", "PLA", { label: "External", name: "PLA" })], filaments, chosen: [{ index: 1, slot: 0 }, { index: 2, slot: 254 }] });
  assert.equal(mixed.problems[0].code, "mixed-feeds");
  const unsliceable = proposeFilaments({ trays: [{ ...P1S[0], sliceable: false }, P1S[1]], filaments, chosen: [{ index: 1, slot: 0 }, { index: 2, slot: 1 }] });
  assert.equal(unsliceable.problems[0].code, "no-profile");
  assert.deepEqual(unsliceable.trays.map(item => item.slot), [1], "an unsliced model only offers spools that can slice it");
  const paintedSliced = proposeFilaments({ trays: P1S, filaments, sliced: true, painted: [{ index: 3, material: "ASA" }, { index: 4, material: "ASA", prints: false }] });
  assert.deepEqual(paintedSliced.problems.map(problem => [problem.code, problem.index]), [["painted-material", 3]]);
  assert.equal(proposeFilaments({ trays: [], filaments }).problems[0].code, "nothing-loaded");
  assert.equal(proposeFilaments({ trays: P1S, sliced: true, filaments: [{ index: 1, material: "ASA" }] }).problems[0].code, "material-not-loaded");
});

test("a loaded spool this request can't use is listed with a reason, never offered, and a colour on it isn't called missing", () => {
  const white = tray(2, "#FFFFFF", "PLA", { label: "A3", name: "White PLA Basic", profile: "/profiles/white.json" });
  const ready = P1S.slice(0, 2).map(item => ({ ...item, profile: `/profiles/${item.label}.json` }));
  const row = reason => ({ slot: 2, label: "A3", name: "White PLA Basic", colour: "#FFFFFF", material: "PLA", filamentId: "GFA00", feed: "ams", reason });
  const filaments = [{ index: 1, colour: "#000000", material: "PLA" }, { index: 2, colour: "#FFFFFF", material: "PLA" }];
  const painted = [{ index: 3, colour: "#FFFFFF", material: "PLA" }];
  const propose = (spool, extra) => validate(PROPOSE_FILAMENTS_OUTPUT_SCHEMA, proposeFilaments({ trays: [...ready, spool], names, filaments, painted, ...extra }));
  const noProfile = "No slicing profile for White PLA Basic matches this printer and nozzle. Choose another spool or install its profile.";
  for (const [spool, reason, code] of [
    [{ ...white, sliceable: false, profile: undefined }, noProfile, "no-profile"],
    [{ ...white, sliceable: false, nozzleIssue: "Check the nozzle at A3." }, "Check the nozzle at A3.", "nozzle-mismatch"],
    // A hardware reason wins even if the caller also calls the spool sliceable.
    [{ ...white, nozzleIssue: "Check the nozzle at A3." }, "Check the nozzle at A3.", "nozzle-mismatch"],
  ]) {
    const answer = propose(spool);
    assert.deepEqual(answer.trays.map(item => item.slot), [0, 1]);
    assert.deepEqual(answer.unavailable, [row(reason)], "identity and reason only: no profile, no nozzle");
    assert.equal(answer.proposal[1].note, "White PLA Basic is loaded on A3, but that spool can’t be used now. Closest available: A2 Sunflower Yellow PLA Basic.");
    assert.deepEqual(answer.mapping, [{ index: 1, slot: 0 }, { index: 2, slot: 1 }, { index: 3, slot: 1 }]);
    const explicit = propose(spool, { chosen: [{ index: 1, slot: 0 }, { index: 2, slot: 2 }] });
    assert.deepEqual(explicit.problems.map(problem => [problem.code, problem.index]), [[code, 2]]);
    assert.equal(explicit.mapping, undefined);
    assert.deepEqual(explicit.unavailable, [row(reason)]);
    const single = propose(spool, { filaments: [], painted: undefined, single: { slot: 2 } });
    assert.equal(single.problems[0].code, code);
    assert.equal(single.single.selection ?? single.single.profile ?? single.mapping, undefined);
    assert.deepEqual(single.unavailable, [row(reason)]);
  }
  const unprofiled = { ...white, sliceable: false, profile: undefined };
  const sliced = propose(unprofiled, { sliced: true });
  assert.ok(!("unavailable" in sliced), "a pre-sliced file needs no profile");
  assert.deepEqual(sliced.mapping, [{ index: 1, slot: 0 }, { index: 2, slot: 2 }, { index: 3, slot: 2 }]);
  assert.deepEqual(propose({ ...unprofiled, nozzleIssue: "Check the nozzle at A3." }, { sliced: true }).unavailable, [row("Check the nozzle at A3.")]);
  const recovered = propose(white);
  assert.ok(!("unavailable" in recovered));
  assert.equal(recovered.proposal[1].slot, 2);
  const none = proposeFilaments({ trays: P1S.map(item => ({ ...item, sliceable: false })), filaments });
  assert.deepEqual([none.trays.length, none.unavailable.length, none.problems[0].code, none.mapping], [0, 4, "no-profile", undefined]);
  assert.ok(!("unavailable" in proposeFilaments({ trays: [], filaments })), "nothing loaded is not an unavailable spool");
});

test("spool words: Bambu Studio's colour names, tray labels as Studio prints them", () => {
  const dir = trackedMkdtempSync(path.join(os.tmpdir(), "colour-names-"));
  try {
    fs.writeFileSync(path.join(dir, "filaments_color_codes.json"), JSON.stringify({ data: [
      { fila_id: "GFA00", fila_color: ["#FEC600FF"], fila_color_name: { en: "Sunflower Yellow" } },
      { fila_id: "GFA00", fila_color: ["#FFFFFFFF"], fila_color_name: { en: "Jade White" } },
      { fila_id: "GFA05", fila_color: ["#FFFFFFFF"], fila_color_name: { en: "White" } },
      { fila_id: "GFA00", fila_color: ["#9CDBD9FF", "#FFFFFFFF"], fila_color_name: { en: "Arctic Whisper" } },
      { fila_id: "GFG01", fila_color: ["#77EDD780"], fila_color_name: { en: "Translucent Teal" } },
    ] }));
    const loaded = loadColourNames(dir);
    assert.equal(loaded.spool("GFA00", "FEC600"), "Sunflower Yellow");
    assert.equal(loaded.spool("gfa00", "#fec600ff"), "Sunflower Yellow");
    assert.equal(loaded.spool("GFG01", "77EDD780"), "Translucent Teal");
    assert.equal(loaded.colour("#FFFFFF"), undefined, "two products call this swatch different names");
    assert.equal(loaded.colour("#9CDBD9"), undefined, "a gradient's colour is not a name");
    assert.equal(loaded.spool("GFA01", "FEC600"), undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(loadColourNames(path.join(os.tmpdir(), "no-such-profiles")).spool("GFA00", "000000"), undefined);
  assert.deepEqual([bambuTrayLabel(0, 0), bambuTrayLabel(0, 1), bambuTrayLabel(1, 3), bambuTrayLabel(128, 0)], ["A1", "A2", "B4", "AMS HT A"]);
  assert.equal(spoolName("PLA Basic", "Black"), "Black PLA Basic");
  assert.equal(spoolName("PLA Basic", undefined), "PLA Basic");
});

test("SSDP: only the printer's own announcement, in this server's model names", () => {
  const packet = (location, model = "C12", extra = "") => Buffer.from(`NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1990\r\nLocation: ${location}\r\nUSN: 01P00A123456789\r\nDevModel.bambu.com: ${model}\r\nDevName.bambu.com: Workshop P1S\r\nDevConnect.bambu.com: lan\r\nDevVersion.bambu.com: 01.08.02.00\r\n${extra}\r\n`);
  assert.deepEqual(parseBambuAdvert(packet("192.168.1.40"), "192.168.1.40"),
    { kind: "bambu", source: "ssdp", host: "192.168.1.40", serial: "01P00A123456789", model: "p1s", name: "Workshop P1S", firmware: "01.08.02.00" });
  for (const field of ["", "DevName.bambu.com: C12\r\n", "DevName.bambu.com: N7\r\n"]) {
    const unnamed = Buffer.from(packet("192.168.1.40").toString().replace("DevName.bambu.com: Workshop P1S\r\n", field));
    assert.equal(parseBambuAdvert(unnamed, "192.168.1.40").name, "P1S", "default to the model label, never the firmware code");
  }
  assert.equal(parseBambuAdvert(packet("192.168.1.41"), "192.168.1.40"), undefined, "Location must be the sender");
  assert.equal(parseBambuAdvert(packet("8.8.8.8"), "8.8.8.8"), undefined, "private addresses only");
  assert.equal(parseBambuAdvert(packet("192.168.1.40", "C12", "USN: other\r\n"), "192.168.1.40"), undefined, "a repeated header");
  assert.equal(parseBambuAdvert(packet("192.168.1.40", "ZZ9"), "192.168.1.40").model, "p1s", "an unknown DevModel falls back to the serial");
  assert.deepEqual(["N1", "N7", "N2S", "O1E", "BL-P001", "N9"].map(modelFromDevModel), ["a1mini", "p2s", "a1", "h2dpro", "x1c", undefined]);
  assert.deepEqual(["01P00A", "03900A", "03000A", "23900A", "00W00A", undefined].map(modelFromSerial), ["p1s", "a1", "a1mini", "h2dpro", "x1", undefined]);
});

test("setup fields: every PRINTER_TYPE with the .env names this server reads, and the model a serial names", () => {
  const models = ["p1s", "p1p", "x1c", "a1mini", "h2d"];
  const result = validate(SETUP_FIELDS_OUTPUT_SCHEMA, genericSetupFields({ server: { name: "mcp-3d-printer-server", version: "9" }, models, serial: "01p00a" }));
  assert.equal(result.model, "p1s");
  assert.deepEqual(result.kinds.map(kind => kind.kind), ["bambu", "octoprint", "klipper", "prusa", "creality", "duet", "repetier"]);
  for (const kind of result.kinds) assert.equal(kind.env.PRINTER_TYPE, kind.kind, `${kind.kind} sets PRINTER_TYPE`);
  // No setup check asks this server for a picture: no field writes a camera it reads (a webcam is found once it runs).
  assert.deepEqual(result.kinds.map(kind => kind.cameraSnapshot), result.kinds.map(() => false));
  assert.deepEqual(genericSetupFields({ server: { name: "m", version: "9" }, models, defaultKind: "octoprint" }).kinds.filter(kind => kind.default).map(kind => kind.kind), ["octoprint"],
    "the kind this server runs with no PRINTER_TYPE is declared, so a client can recognise such a .env");
  const bambu = result.kinds[0];
  assert.deepEqual(bambu.fields.map(field => [field.name, field.env, field.required]),
    [["host", "PRINTER_HOST", true], ["serial", "BAMBU_SERIAL", true], ["model", "BAMBU_MODEL", true], ["secret", "BAMBU_TOKEN", true]]);
  assert.deepEqual(bambu.fields[2].choices.map(choice => choice.label), ["P1S", "P1P", "X1C", "A1 Mini", "H2D"]);
  const octoprint = result.kinds[1];
  assert.deepEqual(octoprint.fields[0].urlDefaults, { scheme: "http", port: 80, ignorePortsForUrl: [80, 443] });
  assert.deepEqual(result.kinds.filter(k => k.fields.some(f => f.urlDefaults)).map(k => k.kind), ["octoprint"]);
  assert.deepEqual(octoprint.fields.map(field => [field.name, field.env, field.required]), [["host", "PRINTER_HOST", true], ["port", "PRINTER_PORT", false], ["secret", "API_KEY", true]]);
  assert.equal(result.kinds.find(kind => kind.kind === "klipper").fields[2].required, false, "Moonraker asks for a key only when set up to");
  assert.equal(result.kinds.find(kind => kind.kind === "duet").fields[2].label, "Password");
});

test("Bonjour: OctoPrint, Moonraker and PrusaLink adverts become printers of this server's types", () => {
  assert.deepEqual(parseZoneLine("Workshop\\032OctoPi._octoprint._tcp SRV 0 0 80 octopi.local.", "_octoprint._tcp"),
    { kind: "octoprint", source: "bonjour", name: "Workshop OctoPi", host: "octopi.local", port: 80 });
  assert.deepEqual(parseAvahiLine("=;eth0;IPv4;Voron;_moonraker._tcp;local;voron.local;192.168.1.9;7125;", "_moonraker._tcp"),
    { kind: "klipper", source: "bonjour", name: "Voron", host: "voron.local", port: 7125 });
  assert.equal(parseAvahiLine("=;eth0;IPv6;Voron;_moonraker._tcp;local;voron.local;fe80::1;7125;", "_moonraker._tcp"), undefined, "IPv4 rows only");
  assert.equal(parseZoneLine("Bad._octoprint._tcp SRV 0 0 99999 octopi.local.", "_octoprint._tcp"), undefined);
});

test("discovery merges both scans and a held Bambu port is unavailable, not none found", async () => {
  const bambu = { kind: "bambu", source: "ssdp", name: "P1S", host: "192.168.1.40", serial: "01P00A1" };
  const octo = { kind: "octoprint", source: "bonjour", name: "OctoPi", host: "octopi.local", port: 80 };
  const result = validate(DISCOVER_OUTPUT_SCHEMA, await discoverPrinters(500, { bambu: async () => ({ state: "unavailable", printers: [bambu] }), bonjour: async () => [octo] }));
  assert.equal(result.network, "unavailable");
  assert.deepEqual(result.printers, [bambu, octo]);
});

test("with no printer configured, the server lists the three tools and answers setup and discovery without a prompt", async t => {
  const directory = trackedMkdtempSync(path.join(os.tmpdir(), "counterpart-setup-"));
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist/index.js")], cwd: directory,
    env: { PATH: process.env.PATH ?? "", HOME: directory, MCP_TRANSPORT: "stdio", SLICER_TYPE: "bambustudio", SLICER_PATH: path.join(directory, "no-such", "bambu-studio"), BAMBU_PROFILES_ROOT: "", BAMBU_MODEL: "", PRINTER_HOST: "", PRINTER_TYPE: "", BAMBU_SERIAL: "", BAMBU_TOKEN: "" }, stderr: "pipe" });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "counterpart-tests", version: "1" });
  t.after(async () => { await client.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await client.connect(transport);
  const { tools } = await client.listTools();
  for (const name of ["counterpart_discover_printers", "counterpart_setup_fields", "counterpart_propose_filaments"]) {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool?.outputSchema, name);
    assert.equal(tool.annotations?.readOnlyHint, true, `${name} is read-only`);
  }
  const setup = await client.callTool({ name: "counterpart_setup_fields", arguments: { serial: "01P00C4B2500106" } });
  assert.equal(setup.isError, undefined);
  assert.equal(setup.structuredContent.model, "p1s");
  assert.equal(setup.structuredContent.server.name, "mcp-3d-printer-server");
  const model = setup.structuredContent.kinds.find(k => k.kind === "bambu").fields.find(f => f.name === "model");
  assert.deepEqual(model.statusOnly, [
    {value: "p3c", label: "P3C (status only)", prefixes: ["331"]},
  ]);
  assert.equal(model.choices.some(({value}) => value === "h3c"), true);
  assert.equal(model.choices.some(({value}) => value === "p3c"), false);
  assert.equal(model.fromSerial.models["32X"], "h3c");
  assert.equal(model.fromSerial.models["331"], undefined);
  assert.deepEqual(setup.structuredContent.kinds.filter(kind => kind.default).map(kind => kind.kind), ["octoprint"], "the server's own fallback, declared");
  // No Bambu Studio where this server would run it (the Linux desktop case, Nov 5): the client asks for it.
  validate(SETUP_FIELDS_OUTPUT_SCHEMA, setup.structuredContent);
  const slicer = setup.structuredContent.slicer;
  assert.deepEqual([slicer.type, slicer.found, slicer.profilesFound], ["bambustudio", false, false]);
  assert.deepEqual(slicer.fields.map(field => [field.name, field.env, field.required]),
    [["slicer", "SLICER_TYPE", false], ["slicer-path", "SLICER_PATH", true], ["profiles", "BAMBU_PROFILES_ROOT", true]]);
  assert.match(slicer.fields[1].hint, /^Bambu Studio isn't at .*no-such\/bambu-studio\. Install it, or choose where it is\.$/);
  const found = await client.callTool({ name: "counterpart_discover_printers", arguments: { duration_ms: 500 } });
  validate(DISCOVER_OUTPUT_SCHEMA, found.structuredContent);
  assert.ok(["complete", "unavailable"].includes(found.structuredContent.network));
});

test("each spool carries the filament profile slice_stl takes, so the mapping and its profiles come from one read", () => {
  const result = validate(PROPOSE_FILAMENTS_OUTPUT_SCHEMA, proposeFilaments({ trays: [tray(0, "#000000", "PLA", { profile: "/profiles/Bambu PLA Basic @BBL P1P.json" }), tray(1, "#FEC600", "PLA", { sliceable: false })],
    filaments: [{ index: 1, colour: "#000000", material: "PLA" }] }));
  assert.deepEqual(result.trays.map(item => [item.slot, item.profile]), [[0, "/profiles/Bambu PLA Basic @BBL P1P.json"]]);
  assert.deepEqual(result.mapping, [{ index: 1, slot: 0 }]);
});

test("a colour loaded only on the other feed says where it is instead of 'isn't loaded'", () => {
  const result = proposeFilaments({ trays: [...P1S, tray(254, "#FFFFFF", "PLA", { label: "External", name: "White PLA Basic" })], names,
    filaments: [{ index: 1, colour: "#000000", material: "PLA" }, { index: 2, colour: "#FFFFFF", material: "PLA" }] });
  assert.deepEqual(result.proposal.map(row => row.slot), [0, 1], "the AMS prints both: one print feeds from one source");
  assert.equal(result.proposal[1].note, "White PLA Basic is loaded on External, but one print feeds from one source. Closest here: A2 Sunflower Yellow PLA Basic.");
});

test("a nearby untagged spool never takes the requested model colour as its own name", () => {
  const result = proposeFilaments({names:{colour:() => "Scarlet Red",spool:()=>undefined}, sliced:true,
    trays:[tray(0,"#F10A03","PETG",{label:"A1", name:"PETG"}),tray(1,"#FFFFFF","PLA",{label:"A2",name:"PLA"})],
    filaments:[{index:1,colour:"#FF0000",material:"PLA"}]});
  assert.equal(result.proposal[0].slot,1);
  assert.match(result.proposal[0].note,/PETG/);
  assert.doesNotMatch(result.proposal[0].note,/Scarlet Red/);
});

test("a colour that is loaded but not chosen says why, never that it isn't loaded", () => {
  const near = [tray(0, "#101010", "PLA", { label: "A1", name: "Charcoal PLA" }), tray(1, "#242424", "PLA", { label: "A2", name: "Dark Gray PLA" })];
  const shared = proposeFilaments({ trays: near, filaments: [{ index: 1, colour: "#000000" }, { index: 2, colour: "#101010" }] });
  assert.deepEqual(shared.proposal.map(row => row.slot), [0, 1]);
  assert.equal(shared.proposal[1].note, "Charcoal PLA is on A1, which another colour of this model already prints from. Closest other spool: A2 Dark Gray PLA.");
  const material = proposeFilaments({ trays: [tray(0, "#FFFFFF", "PETG", { label: "A1", name: "White PETG" }), tray(1, "#FEC600", "PLA", { label: "A2", name: "Yellow PLA" })],
    names, filaments: [{ index: 1, colour: "#FFFFFF", material: "PLA" }] });
  assert.equal(material.proposal[0].slot, 0, "colour still outweighs a material penalty this large a gap");
  const sliced = proposeFilaments({ trays: [tray(0, "#FFFFFF", "PETG", { label: "A1", name: "White PETG" }), tray(1, "#FEC600", "PLA", { label: "A2", name: "Yellow PLA" })],
    names, sliced: true, filaments: [{ index: 1, colour: "#FFFFFF", material: "PLA" }] });
  assert.equal(sliced.proposal[0].note, "A1 holds White PETG. This part needs PLA. The closest match is A2 Yellow PLA.");
});

test("a sliced file's painted material takes part in choosing the feed", () => {
  const trays = [tray(0, "#000000", "PLA", { label: "A1" }), tray(1, "#FEC600", "PETG", { label: "A2" }), tray(254, "#FFFFFF", "PLA", { label: "External" })];
  const result = proposeFilaments({ trays, sliced: true, filaments: [{ index: 1, colour: "#FFFFFF", material: "PLA" }], painted: [{ index: 2, colour: "#FEC600", material: "PETG" }] });
  assert.deepEqual(result.problems, [], "the AMS serves both materials, so the proposal uses it");
  assert.deepEqual(result.mapping, [{ index: 1, slot: 0 }, { index: 2, slot: 1 }]);
  const unused = proposeFilaments({ trays, sliced: true, filaments: [{ index: 1, colour: "#FFFFFF", material: "PLA" }], painted: [{ index: 2, colour: "#FEC600", material: "PETG", prints: false }] });
  assert.equal(unused.proposal[0].slot, 254, "a painted slot this plate never uses doesn't move the feed");
});

test("the slicer section asks only for what isn't there", () => {
  const types = ["bambustudio", "orcaslicer", "prusaslicer"];
  const found = slicerSetup({ types, type: "bambustudio", path: "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio", found: true, profilesRoot: "/Applications/BambuStudio.app/Contents/Resources/profiles", profilesFound: true });
  assert.deepEqual(found.fields.map(field => [field.name, field.required]), [["slicer", false], ["slicer-path", false], ["profiles", false]]);
  assert.deepEqual(found.fields[0].choices.map(choice => choice.label), ["Bambu Studio", "OrcaSlicer", "PrusaSlicer"]);
  assert.equal(found.fields[1].input, "path");
  const prusa = slicerSetup({ types, type: "prusaslicer", path: "", found: false });
  assert.deepEqual(prusa.fields.map(field => [field.name, field.required]), [["slicer", false], ["slicer-path", true]], "no Bambu profiles for PrusaSlicer");
  assert.equal(prusa.fields[1].hint, "Where PrusaSlicer is installed.");
  assert.deepEqual(slicerSetup({ types, type: "orca-slicer-api", found: true, remote: true }).fields.map(field => field.name), ["slicer"]);
});

test("status-only discovery identifies a monitor without supplying a print model", () => {
  // P3C remains strictly status-only
  const setup = genericSetupFields({server: {name:"test", version:"1"}, models:["p1s","h3c"], serial:"331TEST"});
  validate(SETUP_FIELDS_OUTPUT_SCHEMA, setup);
  assert.equal(setup.model, undefined);
  assert.equal(setup.statusOnlyModel, "p3c");
  for (const [sn, id] of [["331TEST", "N11"], ["ZZZTEST", "N11"], ["331TEST", "unknown"]]) {
    const packet = Buffer.from(["NOTIFY * HTTP/1.1", "Location: 192.168.1.40", "USN: " + sn, "DevModel.bambu.com: " + id, "", ""].join("\r\n"));
    const advert = parseBambuAdvert(packet, "192.168.1.40");
    assert.equal(advert.statusOnlyModel, "p3c");
    assert.equal(advert.model, undefined);
    assert.equal(advert.name, "P3C (status only)");
  }
  // H3C resolves as a printable model (not status-only)
  const h3cSetup = genericSetupFields({server: {name:"test", version:"1"}, models:["p1s","h3c"], serial:"32XTEST"});
  validate(SETUP_FIELDS_OUTPUT_SCHEMA, h3cSetup);
  assert.equal(h3cSetup.model, "h3c");
  assert.equal(h3cSetup.statusOnlyModel, undefined);
});

test("a status-only serial wins over a previous P1S setting before preparing any write", async t => {
  const directory = trackedMkdtempSync(path.join(os.tmpdir(), "counterpart-monitor-"));
  const client = new Client({ name:"status-only-test", version:"1" });
  t.after(async () => { await client.close(); fs.rmSync(directory, {recursive:true, force:true}); });
  const transport = new StdioClientTransport({ command: process.execPath, args:[path.join(root,"dist/index.js")], cwd:directory,
    env:{ PATH:process.env.PATH ?? "", HOME:directory, MCP_TRANSPORT:"stdio", PRINTER_TYPE:"bambu", PRINTER_HOST:"127.0.0.1",
      BAMBU_MODEL:"p1s", BAMBU_SERIAL:"331TEST", BAMBU_TOKEN:"" }, stderr:"pipe" });
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  const setup = await client.callTool({name:"counterpart_setup_fields", arguments:{serial:"331TEST"}});
  assert.equal(setup.structuredContent.statusOnlyModel, "p3c");
  const explicit = await client.callTool({name:"upload_gcode", arguments:{
    host:"127.0.0.2", bambu_serial:"ZZZTEST", bambu_model:"p3c", print:false,
  }});
  assert.match(explicit.content[0].text, /P3C.*status only/i);
  for (const name of ["set_ams_slot","upload_gcode","resume_print","start_print","print_3mf","process_and_print_stl"]) {
    const reply = await client.callTool({name, arguments:{}});
    assert.equal(reply.isError, true, name);
    assert.match(reply.content[0].text, /P3C.*status only/i, name);
  }
});
