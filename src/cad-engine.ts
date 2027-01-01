import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { measuredInserts, type Hardware } from "./slicer/insert-project.js";
import { partMarker, partNote } from "./slicer/insert-marker.js";
import { resolveConnections } from "./cad/connection-checks.js";
import { designChecks, interlockAdvice } from "./cad/design-checks.js";
import { shippedExample } from "./cad/examples.js";
import { CadRefusal, cadFailure } from "./cad/refusal.js";
import { writeCadProject3mf } from "./counterpart/make-3mf.js";
import { listModelPlates } from "./counterpart/model-plates.js";
import { withCadLock } from "./cad/serial.js";
import {
  measureEnvironment,
  snapshotInputs,
  CAD_SIZE_ESTIMATE,
  storageInfo,
  type CadStorage,
} from "./cad/storage.js";
import { cadSandbox, defaultCadSystem, type CadSystem } from "./cad/process.js";
import { trimPackages } from "./cad/trim.js";
import { fetchUv, installFailure, noRoom, type Fetch } from "./cad/uv.js";

const ASSETS = fileURLToPath(new URL("../src/cad/", import.meta.url));
const BUILD123D = "0.13.0";
/** Written when the person takes the engine out; only cad_setup with install: true clears it. */
const REMOVED = "removed.json";
const PACKAGE_NAME = createRequire(import.meta.url)("../package.json")
  .name as string;
