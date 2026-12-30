import assert from "node:assert/strict";
import { createHash as shaHash } from "node:crypto";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const module = await import("../dist/cad-engine.js").catch(() => ({}));

test("CAD engine exposes a read-only status before setup without starting Python", async (t) => {
  assert.equal(
    typeof module.CadEngine,
    "function",
    "CAD engine is not implemented",
  );
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-status-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const engine = new module.CadEngine({
    dataDir: root,
    outputRoots: [root],
    system: {
      platform: "darwin",
      run: async () => {
        throw Error("status must not spawn");
      },
    },
  });
  const status = await engine.status();
  assert.equal(status.ready, false);
  assert.equal(status.configured, false);
  assert.equal(status.platform, "darwin");
});

test("inspection waits on a private pipe and a rejected build never releases it", async () => {
  const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
  const { runCadProcess } = await import("../dist/cad/process.js");
  const inspect = (exportsReady, signal) => runCadProcess(process.execPath, [
    "-e", `if (process.env.CAD_WAIT_FOR_EXPORTS !== "1") process.exit(2);
           process.stdin.pipe(process.stdout);`,
  ], { env: {}, timeoutMs: 10000, exportsReady, signal });
  const ready = deferred();
  const child = inspect(ready.promise);
  ready.resolve();
  assert.equal((await child).stdout, "inspect\n");

  const failed = deferred();
  const waiting = inspect(failed.promise);
  failed.reject(new Error("unsafe export"));
  await assert.rejects(waiting, /build failed before inspection/);

  const cancelled = deferred();
  const controller = new AbortController();
  const blocked = inspect(cancelled.promise, controller.signal);
  controller.abort();
  await assert.rejects(blocked, /operation cancelled/);
  cancelled.resolve(); // Late export completion cannot revive the closed worker.
});

test("CAD subprocess deadlines kill descendants and do not replay execution", async () => {
  const { runCadProcess } = await import("../dist/cad/process.js");
  await assert.rejects(
    runCadProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      timeoutMs: 60,
      env: { PATH: process.env.PATH },
    }),
    /timed out/,
  );
});

test("CAD confinement has no network or home mounts and refuses unsupported hosts", async () => {
  const { cadSandbox } = await import("../dist/cad/process.js");
  const roots = {
    data: "/srv/cad",
    job: "/work/job",
    assets: "/pkg/src/cad",
    python: "/srv/cad/runtime/bin/python",
    readonly: ["/work/job/a.py", "/work/job/a.parameters.json"],
  };
  const mac = await cadSandbox("darwin", roots);
  assert.equal(mac.command, "/usr/bin/sandbox-exec");
  assert.match(mac.args[1], /deny network/);
  assert.match(mac.args[1], /\(deny file-read\*\)/);
  assert.doesNotMatch(mac.args[1], /\(subpath "\/System"\)/);
  assert.match(mac.args[1], /deny process-fork/);
  assert.match(mac.args[1], /deny file-link/);
  assert.match(mac.args[1], /deny mach-lookup/);
  const temp = await cadSandbox("darwin", {...roots, data:"/var/folders/fixture/cad",
    job:"/tmp/fixture/run", readonly:["/tmp/fixture/run/body.py"]});
  const rules = temp.args[1];
  assert.ok(rules.includes('(subpath "/private/var/folders/fixture/cad/python")'));
  assert.ok(rules.includes('(subpath "/private/tmp/fixture/run")'));
  for (const prefix of ["/tmp", "/private/tmp", "/System/Volumes/Data/private/tmp"])
    assert.ok(rules.includes(`(deny file-write* (subpath "${prefix}/fixture/run/body.py"))`));
  assert.doesNotMatch(rules, /\(subpath "\/private\/(?:tmp|var|var\/folders)"\)/);
  const linux = await cadSandbox("linux", roots);
  assert.equal(linux.command, "bwrap");
  assert.ok(linux.args.includes("--unshare-all"));
  // /tmp is a separate mount. Both parents must be read-only after the
  // runtime, the writable job and its read-only inputs have been bound.
  const remounts = linux.args.flatMap((arg, index) =>
    arg === "--remount-ro" ? [linux.args[index + 1]] : [],
  );
  assert.deepEqual(remounts, ["/", "/tmp"]);
  const firstRemount = linux.args.indexOf("--remount-ro");
  assert.ok(firstRemount > linux.args.lastIndexOf("--bind"));
  assert.ok(firstRemount > linux.args.lastIndexOf("--ro-bind"));
  assert.ok(linux.args.includes("--die-with-parent"));
  assert.equal(linux.args.includes("/home"), false);
  await assert.rejects(cadSandbox("win32", roots), /confinement.*unavailable/i);
});

