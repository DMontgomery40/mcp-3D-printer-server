#!/usr/bin/env node
// Install the optional X2D native transport on Linux: build the helper from
// this package's source and install Bambu's networking plug-in plus the slicer
// certificates under one private directory. Every download is pinned to an
// exact version and SHA-256. `--check-update` reports newer plug-ins and
// whether their PrintParams layout still matches the helper; it never installs
// an unpinned plug-in, because a layout change would corrupt print parameters.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import JSZip from "jszip";
// The server owns the install layout; reuse it so setup and server cannot drift.
import {
  BAMBU_NATIVE_CERTIFICATES, BAMBU_NATIVE_PINNED_PLUGIN, BAMBU_NATIVE_PLUGIN_LIBRARIES, BAMBU_NATIVE_SOURCE,
  OPEN_BAMBOO_NETWORKING_PINNED, bambuNativeHomeDir, bambuNativeManagedPaths, normalizeBambuNativeProvider,
  openBambooNetworkingHomeDir, openBambooNetworkingManagedPaths, openBambooNetworkingTarget, sha256File, sha256Hex as sha256,
} from "../dist/bambu-native.js";
import { BAMBU_NETWORK_CERTIFICATES } from "../dist/bambu-network-certs.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_SCRIPT = path.join(PACKAGE_ROOT, "scripts/build-bambu-native.sh");
const MAC_PACKAGED_HELPER = path.join(PACKAGE_ROOT, "native/macos-universal/bambu-native-print");
const MAC_LOCAL_HELPER = path.join(PACKAGE_ROOT, "native/bambu-native-print");
const DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const MAX_TAR_DECOMPRESSED_BYTES = 512 * 1024 * 1024;

// Bambu Studio v02.09.02.62 declares network agent 02.09.02.50 with the same
// PrintParams layout as native/bambu-native-print.cpp. The server owns the
// version and library checksums; this adds where to download them from.
export const PINNED = Object.freeze({
  studioTag: "v02.09.02.62",
  plugin: Object.freeze({
    version: BAMBU_NATIVE_PINNED_PLUGIN.version,
    url: `https://public-cdn.bblmw.com/upgrade/studio/plugins/${BAMBU_NATIVE_PINNED_PLUGIN.version}/8c6a3bef27/linux_${BAMBU_NATIVE_PINNED_PLUGIN.version}.zip`,
    sha256: "5576503f7dded580af20dcf5c1c8d09b0ddda91be85ed7da2791e7ef042d984f",
    // The networking plug-in opens the eMMC file tunnel through libBambuSource
    // in its own directory; without it uploads fail with -4.
    members: BAMBU_NATIVE_PINNED_PLUGIN.sha256,
  }),
  certificates: Object.freeze({
    "slicer_base64.cer": "f504dc1c37bc9741b7a95198914e67f3f6f1d917b1e45eaa14b9e84eb7b51ec8",
    "printer.cer": "36f2bcee347ec7adce719b5fd350099591a4d3d0ec4e039c7019890d78e152a0",
  }),
});

const certificateUrl = (tag, name) =>
  `https://raw.githubusercontent.com/bambulab/BambuStudio/${tag}/resources/cert/${name}`;
const networkingHeaderUrl = (tag) =>
  `https://raw.githubusercontent.com/bambulab/BambuStudio/${tag}/src/slic3r/Utils/bambu_networking.hpp`;
const obnNetworkingHeaderUrl = (tag) =>
  `https://raw.githubusercontent.com/${OPEN_BAMBOO_NETWORKING_PINNED.repository}/${tag}/include/obn/bambu_networking.hpp`;

export const PINNED_OBN = OPEN_BAMBOO_NETWORKING_PINNED;

function managedPaths(home) {
  return bambuNativeManagedPaths({ ...process.env, BAMBU_NATIVE_HOME: home });
}

function obnManagedPaths(home, platform = process.platform) {
  return openBambooNetworkingManagedPaths({ ...process.env, BAMBU_OBN_HOME: home }, platform);
}

