import { spawn } from "node:child_process";
import { SlicerError, tailText } from "./slicer-error.js";
import { drainStoppedSlicerGroup, stalledSlicerError, watchForStall } from "./slicer-launch.js";

/** Bytes of each stream kept for diagnostics; verbose slicers are never truncated into a failure. */
const OUTPUT_TAIL_BYTES = 64 * 1024;

export interface SlicerRunOptions {
  notices?: import("./slice-notices.js").CliNotices;
  command: string;
  args: string[];
  timeoutMs: number;
  slicerType: string;
  /** Polled while the slicer runs; returning true kills it. */
  isCancelled?: () => boolean;
  /** Cancellation of this MCP request, including during startup. */
  signal?: AbortSignal;
  /** The slicer's own reason for a nonzero exit, read before its output directory is removed. */
  failureReason?: (exitCode: number | null) => string | undefined;
  /** The slicer's environment (src/slicer/slicer-launch.ts); this server's when omitted. */
  env?: NodeJS.ProcessEnv;
  /** Stop and report the slicer after this many seconds without CPU or output (0 or omitted: never). */
  stallSeconds?: number;
}

export interface SlicerRunResult {
  stdoutTail: string;
  stderrTail: string;
}

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > OUTPUT_TAIL_BYTES && this.chunks.length > 1) {
      this.size -= this.chunks.shift()!.length;
    }
  }

  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - OUTPUT_TAIL_BYTES)).toString("utf8");
  }
}

function describeOutput(stdoutTail: string, stderrTail: string): string {
  const stdout = tailText(stdoutTail);
  const stderr = tailText(stderrTail);
  return [
    stdout ? `Slicer stdout (tail):\n${stdout}` : "Slicer stdout: (empty)",
    stderr ? `Slicer stderr (tail):\n${stderr}` : "Slicer stderr: (empty)",
  ].join("\n");
}

/**
 * Run a slicer executable with a timeout and cancellation, keeping bounded
 * stdout/stderr tails. A nonzero exit, signal, spawn failure, timeout, or
 * cancellation rejects with a SlicerError that includes the evidence.
 */
export function runSlicerProcess(options: SlicerRunOptions): Promise<SlicerRunResult> {
  const { command, args, timeoutMs, slicerType, isCancelled, failureReason, env, stallSeconds = 0 } = options;
  const request = options.signal;
  if (request?.aborted || isCancelled?.()) {
    return Promise.reject(new SlicerError("execution", "Slicing operation cancelled before launch",
      { slicerType, slicerPath: command, cancelled: true, timedOut: false }));
  }
  return new Promise((resolve, reject) => {
    const stdout = new TailBuffer();
    const stderr = new TailBuffer();
    let settled = false;
    let stopped: "timeout" | "cancel" | "stall" | undefined;
    let abandon: NodeJS.Timeout | undefined;
    // The child leads a new POSIX process group. Never signal the server's own group.
    const group = process.platform !== "win32";
    const child = spawn(command, args, { detached: group, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
    child.stdout?.on("data", (chunk: Buffer) => { options.notices?.write("out",chunk); stdout.push(chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { options.notices?.write("err",chunk); stderr.push(chunk); });

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      clearInterval(cancelHandle);
      clearTimeout(abandon);
      request?.removeEventListener("abort", abort);
      stopStallWatch();
    };
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (stopped && group) void drainStoppedSlicerGroup(child.pid).then(callback);
      else callback();
    };

    const stop = (cause: NonNullable<typeof stopped>) => {
      if (settled || stopped) return;
      stopped = cause;
      try {
        if (group && child.pid !== undefined && child.pid > 1) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error("Could not stop slicer", error);
      }
      // 'exit' can precede cancellation. A detached helper outside the group
      // can still own stdout/err and prevent 'close' indefinitely (#765).
      // Allow the final diagnostics to drain, then release only our pipes.
      abandon = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(child.exitCode, child.signalCode);
      }, 1000);
    };
    const abort = () => stop("cancel");
    const timeoutHandle = setTimeout(() => stop("timeout"), timeoutMs);
    const cancelHandle = isCancelled ? setInterval(() => { if (isCancelled()) abort(); }, 500) : undefined;
    const stopStallWatch = watchForStall(child, stallSeconds, () => stop("stall"));
    request?.addEventListener("abort", abort, { once: true });

    child.on("error", (error) => {
      if (stopped) return; // A failed kill must not replace its original reason.
      settle(() => reject(new SlicerError(
        "execution",
        `Could not start slicer "${command}": ${error.message}. Check SLICER_PATH/slicer_path.`,
        { slicerType, slicerPath: command, stdoutTail: stdout.text(), stderrTail: stderr.text() }
      )));
    });

    function finish(code: number | null, signal: NodeJS.Signals | null) {
      if (settled) return;
      const timedOut = stopped === "timeout";
      const cancelled = stopped === "cancel";
      const stdoutTail = stdout.text();
      const stderrTail = stderr.text();
      // A slicer that finished cleanly as it was stopped finished; only a stopped one is reported as stalled.
      if (stopped === "stall" && (code !== 0 || signal)) {
        settle(() => reject(stalledSlicerError(slicerType, stallSeconds)));
        return;
      }
      if (!timedOut && !cancelled && code === 0 && !signal) {
        settle(() => resolve({ stdoutTail, stderrTail }));
        return;
      }
      const reason = timedOut
        ? `Slicer exceeded timeout ${timeoutMs}ms and was killed`
        : cancelled
          ? "Slicing operation cancelled"
          : signal
            ? `Slicer was terminated by signal ${signal}`
            : `Slicer exited with code ${code}`;
      const cliReason = timedOut || cancelled ? undefined : failureReason?.(code);
      settle(() => reject(new SlicerError(
        "execution",
        `${reason} (${slicerType}: ${command})${cliReason ? `: ${cliReason}` : ""}.\n${describeOutput(stdoutTail, stderrTail)}`,
        {
          slicerType,
          slicerPath: command,
          exitCode: code,
          signal: signal ?? null,
          timedOut,
          cancelled,
          stdoutTail: tailText(stdoutTail),
          stderrTail: tailText(stderrTail),
        }
      )));
    }
    child.once("close", finish);

  });
}