// Resolve paths synchronously, before any async work with the real sandbox.
function temporaryDataDir(root) {
  const previous = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, CAD_DATA_DIR: process.env.CAD_DATA_DIR };
  try {
    delete process.env.CAD_DATA_DIR;
    process.env.XDG_DATA_HOME = root;
    const data = new module.CadEngine({ outputRoots: [root] }).dataDir;
    assert.equal(path.dirname(path.dirname(data)), root);
    process.env.CAD_DATA_DIR = data;
    delete process.env.XDG_DATA_HOME;
    assert.equal(new module.CadEngine({ outputRoots: [root] }).dataDir, data);
    return data;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

for (const setup of [true, false]) {
  const layout = setup ? "setup data under /tmp" : "a /tmp job with separate data";
  test(`Linux CAD confines writes to the job with ${layout}`, {
    skip: process.platform !== "linux" && "requires Linux bubblewrap",
  }, async (t) => {
    const { cadSandbox, runCadProcess } = await import("../dist/cad/process.js");
    const python = "/usr/bin/python3";
    if (!(await fs.access(python, fs.constants.X_OK).then(() => true, () => false)))
      return t.skip("requires system Python 3");
    async function workspace(parent) {
      const dir = await fs.mkdtemp(path.join(parent, "cad-workspace-"));
      t.after(() => fs.rm(dir, { recursive: true, force: true }));
      return dir;
    }
    const root = await workspace("/tmp");
    const data = setup ? temporaryDataDir(root) : await workspace("/var/tmp");
    const job = setup ? path.join(data, "verify-job") : path.join(root, "run-job");
    const scratch = path.join(job, "tmp");
    const assets = path.join(data, "assets");
    const source = path.join(job, "script.py");
    const input = path.join(root, "input.stl");
    for (const folder of [assets, scratch, path.join(data, "runtime"), path.join(data, "python")])
      await fs.mkdir(folder, { recursive: true });
    for (const file of [source, input]) await fs.writeFile(file, "original");
    const sandbox = await cadSandbox("linux", {
      data, job, assets, python, readonly: [source, input], inputs: [input],
    });
    const check = `
from pathlib import Path
import errno, sys, tempfile
with tempfile.NamedTemporaryFile() as f:
    assert Path(f.name).parent == Path.cwd() / "tmp"
    f.write(b"scratch")
Path("output").write_text("ok")
for file in (Path("script.py"), Path(sys.argv[1])):
    assert file.read_text() == "original"
for file in (Path("../beside"), Path(sys.argv[2]), Path("script.py"), Path(sys.argv[1])):
    try:
        file.write_text("no")
    except OSError as error:
        assert error.errno == errno.EROFS, error
    else:
        raise AssertionError(f"{file} is writable")
`;
    try {
      await runCadProcess(sandbox.command, [...sandbox.args, python, "-I", "-c", check, input, root + "-probe"], {
        timeoutMs: 10_000,
        env: { PATH: process.env.PATH, TMPDIR: scratch },
      });
    } catch (error) {
      if (error.code === "ENOENT" ||
          /bwrap: (Creating new namespace failed|No permissions to create new namespace|setting up uid map|(?:Can't mount proc|loopback: Failed RTM_NEWADDR).*Operation not permitted)/i.test(error.message))
        return t.skip("bubblewrap or unprivileged user namespaces unavailable");
      throw error;
    }
    assert.equal(await fs.readFile(path.join(job, "output"), "utf8"), "ok");
    for (const file of [source, input]) assert.equal(await fs.readFile(file, "utf8"), "original");
    await assert.rejects(fs.stat(path.join(job, "..", "beside")), { code: "ENOENT" });
  });
}

test("CAD run refuses outputs outside configured roots and symlink escapes before execution", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-path-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "allowed"));
  await fs.mkdir(path.join(root, "outside"));
  await fs.symlink(
    path.join(root, "outside"),
    path.join(root, "allowed", "escape"),
  );
  const engine = new CadEngine({
    dataDir: path.join(root, "data"),
    outputRoots: [path.join(root, "allowed")],
    system: {
      platform: "darwin",
      run: async () => {
        throw Error("must not execute");
      },
    },
  });
  for (const dir of [
    path.join(root, "outside"),
    path.join(root, "allowed", "escape"),
  ])
    await assert.rejects(
      engine.run({
        script: "P={}\ndef build(): return None",
        output_dir: dir,
        name: "part",
      }),
      /allowed output/,
    );
});

test("CAD setup proves a fresh installation and status uses the verified marker", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-setup-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls = [];
  const engine = new CadEngine({
    dataDir: root,
    outputRoots: [root],
    system: {
      platform: "linux",
      run: async (file, args, options) => {
        calls.push({ file, args, options });
        if (args[0] === "venv") {
          await fs.mkdir(path.join(root, "runtime", "bin"), {
            recursive: true,
          });
          await fs.writeFile(
            path.join(root, "runtime", "bin", "python"),
            "stub",
          );
        }
        if (args.includes("smoke"))
          return {
            stdout: JSON.stringify({
              build123d: "0.13.0",
              python: "3.12",
              watertight: true,
              manifold: true,
              step_valid: true,
              solid_count: 1,
            }),
          };
        return { stdout: "" };
      },
    },
  });
  assert.equal((await engine.setup({})).ready, false);
  assert.equal(calls.length, 0);
  assert.equal((await engine.setup({ install: true })).ready, true);
  const count = calls.length;
  assert.equal((await engine.status()).ready, true);
  assert.equal(calls.length, count);
  assert.ok(calls.some((c) => c.args.includes("--managed-python")));
  assert.ok(calls.some((c) => c.file === "bwrap" && c.args.includes("smoke")));
  for (const c of calls) {
    assert.equal(c.options.env.BAMBU_TOKEN, undefined);
    assert.equal(c.options.env.ANTHROPIC_API_KEY, undefined);
    assert.ok(c.options.env.TMPDIR.startsWith(root));
  }
});

/** An engine on a computer with nothing installed: `uv venv` makes the runtime, everything else answers as setup expects. */
async function freshEngine(t, { uv = true, fetch, hold } = {}) {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-first-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, "data"), calls = [];
  const system = {
    platform: "linux",
    run: async (file, args) => {
      calls.push({ file, args });
      if (file === "uv" && !uv) throw Object.assign(new Error("spawn uv ENOENT"), { code: "ENOENT" });
      if (args[0] === "venv") {
        await hold;
        const site = path.join(data, "runtime", "lib", "python3.12", "site-packages");
        await fs.mkdir(path.join(data, "runtime", "bin"), { recursive: true });
        await fs.writeFile(path.join(data, "runtime", "bin", "python"), "stub");
        for (const file of ["scipy/stats/tests/test_a.py", "scipy/stats/kept.py", "OCP/gp/__init__.pyi", "skimage/__init__.pyi",
          "threejs_materials/pbr_properties/_assets/felt/normal.png", "threejs_materials/pbr_properties/wood.py"]) {
          await fs.mkdir(path.join(site, path.dirname(file)), { recursive: true });
          await fs.writeFile(path.join(site, file), "x");
        }
      }
      if (args[0] === "pip") {
        await fs.mkdir(path.join(data, "cache", "wheels"), { recursive: true });
        await fs.writeFile(path.join(data, "cache", "wheels", "kept"), "x".repeat(4096));
      }
      if (args.includes("smoke"))
        return { stdout: JSON.stringify({ build123d: "0.13.0", watertight: true, manifold: true, step_valid: true, solid_count: 1 }) };
      if (args.includes("parameters")) return { stdout: "{}" };
      if (args.includes("build")) throw new Error("the script was reached");
      return { stdout: "" };
    },
  };
  const make = () => new CadEngine({ dataDir: data, outputRoots: [root], system, ...(fetch ? { fetch } : {}) });
  return { root, data, calls, make, system, engine: make() };
}
const design = (root, more = {}) => ({ script: "P = {}\ndef build(): pass", output_dir: root, name: "part", ...more });
const installs = (calls) => calls.filter((c) => c.args[0] === "venv").length;

