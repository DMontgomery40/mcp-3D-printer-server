import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface CadProcessOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Release a preloading inspector on its private stdin only after the build is verified. */
  exportsReady?: Promise<unknown>;
  /** "fail" (default, for machine JSON stdout) kills on overflow; "truncate" keeps bounded head+tail bytes. */
  stdoutOverflow?: "fail" | "truncate";
  /** Maximum retained bytes per stream (default 2 MiB for fail mode; 208 KiB head+tail for truncate mode). */
  maxOutputBytes?: number;
}
export interface CadProcessResult {
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}
export interface CadSystem {
  platform: NodeJS.Platform;
  run(
    file: string,
    args: string[],
    options: CadProcessOptions,
  ): Promise<{ stdout: string; stderr?: string; stdoutTruncated?: boolean; stderrTruncated?: boolean }>;
}

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_TRUNCATE_HEAD_BYTES = 8 * 1024;
const DEFAULT_TRUNCATE_TAIL_BYTES = 180 * 1024;

/** Strictly bounded stream accumulator: O(1) memory and O(1) work per chunk. */
class BoundedStream {
  private readonly mode: "fail" | "truncate";
  private readonly maxBytes: number;
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;
  truncated = false;

  constructor(mode: "fail" | "truncate", maxBytes?: number) {
    this.mode = mode;
    if (mode === "fail") {
      this.maxBytes = maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      this.headLimit = this.maxBytes;
      this.tailLimit = 0;
    } else {
      const cap = Math.max(256, maxBytes ?? (DEFAULT_TRUNCATE_HEAD_BYTES + DEFAULT_TRUNCATE_TAIL_BYTES));
      this.maxBytes = cap;
      this.headLimit = Math.min(DEFAULT_TRUNCATE_HEAD_BYTES, Math.floor(cap / 4));
      this.tailLimit = Math.max(128, cap - this.headLimit);
    }
  }

  /** Returns false when fail-mode limit is exceeded. */
  push(chunk: Buffer): boolean {
    if (!chunk.length) return true;
    this.totalBytes += chunk.length;
    if (this.mode === "fail") {
      if (this.totalBytes > this.maxBytes) return false;
      this.headChunks.push(chunk);
      this.headBytes += chunk.length;
      return true;
    }
    let rest = chunk;
    if (this.headBytes < this.headLimit) {
      const take = Math.min(rest.length, this.headLimit - this.headBytes);
      this.headChunks.push(take === rest.length ? rest : rest.subarray(0, take));
      this.headBytes += take;
      rest = take === rest.length ? Buffer.alloc(0) : rest.subarray(take);
    }
    if (!rest.length) return true;
    if (rest.length >= this.tailLimit) {
      this.tailChunks = [rest.subarray(rest.length - this.tailLimit)];
      this.tailBytes = this.tailLimit;
      this.truncated = this.totalBytes > this.headLimit + this.tailLimit;
      return true;
    }
    this.tailChunks.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes > this.tailLimit && this.tailChunks.length > 0) {
      const excess = this.tailBytes - this.tailLimit;
      const first = this.tailChunks[0];
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
      this.truncated = true;
    }
    return true;
  }

  text(): string {
    const head = Buffer.concat(this.headChunks, this.headBytes).toString("utf8");
    if (this.mode === "fail" || this.tailBytes === 0) return head;
    const tail = Buffer.concat(this.tailChunks, this.tailBytes).toString("utf8");
    if (!this.truncated) return head + tail;
    const omitted = Math.max(0, this.totalBytes - this.headBytes - this.tailBytes);
    return `${head}\n...[output truncated: omitted ${omitted} bytes]...\n${tail}`;
  }
}

/** No shell, no inherited printer/provider environment, bounded output, and kill the entire dispatched group. */
export function runCadProcess(
  file: string,
  args: string[],
  options: CadProcessOptions,
): Promise<CadProcessResult> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const child = spawn(file, args, {
      env: options.exportsReady ? { ...options.env, CAD_WAIT_FOR_EXPORTS: "1" } : options.env,
      cwd: options.cwd,
      stdio: [options.exportsReady ? "pipe" : "ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const stdoutBuf = new BoundedStream(options.stdoutOverflow ?? "fail", options.maxOutputBytes);
    const stderrBuf = new BoundedStream("truncate", options.maxOutputBytes);
    let failure: Error | undefined;
    const kill = () => {
      try {
        if (child.pid)
          process.kill(
            process.platform === "win32" ? child.pid : -child.pid,
            "SIGKILL",
          );
      } catch {
        /* already exited */
      }
    };
    const stop = (error: Error) => {
      failure ??= error;
      kill();
    };
    const timer = setTimeout(
      () =>
        stop(
          new Error(
            `CAD process timed out after ${options.timeoutMs} ms; execution was stopped, not replayed.`,
          ),
        ),
      options.timeoutMs,
    );
    const abort = () =>
      stop(
        new Error(
          "CAD operation cancelled; execution was stopped, not replayed.",
        ),
      );
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.exportsReady && child.stdin) {
      const gate = child.stdin;
      gate.on("error", stop);
      options.exportsReady.then(
        () => { if (gate.writable) gate.end("inspect\n"); },
        () => { if (gate.writable) stop(new Error("CAD build failed before inspection.")); },
      );
    }
    child.stdout!.on("data", (b: Buffer) => {
      if (!stdoutBuf.push(Buffer.isBuffer(b) ? b : Buffer.from(b)))
        stop(new Error("CAD process exceeded its output limit."));
    });
    child.stderr!.on("data", (b: Buffer) => {
      stderrBuf.push(Buffer.isBuffer(b) ? b : Buffer.from(b));
    });
    child.once("error", (e) => {
      failure = e;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      kill();
      const stdout = stdoutBuf.text();
      const stderr = stderrBuf.text();
      if (failure) reject(failure);
      else if (code !== 0)
        reject(
          new Error(
            `CAD process failed (${code}): ${(stderr || stdout).slice(-6000)}`,
          ),
        );
      else
        resolve({
          stdout,
          stderr,
          ...(stdoutBuf.truncated ? { stdoutTruncated: true } : {}),
          ...(stderrBuf.truncated ? { stderrTruncated: true } : {}),
        });
    });
  });
}
export const defaultCadSystem: CadSystem = {
  platform: process.platform,
  run: runCadProcess,
};
export interface CadSandboxRoots {
  data: string;
  job: string;
  assets: string;
  python: string;
  readonly: string[];
  inputs?: string[];
}
const sb = (s: string) => JSON.stringify(s);

