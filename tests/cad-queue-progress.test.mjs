import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { CadEngine } = await import("../dist/cad-engine.js");
const { runCadProcess } = await import("../dist/cad/process.js");

const SAMPLE_SCRIPT = "P = {'w': 10}\ndef build():\n  pass\n";

async function readyFixture(t, opts = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cad-qp-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const out = path.join(root, "out");
  await fs.mkdir(out, { recursive: true });

  const calls = [];
  let holdGate = null;
  const system = {
    platform: "linux",
    run: async (file, args, options) => {
      calls.push({ file, args, options });
      if (file === "bwrap" && args.at(-1) === "true") return { stdout: "" };
      if (args[0] === "venv") {
        await fs.mkdir(path.join(data, "runtime", "bin"), { recursive: true });
        await fs.writeFile(path.join(data, "runtime", "bin", "python"), "stub");
        return { stdout: "" };
      }
      if (args[0] === "pip") return { stdout: "" };
      if (args.includes("imports")) return { stdout: "" };
      if (args.includes("smoke")) {
        return {
          stdout: JSON.stringify({
            build123d: "0.13.0",
            watertight: true,
            manifold: true,
            step_valid: true,
            solid_count: 1,
          }),
        };
      }
      if (args.includes("parameters")) return { stdout: JSON.stringify({ w: 10 }) };
      if (args.includes("build")) {
        if (holdGate) await holdGate();
        if (opts.onBuild) return opts.onBuild(args, options);
        const q = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
        for (const ext of ["stl", "step"]) {
          await fs.writeFile(path.join(q.output, `${q.name}.${ext}`), ext);
        }
        return { stdout: "" };
      }
      if (args.includes("inspect")) {
        if (options.exportsReady) await options.exportsReady;
        return {
          stdout: JSON.stringify({
            valid: true,
            bounds_mm: [[0, 0, 0], [10, 10, 10]],
            size_mm: [10, 10, 10],
            solid_count: 1,
            checks: { watertight: true },
            renders: {},
          }),
        };
      }
      if (args.includes("fit")) {
        return { stdout: JSON.stringify({ clear: true, interference_mm3: 0, min_gap_mm: 1 }) };
      }
      if (args.includes("view")) {
        const q = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
        await fs.writeFile(path.join(q.output, "view.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        await fs.writeFile(path.join(q.output, "view.png"), Buffer.from("png"));
        return { stdout: JSON.stringify({ units: "mm", model: { size_mm: [10, 10, 10] }, pictures: ["perspective"] }) };
      }
      return { stdout: "" };
    },
  };

  const engine = new CadEngine({ dataDir: data, outputRoots: [out], system });
  await engine.setup({ install: true });
  calls.length = 0;

  return {
    root,
    data,
    out,
    calls,
    engine,
    setBuildGate(fn) {
      holdGate = fn;
    },
  };
}

test("runCadProcess truncates >2.5 MiB stdout/stderr cleanly in truncate mode while keeping memory bounded", async () => {
  const script = `
    process.stdout.write("HEAD_MARKER_" + "A".repeat(4500) + "\\n");
    for (let i = 0; i < 300; i++) process.stdout.write("M".repeat(9000) + "\\n");
    process.stdout.write("TAIL_MARKER_OUT\\n");
    process.stderr.write("ERR_HEAD\\n");
    for (let i = 0; i < 300; i++) process.stderr.write("E".repeat(9000) + "\\n");
    process.stderr.write("ERR_TAIL_MARKER\\n");
  `;
  const res = await runCadProcess(process.execPath, ["-e", script], {
    env: { PATH: process.env.PATH },
    timeoutMs: 10_000,
    stdoutOverflow: "truncate",
  });
  assert.equal(res.stdoutTruncated, true);
  assert.equal(res.stderrTruncated, true);
  assert.ok(res.stdout.startsWith("HEAD_MARKER_"));
  assert.ok(res.stdout.includes("[output truncated: omitted"));
  assert.ok(res.stdout.endsWith("TAIL_MARKER_OUT\n"));
  assert.ok(Buffer.byteLength(res.stdout) < 230 * 1024, `stdout retained ${Buffer.byteLength(res.stdout)} bytes`);
  assert.ok(res.stderr.startsWith("ERR_HEAD\n"));
  assert.ok(res.stderr.includes("[output truncated: omitted"));
  assert.ok(res.stderr.endsWith("ERR_TAIL_MARKER\n"));
  assert.ok(Buffer.byteLength(res.stderr) < 230 * 1024, `stderr retained ${Buffer.byteLength(res.stderr)} bytes`);
});

test("runCadProcess default fail mode kills runaway structured stdout but truncates noisy stderr", async () => {
  await assert.rejects(
    runCadProcess(
      process.execPath,
      ["-e", 'for (let i = 0; i < 200; i++) process.stdout.write("X".repeat(1000));'],
      { env: { PATH: process.env.PATH }, timeoutMs: 10_000, maxOutputBytes: 16 * 1024 },
    ),
    /exceeded its output limit/,
  );

  // Noisy stderr never kills a healthy structured JSON worker.
  const ok = await runCadProcess(
    process.execPath,
    ["-e", 'for (let i = 0; i < 100; i++) process.stderr.write("W".repeat(4000)); process.stdout.write(\'{"ok":true}\');'],
    { env: { PATH: process.env.PATH }, timeoutMs: 10_000, maxOutputBytes: 16 * 1024 },
  );
  assert.equal(ok.stdout, '{"ok":true}');
  assert.equal(ok.stderrTruncated, true);
});

test("CadEngine.run passes stdoutOverflow=truncate for build so productive verbose scripts succeed", async (t) => {
  const f = await readyFixture(t, {
    onBuild: async (args, options) => {
      assert.equal(options.stdoutOverflow, "truncate");
      const q = JSON.parse(await fs.readFile(args.at(-1), "utf8"));
      for (const ext of ["stl", "step"]) {
        await fs.writeFile(path.join(q.output, `${q.name}.${ext}`), ext);
      }
      // Exercise real runCadProcess with >2.5 MiB stdout + stderr.
      const res = await runCadProcess(
        process.execPath,
        [
          "-e",
          'process.stdout.write("MEASURE_START=42.5\\n"); for (let i=0;i<300;i++) process.stdout.write("P".repeat(9000)+"\\n"); process.stdout.write("MEASURE_END=99\\n"); for (let i=0;i<300;i++) process.stderr.write("W".repeat(9000)+"\\n");',
        ],
        { env: { PATH: process.env.PATH }, timeoutMs: 10_000, stdoutOverflow: options.stdoutOverflow },
      );
      return res;
    },
  });

  const result = await f.engine.run({ script: SAMPLE_SCRIPT, output_dir: f.out, name: "verbose" });
  assert.equal(result.status, "completed");
  assert.ok(result.printed.startsWith("MEASURE_START=42.5"));
  assert.ok(result.printed.includes("[cut at 4000 characters; build.log has the rest]"));
  const log = await fs.readFile(path.join(path.dirname(result.script), "build.log"), "utf8");
  assert.ok(log.includes("output truncated: omitted"));
});

test("omitted timeout_ms gives queued jobs their full execution budget after acquiring the lock (explicit timeout_ms stays total)", async (t) => {
  const prevTimeout = process.env.CAD_TIMEOUT_MS;
  process.env.CAD_TIMEOUT_MS = "400";
  t.after(() => {
    if (prevTimeout === undefined) delete process.env.CAD_TIMEOUT_MS;
    else process.env.CAD_TIMEOUT_MS = prevTimeout;
  });

  const f = await readyFixture(t);
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    let once = false;
    f.setBuildGate(async () => {
      if (once) return;
      once = true;
      resolve();
      await new Promise((r) => {
        releaseFirst = r;
      });
    });
  });

  const first = f.engine.run({ script: SAMPLE_SCRIPT, output_dir: f.out, name: "first", timeout_ms: 10_000 });
  await firstStarted;

  // Queue a default-timeout run, a default-timeout fit check, and a default-timeout view while first holds the lock for 550 ms
  // (longer than CAD_TIMEOUT_MS=400). None of them should lose their execution budget to the queue wait.
  const stl = path.join(f.out, "part.stl");
  await fs.writeFile(stl, "solid x\nendsolid x\n");

  const progressEvents = [];
  const second = f.engine.run(
    { script: SAMPLE_SCRIPT, output_dir: f.out, name: "second" },
    undefined,
    (ev) => progressEvents.push(ev),
  );
  const fit = f.engine.checkFit({ model: stl, reference: stl });
  const view = f.engine.view({ model: stl });

  // Meanwhile, an explicit timeout_ms: 150 must still enforce the total-deadline contract and fail with cad-queue-timeout.
  const explicitExpired = assert.rejects(
    f.engine.run({ script: SAMPLE_SCRIPT, output_dir: f.out, name: "explicit", timeout_ms: 150 }),
    (e) => e.code === "cad-queue-timeout",
  );

  await new Promise((r) => setTimeout(r, 550));
  releaseFirst();

  const [r1, r2, rFit, rView] = await Promise.all([first, second, fit, view, explicitExpired]);
  assert.equal(r1.status, "completed");
  assert.equal(r2.status, "completed");
  assert.ok(r2.queue_wait_ms >= 450, `expected second to wait >=450ms, got ${r2.queue_wait_ms}`);
  assert.ok(r2.seconds < 0.4, `expected second work time <0.4s, got ${r2.seconds}`);
  assert.equal(rFit.clear, true);
  assert.ok(rFit.queue_wait_ms >= 450);
  assert.ok(rView.receipt.queue_wait_ms >= 450);

  // Verify the worker timeout passed to second's build was close to full 400 ms (not 0 or negative).
  const secondBuild = f.calls.filter((c) => c.args.includes("build"))[1];
  assert.ok(secondBuild.options.timeoutMs >= 300, `expected near-full 400ms budget, got ${secondBuild.options.timeoutMs}`);

  // Verify stage progression for contended run: queued -> building -> inspecting.
  const stages = progressEvents.map((e) => e.stage);
  assert.deepEqual(stages, ["queued", "building", "inspecting"]);
  assert.ok(progressEvents[1].queueWaitMs >= 450);
});