test("the engine is in by default: the first cad_run installs it once, keeps no downloads, and has its own time for the design", async (t) => {
  let release;
  const { root, data, calls, make } = await freshEngine(t, { hold: new Promise((resolve) => { release = resolve; }) });
  // Two servers of the same computer start designing at once. Installing takes longer than the first call's own timeout,
  // and that time is not the design's; the second waits for it like any queued run.
  const start = (timeout_ms) => make().run(design(root, { timeout_ms })).catch((e) => e);
  const runs = [start(900)];
  while (!installs(calls)) await new Promise((resolve) => setTimeout(resolve, 10));
  runs.push(start(20_000));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  release();
  for (const result of await Promise.all(runs)) assert.match(result.message, /the script was reached/);
  assert.equal(installs(calls), 1);
  const site = path.join(data, "runtime", "lib", "python3.12", "site-packages");
  const left = (await fs.readdir(site, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.relative(site, path.join(e.parentPath, e.name))).sort();
  // lazy_loader reads skimage's stubs at run time: only the CAD kernel's own are dead weight.
  assert.deepEqual(left, ["scipy/stats/kept.py", "skimage/__init__.pyi", "threejs_materials/pbr_properties/wood.py"]);
  await assert.rejects(fs.stat(path.join(data, "cache")), { code: "ENOENT" });
  assert.equal((await make().status()).ready, true);
});

test("an install that has no room or fails says so in a sentence, and a full disk gets its space back", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const full = await freshEngine(t);
  const small = new CadEngine({ dataDir: full.data, outputRoots: [full.root], system: { platform: "linux", run: async (file, args) => { full.calls.push({ file, args }); return { stdout: "" }; } }, freeBytes: async () => 600e6 });
  await assert.rejects(small.run(design(full.root)), (e) => /^There isn't enough free space.*this disk has 600 MB free\. Nothing was downloaded\.$/.test(e.message));
  assert.equal(full.calls.length, 0);
  // uv's log is not the message: its own error and last cause are, without this computer's paths.
  const uvSays = (cause) => `CAD process failed (1): Using Python 3.12.16 environment at: runtime\nResolved 54 packages in 551ms\nDownloading numpy (16.0MiB)\nerror: Failed to download \`numpy==2.5.4\`\n  cause: Failed to extract archive: numpy.whl\n  cause: ${cause}\n`;
  const failing = async (cause) => {
    const f = await freshEngine(t), run = f.system.run;
    f.system.run = async (file, args, options) => {
      if (args[0] !== "pip") return run(file, args, options);
      await run(file, args, options);
      throw new Error(uvSays(cause));
    };
    return { ...f, error: await f.engine.run(design(f.root)).catch((e) => e) };
  };
  const offline = await failing("error sending request for url (https://files.pythonhosted.org/numpy.whl) to /home/me/cache");
  assert.equal(offline.error.message, "The design engine could not be installed: Failed to download `numpy==2.5.4`: error sending request for url (https://files.pythonhosted.org/numpy.whl) to …. If this computer is offline, connect it, then try again.");
  await fs.stat(path.join(offline.data, "cache"));
  const filled = await failing("failed to write to file `/home/me/cache/a.so`: No space left on device (os error 28)");
  assert.match(filled.error.message, /^This disk filled up.*has been deleted\.$/);
  for (const name of ["cache", "runtime", "python"]) await assert.rejects(fs.stat(path.join(filled.data, name)), { code: "ENOENT" });
});

test("looking and fit checks never install anything: they say which call does", async (t) => {
  const { root, calls, engine } = await freshEngine(t);
  const model = path.join(root, "a.stl");
  await fs.writeFile(model, "x");
  // Start each operation with its rejection handler attached. A missing
  // engine can reject the second call while the first still waits on I/O.
  for (const call of [() => engine.view({ model }), () => engine.checkFit({ model, reference: model })])
    await assert.rejects(call, (e) => e.code === "cad-not-ready" && /cad_setup with install: true/.test(e.message));
  assert.equal((await engine.ensureReady()).ready, false);
  assert.equal(calls.length, 0);
});

test("an engine that was taken out frees its disk space and stays out until it is asked for", async (t) => {
  const { root, data, calls, make, engine } = await freshEngine(t);
  await engine.setup({ install: true });
  const gone = await engine.setup({ remove: true });
  assert.equal(gone.removed, true);
  assert.equal(gone.ready, false);
  assert.equal(gone.storage.installed_bytes, 0);
  await assert.rejects(fs.stat(path.join(data, "runtime")), { code: "ENOENT" });
  await assert.rejects(engine.run(design(root)), (e) => e.code === "cad-not-ready" && /taken out/.test(e.message));
  assert.equal(installs(calls), 1, "a design never puts it back");
  await assert.rejects(engine.setup({ install: true, remove: true }), /not both/);
  // Taken out between a design's first look and its turn: that design doesn't put it back either.
  await engine.setup({ install: true });
  await fs.rm(path.join(data, "ready.json"));
  await fs.rm(path.join(data, "runtime"), { recursive: true });
  const late = make(), look = late.ensureReady.bind(late);
  late.ensureReady = async (...args) => {
    const seen = await look(...args);
    assert.equal(seen.removed, undefined);
    await engine.setup({ remove: true });
    return seen;
  };
  await assert.rejects(late.run(design(root)), (e) => e.code === "cad-not-ready" && /taken out/.test(e.message));
  assert.equal(installs(calls), 2);
  const back = await engine.setup({ install: true });
  assert.equal(back.ready, true);
  assert.equal(back.removed, undefined);
});

test("a computer without uv gets the pinned one, and only that one", async (t) => {
  const asked = [];
  const wrong = await freshEngine(t, { uv: false, fetch: async (url) => {
    asked.push(url);
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("not uv").buffer };
  } });
  await assert.rejects(wrong.engine.setup({ install: true }), (e) => e.code === "cad-uv-missing" && /did not match its pinned hash/.test(e.message));
  assert.match(asked[0], /^https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/0\.14\.0\/uv-(x86_64|aarch64)-unknown-linux-musl\.tar\.gz$/);
  assert.equal(wrong.calls.some((c) => c.file === "tar"), false, "nothing unverified is unpacked or run");
  const offline = await freshEngine(t, { uv: false, fetch: async () => { throw new Error("getaddrinfo ENOTFOUND"); } });
  await assert.rejects(offline.engine.run(design(offline.root)), (e) => e.code === "cad-uv-missing" && /internet connection/.test(e.message));
});