function isExecutableFile(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function bundledCertificateBytes(name) {
  const entry = BAMBU_NETWORK_CERTIFICATES[name];
  if (!entry) throw new Error(`No bundled certificate named ${name}.`);
  const buffer = Buffer.from(entry.base64, "base64");
  assertSha256(buffer, entry.sha256, name);
  return { buffer, sha256: entry.sha256 };
}

function assertSha256(buffer, expected, label) {
  const actual = sha256(buffer);
  if (actual !== expected) {
    throw new Error(`${label} checksum mismatch: expected ${expected}, got ${actual}. Nothing was installed.`);
  }
}

/** Read a response body, aborting as soon as it exceeds the limit. */
export async function readLimited(response, limit, url) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > limit) throw new Error(`Download too large (${declared} bytes): ${url}`);
  const chunks = [];
  let received = 0;
  for await (const chunk of response.body ?? []) {
    received += chunk.length;
    if (received > limit) throw new Error(`Download exceeded ${limit} bytes: ${url}`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function defaultFetchBytes(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`Download failed (${response.status} ${response.statusText}): ${url}`);
    return await readLimited(response, MAX_DOWNLOAD_BYTES, url);
  } finally {
    // Also cancels a body left unread after an oversized response.
    clearTimeout(timer);
    controller.abort();
  }
}

/** Write through a sibling temporary file so readers never see partial content. */
function writeFileAtomic(target, buffer, mode) {
  const temporary = `${target}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(temporary, buffer, { mode });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function fileMatches(file, expected) {
  try {
    return fs.statSync(file).isFile() && sha256File(file) === expected;
  } catch {
    return false;
  }
}

/** Extract exactly the pinned libraries from Bambu's archive, each verified. */
export async function extractPlugin(archive, expectedMembers) {
  const zip = await JSZip.loadAsync(archive, { checkCRC32: true });
  const extracted = new Map();
  for (const [name, expected] of Object.entries(expectedMembers)) {
    // JSZip rewrites unsafe names such as "../x" to "x"; match the raw name so
    // only a genuine top-level member is accepted.
    const matches = Object.values(zip.files)
      .filter(entry => !entry.dir && (entry.unsafeOriginalName ?? entry.name) === name);
    if (matches.length !== 1) throw new Error(`Plug-in archive must contain exactly one top-level ${name}.`);
    const member = await matches[0].async("nodebuffer");
    assertSha256(member, expected, name);
    extracted.set(name, member);
  }
  return extracted;
}

function readTarString(header, offset, length) {
  const slice = header.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? slice.length : zero).toString("utf8");
}

function readTarNumber(header, offset, length) {
  const slice = header.subarray(offset, offset + length);
  if ((slice[0] & 0x80) !== 0) {
    let value = 0n;
    for (let i = 1; i < slice.length; i++) value = (value << 8n) | BigInt(slice[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Tar entry size exceeds safe integer.");
    return Number(value);
  }
  const text = readTarString(header, offset, length).trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Malformed tar numeric field: ${JSON.stringify(text)}`);
  return parsed;
}

function parsePaxPath(data) {
  let offset = 0;
  const text = data.toString("utf8");
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, offset + len).replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0 && record.slice(0, eq) === "path") return record.slice(eq + 1);
    offset += len;
  }
  return undefined;
}

/**
 * Extract exactly the pinned libraries under `memberPrefix` from a .tar.gz
 * archive (Open Bamboo Networking release). Rejects symlinks, hardlinks, path
 * traversal, duplicates and checksum mismatches before writing anything to disk.
 */
export function extractTarGzPlugin(archive, memberPrefix, expectedMembers) {
  const tar = gunzipSync(archive, { maxOutputLength: MAX_TAR_DECOMPRESSED_BYTES });
  const wanted = new Map(Object.entries(expectedMembers).map(([name, digest]) => [`${memberPrefix}${name}`, { name, digest }]));
  const extracted = new Map();
  let offset = 0;
  let paxPath;
  let gnuLongName;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(byte => byte === 0)) break;
    const typeFlag = String.fromCharCode(header[156] || 48);
    const size = readTarNumber(header, 124, 12);
    const padded = Math.ceil(size / 512) * 512;
    if (offset + size > tar.length) throw new Error("Truncated tar.gz plug-in archive.");
    const body = tar.subarray(offset, offset + size);
    offset += padded;

    if (typeFlag === "x") {
      paxPath = parsePaxPath(body);
      continue;
    }
    if (typeFlag === "g") continue;
    if (typeFlag === "L") {
      gnuLongName = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    const rawName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = undefined;
    gnuLongName = undefined;

    const normalized = fullName.replace(/^\.\//, "");
    const target = wanted.get(normalized);
    if (!target) continue;
    if (fullName.startsWith("/") || normalized.split("/").includes("..")) {
      throw new Error(`Unsafe archive member path: ${fullName}`);
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`Plug-in archive member ${normalized} must be a regular file.`);
    }
    if (extracted.has(target.name)) {
      throw new Error(`Plug-in archive contains duplicate member ${normalized}.`);
    }
    const copy = Buffer.from(body);
    assertSha256(copy, target.digest, target.name);
    extracted.set(target.name, copy);
  }
  for (const [name] of Object.entries(expectedMembers)) {
    if (!extracted.has(name)) {
      throw new Error(`Plug-in archive must contain exactly one ${memberPrefix}${name}.`);
    }
  }
  return extracted;
}