test("uncontended run does not emit queued stage, and signal cancellation aborts queued run cleanly without dispatch", async (t) => {
  const f = await readyFixture(t);
  const uncontendedStages = [];
  await f.engine.run({ script: SAMPLE_SCRIPT, output_dir: f.out, name: "solo" }, undefined, (e) =>
    uncontendedStages.push(e.stage),
  );
  assert.deepEqual(uncontendedStages, ["building", "inspecting"]);

  let releaseHold;
  const entered = new Promise((resolve) => {
    let once = false;
    f.setBuildGate(async () => {
      if (once) return;
      once = true;
      resolve();
      await new Promise((r) => {
        releaseHold = r;
      });
    });
  });

  const holder = f.engine.run({ script: SAMPLE_SCRIPT, output_dir: f.out, name: "holder", timeout_ms: 10_000 });
  await entered;

  const controller = new AbortController();
  const queuedStages = [];
  const cancelledRun = f.engine.run(
    { script: SAMPLE_SCRIPT, output_dir: f.out, name: "cancelled" },
    controller.signal,
    (e) => {
      queuedStages.push(e.stage);
      if (e.stage === "queued") controller.abort();
    },
  );

  await assert.rejects(cancelledRun, (e) => e.name === "AbortError" || /abort/i.test(String(e)));
  assert.deepEqual(queuedStages, ["queued"]);

  releaseHold();
  await holder;

  // Queue directory must be clean and cancelled run must never have dispatched a build.
  const queueEntries = await fs.readdir(path.join(f.data, "queue")).catch(() => []);
  assert.deepEqual(queueEntries, []);
  const builds = f.calls.filter((c) => c.args.includes("build"));
  assert.equal(builds.length, 2); // solo + holder only
});

test("hung subprocess still terminates at execution timeout and kills its process group", async () => {
  const started = performance.now();
  await assert.rejects(
    runCadProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      env: { PATH: process.env.PATH },
      timeoutMs: 120,
      stdoutOverflow: "truncate",
    }),
    /CAD process timed out after 120 ms/,
  );
  assert.ok(performance.now() - started < 2000);
});