test("cad_view refuses what it cannot show before anything runs", async (t) => {
  const { root, engine } = await freshEngine(t);
  const model = path.join(root, "a.stl");
  await fs.writeFile(model, "x");
  for (const [args, said] of [
    [{ model: path.join(root, "a.blend") }, /\.stl, \.obj/],
    [{ model, views: [] }, /views must be/],
    [{ model, views: ["sideways"] }, /views must be/],
    [{ model, views: [{ azimuth: 0, elevation: 91 }] }, /views must be/],
    [{ model, focus: { center_mm: [0, 0], radius_mm: 1 } }, /focus must be/],
    [{ model, section: { axis: "w" } }, /section must be/],
    [{ model, color: "teal" }, /color must be/],
    [{ model, output_dir: "/" }, /allowed output/],
    [{ model, spin: true }, /accepts only/],
  ]) await assert.rejects(engine.view(args), said);
});

test("CAD setup does not mark a runtime ready when confinement cannot start", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-no-sandbox-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls = [];
  let refusal = Error("bwrap denied user namespace");
  const e = new CadEngine({
    dataDir: root,
    outputRoots: [root],
    system: {
      platform: "linux",
      run: async (file) => {
        calls.push(file);
        if (file === "bwrap") throw refusal;
        return { stdout: "" };
      },
    },
  });
  await assert.rejects(e.setup({ install: true }), (error) => error.code === "cad-confinement-unavailable" && /bwrap denied/.test(error.message));
  assert.equal((await e.status()).ready, false);
  // The first design installs the engine by itself, so a computer without bubblewrap hears it before any download.
  refusal = Object.assign(Error("spawn bwrap ENOENT"), { code: "ENOENT" });
  await assert.rejects(e.run({ script: "P = {}\ndef build():\n    pass\n", output_dir: root, name: "x" }), (error) => error.code === "cad-confinement-unavailable" && /Install it.*Nothing was downloaded/.test(error.message));
  assert.deepEqual([...new Set(calls)], ["bwrap"], "nothing was downloaded or installed");
});

test("CAD parameter edits retain the prior checkpoint and use separate build and inspection processes", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-run-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls = [];
  let engine;
  const system = {
    platform: "linux",
    run: async (file, args) => {
      calls.push({ file, args });
      if (args[0] === "venv") {
        await fs.mkdir(path.join(root, "runtime", "bin"), { recursive: true });
        await fs.writeFile(path.join(root, "runtime", "bin", "python"), "stub");
      }
      if (args.includes("smoke"))
        return {
          stdout: JSON.stringify({
            build123d: "0.13.0",
            watertight: true,
            manifold: true,
            step_valid: true,
            solid_count: 1,
          }),
        };
      if (args.includes("parameters"))
        return {
          stdout: JSON.stringify({
            width: 10,
            height: 20,
            ...JSON.parse(
              await fs.readFile(
                JSON.parse(await fs.readFile(args.at(-1), "utf8")).parameters,
                "utf8",
              ),
            ),
          }),
        };
      if (args.includes("build")) {
        const q = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
        await fs.writeFile(path.join(q.output, q.name + ".stl"), "stl");
        await fs.writeFile(path.join(q.output, q.name + ".step"), "step");
        return { stdout: "user output is NOT a receipt" };
      }
      if (args.includes("inspect"))
        return {
          stdout: JSON.stringify({
            valid: true,
            bounds_mm: [
              [0, 0, 0],
              [10, 20, 30],
            ],
            solid_count: 1,
            checks: { watertight: true, manifold: true },
            renders: {},
          }),
        };
      return { stdout: "" };
    },
  };
  engine = new CadEngine({ dataDir: root, outputRoots: [root], system });
  await engine.setup({ install: true });
  const first = await engine.run({
    script: 'P={"width":10,"height":20}\ndef build(): pass',
    parameters: { width: 11 },
    output_dir: root,
    name: "part",
  });
  const second = await engine.run({
    script_path: first.script,
    parameters: { height: 21 },
    output_dir: root,
    name: "part",
  });
  assert.notEqual(first.script, second.script);
  assert.deepEqual(JSON.parse(await fs.readFile(second.parameters, "utf8")), {
    width: 11,
    height: 21,
  });
  assert.deepEqual(JSON.parse(await fs.readFile(first.parameters, "utf8")), {
    width: 11,
    height: 20,
  });
  assert.equal(calls.filter((c) => c.args.includes("build")).length, 2);
  assert.equal(calls.filter((c) => c.args.includes("inspect")).length, 2);
  // beside the image paths: look before the next change; and the script's own print() output, as its words
  assert.match(first.next, /^Read renders\.perspective before the next cad_run/);
  assert.equal(first.printed, "user output is NOT a receipt");
  assert.equal(JSON.parse(await fs.readFile(first.result_manifest, "utf8")).printed, first.printed);
  const paramsDigest = async run => shaHash("sha256").update(await fs.readFile(run.parameters)).digest("hex");
  assert.equal(first.parameters_sha256, await paramsDigest(first));
  assert.equal(second.parameters_sha256, await paramsDigest(second));
  assert.notEqual(first.parameters_sha256, second.parameters_sha256);
  assert.equal(first.lineage_id, second.lineage_id);
  const named = { example: "phone_stand", output_dir: root, name: "trial" };
  for (const extra of [{ script: "x" }, { script_path: first.script }, { script: "" }])
    await assert.rejects(engine.run({ ...named, ...extra }), /exactly one/);
  await assert.rejects(engine.run({ ...named, example: "../phone_stand" }), /exact name/);
  const trial = await engine.run(named);
  assert.equal(trial.example, "phone_stand");
  assert.equal(trial.lineage_id, shaHash("sha256").update(await fs.readFile(trial.script)).digest("hex"));
  assert.equal(trial.parameters_sha256, await paramsDigest(trial));
});

