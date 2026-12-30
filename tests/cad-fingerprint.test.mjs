import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {CadEngine} from "../dist/cad-engine.js";

test("CAD re-verification covers all engineering modules and shipped data, including newly added checks", async t => {
  const actual = fs.readFile;
  const targets = new Set();
  const root = fileURLToPath(new URL("../", import.meta.url));
  const cad = path.join(root, "src", "cad");
  // Observe reads in this test process. Leave the installed engine and runtime marker alone.
  t.mock.method(fs, "readFile", function(file, ...args) {
    if (typeof file === "string" || file instanceof URL) {
      const absolute = typeof file === "string" ? file : fileURLToPath(file);
      targets.add(path.relative(root, absolute).split(path.sep).join("/"));
    }
    return actual.call(fs, file, ...args);
  });
  const engine = new CadEngine({dataDir: root, outputRoots: [root]});
  const digest = await engine.fingerprint();
  const sources = (await fs.readdir(cad)).filter(f => /\.(py|ts|json)$/.test(f) && !f.endsWith(".d.ts"));
  const required = ["src/cad/requirements.lock", ...sources.map(f => "src/cad/" + f),
    "dist/cad/design-checks.js", "dist/cad/connection-checks.js", "dist/cad-engine.js"];
  assert.deepEqual(required.filter(f => !targets.has(f)), []);
  targets.clear();
  assert.equal(await engine.fingerprint(), digest);
  assert.equal(targets.size, 0, "a second lookup can use the digest while the files are unchanged");
});