export function assertSupportedHost(platform = process.platform, arch = process.arch, provider = "bambu") {
  const normalized = normalizeBambuNativeProvider(provider);
  if (normalized === "open-bamboo-networking") {
    if (!openBambooNetworkingTarget(platform, arch)) {
      throw new Error(`Open Bamboo Networking native setup supports macOS (arm64/x64) and Linux (x64/arm64); this host is ${platform}/${arch}.`);
    }
    return;
  }
  if (platform !== "linux") {
    throw new Error("This setup is for Linux. On macOS the npm package includes the helper: install Bambu Studio and its network plug-in, or use `--provider open-bamboo-networking`. In a source checkout or the desktop extension, run `npm run build:native`.");
  }
  // Bambu publishes its Linux networking plug-in for x86-64 only.
  if (arch !== "x64") throw new Error(`Bambu's Linux networking plug-in is only published for x86-64; this host is ${arch}. Use \`--provider open-bamboo-networking\` for ARM64 Linux.`);
}

export function buildHelper(output, { runner = execFileSync } = {}) {
  runner("/bin/sh", [BUILD_SCRIPT, "--output", output], { stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
}

/**
 * Load the installed plug-in and its tunnel library through the helper,
 * offline. Missing system libraries surface here instead of on a stop command.
 */
export function checkPlugin(paths, { runner = execFileSync } = {}) {
  try {
    runner(paths.helper, ["--check-plugin"], {
      env: { ...process.env, BAMBU_NATIVE_PLUGIN: paths.plugin }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
    });
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim();
    throw new Error(`The installed Bambu plug-in cannot be loaded on this host: ${detail}`);
  }
}

export async function installOpenBambooNetworking({
  home = openBambooNetworkingHomeDir(),
  pinned = PINNED_OBN,
  fetchBytes = defaultFetchBytes,
  build = buildHelper,
  check = checkPlugin,
  log = message => console.error(message),
  platform = process.platform,
  arch = process.arch,
  macHelperCandidates = [process.env.BAMBU_NATIVE_HELPER?.trim(), MAC_PACKAGED_HELPER, MAC_LOCAL_HELPER].filter(Boolean),
} = {}) {
  assertSupportedHost(platform, arch, "open-bamboo-networking");
  const target = openBambooNetworkingTarget(platform, arch);
  const targetPin = pinned.targets[target];
  if (!targetPin) throw new Error(`No pinned Open Bamboo Networking archive for ${target}.`);
  const paths = obnManagedPaths(home, platform);
  const pluginDirectory = path.dirname(paths.plugin);
  const directories = [path.dirname(paths.helper), pluginDirectory, paths.certDir, paths.configDir];
  if (!fs.existsSync(home)) {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
  }
  for (const directory of directories) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  let libraries = new Map();
  if (Object.entries(targetPin.members).every(([name, expected]) => fileMatches(path.join(pluginDirectory, name), expected))) {
    log(`Open Bamboo Networking ${pinned.release} (${pinned.version}, ${target}) already installed and verified.`);
  } else {
    log(`Downloading Open Bamboo Networking ${pinned.release} (${targetPin.asset})...`);
    const archive = await fetchBytes(targetPin.url);
    assertSha256(archive, targetPin.sha256, `Open Bamboo Networking archive (${targetPin.asset})`);
    libraries = extractTarGzPlugin(archive, targetPin.memberPrefix, targetPin.members);
  }

  const certificates = [];
  for (const name of BAMBU_NATIVE_CERTIFICATES) {
    const targetFile = path.join(paths.certDir, name);
    const { buffer, sha256: expected } = bundledCertificateBytes(name);
    if (fileMatches(targetFile, expected)) continue;
    certificates.push([targetFile, buffer]);
  }

  fs.rmSync(paths.receipt, { force: true });

  let helper = paths.helper;
  if (platform === "darwin") {
    const existingMacHelper = macHelperCandidates.find(isExecutableFile);
    if (existingMacHelper) {
      helper = existingMacHelper;
      log(`Using macOS native helper at ${helper}.`);
    } else {
      log("Building the macOS native helper...");
      build(helper);
      if (!fs.statSync(helper).isFile()) throw new Error(`Helper build did not produce ${helper}.`);
    }
  } else {
    log("Building the native helper...");
    build(helper);
    if (!fs.statSync(helper).isFile()) throw new Error(`Helper build did not produce ${helper}.`);
  }

  for (const [name, buffer] of libraries) writeFileAtomic(path.join(pluginDirectory, name), buffer, 0o600);
  for (const [targetFile, buffer] of certificates) writeFileAtomic(targetFile, buffer, 0o600);

  log("Checking that Open Bamboo Networking loads...");
  check({ ...paths, helper });

  const receipt = {
    provider: "open-bamboo-networking",
    repository: pinned.repository,
    license: pinned.license,
    providerRelease: pinned.release,
    abi: pinned.abi,
    pluginVersion: pinned.version,
    target,
    pluginLibraries: targetPin.members,
    helperSourceSha256: sha256File(BAMBU_NATIVE_SOURCE),
    installedAt: new Date().toISOString(),
  };
  writeFileAtomic(paths.receipt, Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`), 0o600);
  log(`Installed Open Bamboo Networking ${pinned.release} (${pinned.version}) in ${home}.`);
  if (path.resolve(home) !== path.resolve(openBambooNetworkingHomeDir())) {
    log(`Set BAMBU_OBN_HOME=${home} in the MCP server's environment so it uses this installation.`);
  }
  return {
    provider: "open-bamboo-networking",
    release: pinned.release,
    pluginVersion: pinned.version,
    target,
    home,
    helper,
    plugin: paths.plugin,
    configDir: paths.configDir,
    receipt,
  };
}

/** Report installed Open Bamboo Networking files against the pinned release; never contacts the network. */
export function verifyOpenBambooNetworking({
  home = openBambooNetworkingHomeDir(),
  pinned = PINNED_OBN,
  check = checkPlugin,
  platform = process.platform,
  arch = process.arch,
  macHelperCandidates = [process.env.BAMBU_NATIVE_HELPER?.trim(), MAC_PACKAGED_HELPER, MAC_LOCAL_HELPER].filter(Boolean),
} = {}) {
  const problems = [];
  const target = openBambooNetworkingTarget(platform, arch);
  const paths = obnManagedPaths(home, platform);
  if (!target || !pinned.targets[target]) {
    problems.push(`unsupported host ${platform}/${arch}`);
    return { ok: false, provider: "open-bamboo-networking", home, pluginVersion: pinned.version, problems };
  }
  const targetPin = pinned.targets[target];
  let helper = paths.helper;
  if (platform === "darwin") {
    const found = [...macHelperCandidates, paths.helper].find(isExecutableFile);
    if (!found) problems.push("native helper is missing (reinstall mcp-3d-printer-server or rerun setup)");
    else helper = found;
  } else {
    if (!isExecutableFile(helper)) problems.push(fs.existsSync(helper) ? `${helper} is not executable` : `${helper} is missing`);
  }
  for (const [name, expected] of Object.entries(targetPin.members)) {
    if (!fileMatches(path.join(path.dirname(paths.plugin), name), expected)) {
      problems.push(`${name} is missing or not the pinned Open Bamboo Networking ${pinned.release} (${pinned.version}) for ${target}`);
    }
  }
  for (const name of BAMBU_NATIVE_CERTIFICATES) {
    const { sha256: expected } = bundledCertificateBytes(name);
    if (!fileMatches(path.join(paths.certDir, name), expected)) problems.push(`${name} is missing or modified`);
  }
  if (!fs.statSync(paths.configDir, { throwIfNoEntry: false })?.isDirectory()) {
    problems.push(`${paths.configDir} is missing`);
  }
  try {
    const receipt = JSON.parse(fs.readFileSync(paths.receipt, "utf8"));
    if (receipt.provider !== "open-bamboo-networking") {
      problems.push("install.json is not an open-bamboo-networking receipt");
    } else if (receipt.helperSourceSha256 !== sha256File(BAMBU_NATIVE_SOURCE)) {
      problems.push("the helper was built from a different package version; rerun setup");
    }
  } catch {
    problems.push("install.json is missing or unreadable");
  }
  if (problems.length === 0) {
    try {
      check({ ...paths, helper });
    } catch (error) {
      problems.push(error.message);
    }
  }
  return { ok: problems.length === 0, provider: "open-bamboo-networking", release: pinned.release, target, home, pluginVersion: pinned.version, problems };
}

export async function checkUpdateOpenBambooNetworking({
  fetchBytes = defaultFetchBytes,
  pinned = PINNED_OBN,
  helperSource = fs.readFileSync(BAMBU_NATIVE_SOURCE, "utf8"),
} = {}) {
  const release = JSON.parse((await fetchBytes(
    `https://api.github.com/repos/${pinned.repository}/releases/latest`,
    { Accept: "application/vnd.github+json" }
  )).toString("utf8"));
  const tag = String(release.tag_name || "");
  if (!tag) throw new Error("Open Bamboo Networking releases API returned no tag_name.");
  const header = (await fetchBytes(obnNetworkingHeaderUrl(tag))).toString("utf8");
  const helperLayout = printParamsLayout(helperSource);
  // OBN guards newer PrintParams fields with #if ABI_VERSION >= 0x020400..0x020802; all are enabled for ABI 02.09.02.
  const preprocessed = header.replace(/^\s*#\s*(?:if|endif)[^\n]*$/gm, "");
  const releaseLayout = printParamsLayout(preprocessed);
  const layoutMatches = JSON.stringify(helperLayout) === JSON.stringify(releaseLayout);
  return {
    provider: "open-bamboo-networking",
    repository: pinned.repository,
    pinned: { release: pinned.release, abi: pinned.abi, plugin: pinned.version },
    latest: {
      release: tag,
      assets: Array.isArray(release.assets) ? release.assets.map(asset => asset.name) : [],
    },
    upToDate: tag === pinned.release,
    printParamsLayoutMatches: layoutMatches,
    layoutDifferences: {
      helperOnly: helperLayout.filter(member => !releaseLayout.includes(member)),
      releaseOnly: releaseLayout.filter(member => !helperLayout.includes(member)),
    },
  };
}

export async function install({
  home,
  provider = "open-bamboo-networking",
  pinned = PINNED,
  pinnedObn = PINNED_OBN,
  fetchBytes = defaultFetchBytes,
  build = buildHelper,
  check = checkPlugin,
  log = message => console.error(message),
  platform = process.platform,
  arch = process.arch,
} = {}) {
  if (normalizeBambuNativeProvider(provider) === "open-bamboo-networking") {
    return installOpenBambooNetworking({
      home: home ?? openBambooNetworkingHomeDir(),
      pinned: pinnedObn,
      fetchBytes,
      build,
      check,
      log,
      platform,
      arch,
    });
  }
  home ??= bambuNativeHomeDir();
  assertSupportedHost(platform, arch, "bambu");
  const sameNames = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (!sameNames(Object.keys(pinned.certificates), BAMBU_NATIVE_CERTIFICATES) ||
    !sameNames(Object.keys(pinned.plugin.members), BAMBU_NATIVE_PLUGIN_LIBRARIES)) {
    throw new Error("Pinned files must match the plug-in libraries and certificates the server requires.");
  }
  const paths = managedPaths(home);
  const directories = [path.dirname(paths.helper), path.dirname(paths.plugin), paths.certDir, paths.configDir];
  // Only restrict a directory this setup creates; never change an existing one.
  if (!fs.existsSync(home)) {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
  }
  for (const directory of directories) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  // Fetch and verify everything before replacing any installed file.
  const pluginDirectory = path.dirname(paths.plugin);
  let libraries = new Map();
  if (Object.entries(pinned.plugin.members).every(([name, expected]) => fileMatches(path.join(pluginDirectory, name), expected))) {
    log(`Plug-in ${pinned.plugin.version} already installed and verified.`);
  } else {
    log(`Downloading Bambu networking plug-in ${pinned.plugin.version}...`);
    const archive = await fetchBytes(pinned.plugin.url);
    assertSha256(archive, pinned.plugin.sha256, "Plug-in archive");
    libraries = await extractPlugin(archive, pinned.plugin.members);
  }
  const certificates = [];
  for (const [name, expected] of Object.entries(pinned.certificates)) {
    const target = path.join(paths.certDir, name);
    if (fileMatches(target, expected)) continue;
    log(`Downloading ${name} from Bambu Studio ${pinned.studioTag}...`);
    const buffer = await fetchBytes(certificateUrl(pinned.studioTag, name));
    assertSha256(buffer, expected, name);
    certificates.push([target, buffer]);
  }

  // Withdraw the receipt before replacing anything: until a complete, checked
  // installation is written again, the server refuses this helper.
  fs.rmSync(paths.receipt, { force: true });

  // Rebuild every time so the helper always matches this package's source.
  const helper = paths.helper;
  log("Building the native helper...");
  build(helper);
  if (!fs.statSync(helper).isFile()) throw new Error(`Helper build did not produce ${helper}.`);

  for (const [name, buffer] of libraries) writeFileAtomic(path.join(pluginDirectory, name), buffer, 0o600);
  for (const [target, buffer] of certificates) writeFileAtomic(target, buffer, 0o600);
  log("Checking that the plug-in loads...");
  check(paths);
  const receipt = {
    pluginVersion: pinned.plugin.version,
    pluginLibraries: pinned.plugin.members,
    studioTag: pinned.studioTag,
    helperSourceSha256: sha256File(BAMBU_NATIVE_SOURCE),
    installedAt: new Date().toISOString(),
  };
  writeFileAtomic(paths.receipt, Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`), 0o600);
  log(`Installed the X2D native transport in ${home}.`);
  if (path.resolve(home) !== path.resolve(bambuNativeHomeDir())) {
    log(`Set BAMBU_NATIVE_HOME=${home} in the MCP server's environment so it uses this installation.`);
  }
  return { home, helper, plugin: paths.plugin, receipt };
}

/** Report installed files against the pinned versions; never contacts the network. */
export function verify({ home, provider = "open-bamboo-networking", pinned = PINNED, pinnedObn = PINNED_OBN, check = checkPlugin, platform = process.platform, arch = process.arch } = {}) {
  if (normalizeBambuNativeProvider(provider) === "open-bamboo-networking") {
    return verifyOpenBambooNetworking({ home: home ?? openBambooNetworkingHomeDir(), pinned: pinnedObn, check, platform, arch });
  }
  home ??= bambuNativeHomeDir();
  const problems = [];
  const paths = managedPaths(home);
  const helper = paths.helper;
  try {
    if ((fs.statSync(helper).mode & 0o111) === 0) problems.push(`${helper} is not executable`);
  } catch {
    problems.push(`${helper} is missing`);
  }
  for (const [name, expected] of Object.entries(pinned.plugin.members)) {
    if (!fileMatches(path.join(path.dirname(paths.plugin), name), expected)) {
      problems.push(`${name} is missing or not the pinned ${pinned.plugin.version}`);
    }
  }
  for (const [name, expected] of Object.entries(pinned.certificates)) {
    if (!fileMatches(path.join(paths.certDir, name), expected)) problems.push(`${name} is missing or modified`);
  }
  try {
    const receipt = JSON.parse(fs.readFileSync(paths.receipt, "utf8"));
    if (receipt.helperSourceSha256 !== sha256File(BAMBU_NATIVE_SOURCE)) {
      problems.push("the helper was built from a different package version; rerun setup");
    }
  } catch {
    problems.push("install.json is missing or unreadable");
  }
  if (problems.length === 0) {
    try {
      check(paths);
    } catch (error) {
      problems.push(error.message);
    }
  }
  return { ok: problems.length === 0, home, pluginVersion: pinned.plugin.version, problems };
}

/**
 * Normalize the members of `struct PrintParams` so layout-relevant changes
 * (added, removed, reordered or retyped fields) are detected while comments
 * and default initializers are ignored.
 */
export function printParamsLayout(source) {
  const match = /struct\s+PrintParams\s*\{([\s\S]*?)\n\s*\};/.exec(source);
  if (!match) throw new Error("struct PrintParams not found");
  return match[1]
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .split(";")
    .map(member => member.replace(/\{[^}]*\}\s*$/, "").replace(/=[^]*$/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

export function agentVersion(header) {
  return /#define\s+BAMBU_NETWORK_AGENT_VERSION\s+"([0-9.]+)"/.exec(header)?.[1];
}

function studioRequestVersion(tag) {
  const match = /^v?(\d{2})\.(\d{2})\.(\d{2})\.\d{2}$/.exec(tag);
  if (!match) throw new Error(`Unexpected Bambu Studio release tag: ${tag}`);
  return `${match[1]}.${match[2]}.${match[3]}.00`;
}

export async function checkUpdate({ fetchBytes = defaultFetchBytes, pinned = PINNED, helperSource = fs.readFileSync(BAMBU_NATIVE_SOURCE, "utf8") } = {}) {
  const release = JSON.parse((await fetchBytes("https://api.github.com/repos/bambulab/BambuStudio/releases/latest",
    { Accept: "application/vnd.github+json" })).toString("utf8"));
  const tag = String(release.tag_name || "");
  const requestVersion = studioRequestVersion(tag);
  const resource = JSON.parse((await fetchBytes(
    `https://api.bambulab.com/v1/iot-service/api/slicer/resource?slicer/plugins/cloud=${requestVersion}`,
    {
      "X-BBL-Client-Type": "slicer",
      "X-BBL-Client-Name": "BambuStudio",
      "X-BBL-Client-Version": tag.replace(/^v/, ""),
      "X-BBL-OS-Type": "linux",
    }
  )).toString("utf8"));
  const offered = resource.resources?.find(entry => entry.type === "slicer/plugins/cloud");
  if (!offered?.version || !offered?.url) throw new Error("Bambu's plug-in service returned no Linux plug-in.");
  const header = (await fetchBytes(networkingHeaderUrl(tag))).toString("utf8");
  const headerAgent = agentVersion(header);
  const helperLayout = printParamsLayout(helperSource);
  const releaseLayout = printParamsLayout(header);
  const layoutMatches = JSON.stringify(helperLayout) === JSON.stringify(releaseLayout);
  return {
    pinned: { studioTag: pinned.studioTag, plugin: pinned.plugin.version },
    latest: { studioTag: tag, plugin: offered.version, url: offered.url, headerAgentVersion: headerAgent },
    upToDate: offered.version === pinned.plugin.version,
    // The header describes its own agent version; a different offered plug-in
    // is unverified even when the layout matches.
    headerMatchesOffered: headerAgent === offered.version,
    printParamsLayoutMatches: layoutMatches,
    // Members present on one side only; a pure reordering shows as a mismatch with both lists empty.
    layoutDifferences: {
      helperOnly: helperLayout.filter(member => !releaseLayout.includes(member)),
      releaseOnly: releaseLayout.filter(member => !helperLayout.includes(member)),
    },
  };
}

function usage() {
  return [
    "usage: mcp-3d-printer-server-native-setup [--provider bambu|open-bamboo-networking] [--verify | --check-update] [--home DIR]",
    "  (default)                              build the helper and install the pinned plug-in and certificates",
    "  --provider open-bamboo-networking      install ClusterM/open-bamboo-networking (AGPL-3.0) on macOS (arm64/x64) or Linux (x64/arm64)",
    "  --open-bamboo-networking, --obn        shorthand for --provider open-bamboo-networking",
    "  --verify                               check the installed files without network access",
    "  --check-update                         report newer plug-ins and helper layout compatibility",
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  let mode = "install";
  let provider = "open-bamboo-networking";
  let home;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--verify" || argument === "--check-update") {
      if (mode !== "install") throw new Error(usage());
      mode = argument.slice(2);
    } else if (argument === "--provider" && argv[index + 1] && !argv[index + 1].startsWith("-")) {
      provider = normalizeBambuNativeProvider(argv[++index]);
    } else if (argument.startsWith("--provider=")) {
      provider = normalizeBambuNativeProvider(argument.slice("--provider=".length));
    } else if (argument === "--open-bamboo-networking" || argument === "--obn") {
      provider = "open-bamboo-networking";
    } else if (argument === "--home" && argv[index + 1] && !argv[index + 1].startsWith("-")) {
      home = path.resolve(argv[++index]);
    } else if (argument === "--help" || argument === "-h") {
      console.log(usage());
      return 0;
    } else {
      throw new Error(usage());
    }
  }
  const resolvedHome = home ?? (provider === "open-bamboo-networking" ? openBambooNetworkingHomeDir() : bambuNativeHomeDir());
  if (mode === "verify") {
    const result = verify({ home: resolvedHome, provider });
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (mode === "check-update") {
    const result = provider === "open-bamboo-networking"
      ? await checkUpdateOpenBambooNetworking()
      : await checkUpdate();
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  const result = await install({ home: resolvedHome, provider });
  console.log(JSON.stringify({ status: "installed", ...result }, null, 2));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }, error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