test("cad_check_fit waits for the engine like cad_run, and its own timeout ends the wait (scan-to-make #734)", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-fit-queue-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const model = path.join(root, "model.stl");
  await fs.writeFile(model, "fixture");
  let release, entered, running = 0, most = 0;
  const started = new Promise(resolve => (entered = resolve));
  const held = new Promise((resolve) => (release = resolve));
  const engine = new CadEngine({
    dataDir: path.join(root, "data"),
    outputRoots: [root],
    system: {
      platform: "linux",
      run: async () => {
        most = Math.max(most, ++running);
        entered();
        await held;
        running--;
        return { stdout: JSON.stringify({ clear: true }) };
      },
    },
  });
  engine.status = async () => ({ configured: true, ready: true, python: "stub", build123d: "0.13.0", platform: "linux" });
  // four at once, as a design worker sends them: none is refused
  const checks = [1, 2, 3, 4].map(() => engine.checkFit({ model, reference: model, timeout_ms: 10000 }));
  // Initial filesystem work may reorder callers: establish the held lock before
  // asking a later call to time out while queued.
  const completed = Promise.all(checks);
  completed.catch(() => {}); // Observe failures even before the held call is released.
  t.after(() => release());
  await started;
  await assert.rejects(
    engine.checkFit({ model, reference: model, timeout_ms: 150 }),
    (e) => e.code === "cad-queue-timeout" && /fit check's timeout expired while waiting/.test(e.message),
  );
  release();
  const results = await completed;
  assert.deepEqual(results.map((r) => r.clear), [true, true, true, true]);
  assert.equal(most, 1, "one operation at a time");
  assert.ok(results.some((r) => r.queue_wait_ms >= 100), JSON.stringify(results.map((r) => r.queue_wait_ms)));
});

test("deadline termination removes an actual spawned descendant PID", async (t) => {
  const { runCadProcess } = await import("../dist/cad/process.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-child-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "pid");
  const code = `const {spawn}=require('node:child_process');const p=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync(process.argv[1],String(p.pid));setInterval(()=>{},1000)`;
  await assert.rejects(
    runCadProcess(process.execPath, ["-e", code, file], {
      timeoutMs: 5000,
      env: { PATH: process.env.PATH },
    }),
    /timed out/,
  );
  const pid = Number(await fs.readFile(file, "utf8"));
  assert.ok(
    Number.isInteger(pid) && pid > 1,
    "fixture must record its descendant before the deadline",
  );
  let alive = true;
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(alive, false, `descendant ${pid} survived`);
});

test("declared CAD input snapshots exclude files outside the allowed roots", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-inputs-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "allowed"));
  await fs.writeFile(path.join(root, "private.stl"), "private");
  const engine = new CadEngine({
    dataDir: path.join(root, "data"),
    outputRoots: [path.join(root, "allowed")],
    system: {
      platform: "darwin",
      run: async () => {
        throw Error("must not spawn");
      },
    },
  });
  await assert.rejects(
    engine.run({
      script: "P={}\ndef build(): pass",
      inputs: [{ name: "scan", path: path.join(root, "private.stl") }],
      mode: "mesh",
      output_dir: path.join(root, "allowed"),
      name: "part",
    }),
    /allowed output/,
  );
});

test("macOS setup refuses external, network and ownership-disabled storage before installing", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  for (const kind of ["external", "network", "noowners"]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-volume-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = [];
    const engine = new CadEngine({
      dataDir: root,
      outputRoots: [root],
      system: {
        platform: "darwin",
        run: async (file, args) => {
          calls.push(file);
          if (file === "/bin/df")
            return {
              stdout:
                "Filesystem blocks used available capacity mounted\n" +
                (kind === "network" ? "host:/share" : "/dev/disk9s2") +
                " 1 1 1 1% /volume\n",
            };
          if (file === "/usr/sbin/diskutil")
            return {
              stdout: `<plist><dict><key>Internal</key><${kind === "external" ? "false" : "true"}/><key>GlobalPermissionsEnabled</key><${kind === "noowners" ? "false" : "true"}/></dict></plist>`,
            };
          throw Error("packages must not be installed on unsupported storage");
        },
      },
    });
    await assert.rejects(
      engine.setup({ install: true }),
      /internal disk.*ownership/i,
    );
    assert.equal(calls.includes("uv"), false);
    assert.equal((await engine.status()).ready, false);
  }
});

test("fit scratch copies are removed after success and failure", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-fit-cleanup-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const model = path.join(root, "model.stl");
  await fs.writeFile(model, "fixture");
  let fail = false;
  const engine = new CadEngine({
    dataDir: path.join(root, "data"),
    outputRoots: [root],
    system: {
      platform: "linux",
      run: async () => {
        if (fail) throw Error("fit failed");
        return { stdout: JSON.stringify({ clear: true }) };
      },
    },
  });
  engine.status = async () => ({
    configured: true,
    ready: true,
    python: "stub",
    build123d: "0.13.0",
    platform: "linux",
  });
  assert.equal(
    (await engine.checkFit({ model, reference: model })).clear,
    true,
  );
  fail = true;
  await assert.rejects(
    engine.checkFit({ model, reference: model }),
    /fit failed/,
  );
  assert.equal(
    (await fs.readdir(path.join(root, "data"))).some((n) =>
      n.startsWith("fit-"),
    ),
    false,
  );
  assert.equal(await fs.readFile(model, "utf8"), "fixture");
});

// #609 (scan-to-make): an MCP update that changes only the engine's sources used to leave the code engine "not set up"
// until someone pressed Set Up. With the installed runtime unchanged, status re-runs setup's proof by itself.
async function staleRuntime(t, { lockDrift = false, smokeOk = true, runtime, smokeMs = 0, platform = "linux", internal = true } = {}) {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-reverify-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lock = await fs.readFile(new URL("../src/cad/requirements.lock", import.meta.url), "utf8");
  const site = path.join(root, "runtime", "lib", "python3.12", "site-packages");
  await fs.mkdir(site, { recursive: true });
  await fs.mkdir(path.join(root, "runtime", "bin"), { recursive: true });
  await fs.writeFile(path.join(root, "runtime", "bin", "python"), "stub");
  await fs.writeFile(path.join(root, "runtime", "pyvenv.cfg"), "home = /x\nversion_info = 3.12.9\n");
  let first = true;
  for (const line of lock.split("\n")) {
    const m = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;]+)\s*(;.*)?$/);
    if (!m || m[3]) continue; // pins behind environment markers may be absent
    const version = lockDrift && first ? `${m[2]}.post1` : m[2];
    first = false;
    await fs.mkdir(path.join(site, `${m[1].replace(/-/g, "_")}-${version}.dist-info`));
  }
  const calls = [];
  const engine = new CadEngine({
    dataDir: root,
    outputRoots: [root],
    system: {
      platform,
      run: async (file, args, options) => {
        calls.push({ file, args, options });
        if (file === "/bin/df") return { stdout: "/dev/disk9s2 1 1 1 1% /volume\n" };
        if (file === "/usr/sbin/diskutil")
          return { stdout: `<plist><dict><key>Internal</key><${internal}/><key>GlobalPermissionsEnabled</key><true/></dict></plist>` };
        if (args.includes("smoke")) {
          if (smokeMs)
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, smokeMs);
              options.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
            });
          return { stdout: JSON.stringify({ build123d: "0.13.0", watertight: smokeOk, manifold: true, step_valid: true, solid_count: 1 }) };
        }
        return { stdout: args.includes("fit") ? JSON.stringify({ clear: true }) : "" };
      },
    },
  });
  // The marker an earlier engine (bambu-printer-mcp 1.1.89 / mcp-3D-printer-server 1.2.71) wrote: same runtime and data device, another engine fingerprint, no
  // runtime identity.
  await fs.writeFile(path.join(root, "ready.json"), JSON.stringify({
    build123d: "0.13.0", platform, verifiedAt: "2026-11-11T00:00:00.000Z",
    fingerprint: "an-earlier-engine", dataDevice: (await fs.stat(root)).dev, storage: { installed_bytes: 1, measured_at: "x" },
    ...(runtime ? { runtime: runtime(lock, await fs.realpath(path.join(root, "runtime", "bin", "python"))) } : {}),
  }));
  return { engine, calls, root };
}

