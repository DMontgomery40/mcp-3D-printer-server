import path from "node:path";
import type { Client, FileInfo } from "basic-ftp";
import { uploadFile } from "./ftp-upload.js";

const storageHint = "Check that the printer's SD card or USB drive is inserted, mounted, and writable. A freshly formatted drive may need a printer restart.";

function ftpCode(error: unknown, code: number): boolean {
  return (error as { code?: unknown })?.code === code ||
    (error instanceof Error && new RegExp(`^${code}\\b`).test(error.message));
}

function refusal(error: unknown, detail: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return Object.assign(new Error(`${message} ${detail}`), { cause: error, code: (error as { code?: unknown })?.code });
}

/** A failed LIST can also mean access denied. Never guess that the folder is absent. */
async function createMissingCache(client: Client, original: unknown): Promise<void> {
  let root: FileInfo[];
  try {
    root = await client.list("/");
  } catch {
    throw original;
  }
  const cache = root.find(entry => entry.name.toLowerCase() === "cache");
  if (cache) {
    if (!cache.isDirectory && !cache.isSymbolicLink) {
      throw refusal(original, `The drive has a file named ${cache.name} at the root instead of a cache/ directory.`);
    }
    throw original;
  }
  try {
    await client.send("MKD /cache");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw refusal(original, `The printer refused to create /cache (${reason}). ${storageHint}`);
  }
}

/**
 * On a fresh drive LIST /cache can fail with 550 or succeed empty before
 * STOR fails with 553. Recover once, only for a confirmed missing /cache.
 * A retry here is a file transfer only. No print command has been sent.
 */
export async function uploadBambuFile(client: Client, local: string, remote: string,
  onProgress?: (sent: number, total: number) => void): Promise<void> {
  const destination = remote.startsWith("/") ? remote : `/${remote}`;
  const directory = path.posix.dirname(destination);
  // Preserve upload_gcode's ability to create explicitly named subdirectories.
  // Address every transfer absolutely, independent of the current directory.
  if (directory !== "/" && directory !== "/cache") await client.ensureDir(directory);
  let created = false;
  let entries: FileInfo[];
  try {
    entries = await client.list(directory);
  } catch (error) {
    if (directory !== "/cache" || !ftpCode(error, 550)) throw error;
    await createMissingCache(client, error);
    created = true;
    entries = [];
  }
  const name = path.posix.basename(destination).toLowerCase();
  if (entries.some(entry => entry.name.toLowerCase() === name)) {
    throw new Error(`Refusing to overwrite existing printer file ${destination}. Choose a new filename.`);
  }
  const store = () => uploadFile(client, local, destination, { onProgress });
  try {
    await store();
  } catch (error) {
    if (!ftpCode(error, 553)) throw error;
    if (directory !== "/cache" || created) throw refusal(error, storageHint);
    try {
      await createMissingCache(client, error);
    } catch (creationError) {
      if (creationError !== error) throw creationError;
      throw refusal(error, storageHint);
    }
    try {
      await store();
    } catch (retryError) {
      if (ftpCode(retryError, 553)) throw refusal(retryError, storageHint);
      throw retryError;
    }
  }
}