export type CadArguments = Record<string, unknown>;
export interface CadOptions {
  dataDir?: string;
  outputRoots: string[];
  system?: CadSystem;
  /** Downloads uv when the computer has none (tests replace it). */
  fetch?: Fetch;
  /** Free bytes on the engine's disk (tests replace it). */
  freeBytes?: (folder: string) => Promise<number>;
}
export interface CadProgress {
  stage:
    | "preparing"
    | "queued"
    | "installing"
    | "removing"
    | "building"
    | "inspecting"
    | "checking"
    | "rendering";
  message: string;
  queueWaitMs?: number;
}
export interface CadStatus {
  configured: boolean;
  ready: boolean;
  python: string | null;
  build123d: string;
  platform: string;
  storage: CadStorage;
  error?: string;
  /** The person took the engine out: nothing installs it again until cad_setup with install: true. */
  removed?: true;
  /** Set when this call re-verified the installed runtime without changing its packages. */
  reverified?: string;
}
export class CadEngine {
  private readonly system: CadSystem;
  readonly dataDir: string;
  private reverifyFailure?: { fingerprint: string; error: string };
  /** How long a re-check waits for another CAD operation to let go of the engine (Counterpart reads status with 30 s). */
  busyWaitMs = 25_000;
  /** Within this window a freed engine is re-checked here; later this call only waits for the other call's result, so
   * a wait plus a ~17 s re-check cannot overrun the status deadline. */
  busyRetryMs = 5_000;
  constructor(private readonly options: CadOptions) {
    this.system = options.system ?? defaultCadSystem;
    this.dataDir = path.resolve(
      options.dataDir ??
        process.env.CAD_DATA_DIR ??
        path.join(
          process.platform === "darwin"
            ? path.join(os.homedir(), "Library", "Application Support")
            : (process.env.XDG_DATA_HOME ??
                path.join(os.homedir(), ".local", "share")),
          PACKAGE_NAME,
          "cad",
        ),
    );
  }
  async status(): Promise<CadStatus> {
    const python = path.join(this.dataDir, "runtime", "bin", "python");
    const configured = await fs.stat(python).then(
      (s) => s.isFile(),
      () => false,
    );
    const removed = await fs.stat(path.join(this.dataDir, REMOVED)).then(
      () => true,
      () => false,
    );
    let ready = false;
    let sizeMarker:
      { installed_bytes?: unknown; measured_at?: unknown } | undefined;
    try {
      const marker = JSON.parse(
        await fs.readFile(path.join(this.dataDir, "ready.json"), "utf8"),
      );
      sizeMarker = marker.storage;
      ready =
        configured &&
        marker.build123d === BUILD123D &&
        marker.platform === this.system.platform &&
        marker.fingerprint === (await this.fingerprint()) &&
        marker.dataDevice === (await fs.stat(this.dataDir)).dev;
    } catch {
      /* setup not verified */
    }
    return {
      configured,
      ready,
      python: configured ? python : null,
      build123d: BUILD123D,
      platform: this.system.platform,
      storage: storageInfo(
        sizeMarker,
        configured ||
          (
            await Promise.all(
              ["runtime", "python", "cache"].map((name) =>
                fs.stat(path.join(this.dataDir, name)).then(
                  () => true,
                  () => false,
                ),
              ),
            )
          ).some(Boolean),
      ),
      ...(removed ? { removed: true as const } : {}),
      ...(!ready
        ? {
            error: removed
              ? "The design engine was taken out of this computer. Run cad_setup with install: true to put it back."
              : "The design engine is not installed yet. The first cad_run installs it; cad_setup with install: true does it now.",
          }
        : {}),
    };
  }
  async failure(error: unknown, tool: string) {
    const storage = await this.status().then(
      (status) => status.storage,
      () => storageInfo(undefined, true),
    );
    return { ...cadFailure(error, tool), storage };
  }
  private async allowedDirectory(value: unknown): Promise<string> {
    if (typeof value !== "string" || !value)
      throw new Error(
        "output_dir must be an existing allowed output directory.",
      );
    const dir = await fs.realpath(path.resolve(value)).catch(() => {
      throw new Error(
        "output_dir must be an existing allowed output directory.",
      );
    });
    for (const root of this.options.outputRoots) {
      const real = await fs.realpath(path.resolve(root)).catch(() => undefined);
      if (
        real &&
        (dir === real || dir.startsWith(real + path.sep)) &&
        (await fs.stat(dir)).isDirectory()
      )
        return dir;
    }
    throw new Error(
      "output_dir is outside the allowed output directories (TEMP_DIR or trusted CAD_OUTPUT_DIRS).",
    );
  }
  private environment(home: string): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: path.join(home, "tmp"),
      TMP: path.join(home, "tmp"),
      TEMP: path.join(home, "tmp"),
      LANG: "en_US.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      MPLCONFIGDIR: path.join(home, "tmp", "mpl"),
      OPENBLAS_NUM_THREADS: "1",
      OMP_NUM_THREADS: "1",
      VECLIB_MAXIMUM_THREADS: "1",
      UV_CACHE_DIR: path.join(this.dataDir, "cache"),
      UV_PYTHON_INSTALL_DIR: path.join(this.dataDir, "python"),
      UV_NO_CONFIG: "1",
    };
  }
  private async exclusive<T>(
    work: (waitedMs: number) => Promise<T>,
    operation: "setup" | "run" | "fit" = "fit",
    signal?: AbortSignal,
    deadline?: number,
    onProgress?: (event: CadProgress) => void,
  ): Promise<T> {
    return withCadLock(
      this.dataDir,
      {
        operation,
        signal,
        deadline,
        onQueued: onProgress
          ? () =>
              onProgress({
                stage: "queued",
                message: "waiting for another CAD operation to finish",
              })
          : undefined,
      },
      work,
    );
  }
  private async confined(
    mode: string,
    request: string,
    job: string,
    readonly: string[],
    timeoutMs: number,
    signal?: AbortSignal,
    inputDirectories: string[] = [],
    exportsReady?: Promise<unknown>,
    stdoutOverflow?: "fail" | "truncate",
  ): Promise<{ stdout: string; stderr?: string; stdoutTruncated?: boolean; stderrTruncated?: boolean }> {
    const python = path.join(this.dataDir, "runtime", "bin", "python");
    const sandbox = await cadSandbox(this.system.platform, {
      data: this.dataDir,
      job,
      assets: ASSETS,
      python,
      readonly,
      inputs: inputDirectories,
    });
    await fs.mkdir(path.join(job, "tmp"), { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    return this.system.run(
      sandbox.command,
      [
        ...sandbox.args,
        python,
        "-I",
        "-B",
        path.join(ASSETS, "worker.py"),
        mode,
        request,
      ],
      {
        env: this.environment(job),
        exportsReady,
        cwd: job,
        timeoutMs,
        signal,
        ...(stdoutOverflow ? { stdoutOverflow } : {}),
      },
    );
  }
  async setup(
    args: CadArguments,
    signal?: AbortSignal,
    onProgress?: (event: CadProgress) => void,
  ): Promise<Record<string, unknown>> {
    only(args, ["install", "remove"]);
    for (const key of ["install", "remove"])
      if (args[key] !== undefined && typeof args[key] !== "boolean")
        throw new Error(`${key} must be a boolean.`);
    if (args.install === true && args.remove === true)
      throw new Error("Use install or remove, not both.");
    if (args.remove === true)
      return this.exclusive(
        () => {
          onProgress?.({ stage: "removing", message: "removing CAD runtime" });
          return this.remove();
        },
        "setup",
        signal,
      );
    if (args.install !== true)
      return {
        supported: ["darwin", "linux"].includes(this.system.platform),
        ...(await this.ensureReady(signal, undefined, onProgress)),
      };
    if (!["darwin", "linux"].includes(this.system.platform))
      throw new CadRefusal(
        "cad-confinement-unavailable",
        `CAD confinement is unavailable on ${this.system.platform}.`,
      );
    return this.exclusive(
      () => {
        onProgress?.({ stage: "installing", message: "installing CAD runtime" });
        return this.install(signal);
      },
      "setup",
      signal,
    );
  }
  /** Installs the pinned packages and proves them. The caller holds the engine. */
  private async install(signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    const env = this.environment(this.dataDir);
    await this.requireSupportedStorage(env, signal);
    await fs.mkdir(env.TMPDIR!, { recursive: true });
    const fresh = !(await fs.stat(path.join(this.dataDir, "runtime", "bin", "python")).then((s) => s.isFile(), () => false));
    const bytes = CAD_SIZE_ESTIMATE.expected_installed_bytes;
    if (fresh) {
      const free = this.options.freeBytes ?? (async (folder: string) => { const disk = await fs.statfs(folder); return disk.bavail * disk.bsize; });
      const problem = noRoom(await free(this.dataDir).catch(() => undefined), bytes);
      if (problem) throw new Error(problem);
    }
    for (const marker of ["ready.json", REMOVED])
      await fs.unlink(path.join(this.dataDir, marker)).catch(() => {});
    const runtime = path.join(this.dataDir, "runtime"),
      python = path.join(runtime, "bin", "python");
    const opts = { env, cwd: this.dataDir, signal, timeoutMs: 600_000 };
    await this.requireConfinement(opts);
    let program = "uv";
    const uv = async (args: string[]): Promise<void> => {
      try {
        await this.system.run(program, args, opts).catch(async (e) => {
          if (e.code !== "ENOENT" || program !== "uv") throw e;
          program = await this.fetchUv(opts);
          await this.system.run(program, args, opts);
        });
      } catch (e) {
        const failed = signal?.aborted || e instanceof CadRefusal ? undefined : installFailure(e, bytes);
        if (!failed) throw e;
        // A disk that filled up gets its space back; any other failure keeps what it has for the next try.
        if (failed.full)
          for (const name of ["cache", ...(fresh ? ["runtime", "python"] : [])])
            await fs.rm(path.join(this.dataDir, name), { recursive: true, force: true });
        throw new Error(failed.message);
      }
    };
    if (fresh)
      await uv(["venv", "--managed-python", "--python", "3.12", "--no-config", runtime]);
    await uv([
      "pip",
      "sync",
      "--python",
      python,
      "--only-binary",
      ":all:",
      "--no-config",
      path.join(ASSETS, "requirements.lock"),
    ]);
    // The downloads are only needed once: keeping them would double what the engine takes on disk.
    await fs.rm(env.UV_CACHE_DIR!, { recursive: true, force: true });
    await trimPackages(runtime);
    this.reverifyFailure = undefined;
    await this.verify(opts, signal);
    return {
      supported: true,
      ...(await this.status()),
      installed: true,
      message:
        "The design engine is ready. It built and checked a test part.",
    };
  }
  /** Linux may lack bubblewrap, or block it: say so before downloading an engine that could not run. */
  private async requireConfinement(opts: { env: NodeJS.ProcessEnv; cwd: string; signal?: AbortSignal; timeoutMs: number }): Promise<void> {
    if (this.system.platform !== "linux") return;
    try {
      await this.system.run(
        "bwrap",
        ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "true"],
        { ...opts, timeoutMs: 15_000 },
      );
    } catch (e) {
      opts.signal?.throwIfAborted();
      throw new CadRefusal(
        "cad-confinement-unavailable",
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? "The design engine needs bubblewrap (bwrap) to run confined on Linux. Install it with your distribution's package manager, then try again. Nothing was downloaded."
          : `This computer blocks bubblewrap (bwrap), which the design engine needs to run confined: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)} Nothing was downloaded.`,
      );
    }
  }
  /** uv for a computer without it: the pinned release, beside the package cache and removed with it. */
  private async fetchUv(opts: { env: NodeJS.ProcessEnv; cwd: string; signal?: AbortSignal; timeoutMs: number }): Promise<string> {
    try {
      return await fetchUv(
        path.join(opts.env.UV_CACHE_DIR!, "uv-download"),
        (archive, folder) => this.system.run("tar", ["-xzf", archive, "-C", folder], opts),
        { signal: opts.signal, fetch: this.options.fetch, platform: this.system.platform },
      );
    } catch (e) {
      opts.signal?.throwIfAborted();
      throw new CadRefusal(
        "cad-uv-missing",
        `The design engine needs uv to install itself, and it could not be downloaded (${(e instanceof Error ? e.message : String(e)).slice(0, 200)}). Check this computer's internet connection, or install uv, then try again. No model was run.`,
      );
    }
  }
  /** Takes the engine out: its Python, packages and downloads go, saved designs stay. The caller holds the engine. */
  private async remove(): Promise<Record<string, unknown>> {
    await fs.writeFile(path.join(this.dataDir, REMOVED), JSON.stringify({ removedAt: new Date().toISOString() }), { mode: 0o600 });
    for (const name of ["ready.json", "runtime", "python", "cache", "tmp", "input-index"])
      await fs.rm(path.join(this.dataDir, name), { recursive: true, force: true });
    return {
      supported: ["darwin", "linux"].includes(this.system.platform),
      ...(await this.status()),
      message: "The design engine was taken out and its disk space freed. Saved designs were not touched. cad_setup with install: true puts it back.",
    };
  }
  /**
   * The engine is in by default: the first cad_run on a computer without it installs it, once, however many calls
   * wait for it. Returns why it isn't ready otherwise (taken out, unsupported, or a failed re-check).
   */
  private async prepare(
    signal?: AbortSignal,
    deadline?: number,
    onProgress?: (event: CadProgress) => void,
  ): Promise<{ status: CadStatus; installMs: number }> {
    const status = await this.ensureReady(signal, deadline, onProgress);
    if (status.ready || status.removed || this.reverifyFailure || !["darwin", "linux"].includes(this.system.platform))
      return { status, installMs: 0 };
    // Only a runtime that is missing or no longer matches the pins is installed; one that is being re-checked is not.
    if (status.configured && (await this.canReverify(await this.fingerprint()))) return { status, installMs: 0 };
    for (;;) {
      signal?.throwIfAborted();
      let installMs = 0;
      try {
        await this.exclusive(async () => {
          // Read again now that this call holds the engine: it may have been installed, or taken out, meanwhile.
          const now = await this.status();
          if (now.ready || now.removed) return;
          onProgress?.({ stage: "installing", message: "installing CAD runtime" });
          const started = performance.now();
          await this.install(signal);
          installMs = performance.now() - started;
        }, "setup", signal);
        return { status: await this.status(), installMs };
      } catch (e) {
        // Another call holds the engine, usually to install it: this one waits for that like any queued run, inside
        // its own timeout.
        if (!(e instanceof CadRefusal && e.code === "cad-setup-busy")) throw e;
        const now = await this.status();
        if (now.ready || now.removed) return { status: now, installMs: 0 };
        const left = (deadline ?? Infinity) - performance.now();
        if (left <= 0)
          throw new CadRefusal(
            "cad-queue-timeout",
            "The CAD run's timeout expired while waiting for another operation. It was not dispatched.",
          );
        onProgress?.({ stage: "queued", message: "waiting for CAD runtime setup" });
        await delay(Math.min(250, left), undefined, { signal });
      }
    }
  }
  /**
   * The proof setup ends with: the runtime's imports, then the confined build, STL and STEP round trip, then the ready
   * marker with the engine fingerprint and the runtime identity it proved. Shared by cad_setup and the automatic
   * re-verification after an update that changed only the engine's sources.
   */
  private async verify(
    opts: { env: NodeJS.ProcessEnv; cwd: string; signal?: AbortSignal; timeoutMs: number },
    signal?: AbortSignal,
    measured?: unknown,
  ): Promise<void> {
    // Setup proves the fresh install's imports outside confinement first; a re-check of an unchanged runtime relies on
    // the confined round trip, which imports the same libraries.
    if (measured === undefined) {
      const python = path.join(this.dataDir, "runtime", "bin", "python");
      await this.system.run(
        python,
        ["-I", "-B", path.join(ASSETS, "worker.py"), "imports"],
        { ...opts, timeoutMs: 120_000 },
      );
    }
    const job = await fs.mkdtemp(path.join(this.dataDir, "verify-"));
    let result;
    try {
      const request = path.join(job, "request.json");
      await fs.writeFile(request, JSON.stringify({ output: job, home: os.homedir() }), { mode: 0o600 });
      const smoke = await this.confined("smoke", request, job, [request], 180_000, signal);
      result = JSON.parse(smoke.stdout);
    } finally {
      await fs.rm(job, { recursive: true, force: true });
    }
    signal?.throwIfAborted();
    if (
      result.build123d !== BUILD123D ||
      !result.watertight ||
      !result.manifold ||
      !result.step_valid ||
      result.solid_count !== 1
    )
      throw new Error("CAD setup's confined STL/STEP round trip failed.");
    // A re-check of an unchanged runtime keeps the size setup measured instead of walking 1.4 GB again.
    const storage = measured ?? {
      installed_bytes: await measureEnvironment(this.dataDir),
      measured_at: new Date().toISOString(),
    };
    await fs.writeFile(
      path.join(this.dataDir, "ready.json"),
      JSON.stringify({
        build123d: BUILD123D,
        platform: this.system.platform,
        verifiedAt: new Date().toISOString(),
        fingerprint: await this.fingerprint(),
        runtime: await this.runtimeIdentity(),
        dataDevice: (await fs.stat(this.dataDir)).dev,
        storage,
      }),
      { mode: 0o600 },
    );
  }
  /**
   * An engine update or a changed macOS device number can invalidate a proof even with the same installed
   * interpreter and packages. Recheck the storage and the confined round trip before trusting the new marker.
   * A changed lock or interpreter still needs cad_setup with install: true.
   */
  async ensureReady(
    signal?: AbortSignal,
    deadline?: number,
    onProgress?: (event: CadProgress) => void,
  ): Promise<CadStatus> {
    const status = await this.status();
    if (status.ready || !status.configured) return status;
    const fingerprint = await this.fingerprint();
    if (!(await this.canReverify(fingerprint))) return status;
    if (this.reverifyFailure?.fingerprint === fingerprint)
      return { ...status, error: this.reverifyFailure.error };
    const started = performance.now();
    // A cad_run or cad_check_fit passes its own deadline: the re-check, its waiting included, stays inside timeout_ms.
    const outOfTime = {
      ...status,
      error:
        "The automatic CAD re-check did not finish within this call's timeout_ms. The next call runs it again.",
    };
    if (deadline !== undefined && deadline - started < 1) return outOfTime;
    const limit = deadline === undefined ? undefined : AbortSignal.timeout(Math.ceil(deadline - started));
    const bounded = limit ? (signal ? AbortSignal.any([signal, limit]) : limit) : signal;
    const recheck = () =>
      this.exclusive(
        async () => {
          if ((await this.status()).ready) return;
          if (!(await this.canReverify(fingerprint))) return;
          onProgress?.({ stage: "preparing", message: "re-verifying CAD runtime" });
          const env = this.environment(this.dataDir);
          await this.requireSupportedStorage(env, bounded);
          await fs.mkdir(env.TMPDIR!, { recursive: true });
          const previous = await fs
            .readFile(path.join(this.dataDir, "ready.json"), "utf8")
            .then((text) => JSON.parse(text).storage, () => undefined);
          await this.verify({ env, cwd: this.dataDir, signal: bounded, timeoutMs: 600_000 }, bounded, previous ?? null);
        },
        "setup",
        bounded,
      );
    try {
      // Another call may hold the engine, usually this same re-check from another process (Counterpart reading
      // cad_status while the design worker's first cad_run starts): wait for it and try again, never call it a failure.
      const waited = performance.now();
      for (let attempt = true, until = Math.min(waited + this.busyWaitMs, deadline ?? Infinity); ; ) {
        try {
          if (attempt) {
            await recheck();
            break;
          }
          throw new CadRefusal("cad-setup-busy", "waiting for the other CAD operation's result");
        } catch (e) {
          if (!(e instanceof CadRefusal && e.code === "cad-setup-busy")) throw e;
          signal?.throwIfAborted();
          if (limit?.aborted) return outOfTime;
          if ((await this.status()).ready) break;
          attempt = performance.now() - waited < this.busyRetryMs;
          if (performance.now() >= until)
            return {
              ...(await this.status()),
              error:
                "Another CAD operation is running; this MCP re-checks its unchanged runtime by itself when that finishes. Ask again shortly.",
            };
          await delay(Math.min(500, Math.max(1, until - performance.now())), undefined, { signal: bounded });
        }
      }
    } catch (e) {
      signal?.throwIfAborted();
      if (limit?.aborted) return outOfTime; // ran out of this call's time: not a failed re-check, never cached
      const reason = e instanceof Error ? e.message : String(e);
      this.reverifyFailure = {
        fingerprint,
        error: `The automatic re-check of the CAD runtime failed (${reason.slice(0, 300)}). Run cad_setup with install: true.`,
      };
      return { ...(await this.status()), error: this.reverifyFailure.error };
    }
    const after = await this.status();
    return after.ready
      ? {
          ...after,
          reverified: `The installed runtime was unchanged. Confined import, build, STL and STEP checks passed in ${Math.round((performance.now() - started) / 1000)} s.`,
        }
      : after;
  }
  private async canReverify(fingerprint: string): Promise<boolean> {
    try {
      const marker = JSON.parse(await fs.readFile(path.join(this.dataDir, "ready.json"), "utf8"));
      if (
        marker.build123d !== BUILD123D ||
        marker.platform !== this.system.platform ||
        !Number.isSafeInteger(marker.dataDevice) ||
        typeof marker.fingerprint !== "string"
      )
        return false;
      const deviceChanged = marker.dataDevice !== (await fs.stat(this.dataDir)).dev;
      if (!deviceChanged && marker.fingerprint === fingerprint) return false;
      // macOS can renumber a mounted volume. Only a marker with a complete runtime identity
      // can qualify across devices, and the current volume must pass setup's checks before execution.
      if (deviceChanged && (this.system.platform !== "darwin" || marker.runtime?.matchesLock !== true)) return false;
      const runtime = await this.runtimeIdentity();
      if (!runtime.matchesLock) return false;
      // Markers from engines without the runtime record (bambu-printer-mcp 1.1.89, mcp-3D-printer-server 1.2.71 and
      // earlier) qualify by the exact package match; the re-run proof decides the rest.
      if (marker.runtime && (marker.runtime.interpreter !== runtime.interpreter || marker.runtime.lock_sha256 !== runtime.lock_sha256))
        return false;
      return true;
    } catch {
      return false;
    }
  }
  /** The interpreter the venv runs and whether its installed distributions are exactly requirements.lock's pins. */
  private async runtimeIdentity(): Promise<{ interpreter: string; lock_sha256: string; matchesLock: boolean }> {
    const lock = await fs.readFile(path.join(ASSETS, "requirements.lock"), "utf8");
    const runtime = path.join(this.dataDir, "runtime");
    const cfg = await fs.readFile(path.join(runtime, "pyvenv.cfg"), "utf8").catch(() => "");
    const field = (name: string) => cfg.match(new RegExp(`^${name}\\s*=\\s*(.+)$`, "m"))?.[1]?.trim() ?? "";
    const interpreter = `${field("version_info") || field("version")} ${await fs.realpath(path.join(runtime, "bin", "python")).catch(() => "")}`;
    const norm = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");
    const installed = new Map<string, string>();
    const lib = path.join(runtime, "lib");
    for (const dir of await fs.readdir(lib).catch(() => [] as string[])) {
      if (!/^python3\.\d+$/.test(dir)) continue;
      for (const entry of await fs.readdir(path.join(lib, dir, "site-packages")).catch(() => [] as string[])) {
        const m = entry.match(/^(.+)-([^-]+)\.dist-info$/);
        if (m) installed.set(norm(m[1]), m[2]);
      }
    }
    let matchesLock = installed.size > 0;
    for (const line of lock.split("\n")) {
      const m = line.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;]+)\s*(;.*)?$/);
      if (!m) continue;
      const have = installed.get(norm(m[1]));
      // A pin behind an environment marker may not apply here: absent is fine, a different version is not.
      if (have === undefined ? !m[3] : have !== m[2]) matchesLock = false;
    }
    return { interpreter, lock_sha256: createHash("sha256").update(lock).digest("hex"), matchesLock };
  }
  private fingerprintCache?: { sig: string; digest: string };
  private async fingerprint(): Promise<string> {
    // Include new code and evidence by construction. Retain the required files
    // so a damaged installation cannot silently shrink the verification set.
    const sources = (await fs.readdir(ASSETS, {withFileTypes:true}))
      .filter(f => f.isFile() && /\.(py|ts|json)$/.test(f.name) && !f.name.endsWith(".d.ts"))
      .map(f => f.name);
    const required = [
      "requirements.lock",
      "joint_evidence.py",
      "interlocks.py",
      "connection-checks.ts",
      "design-checks.ts",
      "worker.py",
      "geometry.py",
      "view.py",
      "assembly.py",
      "manufacturability.py",
      "scan_touchup.py",
      "scan_measure.py",
      "project3mf.py",
      "purpose.py",
      "connections.py",
      "retention.py",
      "materials.json",
      "families.json",
      "motion.py",
      "structural.py",
      "structural_binding.py",
      "process.ts",
      "storage.ts",
      "serial.ts",
      "refusal.ts",
      "contracts.ts",
      "trim.ts",
    ];
    const names = [...new Set([...required, ...sources])].sort();
    const assetFiles = names.map(file => path.join(ASSETS, file));
    const urlFiles = [
      new URL("../src/cad-engine.ts", import.meta.url),
      ...["process.js", "storage.js", "serial.js", "refusal.js", "contracts.js", "trim.js", "design-checks.js", "connection-checks.js"].map(file => new URL(`./cad/${file}`, import.meta.url)),
      new URL("./cad-engine.js", import.meta.url),
    ];
    const allTargets: (string | URL)[] = [...assetFiles, ...urlFiles];
    const stats = await Promise.all(allTargets.map(target => fs.stat(target)));
    const sig = names.join("|") + "|" + stats.map(s => `${s.mtimeMs}:${s.ctimeMs}:${s.size}`).join("|");
    if (this.fingerprintCache && this.fingerprintCache.sig === sig) return this.fingerprintCache.digest;
    const contents = await Promise.all(allTargets.map(target => fs.readFile(target)));
    const hash = createHash("sha256");
    for (const [i, bytes] of contents.entries()) {
      hash.update(names[i] ?? path.basename(fileURLToPath(urlFiles[i - names.length]!)));
      hash.update("\0" + bytes.length + "\0").update(bytes);
    }
    const digest = hash.digest("hex");
    this.fingerprintCache = { sig, digest };
    return digest;
  }
  private async requireSupportedStorage(
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.system.platform !== "darwin") return;
    const error = () =>
      new CadRefusal(
        "cad-data-volume-refused",
        "Code-CAD on macOS requires an internal disk with file ownership enabled. External and network data volumes are unsupported after measured native-import stalls. Set CAD_DATA_DIR to an internal folder and rerun cad_setup; nothing was installed by this attempt.",
      );
    try {
      const opts = { env, cwd: this.dataDir, timeoutMs: 10_000, signal };
      const df = await this.system.run("/bin/df", ["-P", this.dataDir], opts);
      const device = df.stdout
        .trim()
        .split(/\r?\n/)
        .at(-1)
        ?.trim()
        .split(/\s+/)[0];
      if (!device || !/^\/dev\/disk\d+(?:s\d+)*$/.test(device)) throw error();
      const info = await this.system.run(
        "/usr/sbin/diskutil",
        ["info", "-plist", device],
        opts,
      );
      if (
        !/<key>Internal<\/key>\s*<true\s*\/>/.test(info.stdout) ||
        !/<key>GlobalPermissionsEnabled<\/key>\s*<true\s*\/>/.test(info.stdout)
      )
        throw error();
    } catch (e) {
      if (signal?.aborted) throw e;
      throw error();
    }
  }
  private async inputFile(value: unknown, extension: string): Promise<string> {
    if (
      typeof value !== "string" ||
      path.extname(value).toLowerCase() !== extension
    )
      throw new Error(`Expected an allowed ${extension} file.`);
    const file = await fs.realpath(path.resolve(value));
    await this.allowedDirectory(path.dirname(file));
    const st = await fs.stat(file);
    if (!st.isFile() || st.size > 64 * 1024 * 1024)
      throw new Error(
        "CAD input must be a regular file no larger than 64 MiB.",
      );
    return file;
  }
  async run(
    args: CadArguments,
    signal?: AbortSignal,
    onProgress?: (event: CadProgress) => void,
  ): Promise<Record<string, unknown>> {
    const started = performance.now();
    only(args, [
      "script",
      "script_path",
      "example",
      "parameters",
      "output_dir",
      "name",
      "timeout_ms",
      "inputs",
      "mode",
      "final",
      "role",
    ]);
    const root = await this.allowedDirectory(args.output_dir);
    const name = plainName(args.name);
    const explicitTimeout = args.timeout_ms !== undefined;
    const timeout = milliseconds(args.timeout_ms);
    let queueDeadline = started + (explicitTimeout ? timeout : defaultQueueWaitMs());
    if (args.final !== undefined && typeof args.final !== "boolean")
      throw new Error("final must be a boolean.");
    // What the run is for, on every receipt: the design itself, or a check part or reference export that must
    // never become the person's model (scan-to-make #790 keeps the last valid run as a draft). Absent is design.
    if (args.role !== undefined && args.role !== "design" && args.role !== "check")
      throw new Error('role must be "design" or "check".');
    const role = args.role === "check" ? "check" : "design";
    if (root.split(path.sep).includes(".cad-inputs"))
      throw new Error(
        "output_dir cannot be inside the reserved CAD input cache.",
      );
    if ([args.script, args.script_path, args.example].filter(value => value !== undefined).length !== 1)
      throw new Error("Supply exactly one of script, script_path or example.");
    const source = args.example !== undefined ? shippedExample(args.example)
      : args.script_path !== undefined ? await fs.readFile(await this.inputFile(args.script_path, ".py"), "utf8")
      : args.script;
    if (
      typeof source !== "string" ||
      !source.trim() ||
      Buffer.byteLength(source) > 256 * 1024
    )
      throw new Error(
        "script must be nonempty Python text no larger than 256 KiB.",
      );
    const overrides = args.parameters ?? {};
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides))
      throw new Error("parameters must be a JSON object.");
    const mode = args.mode ?? "solid";
    if (mode !== "solid" && mode !== "mesh")
      throw new Error("mode must be solid or mesh.");
    let requestedInputs: unknown;
    if (args.inputs !== undefined) {
      if (!Array.isArray(args.inputs) || args.inputs.length > 16)
        throw new Error(
          "inputs must be an array of at most 16 {name, path} files.",
        );
      const named: Record<string, string> = Object.create(null);
      for (const item of args.inputs) {
        if (
          !item ||
          typeof item !== "object" ||
          Array.isArray(item) ||
          Object.keys(item).some((k) => k !== "name" && k !== "path") ||
          typeof item.name !== "string" ||
          typeof item.path !== "string" ||
          Object.prototype.hasOwnProperty.call(named, item.name)
        )
          throw new Error(
            "Each input needs a unique name and an allowed path.",
          );
        named[item.name] = item.path;
      }
      requestedInputs = named;
    }
    if (requestedInputs === undefined && typeof args.script_path === "string") {
      const file = args.script_path.replace(/\.py$/i, ".inputs.json");
      try {
        requestedInputs = JSON.parse(
          await fs.readFile(await this.inputFile(file, ".json"), "utf8"),
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const inputs: Record<string, string> = {};
    if (requestedInputs !== undefined) {
      if (
        !requestedInputs ||
        typeof requestedInputs !== "object" ||
        Array.isArray(requestedInputs) ||
        Object.keys(requestedInputs).length > 16
      )
        throw new Error("inputs must name at most 16 local files.");
      for (const [alias, value] of Object.entries(requestedInputs)) {
        if (
          !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(alias) ||
          typeof value !== "string"
        )
          throw new Error(
            "Each input needs a plain alias and an allowed file path.",
          );
        const ext = path.extname(value).toLowerCase();
        inputs[alias] = await this.inputFile(value, ext);
      }
    }
    // Re-check before queueing. Explicit timeout_ms is a total deadline (first-time installation still extends it);
    // when timeout_ms is omitted, queue wait and automatic re-verification do not steal this job's execution budget.
    const { status: before, installMs } = await this.prepare(signal, queueDeadline, onProgress);
    if (explicitTimeout) queueDeadline += installMs;
    return this.exclusive(
      async (queueWaitMs) => {
        const execDeadline = explicitTimeout ? queueDeadline : performance.now() + timeout;
        const remaining = () => {
          const value = Math.floor(execDeadline - performance.now());
          if (value <= 0) throw new Error("CAD run timed out.");
          return value;
        };
        const status = await this.status();
        if (!status.ready) throw new CadRefusal("cad-not-ready", before.error ?? status.error!);
        const job = await fs.mkdtemp(path.join(root, `cad-${name}-`));
        await fs.chmod(job, 0o700);
        const script = path.join(job, `${name}.py`),
          parameters = path.join(job, `${name}.parameters.json`),
          request = path.join(job, ".cad-request.json");
        const resultManifest = path.join(job, "cad-result.json");
        const lineage = createHash("sha256").update(source).digest("hex");
        await fs.writeFile(script, source, { mode: 0o600 });
        let previous: unknown = {};
        if (args.script_path !== undefined) {
          try {
            previous = JSON.parse(
              await fs.readFile(
                await this.inputFile(
                  String(args.script_path).replace(
                    /\.py$/i,
                    ".parameters.json",
                  ),
                  ".json",
                ),
                "utf8",
              ),
            );
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          }
        }
        await fs.writeFile(
          parameters,
          JSON.stringify({ ...(previous as object), ...overrides }),
          { mode: 0o600 },
        );
        // Not final until the engine has found it ready: an interrupted run never reads as selected.
        await atomicJson(resultManifest, {
          status: "pending",
          final: false,
          ...(args.final === true ? { final_requested: true } : {}),
          role,
          lineage_id: lineage,
        });
        try {
          remaining();
          signal?.throwIfAborted();
          const snapshot = await snapshotInputs(root, inputs, signal, {
            directory: path.join(this.dataDir, "input-index"),
            authorize: (directory) => this.allowedDirectory(directory),
          });
          const snapshots = snapshot.inputs,
            manifest = path.join(job, `${name}.inputs.json`);
          await fs.writeFile(manifest, JSON.stringify(snapshots, null, 2), {
            mode: 0o600,
          });
          const base = {
            output: job,
            name,
            script,
            parameters,
            mode,
            role,
            inputs: snapshots,
          };
          await fs.writeFile(request, JSON.stringify(base), { mode: 0o600 });
          const protectedFiles = [
            script,
            parameters,
            request,
            manifest,
            resultManifest,
            ...(snapshot.directory ? [snapshot.directory] : []),
          ];
          const readableInputs = snapshot.directory ? [snapshot.directory] : [];
          const effective = JSON.parse(
            (
              await this.system.run(
                status.python!,
                [
                  "-I",
                  "-B",
                  path.join(ASSETS, "worker.py"),
                  "parameters",
                  request,
                ],
                {
                  env: this.environment(job),
                  cwd: job,
                  timeoutMs: Math.min(10_000, remaining()),
                  signal,
                },
              )
            ).stdout,
          );
          const parameterBytes = JSON.stringify(effective, null, 2);
          await fs.writeFile(parameters, parameterBytes, {
            mode: 0o600,
          });
          const t = performance.now();
          // The two sandboxes can import the CAD kernel concurrently. Only the host
          // can release inspection, after build exits and every export passes lstat.
          const workerTimeout = remaining();
          onProgress?.({ stage: "building", message: "building CAD geometry", queueWaitMs });
          const build = async () => {
            const built = await this.confined(
              "build",
              request,
              job,
              protectedFiles,
              workerTimeout,
              signal,
              readableInputs,
              undefined,
              "truncate",
            );
            await fs.writeFile(
              path.join(job, "build.log"),
              (built.stdout + "\n" + (built.stderr ?? "")).slice(-200_000),
              { mode: 0o600, flag: "wx" },
            );
            for (const ext of mode === "solid" ? ["stl", "step"] : ["stl"]) {
              const st = await fs.lstat(path.join(job, `${name}.${ext}`));
              if (!st.isFile() || st.size === 0 || st.size > 64 * 1024 * 1024)
                throw new Error(
                  `CAD ${ext} export is missing, unsafe or too large.`,
                );
            }
            onProgress?.({ stage: "inspecting", message: "checking geometry and renders", queueWaitMs });
            return built;
          };
          const building = build();
          const inspecting = this.confined(
            "inspect",
            request,
            job,
            protectedFiles,
            workerTimeout,
            signal,
            readableInputs,
            building,
          );
          // Drain both processes before releasing the job lock, including on cancellation.
          const [buildResult, inspection] = await Promise.allSettled([building, inspecting]);
          if (buildResult.status === "rejected") throw buildResult.reason;
          if (inspection.status === "rejected") throw inspection.reason;
          const built = buildResult.value;
          const checked = JSON.parse(inspection.value.stdout);
          resolveConnections(checked);
          if (checked.use_stl_sha256) {
            const file = path.join(job, name + ".use.stl");
            const st = await fs.lstat(file).catch(() => undefined);
            if (!st?.isFile() || st.size < 134 || st.size > 84+1_250_000*50 ||
                createHash("sha256").update(await fs.readFile(file)).digest("hex") !== checked.use_stl_sha256) {
              delete checked.use_stl_sha256;
              delete checked.use_groups;
              delete checked.use_subjects;
              checked.use_unavailable = "The installed preview could not be verified.";
            }
          }
          const partStlHashes: Record<string, string> | undefined =
            checked._part_stl_sha256 && typeof checked._part_stl_sha256 === "object"
              ? checked._part_stl_sha256
              : undefined;
          const partStlsVerified: boolean | undefined =
            typeof checked._part_stls_verified === "boolean"
              ? checked._part_stls_verified
              : undefined;
          delete checked._part_stl_sha256;
          delete checked._part_stls_verified;
          const printed = built.stdout.trim();
          const declaredMagnets: string[] = Array.isArray(checked.purpose?.declared_magnets)
            ? checked.purpose.declared_magnets.filter((v: unknown): v is string => typeof v === "string" && v.length > 0)
            : [];
          let inserts: Hardware = { during: [], assembly: [] };
          let insertsError: string | undefined;
          try {
            inserts = measuredInserts(checked.purpose?.connections);
          } catch (e) {
            insertsError = e instanceof Error ? e.message : String(e);
          }
          const hasDeclaredMagnets = declaredMagnets.length > 0 || inserts.assembly.length > 0;
          const measuredLabels = new Set(inserts.assembly.map((s) => s.label));
          const guideComplete =
            !insertsError &&
            inserts.assembly.length > 0 &&
            declaredMagnets.every((lbl) => measuredLabels.has(lbl));
          if (hasDeclaredMagnets && !guideComplete) {
            const reason = insertsError
              ? `Magnetic insert guide could not be built: ${insertsError}`
              : "Magnetic design has unverified magnet seats; fix the failing magnetic connection checks before exporting a printable 3MF.";
            checked.ready = false;
            if (checked.purpose && typeof checked.purpose === "object") {
              checked.purpose.ready = false;
              const blockedList: string[] = Array.isArray(checked.purpose.blocked) ? checked.purpose.blocked : [];
              if (!blockedList.length) blockedList.push(reason);
              checked.purpose.blocked = blockedList;
            }
          }
          // Never hand out a project whose printable components failed the
          // independent inspection, even when the combined preview looks sound.
          const withhold3mf = partStlsVerified === false || (hasDeclaredMagnets && !guideComplete);
          if (hasDeclaredMagnets) {
            // Both meshes remain available for display and fit tests. Their geometry alone
            // cannot carry the installation plan or the operator stops.
            if (await fs.lstat(path.join(job, name + ".stl")).then((s) => s.isFile(), () => false))
              await this.markPreview(job, [name + ".stl"]);
            if (checked.use_stl_sha256)
              checked.use_stl_sha256 = await this.markPreview(job, [name + ".use.stl"], checked.use_stl_sha256);
            else if (await fs.lstat(path.join(job, name + ".use.stl")).then((s) => s.isFile(), () => false))
              await this.markPreview(job, [name + ".use.stl"]).catch(() => {});
          }
          const project = await this.project3mf(
            job,
            name,
            snapshots,
            partStlHashes,
            partStlsVerified !== false,
            inserts,
            hasDeclaredMagnets,
            withhold3mf,
          );
          if (hasDeclaredMagnets && checked.purpose && project.part_stl_sha256)
            checked.purpose.part_stl_sha256 = project.part_stl_sha256;
          // final is the designer's selection, and it no longer stands on its own word (scan-to-make #608): a solid
          // design is selected only when the engine found it ready, its purpose evaluated on the design as used.
          const blocked: string[] = Array.isArray(checked.purpose?.blocked) ? checked.purpose.blocked : [];
          // A mesh or a project without a PURPOSE may have no ready flag.
          // It still has to pass the independent geometry inspection.
          const failures = Object.entries(checked.checks ?? {}).filter(([, ok]) => ok === false).map(([key]) => key);
          const failedRequirement = Array.isArray(checked.purpose?.requirements) &&
            checked.purpose.requirements.some((row: {status?: string}) => row.status === "fail" || row.status === "not_modelled");
          const bodiesInfo = checked.bodies as {
            below_bed?: unknown[];
            above_bed?: Array<{ rests_on?: unknown; solid?: string; starts_mm_above_bed?: number }>;
            severed?: Array<{ body?: string; solids?: number }>;
            fused?: Array<{ a?: string; b?: string }>;
            print_in_place?: boolean;
          } | undefined;
          const bodyBlocking: string[] = [];
          if (bodiesInfo && typeof bodiesInfo === "object") {
            if (Array.isArray(bodiesInfo.below_bed) && bodiesInfo.below_bed.length > 0)
              bodyBlocking.push(`Part extends below the print plate (Z = 0); move it up onto the bed.`);
            if (Array.isArray(bodiesInfo.above_bed) && bodiesInfo.above_bed.some((r) => !r.rests_on))
              bodyBlocking.push(`A solid starts floating above the print plate with no underlying support; ground or support it.`);
            if (Array.isArray(bodiesInfo.severed) && bodiesInfo.severed.length > 0)
              bodyBlocking.push(`A labelled body split into disconnected solids; join or label each solid separately.`);
            if (bodiesInfo.print_in_place === true && Array.isArray(bodiesInfo.fused) && bodiesInfo.fused.length > 0)
              bodyBlocking.push(`Separate print-in-place bodies touch or overlap and will fuse on print; add clearance or set print_in_place: False if shown assembled.`);
          }
          const refused: string[] | undefined = args.final !== true ? undefined
            : role === "check" ? ['A check run is never the design: run the design itself with role "design" to mark it final.']
            : checked.valid !== true || failures.length
              ? [`Fix the exported geometry and repeat inspection${failures.length ? " (" + failures.join(", ") + ")" : ""}.`, ...blocked]
            : partStlsVerified === false ? ["Rebuild the project with parts that match the inspected geometry.", ...blocked]
            : checked.ready === false || checked.purpose?.ready === false || failedRequirement || blocked.length ? (blocked.length ? blocked : ["the engine did not find this design ready"])
            : bodyBlocking.length ? bodyBlocking
            : undefined;
          const mfgIssues: string[] = Array.isArray(checked.manufacturability?.issues) ? checked.manufacturability.issues : [];
          const result = {
            ...checked,
            ...project,
            ...(bodyBlocking.length ? { ready: false } : {}),
            // Beside the image paths, where the next step is decided.
            next: refused
              ? `Not selected as final, so it is not yet the model. To make it final: ${refused.slice(0, 3).join(" ")}${refused.length > 3 ? ` (and ${refused.length - 3} more in final_refused)` : ""} Then run again with final: true. Read renders.perspective and renders.use first.`
              : "Read renders.perspective before the next cad_run or any other change: say what it shows is wrong against what you are making (the bought product you named, or the object in the photos), then fix that." +
                (checked.purpose && checked.ready === false && Array.isArray(checked.purpose.blocked)
                  ? ` Not ready yet, so final: true would be refused. To make it ready: ${checked.purpose.blocked.slice(0, 3).join(" ")}`
                  : "") +
                interlockAdvice(checked.purpose) +
                (mfgIssues.length
                  ? ` Printability warning: ${mfgIssues.slice(0, 2).join(" ")} Fix the geometry, or plan supports and verify the actual toolpaths with slice_stl.`
                  : ""),
            // The script's own print() output: its words, not a measurement by this engine.
            ...(printed ? { printed: printed.length > 4000 ? printed.slice(0, 4000) + "\n[cut at 4000 characters; build.log has the rest]" : printed } : {}),
            status: "completed",
            final: args.final === true && !refused,
            ...(refused ? { final_requested: true, final_refused: refused } : {}),
            role,
            // Why a valid run is not the final model, in plain sentences, for a client that keeps it as a draft.
            ...(checked.valid === true && !(args.final === true && !refused)
              ? {
                  draft_reasons:
                    role === "check"
                      ? ["This is a check part or reference export, not the design."]
                      : args.final === true
                        ? ["It isn't ready, so the engine didn't mark it final.", ...refused!]
                        : ["The designer didn't mark this run final.", ...(checked.ready === false ? blocked : [])],
                }
              : {}),
            completed_at: new Date().toISOString(),
            lineage_id: lineage,
            parameters_sha256: createHash("sha256").update(parameterBytes).digest("hex"),
            ...(args.example !== undefined ? { example: args.example } : {}),
            result_manifest: resultManifest,
            script,
            parameters,
            inputs: snapshots,
            input_manifest: manifest,
            input_hashes: snapshot.hashes,
            snapshot_bytes_added: snapshot.added,
            snapshot_bytes_reused: snapshot.reused,
            queue_wait_ms: queueWaitMs,
            ...(hasDeclaredMagnets
              ? {
                  stl_preview_only: true,
                  stl_note: partStlsVerified === false
                    ? "Preview only. Printable part verification failed, so the 3MF was withheld."
                    : project.three_mf ? partNote
                    : "Preview only. The STL lacks the hardware guide, and no printable 3MF was written because magnetic seat verification did not complete. Fix the blocked magnetic checks and rebuild with project_3mf().",
                }
              : {}),
            stl: path.join(job, `${name}.stl`),
            ...(checked.use_stl_sha256 ? {use_stl: path.join(job, name + ".use.stl")} : {}),
            step: mode === "solid" ? path.join(job, `${name}.step`) : null,
            ...(mode === "mesh"
              ? {
                  step_unavailable:
                    "Mesh mode has no parametric B-rep; STEP export is unavailable.",
                }
              : {}),
            seconds: (performance.now() - t) / 1000,
          };
          const evidence = role === "design" && checked.valid === true && partStlsVerified !== false
            ? await designChecks(checked.purpose, result, signal) : {};
          const completed = { ...result, ...evidence };
          await atomicJson(resultManifest, completed);
          return completed;
        } catch (e) {
          await atomicJson(resultManifest, {
            status: "failed",
            final: false,
            final_requested: args.final === true,
            role,
            lineage_id: lineage,
            message: e instanceof Error ? e.message : String(e),
            script,
            parameters,
          }).catch(() => {});
          const message = `${e instanceof Error ? e.message : String(e)} Checkpoint retained: ${script} and ${parameters}.`;
          if (e instanceof CadRefusal) throw new CadRefusal(e.code, message);
          throw new Error(message);
        }
      },
      "run",
      signal,
      queueDeadline,
      onProgress,
    );
  }
  /**
   * Read a bounded sidecar file beneath job without following symlinks on any path component.
   */
  private async readSafeSidecar(job: string, relParts: string[], maxBytes: number): Promise<Buffer> {
    const jobReal = await fs.realpath(job);
    let current = job;
    for (const seg of relParts) {
      current = path.join(current, seg);
      const lst = await fs.lstat(current);
      if (lst.isSymbolicLink()) throw new Error(`Refusing symlinked CAD sidecar path: ${seg}`);
    }
    const targetReal = await fs.realpath(current);
    if (targetReal !== jobReal && !targetReal.startsWith(jobReal + path.sep)) {
      throw new Error("CAD sidecar path escapes run directory.");
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const fh = await fs.open(current, flags);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > maxBytes) {
        throw new Error("CAD sidecar file is not a regular file or exceeds size limit.");
      }
      const buf = Buffer.allocUnsafe(st.size + 1);
      let offset = 0;
      while (offset <= maxBytes) {
        const { bytesRead } = await fh.read(buf, offset, buf.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
        if (offset > maxBytes) throw new Error("CAD sidecar file exceeds size limit.");
      }
      return buf.subarray(0, offset);
    } finally {
      await fh.close();
    }
  }
  /** Mark only the public binary STL. Build the guide-bearing project from the
   * original verified buffer. Atomic replacement leaves linked files untouched. */
  private async markPreview(job:string, relative:string[], expected?:string, original?:Buffer) {
    const bytes=original ?? await this.readSafeSidecar(job, relative, 64 * 1024 * 1024);
    if (bytes.length < 134 || bytes.length !== 84 + 50*bytes.readUInt32LE(80) ||
        (expected && createHash("sha256").update(bytes).digest("hex") !== expected))
      throw new Error("An insert preview is not the checked binary mesh.");
    const marked=Buffer.from(bytes);
    marked.fill(0,0,80);
    marked.write(partMarker,0,80,"ascii");
    const file=path.join(job,...relative);
    const pending=file+"."+randomUUID()+".tmp";
    try {
      await fs.writeFile(pending,marked,{flag:"wx",mode:0o600});
      await fs.rename(pending,file);
    } finally { await fs.rm(pending,{force:true}); }
    return createHash("sha256").update(marked).digest("hex");
  }

  /**
   * When build() returned project_3mf(), write <name>.3mf from the sandbox's manifest and part STLs (this trusted
   * process writes it; the sandbox only meshed the parts) and read it back as list_3mf_plates does.
   */
  private async project3mf(
    job: string,
    name: string,
    inputs: Record<string, string>,
    expectedPartHashes?: Record<string, string>,
    recordVerifiedHashes = true,
    inserts:Hardware = {during:[],assembly:[]},
    markParts = inserts.assembly.length > 0,
    withhold3mf = false,
  ): Promise<Record<string, unknown>> {
    const manifestName = `${name}.project.json`;
    const manifestPath = path.join(job, manifestName);
    const st = await fs.lstat(manifestPath).catch(() => undefined);
    if (!st) return {};
    if (st.isSymbolicLink() || !st.isFile() || st.size > 1024 * 1024) {
      throw new Error("The design's 3MF project manifest is unsafe or too large.");
    }
    const manifestBytes = await this.readSafeSidecar(job, [manifestName], 1024 * 1024);
    const parsedManifest = JSON.parse(manifestBytes.toString("utf8"));
    if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest)) {
      throw new Error("The design's 3MF project manifest is malformed.");
    }
    const hasObjects = parsedManifest.objects !== undefined && parsedManifest.objects !== null;
    const hasBase = parsedManifest.base !== undefined && parsedManifest.base !== null;
    const hasEdits = parsedManifest.edits !== undefined && parsedManifest.edits !== null;
    if (hasObjects && (hasBase || hasEdits)) {
      throw new Error("The design's 3MF project manifest cannot mix objects with base or edits.");
    }
    if (hasEdits && !hasBase) {
      throw new Error("The design's 3MF project manifest has edits without a base.");
    }
    const partsDirName = `${name}.parts`;
    const partsDir = path.join(job, partsDirName);
    const dir = await fs.lstat(partsDir).catch(() => undefined);
    if (!dir || dir.isSymbolicLink() || !dir.isDirectory()) {
      throw new Error("The design's 3MF project parts are missing or unsafe.");
    }
    const partBuffers = new Map<number, Buffer>();
    const verifiedHashes: Record<string, string> = {};
    const indices = new Set<number>();
    if (hasObjects && Array.isArray(parsedManifest.objects)) {
      for (const obj of parsedManifest.objects) {
        if (Array.isArray(obj?.parts)) {
          for (const part of obj.parts) {
            if (Number.isInteger(part?.stl) && part.stl >= 0) indices.add(part.stl);
          }
        }
      }
    } else if (hasEdits && Array.isArray(parsedManifest.edits)) {
      for (const edit of parsedManifest.edits) {
        if (Number.isInteger(edit?.stl) && edit.stl >= 0) indices.add(edit.stl);
      }
    }
    // Read each printable part STL once (O_NOFOLLOW, bounded), verify against inspector hashes, and pass the exact
    // verified in-memory bytes to writeCadProject3mf so there is no TOCTOU re-read from disk.
    for (const idx of indices) {
      const fname = `${idx}.stl`;
      const raw = await this.readSafeSidecar(job, [partsDirName, fname], 64 * 1024 * 1024);
      const digest = createHash("sha256").update(raw).digest("hex");
      if (expectedPartHashes && expectedPartHashes[fname] !== digest) {
        throw new Error(`Printable part STL ${fname} changed after inspection.`);
      }
      partBuffers.set(idx, raw);
      verifiedHashes[fname] = markParts
        ? await this.markPreview(job,[partsDirName,fname],digest,raw)
        : digest;
    }
    const out = path.join(job, `${name}.3mf`);
    if (withhold3mf) {
      await fs.rm(out, { force: true });
      return {
        ...(recordVerifiedHashes && Object.keys(verifiedHashes).length ? { part_stl_sha256: verifiedHashes } : {}),
        three_mf_withheld: true,
      };
    }
    const written = await writeCadProject3mf(parsedManifest, partsDir, inputs, out, partBuffers, inserts);
    const listed = await listModelPlates(out);
    return {
      three_mf: out,
      ...(recordVerifiedHashes && Object.keys(verifiedHashes).length ? { part_stl_sha256: verifiedHashes } : {}),
      three_mf_project: {
        base: written.base,
        changes: written.changed,
        plate_count: listed.plate_count,
        plates: listed.plates.map(plate => ({ index: plate.index, name: plate.name, build_items: plate.build_items, parts: plate.parts, filaments: plate.filaments })),
        project_filaments: listed.project_filaments,
      },
    };
  }
  async checkFit(
    args: CadArguments,
    signal?: AbortSignal,
    onProgress?: (event: CadProgress) => void,
  ): Promise<Record<string, unknown>> {
    only(args, [
      "model",
      "reference",
      "transform",
      "clearance_mm",
      "timeout_ms",
    ]);
    const model = await this.inputFile(args.model, ".stl"),
      reference = await this.inputFile(args.reference, ".stl");
    const clearance = args.clearance_mm ?? 0;
    if (
      typeof clearance !== "number" ||
      !Number.isFinite(clearance) ||
      clearance < 0 ||
      clearance > 100
    )
      throw new Error("clearance_mm must be finite, between 0 and 100.");
    // Explicit timeout_ms is one total deadline shared across re-check, queue wait and fit;
    // when omitted, queue wait and re-check do not consume the fit's execution budget.
    const explicitTimeout = args.timeout_ms !== undefined;
    const timeout = milliseconds(args.timeout_ms);
    const queueDeadline = performance.now() + (explicitTimeout ? timeout : defaultQueueWaitMs());
    const before = await this.ensureReady(signal, queueDeadline, onProgress);
    return this.exclusive(
      async (queueWaitMs) => {
        const execDeadline = explicitTimeout ? queueDeadline : performance.now() + timeout;
        const status = await this.status();
        if (!status.ready) throw new CadRefusal("cad-not-ready", before.error ?? status.error!);
        onProgress?.({ stage: "checking", message: "checking fit against reference", queueWaitMs });
        const job = await fs.mkdtemp(path.join(this.dataDir, "fit-"));
        try {
          await fs.copyFile(model, path.join(job, "model.stl"));
          await fs.copyFile(reference, path.join(job, "reference.stl"));
          const request = path.join(job, "request.json");
          await fs.writeFile(
            request,
            JSON.stringify({
              model: path.join(job, "model.stl"),
              reference: path.join(job, "reference.stl"),
              transform: args.transform ?? {},
              clearance_mm: clearance,
            }),
          );
          return { queue_wait_ms: queueWaitMs, ...JSON.parse(
            (
              await this.confined(
                "fit",
                request,
                job,
                [
                  request,
                  path.join(job, "model.stl"),
                  path.join(job, "reference.stl"),
                ],
                (() => {
                  const left = Math.floor(execDeadline - performance.now());
                  if (left <= 0) throw new Error("CAD fit timed out.");
                  return left;
                })(),
                signal,
              )
            ).stdout,
          ) };
        } finally {
          await fs.rm(job, { recursive: true, force: true });
        }
      },
      "fit",
      signal,
      queueDeadline,
      onProgress,
    );
  }
  /**
   * The engine's viewer: pictures of any model file for an agent to look at. Whole or up close, from any side, cut
   * open, or against another model with the distance between them. Returns one JPEG sheet and what was measured.
   */
  async view(
    args: CadArguments,
    signal?: AbortSignal,
    onProgress?: (event: CadProgress) => void,
  ): Promise<{ receipt: Record<string, unknown>; jpeg: string }> {
    only(args, ["model", "compare", "views", "focus", "section", "color", "style", "backdrop", "exploded", "output_dir", "timeout_ms", "assembly_preview", "capture_frame", "component_poses"]);
    const source = await this.viewable(args.model, "model");
    const other = args.compare === undefined ? undefined : await this.viewable(args.compare, "compare");
    const pose = args.assembly_preview === true;
    const moves = args.component_poses;
    if(moves !== undefined) {
      if(!Array.isArray(moves) || moves.length>32 || !/\.stl$/i.test(source) || pose || other ||
         (moves.length && !args.output_dir)) throw new Error("component_poses needs a single STL and an output directory for placement.");
      const triple = (v:unknown, limit:number) => Array.isArray(v) && v.length===3 && v.every(x=>Number.isFinite(x)&&Math.abs(x)<=limit);
      for(const row of moves) {
        if(!row || typeof row!=="object" || Array.isArray(row) || !triple(row.translationMm,100000) ||
           !triple(row.rotationDeg,3600)) throw new Error("Each piece needs a rigid placement.");
        only(row,["translationMm","rotationDeg"]);
      }
    }
    let frame: {up_axis:string;meters_per_unit:number} | undefined;
    if (args.capture_frame !== undefined) {
      const spec = args.capture_frame as Record<string,unknown>;
      if (!spec || typeof spec !== "object" || Array.isArray(spec) || !/\.obj$/i.test(source) || pose || other)
        throw new Error("capture_frame requires a single capture OBJ.");
      only(spec, ["up_axis","meters_per_unit"]);
      if ((spec.up_axis !== "y" && spec.up_axis !== "z") || typeof spec.meters_per_unit !== "number" ||
          !(spec.meters_per_unit > 0 && spec.meters_per_unit <= 1000)) throw new Error("Invalid scan units or up axis.");
      frame = {up_axis:spec.up_axis,meters_per_unit:spec.meters_per_unit};
    }
    if (args.assembly_preview !== undefined && typeof args.assembly_preview !== "boolean")
      throw new Error("assembly_preview must be boolean.");
    if (pose && (!/\.ste?p$/i.test(source) || !other || !/\.(?:stl|3mf)$/i.test(other) || !args.output_dir))
      throw new Error("An assembled view needs the saved use STEP, its print as compare and an output directory.");
    const views = viewList(args.views);
    const focus = args.focus === undefined ? undefined : focusOf(args.focus);
    const section = args.section === undefined ? undefined : sectionOf(args.section);
    const color = args.color;
    if (color !== undefined && color !== "own" && (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)))
      throw new Error('color must be "own" (the file\'s own colours) or a #RRGGBB value.');
    const style = args.style;
    if (style !== undefined && style !== "technical" && style !== "studio")
      throw new Error('style must be "technical" or "studio".');
    const backdrop = args.backdrop;
    if (backdrop !== undefined && backdrop !== "dark" && backdrop !== "light" && backdrop !== "warm")
      throw new Error('backdrop must be "dark", "light" or "warm".');
    const exploded = args.exploded;
    if (exploded !== undefined && typeof exploded !== "boolean")
      throw new Error("exploded must be boolean.");
    const save = args.output_dir === undefined ? undefined : await this.allowedDirectory(args.output_dir);
    const explicitTimeout = args.timeout_ms !== undefined;
    const timeout = milliseconds(args.timeout_ms);
    const queueDeadline = performance.now() + (explicitTimeout ? timeout : defaultQueueWaitMs());
    const before = await this.ensureReady(signal, queueDeadline, onProgress);
    return this.exclusive(
      async (queueWaitMs) => {
        const execDeadline = explicitTimeout ? queueDeadline : performance.now() + timeout;
        const status = await this.status();
        if (!status.ready) throw new CadRefusal("cad-not-ready", before.error ?? status.error!);
        onProgress?.({ stage: "rendering", message: "rendering model views", queueWaitMs });
        const job = await fs.mkdtemp(path.join(this.dataDir, "view-"));
        try {
          const model = path.join(job, `model${path.extname(source).toLowerCase()}`),
            compare = other && path.join(job, `compare${path.extname(other).toLowerCase()}`),
            request = path.join(job, "request.json");
          await fs.copyFile(source, model);
          if (other && compare) await fs.copyFile(other, compare);
          await fs.writeFile(request, JSON.stringify({
            output: job, model, model_name: path.basename(source),
            ...(pose ? {assembly_preview: true} : {}),
            ...(frame ? {capture_frame: frame} : {}),
            ...(moves !== undefined ? {component_poses: moves} : {}),
            ...(other ? { compare, compare_name: path.basename(other) } : {}),
            ...(views ? { views } : {}), ...(focus ? { focus } : {}), ...(section ? { section } : {}), ...(color ? { color } : {}),
            ...(style ? { style } : {}), ...(backdrop ? { backdrop } : {}), ...(exploded ? { exploded: true } : {}),
          }), { mode: 0o600 });
          const left = Math.floor(execDeadline - performance.now());
          if (left <= 0) throw new Error("CAD view timed out.");
          const answer = JSON.parse((await this.confined("view", request, job, [request, model, ...(compare ? [compare] : [])], left, signal)).stdout);
          const jpeg = await fs.readFile(path.join(job, "view.jpg"));
          let saved: string | undefined;
          if (save) {
            const folder = await fs.mkdtemp(path.join(save, "view-"));
            saved = path.join(folder, "view.png");
            await fs.copyFile(path.join(job, "view.png"), saved, fsConstants.COPYFILE_EXCL);
            if (pose || (Array.isArray(moves) && moves.length)) {
              const sourceMesh = path.join(job,"use.stl");
              const st = await fs.lstat(sourceMesh);
              if (!st.isFile() || st.size > 84+1_250_000*50 || st.size < 134 ||
                  createHash("sha256").update(await fs.readFile(sourceMesh)).digest("hex") !== answer.use_stl_sha256)
                throw new Error("Could not verify the assembled preview.");
              answer.use_stl = path.join(folder,"use.stl");
              await fs.copyFile(sourceMesh, answer.use_stl, fsConstants.COPYFILE_EXCL);
            }
          }
          return { receipt: { ...answer, queue_wait_ms: queueWaitMs, ...(saved ? { image: saved } : {}) }, jpeg: jpeg.toString("base64") };
        } finally {
          await fs.rm(job, { recursive: true, force: true });
        }
      },
      "fit",
      signal,
      queueDeadline,
      onProgress,
    );
  }
  private async viewable(value: unknown, key: string): Promise<string> {
    const extension = typeof value === "string" ? path.extname(value).toLowerCase() : "";
    if (!VIEWABLE.includes(extension))
      throw new Error(`${key} must be an allowed ${VIEWABLE.join(", ")} file.`);
    return this.inputFile(value, extension);
  }
}
const VIEWABLE = [".stl", ".obj", ".ply", ".glb", ".3mf", ".step", ".stp"];
const NAMED_VIEWS = ["perspective", "front", "back", "left", "right", "top", "bottom"];
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const point = (value: unknown): value is number[] => Array.isArray(value) && value.length === 3 && value.every(finite);
const fields = (value: unknown, allowed: string[]): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => allowed.includes(key));
function viewList(value: unknown): unknown[] | undefined {
  if (value === undefined) return undefined;
  const valid = (view: unknown) =>
    (typeof view === "string" && NAMED_VIEWS.includes(view)) ||
    (fields(view, ["azimuth", "elevation"]) && finite(view.azimuth) && finite(view.elevation) && Math.abs(view.elevation) <= 90);
  if (!Array.isArray(value) || !value.length || value.length > 6 || !value.every(valid))
    throw new Error(`views must be 1 to 6 of ${NAMED_VIEWS.join(", ")} or {azimuth, elevation} in degrees.`);
  return value;
}
function focusOf(value: unknown) {
  if (!fields(value, ["center_mm", "radius_mm"]) || !point(value.center_mm) || !finite(value.radius_mm) || value.radius_mm <= 0)
    throw new Error("focus must be {center_mm: [x, y, z], radius_mm}, with a radius above 0.");
  return value;
}
function sectionOf(value: unknown) {
  if (!fields(value, ["axis", "at_mm", "keep"]) || !["x", "y", "z"].includes(value.axis as string) ||
    (value.at_mm !== undefined && !finite(value.at_mm)) || (value.keep !== undefined && value.keep !== "below" && value.keep !== "above"))
    throw new Error('section must be {axis: "x", "y" or "z", at_mm, keep: "below" or "above"}; at_mm defaults to the middle.');
  return value;
}
function only(args: CadArguments, keys: string[]): void {
  if (Object.keys(args).some((k) => !keys.includes(k)))
    throw new Error(`CAD accepts only ${keys.join(", ")}.`);
}
function plainName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) ||
    name.includes("..")
  )
    throw new Error(
      "name must be a plain filename stem (up to 64 characters).",
    );
  return name;
}
const DEFAULT_CAD_TIMEOUT_MS = 180_000;
const DEFAULT_CAD_QUEUE_WAIT_MS = 600_000;
function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}
function defaultQueueWaitMs(): number {
  return envInt("CAD_QUEUE_WAIT_MS", DEFAULT_CAD_QUEUE_WAIT_MS, 100, 1_800_000);
}
function milliseconds(value: unknown): number {
  if (value === undefined) return envInt("CAD_TIMEOUT_MS", DEFAULT_CAD_TIMEOUT_MS, 100, 900_000);
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 100 ||
    value > 900_000
  )
    throw new Error("timeout_ms must be an integer from 100 to 900000.");
  return value;
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  const temporary = path.join(
    path.dirname(file),
    `.cad-result-${randomUUID()}.tmp`,
  );
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}