test("after an engine-only update, status re-verifies the unchanged runtime by itself and reports ready (#609)", async (t) => {
  const { engine, calls, root } = await staleRuntime(t);
  assert.equal((await engine.status()).ready, false, "the plain status read never runs anything");
  assert.equal(calls.length, 0);
  const status = await engine.ensureReady();
  assert.equal(status.ready, true);
  assert.match(status.reverified, /runtime was unchanged/);
  assert.ok(calls.some((c) => c.file === "bwrap" && c.args.includes("smoke")), "the confined round trip ran again");
  assert.ok(!calls.some((c) => c.file === "uv"), "nothing was installed or downloaded");
  const marker = JSON.parse(await fs.readFile(path.join(root, "ready.json"), "utf8"));
  assert.notEqual(marker.fingerprint, "an-earlier-engine");
  assert.match(marker.runtime.interpreter, /^3\.12\.9 /);
  const count = calls.length;
  assert.equal((await engine.ensureReady()).ready, true);
  assert.equal(calls.length, count, "once ready, status runs nothing");
  // cad_setup without install is the same read.
  assert.equal((await engine.setup({})).ready, true);
});

test("a changed macOS device number requires a fresh volume check and confined proof of the same CAD runtime", async t => {
  for (const change of ["device", "device and engine", "external", "missing identity", "lock drift", "linux"]) {
    const { engine, root, calls } = await staleRuntime(t, {
      platform: change === "linux" ? "linux" : "darwin", internal: change !== "external", lockDrift: change === "lock drift",
    });
    const file = path.join(root, "ready.json");
    const marker = JSON.parse(await fs.readFile(file, "utf8"));
    marker.dataDevice++;
    if (change !== "device and engine") marker.fingerprint = await engine.fingerprint();
    if (change !== "missing identity") marker.runtime = {...await engine.runtimeIdentity(), matchesLock: true};
    await fs.writeFile(file, JSON.stringify(marker));
    assert.equal((await engine.status()).ready, false);
    assert.equal(calls.length, 0);
    const ok = change === "device" || change === "device and engine";
    const status = await engine.ensureReady();
    assert.equal(status.ready, ok, change);
    assert.equal(calls.some(c => c.file === "uv"), false);
    assert.equal(calls.filter(c => c.args.includes("smoke")).length, Number(ok));
    if (ok) {
      assert.deepEqual(calls.slice(0, 2).map(c => c.file), ["/bin/df", "/usr/sbin/diskutil"]);
      assert.equal((await engine.status()).ready, true);
      assert.equal(JSON.parse(await fs.readFile(file, "utf8")).dataDevice, (await fs.stat(root)).dev);
    } else {
      assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), marker);
    }
  }
});

test("a runtime that no longer matches requirements.lock still needs a real setup (#609)", async (t) => {
  const { engine, calls } = await staleRuntime(t, { lockDrift: true });
  const status = await engine.ensureReady();
  assert.equal(status.ready, false);
  assert.match(status.error, /cad_setup with install: true/);
  assert.equal(calls.length, 0, "nothing ran: a changed runtime is setup's job");
});

test("cancellation during smoke-test preparation leaves no proof or job, and a later call retries", async t => {
  const { engine, root, calls } = await staleRuntime(t);
  const controller = new AbortController();
  const confined = engine.confined.bind(engine);
  const cancel = t.mock.method(engine, "confined", (...args) => {
    controller.abort(new Error("cancelled during preparation"));
    return confined(...args);
  });
  await assert.rejects(engine.ensureReady(controller.signal), /cancelled during preparation/);
  assert.equal(calls.length, 0, "do not dispatch a process after cancellation");
  assert.equal((await engine.status()).ready, false);
  assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith("verify-")), []);
  cancel.mock.restore();
  assert.equal((await engine.ensureReady()).ready, true);
  assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith("verify-")), []);
});

test("a failed automatic re-check is reported once and not retried on every status call (#609)", async (t) => {
  const { engine, calls } = await staleRuntime(t, { smokeOk: false });
  const status = await engine.ensureReady();
  assert.equal(status.ready, false);
  assert.match(status.error, /automatic re-check .* failed .*round trip failed.*cad_setup with install: true/);
  const count = calls.length;
  assert.match((await engine.ensureReady()).error, /automatic re-check/);
  assert.equal(calls.length, count);
});

test("a newer marker's lock hash or interpreter that no longer matches needs a real setup, not a re-check (#609)", async (t) => {
  const { createHash } = await import("node:crypto");
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  for (const [what, runtime] of [
    ["the lock changed", (lock, python) => ({ interpreter: `3.12.9 ${python}`, lock_sha256: sha(lock + "# an older lock\n") })],
    ["the interpreter changed", (lock) => ({ interpreter: "3.12.8 /elsewhere/python3.12", lock_sha256: sha(lock) })],
  ]) {
    const { engine, calls } = await staleRuntime(t, { runtime });
    const status = await engine.ensureReady();
    assert.equal(status.ready, false, what);
    assert.equal(calls.length, 0, `${what}: nothing ran`);
  }
  // The same newer marker with the shipped lock and interpreter re-checks.
  const { engine } = await staleRuntime(t, { runtime: (lock, python) => ({ interpreter: `3.12.9 ${python}`, lock_sha256: sha(lock) }) });
  assert.equal((await engine.ensureReady()).ready, true);
});