/** Linux uses an empty mount tree and fresh user/PID/network namespaces. A missing/blocked bwrap is fatal. */
export async function cadSandbox(
  platform: NodeJS.Platform,
  r: CadSandboxRoots,
): Promise<{ command: string; args: string[] }> {
  if (platform === "darwin") {
    // Runtime system files remain readable, but personal data, IPC, network and process spawning do not.
    // macOS returns /var/folders/... from temporary-directory APIs, but
    // sandbox-exec checks its /private/var/... spelling. Keep read-only
    // exclusions and job permissions in the same namespace. Do not follow
    // arbitrary symlinks or grant access to the enclosing temp directory.
    const variants = (p: string) => {
      const local = /^\/(?:var|tmp)(?:\/|$)/.test(p) ? "/private" + p : p;
      return [
        p, ...(local === p ? [] : [local]),
        ...(/^\/(?:Users|private|Volumes)(?:\/|$)/.test(local) ? ["/System/Volumes/Data" + local] : []),
      ];
    };
    const systemReads = [
      "/System/Library",
      "/System/Cryptexes",
      "/System/Volumes/Preboot",
      "/private/preboot",
      "/Library/Fonts",
      "/usr/lib",
      "/usr/share",
      "/usr/bin",
      "/bin",
      "/sbin",
      "/dev",
      "/private/etc/localtime",
      "/etc/localtime",
    ];
    const readable = [
      ...systemReads,
      path.join(r.data, "runtime"),
      path.join(r.data, "python"),
      r.assets,
      r.job,
      ...(r.inputs ?? []),
    ].flatMap(variants);
    const profile = `(version 1)(allow default)
(deny process-info*)(allow process-info* (target self))
(deny sysctl-read)
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.cpu.")
 (sysctl-name-prefix "kern.os") (sysctl-name "kern.ostype") (sysctl-name "kern.hostname") (sysctl-name "kern.domainname")
 (sysctl-name "kern.version") (sysctl-name "kern.maxfiles") (sysctl-name "kern.maxfilesperproc"))
(deny file-link)(deny network*)(deny appleevent-send)(deny mach-lookup)(deny signal)(deny process-fork)
(deny process-exec)(allow process-exec (literal ${sb(await fs.realpath(r.python).catch(() => r.python))}))
(deny file-read*)
(allow file-read-metadata)(deny file-write*)
(allow file-read* (literal "/") (literal "/System") (literal "/System/Volumes") (literal "/System/Volumes/Data") (literal "/private"))
(allow file-read* ${readable.map((p) => `(subpath ${sb(p)})`).join(" ")})
(allow file-write* ${variants(r.job)
      .map((p) => `(subpath ${sb(p)})`)
      .join(" ")} (literal "/dev/null"))
${r.readonly
  .flatMap(variants)
  .map((p) => `(deny file-write* (subpath ${sb(p)}))`)
  .join("\n")}`;
    return { command: "/usr/bin/sandbox-exec", args: ["-p", profile] };
  }
  if (platform === "linux") {
    const args = [
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
    ];
    for (const dir of ["/usr", "/bin", "/lib", "/lib64", "/sbin"])
      if (
        await fs.stat(dir).then(
          () => true,
          () => false,
        )
      )
        args.push("--ro-bind", dir, dir);
    for (const file of ["/etc/ld.so.cache", "/etc/localtime", "/etc/fonts"]) {
      if (
        await fs.stat(file).then(
          () => true,
          () => false,
        )
      )
        args.push("--ro-bind", file, file);
    }
    for (const dir of [
      path.join(r.data, "runtime"),
      path.join(r.data, "python"),
      r.assets,
      ...(r.inputs ?? []),
    ])
      args.push("--ro-bind", dir, dir);
    args.push("--bind", r.job, r.job);
    for (const file of r.readonly.filter(
      (file) => !(r.inputs ?? []).includes(file),
    ))
      args.push("--ro-bind", file, file);
    // /tmp is a separate tmpfs. After creating the binds, make both parents
    // read-only so setup can verify a job under /tmp too. The job bind stays
    // writable, including its own TMPDIR for Python and CAD libraries.
    args.push("--remount-ro", "/", "--remount-ro", "/tmp");
    args.push("--chdir", r.job);
    return { command: "bwrap", args };
  }
  throw new Error(
    `CAD confinement is unavailable on ${platform}; no unconfined execution is permitted.`,
  );
}
