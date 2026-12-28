import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

// uv installs the engine's private Python. When the computer has none, setup fetches this pinned release for itself and
// removes it again with the package cache, so nobody has to install anything first. Linux takes the static build.
const VERSION = "0.14.0";
const ARCHIVES: Record<string, { name: string; sha256: string }> = {
  "darwin-arm64": { name: "uv-aarch64-apple-darwin", sha256: "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1" },
  "darwin-x64": { name: "uv-x86_64-apple-darwin", sha256: "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45" },
  "linux-arm64": { name: "uv-aarch64-unknown-linux-musl", sha256: "b2e6fd5c9810c7a510850c23d53b673c46c38cbdf88c20c20a4e2f2fcc6c699c" },
  "linux-x64": { name: "uv-x86_64-unknown-linux-musl", sha256: "faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08" },
};
/** Room uv needs while it installs, over what the engine takes afterwards. */
const INSTALL_ROOM = 1.6;
const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

/** Why an install can't start on this disk, or undefined. A disk that doesn't say how full it is is tried. */
export function noRoom(freeBytes: number | undefined, installedBytes: number): string | undefined {
  const needed = installedBytes * INSTALL_ROOM;
  if (freeBytes === undefined || freeBytes >= needed) return undefined;
  return `There isn't enough free space for the design engine. It needs ${size(needed)} while it installs and ${size(installedBytes)} afterwards; this disk has ${size(freeBytes)} free. Nothing was downloaded.`;
}

/** uv's own reason in one sentence: its error and last cause, without its download log or this computer's paths. */
export function installFailure(error: unknown, installedBytes: number): { message: string; full: boolean } | undefined {
  const text = error instanceof Error ? error.message : String(error);
  if (/\(os error (?:28|69|122)\)|no space left|quota exceeded/i.test(text))
    return { full: true, message: `This disk filled up while the design engine was installing. It needs ${size(installedBytes * INSTALL_ROOM)} free. What was downloaded has been deleted.` };
  const lines = text.split("\n").map((line) => line.trim());
  const reason = lines.find((line) => line.startsWith("error: "))?.slice(7);
  if (!reason) return undefined;
  const cause = lines.filter((line) => /^(?:cause|Caused by): /i.test(line)).at(-1)?.replace(/^[^:]+: /, "");
  const said = [reason, cause].filter(Boolean).join(": ").replace(/(^|[\s`'"(])\/[^\s`'")]+/g, "$1…").slice(0, 300).replace(/[.\s]+$/, "");
  return { full: false, message: `The design engine could not be installed: ${said}. If this computer is offline, connect it, then try again.` };
}
export type Fetch = (url: string, options: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Downloads the pinned uv into `folder`, checks its hash before unpacking, and returns the program's path. */
export async function fetchUv(
  folder: string,
  unpack: (archive: string, folder: string) => Promise<unknown>,
  options: { signal?: AbortSignal; fetch?: Fetch; platform?: string; arch?: string } = {},
): Promise<string> {
  const target = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
  const archive = ARCHIVES[target];
  if (!archive) throw new Error(`there is no pinned uv for ${target}`);
  const url = `https://github.com/astral-sh/uv/releases/download/${VERSION}/${archive.name}.tar.gz`;
  const limit = AbortSignal.timeout(300_000);
  const reply = await (options.fetch ?? fetch)(url, { signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit });
  if (!reply.ok) throw new Error(`the download answered HTTP ${reply.status}`);
  const bytes = Buffer.from(await reply.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== archive.sha256)
    throw new Error("the download did not match its pinned hash");
  await fs.rm(folder, { recursive: true, force: true });
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, "uv.tar.gz");
  await fs.writeFile(file, bytes, { mode: 0o600 });
  await unpack(file, folder);
  await fs.unlink(file);
  return path.join(folder, archive.name, "uv");
}