test("a re-check that finds another CAD operation running waits for it instead of failing (#609)", async (t) => {
  const { engine, calls, root } = await staleRuntime(t);
  engine.busyWaitMs = 10_000;
  const lock = path.join(root, "operation.lock");
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, operation: "run" }));
  const release = setTimeout(() => fs.unlink(lock).catch(() => {}), 1200);
  t.after(() => clearTimeout(release));
  const status = await engine.ensureReady();
  assert.equal(status.ready, true, status.error);
  assert.ok(calls.some((c) => c.args.includes("smoke")));
});

test("cad_run says why the engine is not ready when the automatic re-check failed (#609)", async (t) => {
  const { engine } = await staleRuntime(t, { smokeOk: false });
  await assert.rejects(
    engine.run({ script: "P = {}\ndef build():\n  pass\n", output_dir: engine.dataDir, name: "x" }),
    (e) => e.code === "cad-not-ready" && /automatic re-check .* failed/.test(e.message),
  );
});

test("the first cad_run's automatic re-check stays inside its timeout_ms and is not cached when it runs out (#609)", async (t) => {
  const { engine } = await staleRuntime(t, { smokeMs: 5000 });
  const started = performance.now();
  await assert.rejects(
    engine.run({ script: "P = {}\ndef build():\n  pass\n", output_dir: engine.dataDir, name: "x", timeout_ms: 100 }),
    (e) => ["cad-queue-timeout", "cad-not-ready"].includes(e.code),
  );
  // The unbounded re-check waited out the whole 5 s smoke; under any load a bounded one returns well before it.
  assert.ok(performance.now() - started < 2500, `took ${Math.round(performance.now() - started)} ms`);
  // Running out of one call's time is not a failed re-check: the next call without a deadline completes it.
  assert.equal((await engine.ensureReady()).ready, true);
});

test("cad_check_fit's automatic re-check and its fit share one timeout_ms (#609)", async (t) => {
  const { engine, calls, root } = await staleRuntime(t, { smokeMs: 180 });
  const model = path.join(root, "model.stl");
  await fs.writeFile(model, "fixture");
  const result = await engine.checkFit({ model, reference: model, timeout_ms: 2000 });
  assert.equal(result.clear, true);
  const fit = calls.find((c) => c.args.includes("fit"));
  assert.ok(fit, "the fit ran after the re-check");
  assert.ok(fit.options.timeoutMs <= 2000 - 150, `the fit was given ${fit.options.timeoutMs} ms of a 2000 ms call after a 180 ms re-check`);
});

test("final is recorded only when the engine finds the design ready; the designer's word alone no longer selects it (scan-to-make #608)", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-final-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let verdict;
  const system = {
    platform: "linux",
    run: async (file, args) => {
      if (args[0] === "venv") {
        await fs.mkdir(path.join(root, "runtime", "bin"), { recursive: true });
        await fs.writeFile(path.join(root, "runtime", "bin", "python"), "stub");
      }
      if (args.includes("smoke"))
        return { stdout: JSON.stringify({ build123d: "0.13.0", watertight: true, manifold: true, step_valid: true, solid_count: 1 }) };
      if (args.includes("parameters")) return { stdout: "{}" };
      if (args.includes("build")) {
        const q = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
        for (const ext of ["stl", "step"]) await fs.writeFile(path.join(q.output, `${q.name}.${ext}`), ext);
        return { stdout: "" };
      }
      if (args.includes("inspect"))
        return { stdout: JSON.stringify({ valid: true, bounds_mm: [[0, 0, 0], [1, 1, 1]], solid_count: 1, checks: {}, renders: {}, ...verdict }) };
      return { stdout: "" };
    },
  };
  const engine = new CadEngine({ dataDir: root, outputRoots: [root], system });
  await engine.setup({ install: true });
  const run = (name) => engine.run({ script: "P={}\ndef build(): pass", output_dir: root, name, final: true });
  verdict = { ready: false, purpose: { blocked: ["Model the dash as world:dash in use(): a solid slab where it really is, touching the part where it is taped, so the tape mount can be checked."] } };
  const refused = await run("refused");
  assert.equal(refused.final, false);
  assert.equal(refused.final_requested, true);
  assert.deepEqual(refused.final_refused, verdict.purpose.blocked);
  // the refusal is the next step, in the place the worker reads after every run
  assert.equal(refused.next, `Not selected as final, so it is not yet the model. To make it final: ${verdict.purpose.blocked[0]} Then run again with final: true. Read renders.perspective and renders.use first.`);
  const receipt = JSON.parse(await fs.readFile(refused.result_manifest, "utf8"));
  assert.equal(receipt.final, false, "the app collects only final runs, so it never takes this one as the model");
  verdict = { ready: true, purpose: { blocked: [] } };
  const ready = await run("ready");
  assert.equal(ready.final, true);
  assert.equal(ready.final_refused, undefined);
  verdict = {};                                  // mesh mode and 3MF projects carry no verdict: today's path
  assert.equal((await run("mesh")).final, true);
  for (const purpose of [{ready:false}, {requirements:[{status:"fail"}]}, {requirements:[{status:"not_modelled"}]}]) {
    verdict={ready:true,purpose};
    assert.equal((await run("incomplete")).final,false);
  }
  for (const ready of [undefined, true]) {
    verdict = { valid: false, ready, checks: { watertight: false } };
    const bad = await run(ready ? "contradiction" : "open");
    assert.equal(bad.final, false);
    assert.match(bad.final_refused.join(" "), /watertight/);
    assert.equal(JSON.parse(await fs.readFile(bad.result_manifest, "utf8")).final, false);
  }
});

