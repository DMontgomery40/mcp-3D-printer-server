import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "basic-ftp";
import { BambuImplementation } from "../dist/printers/bambu.js";

const denied = () => Object.assign(new Error("553 Could not create file."), { code: 553 });
const unavailable = () => Object.assign(new Error("550 Cannot list /cache."), { code: 550 });

function storage(t, { root = [], files = [], fail = 0, mkdirError } = {}) {
  const calls = [];
  t.mock.method(Client.prototype, "access", async () => {});
  t.mock.method(Client.prototype, "ensureDir", async () => assert.fail("a print upload must not change CWD"));
  t.mock.method(Client.prototype, "list", async directory => {
    calls.push("LIST " + directory);
    const entries = directory === "/" ? root : files;
    if (entries instanceof Error) throw entries;
    return entries;
  });
  t.mock.method(Client.prototype, "send", async command => {
    calls.push(command);
    if (mkdirError) throw mkdirError;
  });
  t.mock.method(Client.prototype, "uploadFrom", async (_local, remote) => {
    calls.push("STOR " + remote);
    if (fail-- > 0) throw denied();
  });
  t.mock.method(Client.prototype, "close", () => { calls.push("close"); });
  const printer = new BambuImplementation();
  const upload = (destination = "/cache/part.3mf") => printer.ftpUpload("127.0.0.1", "test", "fixture", destination);
  return { upload, calls };
}

test("a missing cache after a 550 or a 553 is created only after a fresh root listing", async t => {
  for (const stage of ["list", "store"]) await t.test(stage, async t => {
    const { upload, calls } = storage(t, stage === "list" ? { files: unavailable() } : { fail: 1 });
    await upload();
    const store = "STOR /cache/part.3mf";
    assert.deepEqual(calls, ["LIST /cache", ...(stage === "store" ? [store] : []), "LIST /", "MKD /cache", store, "close"]);
  });
});

test("an existing folder, a file called cache or an unreadable root prevents creation and retry", async t => {
  for (const [name, root, message] of [
    ["present", [{ name: "CACHE", isDirectory: true }], /mounted.*restart/],
    ["file", [{ name: "cache" }], /file named cache/],
    ["denied", unavailable(), /mounted.*restart/],
  ]) await t.test(name, async t => {
    const { upload, calls } = storage(t, { root, fail: 1 });
    await assert.rejects(upload(), e => e.code === 553 && message.test(e.message));
    assert.deepEqual(calls, ["LIST /cache", "STOR /cache/part.3mf", "LIST /", "close"]);
  });
});

test("a cache creation refusal preserves the upload error, and a retry failure is final", async t => {
  for (const mkdirError of [new Error("550 read-only"), undefined]) await t.test(mkdirError ? "MKD" : "STOR", async t => {
    const { upload, calls } = storage(t, { mkdirError, fail: 2 });
    await assert.rejects(upload(), e => e.code === 553 && /restart/.test(e.message) && (!mkdirError || /read-only/.test(e.message)));
    assert.equal(calls.filter(x => x.startsWith("STOR")).length, mkdirError ? 1 : 2);
    assert.equal(calls.filter(x => x.startsWith("MKD")).length, 1);
  });
});

test("existing names block a case-insensitive overwrite at root and under cache", async t => {
  const existing = [{ name: "PART.3MF" }];
  const { upload, calls } = storage(t, { root: existing, files: existing });
  await assert.rejects(upload(), /overwrite/);
  await assert.rejects(upload("/part.3mf"), /overwrite/);
  assert.deepEqual(calls, ["LIST /cache", "close", "LIST /", "close"]);
});

test("a root refusal never tries to create a directory", async t => {
  const { upload, calls } = storage(t, { fail: 1 });
  await assert.rejects(upload("/part.3mf"), /553.*mounted.*restart/);
  assert.deepEqual(calls, ["LIST /", "STOR /part.3mf", "close"]);
});