test("every receipt says whether the run is the design or a check, and every valid run that is not final says why (scan-to-make #790)", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-role-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let verdict = {}, valid = true;
  const requests = [];
  const system = {
    platform: "linux",
    run: async (file, args) => {
      if (args[0] === "venv") {
        await fs.mkdir(path.join(root, "runtime", "bin"), { recursive: true });
        await fs.writeFile(path.join(root, "runtime", "bin", "python"), "stub");
      }
      if (args.includes("smoke"))
        return { stdout: JSON.stringify({ build123d: "0.13.0", watertight: true, manifold: true, step_valid: true, solid_count: 1 }) };
      if (args.includes("parameters")) return { stdout: "{}" };
      if (args.includes("build")) {
        const q = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
        requests.push(q);
        for (const ext of ["stl", "step"]) await fs.writeFile(path.join(q.output, `${q.name}.${ext}`), ext);
        return { stdout: "" };
      }
      if (args.includes("inspect"))
        return { stdout: JSON.stringify({ valid, bounds_mm: [[0, 0, 0], [1, 1, 1]], solid_count: 1, checks: {}, renders: {}, ...verdict }) };
      return { stdout: "" };
    },
  };
  const engine = new CadEngine({ dataDir: root, outputRoots: [root], system });
  await engine.setup({ install: true });
  const run = async (name, extra = {}) => {
    const result = await engine.run({ script: "P={}\ndef build(): pass", output_dir: root, name, ...extra });
    return { result, receipt: JSON.parse(await fs.readFile(result.result_manifest, "utf8")) };
  };
  // absent means design, and the receipt says so
  verdict = { ready: true, purpose: { blocked: [] } };
  const design = await run("design", { final: true });
  assert.equal(design.receipt.role, "design");
  assert.equal(design.receipt.final, true);
  assert.equal(design.receipt.draft_reasons, undefined, "a final run is not a draft");
  // a ready run the designer did not select
  const unselected = await run("unselected");
  assert.equal(unselected.receipt.role, "design");
  assert.deepEqual(unselected.receipt.draft_reasons, ["The designer didn't mark this run final."]);
  assert.deepEqual(unselected.result.draft_reasons, unselected.receipt.draft_reasons);
  // a run refused as final: its reasons, in plain sentences; final_refused stays as it was
  verdict = { ready: false, purpose: { blocked: ["Turn the phone toward the user: its face is 35 deg off the line to their eye (allowed 25)."] } };
  const refused = await run("refused", { final: true });
  assert.deepEqual(refused.receipt.final_refused, verdict.purpose.blocked);
  assert.deepEqual(refused.receipt.draft_reasons, [
    "It isn't ready, so the engine didn't mark it final.",
    "Turn the phone toward the user: its face is 35 deg off the line to their eye (allowed 25).",
  ]);
  // not ready and not asked for: both reasons
  const unready = await run("unready");
  assert.deepEqual(unready.receipt.draft_reasons, [
    "The designer didn't mark this run final.",
    "Turn the phone toward the user: its face is 35 deg off the line to their eye (allowed 25).",
  ]);
  // a check part or reference export: never the design, never final, and the build is told so
  verdict = {};
  const check = await run("chk_cradle_seated", { role: "check", final: true });
  assert.equal(check.receipt.role, "check");
  assert.equal(check.receipt.final, false);
  assert.deepEqual(check.receipt.final_refused, ["A check run is never the design: run the design itself with role \"design\" to mark it final."]);
  assert.deepEqual(check.receipt.draft_reasons, ["This is a check part or reference export, not the design."]);
  assert.equal(requests.at(-1).role, "check");
  // an invalid run is never a draft, so it gets no reasons
  valid = false; verdict = { ready: false, purpose: { blocked: ["x."] } };
  const broken = await run("broken");
  assert.equal(broken.receipt.draft_reasons, undefined);
  assert.equal(broken.receipt.role, "design");
  // only design or check
  await assert.rejects(engine.run({ script: "P={}\ndef build(): pass", output_dir: root, name: "bad", role: "draft" }), /role must be "design" or "check"/);
});

test("project3mf refuses symlinked, oversized (>1 MiB) sidecar manifests and post-inspect part STL tampering", async (t) => {
  const { CadEngine } = await import("../dist/cad-engine.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-sidecar-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cad-sidecar-outside-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const outsideManifest = path.join(outside, "evil.project.json");
  await fs.writeFile(outsideManifest, JSON.stringify({ version: 1, objects: [] }));
  let mode = "symlink";
  const system = {
    platform: "linux",
    run: async (_cmd, args) => {
      if (args[0] === "venv") {
        await fs.mkdir(path.join(root, "runtime", "bin"), { recursive: true });
        await fs.writeFile(path.join(root, "runtime", "bin", "python"), "stub");
      }
      if (args.includes("smoke"))
        return { stdout: JSON.stringify({ build123d: "0.13.0", watertight: true, manifold: true, step_valid: true, solid_count: 1 }) };
      if (args.includes("parameters")) return { stdout: "{}" };
      if (args.includes("build")) {
        const req = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
        await fs.writeFile(path.join(req.output, `${req.name}.stl`), "solid x\nendsolid x\n");
        await fs.writeFile(path.join(req.output, `${req.name}.step`), "ISO-10303-21;");
        const partsDir = path.join(req.output, `${req.name}.parts`);
        await fs.mkdir(partsDir, { recursive: true });
        await fs.writeFile(path.join(partsDir, "0.stl"), "part-stl-bytes");
        const manifestPath = path.join(req.output, `${req.name}.project.json`);
        if (mode === "symlink") {
          await fs.symlink(outsideManifest, manifestPath);
        } else if (mode === "oversized") {
          await fs.writeFile(manifestPath, JSON.stringify({ version: 1, objects: [], pad: "a".repeat(1024 * 1024 + 128) }));
        } else if (mode === "tampered") {
          await fs.writeFile(manifestPath, JSON.stringify({ version: 1, objects: [{ name: "Tray", plate: 1, parts: [{ stl: 0, name: "Tray", filament: 1 }] }] }));
        }
        return { stdout: "" };
      }
      if (args.includes("inspect")) {
        if (mode === "tampered") {
          return { stdout: JSON.stringify({ valid: true, bounds_mm: [[0, 0, 0], [1, 1, 1]], solid_count: 1, checks: {}, renders: {}, _part_stls_verified: true, _part_stl_sha256: { "0.stl": "0".repeat(64) } }) };
        }
        return { stdout: JSON.stringify({ valid: true, bounds_mm: [[0, 0, 0], [1, 1, 1]], solid_count: 1, checks: {}, renders: {} }) };
      }
      return { stdout: "" };
    },
  };
  const engine = new CadEngine({ dataDir: root, outputRoots: [root], system });
  await engine.setup({ install: true });
  mode = "symlink";
  await assert.rejects(engine.run({ script: "P={}\ndef build(): pass", output_dir: root, name: "sym" }), /unsafe or too large|symlink/i);
  mode = "oversized";
  await assert.rejects(engine.run({ script: "P={}\ndef build(): pass", output_dir: root, name: "big" }), /unsafe or too large|size limit/i);
  mode = "tampered";
  await assert.rejects(engine.run({ script: "P={}\ndef build(): pass", output_dir: root, name: "tamp" }), /changed after inspection/i);
});
