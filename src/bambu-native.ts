import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrinterRefusal } from "./refusal.js";

const BAMBU_NATIVE_SIGNED_ERROR_MESSAGE =
  "Bambu's networking plug-in refused to sign the local command (result=-26, BAMBU_NETWORK_SIGNED_ERROR) because the native helper is not signed by Bambu Lab. " +
  "The command was not sent to the printer. On macOS, native printing requires LAN Only Mode and Developer Mode on the printer (Settings → WLAN; Bambu Cloud and Bambu Handy stop working while LAN Only Mode is on). " +
  'To keep Bambu Cloud and Handy active, send the sliced 3MF from Bambu Studio or Bambu Connect (connection_mode: "bambu_connect") instead.';

export type BambuNativeProvider = "bambu" | "open-bamboo-networking";
export const BAMBU_NATIVE_PROVIDERS: readonly BambuNativeProvider[] = ["bambu", "open-bamboo-networking"];

export function normalizeBambuNativeProvider(value?: string): BambuNativeProvider {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (!normalized || normalized === "bambu") return "bambu";
  if (normalized === "open-bamboo-networking" || normalized === "open_bamboo_networking" || normalized === "obn") {
    return "open-bamboo-networking";
  }
  throw new Error(`Unsupported BAMBU_NATIVE_PROVIDER: "${value}". Use "bambu" or "open-bamboo-networking".`);
}

export function effectiveNativeProvider(explicit?: BambuNativeProvider, env: NodeJS.ProcessEnv = process.env): BambuNativeProvider {
  return explicit ?? normalizeBambuNativeProvider(env.BAMBU_NATIVE_PROVIDER);
}

// Signed Studio commands on P1S 01.10 accept string sequence IDs in [20000, 29999].
let nativeControlSequence = 19_999;
export function nextNativeControlSequence(): string {
  return String(nativeControlSequence = nativeControlSequence >= 29_999 ? 20_000 : nativeControlSequence + 1);
}

export type BambuNativePrintOptions = {
  host: string;
  serial: string;
  token: string;
  filePath: string;
  remoteName?: string;
  projectName: string;
  presetName: string;
  plateIndex: number;
  bedType: string;
  useAMS: boolean;
  amsMapping?: string;
  amsMapping2?: string;
  amsMappingInfo?: string;
  nozzleMapping?: string;
  nozzlesInfo?: string;
  bedLeveling?: boolean;
  flowCalibration?: boolean;
  vibrationCalibration?: boolean;
  layerInspect?: boolean;
  /** Bambu Studio's PrintParams auto_* values (0 off, 1 on, 2 auto) and extruder_cali_manual_mode. */
  autoBedLeveling?: number;
  autoFlowCali?: number;
  autoOffsetCali?: number;
  extruderCaliManualMode?: number;
  timelapse?: boolean;
  /** true: the SD card or USB stick; false: internal storage (eMMC); unset: BAMBU_NATIVE_TRY_EMMC_PRINT or internal. Reported as the requested storage. */
  externalStorage?: boolean;
};

export type BambuNativeControlOptions = {
  host: string;
  serial: string;
  token: string;
  messageJson: string;
  qos?: number;
  flag?: number;
};

type NativeHelperResult = {
  resultCode: number;
  signal: NodeJS.Signals | null;
  authorizedAttempts: number;
  updates: string[];
  stderr: string;
};

export type BambuNativeUpdateCallback = (line: string) => void;

export type BambuNativeExecution = {
  signal?: AbortSignal;
  /** Recheck the shared stop/heater-off generation while the helper runs. */
  assertActive?: () => void;
  /** Read and validate fresh printer state immediately before each guarded dispatch. */
  beforeDispatch?: () => Promise<void>;
  /** Which networking plug-in provider to load (defaults to BAMBU_NATIVE_PROVIDER, else "bambu"). */
  provider?: BambuNativeProvider;
};

export type BambuNativeFanCommand = {
  fan: "part" | "auxiliary" | "right_auxiliary" | "chamber";
  fanIndex: 1 | 2 | 3 | 10;
  requestedSpeed: number;
  speed: number;
  messageJson: string;
};

export type BambuNativeTemperatureCommand = {
  component: "bed" | "nozzle";
  requestedTemperature: number;
  temperature: number;
  messageJson: string;
};

function firstExistingExecutable(candidates: string[]): string | undefined {
  return candidates.find((candidate) => {
    try {
      const stat = fs.statSync(candidate);
      return stat.isFile() && (stat.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  });
}

/**
 * Hosts for which the native helper and Bambu's networking plug-in exist.
 * Bambu publishes its Linux plug-in for x86-64 only.
 */
export function isBambuNativePlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): boolean {
  return platform === "darwin" || (platform === "linux" && arch === "x64");
}

/**
 * Private directory used by `bambu-printer-mcp-native-setup` on Linux. Mirrors
 * nativeHomeDir() in native/bambu-native-print.cpp: empty values count as unset.
 */
export function bambuNativeHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BAMBU_NATIVE_HOME) return env.BAMBU_NATIVE_HOME;
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
  return path.join(configHome, "mcp-3d-printer-server", "bambu-native");
}

export const BAMBU_NATIVE_CERTIFICATES = ["slicer_base64.cer", "printer.cer"] as const;
/**
 * The networking plug-in followed by the library it loads from its own
 * directory for the eMMC file tunnel; without it uploads fail with -4.
 */
export const BAMBU_NATIVE_PLUGIN_LIBRARIES = ["libbambu_networking.so", "libBambuSource.so"] as const;

/**
 * The pinned Linux plug-in build whose PrintParams layout matches the helper
 * (Bambu Studio v02.09.02.62, network agent 02.09.02.50). The setup installs
 * exactly these files and the server refuses anything else.
 */
export const BAMBU_NATIVE_PINNED_PLUGIN = Object.freeze({
  version: "02.09.02.50",
  sha256: Object.freeze({
    "libbambu_networking.so": "45321484b612e493296c92236062fec2326c3d4a92cc3d089df26a685fe0eadb",
    "libBambuSource.so": "4e05f16fa02740fd12f0040b9efc3e70d43446c7a1a877c6a3926ef0758ca7db",
  } as Record<(typeof BAMBU_NATIVE_PLUGIN_LIBRARIES)[number], string>),
});

export type OpenBambooNetworkingTarget = "linux-x64" | "linux-arm64" | "darwin-arm64" | "darwin-x64";

export type OpenBambooNetworkingTargetPin = Readonly<{
  asset: string;
  url: string;
  sha256: string;
  memberPrefix: string;
  members: Readonly<Record<string, string>>;
}>;

/**
 * Pinned ClusterM/open-bamboo-networking release (AGPL-3.0, ABI 02.09.02.99 —
 * exact 46-field PrintParams parity with native/bambu-native-print.cpp).
 * Downloaded separately into the user's private config folder by setup; never
 * bundled into this GPL-2.0 package.
 */
export const OPEN_BAMBOO_NETWORKING_PINNED = Object.freeze({
  repository: "ClusterM/open-bamboo-networking",
  license: "AGPL-3.0",
  release: "v2.4.1",
  abi: "02.09.02",
  version: "02.09.02.99",
  fuluAbi: "02.05.02",
  targets: Object.freeze({
    "linux-x64": Object.freeze({
      asset: "obn-linux-x64.tar.gz",
      url: "https://github.com/ClusterM/open-bamboo-networking/releases/download/v2.4.1/obn-linux-x64.tar.gz",
      sha256: "c1c78d2c74fa2530779606d410729d740e775fd4f2f45d6719fc082ea7c632ef",
      memberPrefix: "obn-linux-x64/lib/v02.09.02/",
      members: Object.freeze({
        "libbambu_networking.so": "e3592f22009df9c7f7fa7d219ab3b0819f8db4bd31b2313dafc6c7b626427706",
        "libBambuSource.so": "cd1190d6ec7928d57797002b2fd2033bb14dca43644737afbf0418f09253670b",
      }),
    }),
    "linux-arm64": Object.freeze({
      asset: "obn-linux-aarch64.tar.gz",
      url: "https://github.com/ClusterM/open-bamboo-networking/releases/download/v2.4.1/obn-linux-aarch64.tar.gz",
      sha256: "ef92a0baa23ce86bbb5e56f9da32f0815b5c170dbddb071d7a854962dbde2984",
      memberPrefix: "obn-linux-aarch64/lib/v02.09.02/",
      members: Object.freeze({
        "libbambu_networking.so": "e07344fb61fb034a41be68bf7dbff277460c53dd5613b14964a1cf50c593ee81",
        "libBambuSource.so": "af05b2742ae7d98d6199812bd4cf0d4de0a51d53c8fd74b268f1465368ce134b",
      }),
    }),
    "darwin-arm64": Object.freeze({
      asset: "obn-macos-arm64.tar.gz",
      url: "https://github.com/ClusterM/open-bamboo-networking/releases/download/v2.4.1/obn-macos-arm64.tar.gz",
      sha256: "c5e0236aa491d719fa2414facb158453efd7d48963f963c928705e9c7b2f4049",
      memberPrefix: "obn-macos-arm64/lib/v02.09.02/",
      members: Object.freeze({
        "libbambu_networking.dylib": "7b84df1e3589d10a72822549e350611f21a1e642089cc622abfcf9a63408acfd",
        "libBambuSource.dylib": "738bb35ac4a90751b338b6f0d7faf4fd953c71ec0f82c58c66588b63163774b9",
      }),
    }),
    "darwin-x64": Object.freeze({
      asset: "obn-macos-x64.tar.gz",
      url: "https://github.com/ClusterM/open-bamboo-networking/releases/download/v2.4.1/obn-macos-x64.tar.gz",
      sha256: "040fef654499d082ab39dcc446ebaf51271b040ec0fa5825c6df3eeec1c4b337",
      memberPrefix: "obn-macos-x64/lib/v02.09.02/",
      members: Object.freeze({
        "libbambu_networking.dylib": "43d0f1c57d241f9cdc26e3aadd063a8132dd41dcfedcf17facf955cb086c4482",
        "libBambuSource.dylib": "f0a77b7c125e90184e4aba9dba88a5afa2fa29a83a3b600cd0c047fc7fc55bbd",
      }),
    }),
  } as Record<OpenBambooNetworkingTarget, OpenBambooNetworkingTargetPin>),
});

export function openBambooNetworkingTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): OpenBambooNetworkingTarget | undefined {
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  return undefined;
}

export function isOpenBambooNetworkingPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): boolean {
  return openBambooNetworkingTarget(platform, arch) !== undefined;
}

export function openBambooNetworkingPluginLibraries(
  platform: NodeJS.Platform = process.platform
): readonly [string, string] {
  return platform === "darwin"
    ? ["libbambu_networking.dylib", "libBambuSource.dylib"]
    : ["libbambu_networking.so", "libBambuSource.so"];
}

export function openBambooNetworkingHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BAMBU_OBN_HOME) return env.BAMBU_OBN_HOME;
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
  return path.join(configHome, "mcp-3d-printer-server", "open-bamboo-networking");
}

export function openBambooNetworkingManagedPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
) {
  const home = openBambooNetworkingHomeDir(env);
  const [pluginName, sourceName] = openBambooNetworkingPluginLibraries(platform);
  return {
    home,
    helper: path.join(home, "bin", "bambu-native-print"),
    plugin: path.join(home, "plugins", pluginName),
    sourceLibrary: path.join(home, "plugins", sourceName),
    certDir: path.join(home, "cert"),
    configDir: path.join(home, "config"),
    receipt: path.join(home, "install.json"),
  };
}

/** Layout shared by the Linux setup script, the server and the helper's environment. */
export function bambuNativeManagedPaths(env: NodeJS.ProcessEnv = process.env) {
  const home = bambuNativeHomeDir(env);
  return {
    home,
    helper: path.join(home, "bin", "bambu-native-print"),
    plugin: path.join(home, "plugins", BAMBU_NATIVE_PLUGIN_LIBRARIES[0]),
    certDir: path.join(home, "cert"),
    configDir: path.join(home, "config"),
    receipt: path.join(home, "install.json"),
  };
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BAMBU_NATIVE_SOURCE = path.join(PACKAGE_ROOT, "native", "bambu-native-print.cpp");

/** The universal helper macOS CI builds for the npm package. A local build:native writes MAC_LOCAL_HELPER instead. */
const MAC_PACKAGED_HELPER = path.join(PACKAGE_ROOT, "native", "macos-universal", "bambu-native-print");
const MAC_LOCAL_HELPER = path.join(PACKAGE_ROOT, "native", "bambu-native-print");

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256File(file: string): string {
  return sha256Hex(fs.readFileSync(file));
}

let nativeSourceSha256: string | undefined;
/** The packaged helper source never changes while the server runs. */
function packagedHelperSha256(): string {
  nativeSourceSha256 ??= sha256File(BAMBU_NATIVE_SOURCE);
  return nativeSourceSha256;
}

function packageVersion(): string {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version || "");
  } catch {
    return "";
  }
}

/**
 * Name the setup from this server's own version, whose helper source it
 * accepts, and its own install directory when that is not the default.
 */
export function bambuNativeSetupCommand(version = packageVersion(), env: NodeJS.ProcessEnv = process.env): string {
  const home = bambuNativeHomeDir(env);
  const defaultHome = bambuNativeHomeDir({ HOME: env.HOME });
  const homeOption = home === defaultHome ? "" : ` --home ${JSON.stringify(home)}`;
  return `npx -y -p mcp-3d-printer-server${version ? `@${version}` : ""} mcp-3d-printer-server-native-setup${homeOption}`;
}

export function openBambooNetworkingSetupCommand(version = packageVersion(), env: NodeJS.ProcessEnv = process.env): string {
  const home = openBambooNetworkingHomeDir(env);
  const defaultHome = openBambooNetworkingHomeDir({ HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME });
  const homeOption = home === defaultHome ? "" : ` --home ${JSON.stringify(home)}`;
  return `npx -y -p mcp-3d-printer-server${version ? `@${version}` : ""} mcp-3d-printer-server-native-setup --provider open-bamboo-networking${homeOption}`;
}

const linuxSetupHint = () =>
  `Run \`${bambuNativeSetupCommand()}\` to build the helper and install the pinned networking plug-in.`;

const obnSetupHint = () =>
  `Run \`${openBambooNetworkingSetupCommand()}\` to install Open Bamboo Networking (${OPEN_BAMBOO_NETWORKING_PINNED.release}, ABI ${OPEN_BAMBOO_NETWORKING_PINNED.abi}).`;

type NativeInstall = { helper: string; env: Record<string, string> };

const verifiedLibraries = new Map<string, string>();
/** Hash a plug-in library once per file version; it is ~16 MB. */
function libraryMatches(file: string, expected: string): boolean {
  const stat = fs.statSync(file);
  const key = `${fs.realpathSync(file)}\n${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  let digest = verifiedLibraries.get(key);
  if (!digest) {
    digest = sha256File(file);
    verifiedLibraries.set(key, digest);
  }
  return digest === expected;
}

function samePath(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function isRegularFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Studio's own plug-in, settings folder and certificates on macOS; each has a setting that replaces it. Mirrors the
 * defaults in native/bambu-native-print.cpp, including its preference for an installed Bambu Connect's plug-in.
 */
export function bambuNativeMacPaths(env: NodeJS.ProcessEnv = process.env, isFile: (file: string) => boolean = isRegularFile) {
  const studio = path.posix.join(env.HOME || os.homedir(), "Library/Application Support/BambuStudio");
  const connectPlugin = "/Applications/Bambu Connect.app/Contents/Resources/app.asar.unpacked/plugins/plugins-mac/libbambu_networking.dylib";
  return {
    plugin: env.BAMBU_NATIVE_PLUGIN || (isFile(connectPlugin) ? connectPlugin : path.posix.join(studio, "plugins/libbambu_networking.dylib")),
    configDir: env.BAMBU_NATIVE_CONFIG_DIR || studio,
    certDir: env.BAMBU_NATIVE_CERT_DIR || "/Applications/BambuStudio.app/Contents/Resources/cert",
    certFile: env.BAMBU_NATIVE_CERT_FILE || BAMBU_NATIVE_CERTIFICATES[0],
  };
}

/**
 * `sendsFile`: a print or upload needs every piece in place before it starts. Controls are only told where the files
 * should be, because on macOS a stop or heater-off has no other route to take. The helper itself checks the version of
 * the plug-in it loads (native/bambu-native-mac.cpp).
 */
function resolveMacInstall(sendsFile: boolean): NativeInstall {
  const configured = process.env.BAMBU_NATIVE_HELPER?.trim();
  const helper = firstExistingExecutable([configured, MAC_PACKAGED_HELPER, MAC_LOCAL_HELPER].filter((value): value is string => Boolean(value)));
  if (sendsFile && configured && helper !== configured) {
    throw new Error(`BAMBU_NATIVE_HELPER is ${configured}, which is not an executable file. Correct it, or remove it to use this package's own helper.`);
  }
  if (!helper) {
    throw new Error("The native helper is missing from this copy of mcp-3d-printer-server. Reinstall the npm package. " +
      "In a source checkout or the desktop extension, run `npm run build:native` in its directory.");
  }
  const { plugin, configDir, certDir, certFile } = bambuNativeMacPaths();
  if (sendsFile) {
    if (!isRegularFile(plugin)) {
      throw new Error(`Bambu's networking plug-in is not installed at ${plugin}. Install Bambu Studio and its network plug-in, or set BAMBU_NATIVE_PLUGIN.`);
    }
    for (const certificate of new Set([certFile, ...BAMBU_NATIVE_CERTIFICATES.slice(1)])) {
      if (!isRegularFile(path.join(certDir, certificate))) {
        throw new Error(`Bambu certificate ${certificate} is missing from ${certDir}. Install Bambu Studio in Applications, or set BAMBU_NATIVE_CERT_DIR.`);
      }
    }
    // The plug-in aborts when the folder it logs to does not exist.
    if (!fs.statSync(configDir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Bambu Studio's settings folder ${configDir} does not exist. Open Bambu Studio once, or set BAMBU_NATIVE_CONFIG_DIR.`);
    }
  }
  return { helper, env: { BAMBU_NATIVE_PLUGIN: plugin, BAMBU_NATIVE_CERT_DIR: certDir, BAMBU_NATIVE_CONFIG_DIR: configDir } };
}

/**
 * Check whether the user supplied their own Bambu slicer credentials for OBN
 * Option B (non-Developer Mode signed commands). Only checks file presence;
 * never reads or exposes private key material.
 */
export function hasOpenBambooNetworkingSlicerCredentials(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  const configDir = env.BAMBU_OBN_CONFIG_DIR?.trim() || openBambooNetworkingManagedPaths(env, platform).configDir;
  const defaults = {
    slicer_cert_pem: path.join(configDir, "slicer_cert.pem"),
    slicer_key_pem: path.join(configDir, "slicer_key.pem"),
    slicer_crl_pem: path.join(configDir, "slicer_crl.pem"),
  };
  const paths = { ...defaults };
  const confPath = path.join(configDir, "obn.conf");
  try {
    if (isRegularFile(confPath)) {
      const content = fs.readFileSync(confPath, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        const value = line.slice(eq + 1).trim();
        if (!value) continue;
        if (key === "slicer_cert_pem" || key === "slicer_key_pem" || key === "slicer_crl_pem") {
          paths[key] = path.isAbsolute(value) ? value : path.join(configDir, value);
        }
      }
    }
  } catch {
    // Ignore unreadable obn.conf; fall back to default paths.
  }
  return Object.values(paths).every((file) => isRegularFile(file));
}

function resolveOpenBambooNetworkingHelper(managedHelper: string, managedReceipt: string): string {
  const configured = process.env.BAMBU_NATIVE_HELPER?.trim();
  if (configured) {
    if (!firstExistingExecutable([configured])) {
      throw new Error(`BAMBU_NATIVE_HELPER is ${configured}, which is not an executable file. Correct it, or remove it to use the managed helper.`);
    }
    return configured;
  }
  const candidates = process.platform === "darwin"
    ? [MAC_PACKAGED_HELPER, MAC_LOCAL_HELPER, managedHelper]
    : [managedHelper];
  const helper = firstExistingExecutable(candidates);
  if (!helper) {
    throw new Error(`Open Bamboo Networking native helper is not installed. ${obnSetupHint()} Alternatively set BAMBU_NATIVE_HELPER.`);
  }
  if (samePath(helper, managedHelper)) {
    let built: unknown;
    try {
      built = JSON.parse(fs.readFileSync(managedReceipt, "utf8")).helperSourceSha256;
    } catch {
      built = undefined;
    }
    if (built !== packagedHelperSha256()) {
      throw new Error(`The installed Open Bamboo Networking helper was built from a different mcp-3d-printer-server version. ${obnSetupHint()}`);
    }
  }
  return helper;
}

/**
 * Resolve a complete Open Bamboo Networking installation (ClusterM/open-bamboo-networking).
 * Supports macOS (arm64, x64) and Linux (x64, arm64). Never falls back to Bambu's closed-source
 * plug-in. Verifies SHA-256 of both libraries against OPEN_BAMBOO_NETWORKING_PINNED unless
 * BAMBU_NATIVE_ALLOW_UNPINNED_PLUGIN=1 is explicitly set.
 */
export function resolveOpenBambooNetworkingInstall(sendsFile = true): NativeInstall {
  const target = openBambooNetworkingTarget();
  if (!target) {
    throw new Error(`Open Bamboo Networking native transport requires macOS (arm64/x64) or Linux (x64/arm64); this host is ${process.platform}/${process.arch}.`);
  }
  const pin = OPEN_BAMBOO_NETWORKING_PINNED.targets[target];
  const managed = openBambooNetworkingManagedPaths();
  const helper = resolveOpenBambooNetworkingHelper(managed.helper, managed.receipt);
  const plugin = process.env.BAMBU_OBN_PLUGIN?.trim() || managed.plugin;
  const certDir = process.env.BAMBU_OBN_CERT_DIR?.trim() || managed.certDir;
  const configDir = process.env.BAMBU_OBN_CONFIG_DIR?.trim() || managed.configDir;
  const certFile = process.env.BAMBU_NATIVE_CERT_FILE?.trim() || BAMBU_NATIVE_CERTIFICATES[0];
  const [pluginName, sourceName] = openBambooNetworkingPluginLibraries();

  if (sendsFile || !isRegularFile(plugin)) {
    if (!isRegularFile(plugin)) {
      throw new Error(`Open Bamboo Networking plug-in is not installed at ${plugin}. ${obnSetupHint()}`);
    }
  }
  const sourcePath = path.join(path.dirname(plugin), sourceName);
  if (!isRegularFile(sourcePath)) {
    throw new Error(`Open Bamboo Networking library ${sourceName} is missing beside ${plugin}. ${obnSetupHint()}`);
  }
  if (process.env.BAMBU_NATIVE_ALLOW_UNPINNED_PLUGIN !== "1") {
    const files: Array<[string, string]> = [
      [plugin, pin.members[pluginName]],
      [sourcePath, pin.members[sourceName]],
    ];
    for (const [file, expected] of files) {
      if (!libraryMatches(file, expected)) {
        throw new Error(`${file} is not the pinned Open Bamboo Networking ${OPEN_BAMBOO_NETWORKING_PINNED.release} (${OPEN_BAMBOO_NETWORKING_PINNED.version}) build for ${target}. ${obnSetupHint()}`);
      }
    }
  }
  for (const certificate of new Set([certFile, ...BAMBU_NATIVE_CERTIFICATES.slice(1)])) {
    if (!isRegularFile(path.join(certDir, certificate))) {
      throw new Error(`Bambu certificate ${certificate} is missing from ${certDir}. ${obnSetupHint()}`);
    }
  }
  if (!fs.statSync(configDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Open Bamboo Networking config folder ${configDir} does not exist. ${obnSetupHint()}`);
  }
  return {
    helper,
    env: { BAMBU_NATIVE_PLUGIN: plugin, BAMBU_NATIVE_CERT_DIR: certDir, BAMBU_NATIVE_CONFIG_DIR: configDir },
  };
}

export function assertOpenBambooNetworkingAvailable(): void {
  resolveOpenBambooNetworkingInstall(true);
}

export function openBambooNetworkingUnavailableReason(): string | undefined {
  try {
    resolveOpenBambooNetworkingInstall(true);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function openBambooNetworkingAvailable(): boolean {
  return openBambooNetworkingUnavailableReason() === undefined;
}

/**
 * Concise, human-readable availability for `counterpart_print_route` (fits well inside
 * Counterpart's route option schema and avoids exposing raw local filesystem paths).
 */
export function openBambooNetworkingRouteAvailability(): { available: boolean; canSetUp?: boolean; reason?: string } {
  const detailed = openBambooNetworkingUnavailableReason();
  if (detailed === undefined) return { available: true };
  const target = openBambooNetworkingTarget();
  if (!target) {
    return {
      available: false,
      canSetUp: false,
      reason: `Requires macOS (Apple Silicon/Intel) or Linux (x86-64/ARM64); this computer is ${process.platform}/${process.arch}.`,
    };
  }
  const configuredHelper = process.env.BAMBU_NATIVE_HELPER?.trim();
  if (configuredHelper && !firstExistingExecutable([configuredHelper])) {
    return {
      available: false,
      canSetUp: false,
      reason: "Configured BAMBU_NATIVE_HELPER is not executable. Fix or unset it first.",
    };
  }
  return {
    available: false,
    canSetUp: true,
    reason: "Not set up yet. Set up Open Bamboo Networking to use the open-source networking library.",
  };
}

/**
 * Run this package's own `setup-bambu-native.mjs --provider open-bamboo-networking` installer
 * out of process (so the MCP event loop stays responsive during download and helper compilation),
 * then verify the installed SHA-256-pinned libraries and helper.
 */
export async function setupOpenBambooNetworking(timeoutMs = 180_000): Promise<void> {
  const availability = openBambooNetworkingRouteAvailability();
  if (availability.available) return;
  if (!availability.canSetUp) {
    throw new Error(availability.reason ?? "Open Bamboo Networking cannot be set up on this computer.");
  }
  const scriptPath = fileURLToPath(new URL("../scripts/setup-bambu-native.mjs", import.meta.url));
  if (!isRegularFile(scriptPath)) {
    throw new Error("Open Bamboo Networking setup script is missing from this installation.");
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, "--provider", "open-bamboo-networking"], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    let settled = false;
    const append = (current: string, chunk: Buffer) => {
      const next = current + chunk.toString("utf8");
      return next.length > 32_768 ? next.slice(-32_768) : next;
    };
    child.stdout?.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      reject(new Error(`Open Bamboo Networking setup timed out after ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Could not start Open Bamboo Networking setup: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const lines = `${stderr}\n${stdout}`.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const detail = lines.at(-1);
      reject(new Error(detail || `Open Bamboo Networking setup failed (${signal ? `signal ${signal}` : `exit ${code}`}).`));
    });
  });
  assertOpenBambooNetworkingAvailable();
}

export function getOpenBambooNetworkingStatus(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const target = openBambooNetworkingTarget();
  const managed = openBambooNetworkingManagedPaths(env);
  const plugin = env.BAMBU_OBN_PLUGIN?.trim() || managed.plugin;
  const certDir = env.BAMBU_OBN_CERT_DIR?.trim() || managed.certDir;
  const configDir = env.BAMBU_OBN_CONFIG_DIR?.trim() || managed.configDir;
  const reason = openBambooNetworkingUnavailableReason();
  const hasSlicerCredentials = hasOpenBambooNetworkingSlicerCredentials(env);
  const obnConfPath = path.join(configDir, "obn.conf");
  return {
    provider: "open-bamboo-networking",
    repository: `https://github.com/${OPEN_BAMBOO_NETWORKING_PINNED.repository}`,
    license: OPEN_BAMBOO_NETWORKING_PINNED.license,
    pinnedRelease: OPEN_BAMBOO_NETWORKING_PINNED.release,
    abi: OPEN_BAMBOO_NETWORKING_PINNED.abi,
    pluginVersion: OPEN_BAMBOO_NETWORKING_PINNED.version,
    platform: process.platform,
    arch: process.arch,
    target: target ?? null,
    supported: target !== undefined,
    available: reason === undefined,
    ...(reason ? { reason } : {}),
    paths: {
      home: managed.home,
      plugin,
      certDir,
      configDir,
      obnConf: obnConfPath,
      obnConfExists: isRegularFile(obnConfPath),
    },
    slicerCredentialsConfigured: hasSlicerCredentials,
    setupCommand: openBambooNetworkingSetupCommand(undefined, env),
    note: reason
      ? "Install Open Bamboo Networking with the setupCommand, then choose route \"open_bamboo_networking\" (or connection_mode: \"open_bamboo_networking\"). Works in LAN Only + Developer Mode with zero Bambu binaries, or with user-supplied slicer credentials in obn.conf."
      : hasSlicerCredentials
        ? "Open Bamboo Networking is installed and user-supplied slicer credentials were detected in its config directory."
        : "Open Bamboo Networking is installed and ready for LAN Only + Developer Mode. For non-Developer Mode, supply your own slicer_cert.pem, slicer_key.pem, and slicer_crl.pem in the config directory (see docs/OPEN-BAMBOO-NETWORKING.md).",
  };
}

export async function checkOpenBambooNetworkingPlugin(execution: Pick<BambuNativeExecution, "signal"> = {}): Promise<Record<string, unknown>> {
  const result = await runNativeHelper(
    "--check-plugin",
    { ...process.env },
    20_000,
    undefined,
    { ...execution, provider: "open-bamboo-networking" }
  );
  if (result.resultCode !== 0) {
    throw new Error(`Open Bamboo Networking plug-in check failed (${result.resultCode}): ${result.updates.join(" | ") || tail(result.stderr, 500)}`);
  }
  return {
    status: "ok",
    provider: "open-bamboo-networking",
    updates: result.updates,
    ...(result.stderr.trim() ? { banner: result.stderr.trim().split(/\r?\n/)[0] } : {}),
  };
}

/**
 * Resolve a complete native installation. On Linux the helper, the pinned
 * plug-in and both certificates must be present before any native route is
 * chosen, and their resolved paths are handed to the helper so server and
 * helper can never disagree about which plug-in is loaded.
 */
function resolveNativeInstall(sendsFile = true, provider: BambuNativeProvider = effectiveNativeProvider()): NativeInstall {
  if (provider === "open-bamboo-networking") return resolveOpenBambooNetworkingInstall(sendsFile);
  if (!isBambuNativePlatform()) {
    throw new Error("Bambu native transport requires macOS or x86-64 Linux and Bambu's networking plug-in.");
  }
  if (process.platform === "darwin") return resolveMacInstall(sendsFile);

  const helper = resolveLinuxHelper();
  const managed = bambuNativeManagedPaths();
  const plugin = process.env.BAMBU_NATIVE_PLUGIN || managed.plugin;
  const certDir = process.env.BAMBU_NATIVE_CERT_DIR || managed.certDir;
  const configDir = process.env.BAMBU_NATIVE_CONFIG_DIR || managed.configDir;
  const certFile = process.env.BAMBU_NATIVE_CERT_FILE || BAMBU_NATIVE_CERTIFICATES[0];
  if (!isRegularFile(plugin)) {
    throw new Error(`Bambu networking plug-in is not installed at ${plugin}. ${linuxSetupHint()}`);
  }
  for (const library of BAMBU_NATIVE_PLUGIN_LIBRARIES.slice(1)) {
    if (!isRegularFile(path.join(path.dirname(plugin), library))) {
      throw new Error(`Bambu networking library ${library} is missing beside ${plugin}. ${linuxSetupHint()}`);
    }
  }
  // A different plug-in build can change the PrintParams layout passed by
  // value to start_local_print. Only an explicit trusted opt-in skips this.
  if (process.env.BAMBU_NATIVE_ALLOW_UNPINNED_PLUGIN !== "1") {
    const files: Array<[string, string]> = [
      [plugin, BAMBU_NATIVE_PINNED_PLUGIN.sha256[BAMBU_NATIVE_PLUGIN_LIBRARIES[0]]],
      ...BAMBU_NATIVE_PLUGIN_LIBRARIES.slice(1).map(library =>
        [path.join(path.dirname(plugin), library), BAMBU_NATIVE_PINNED_PLUGIN.sha256[library]] as [string, string]),
    ];
    for (const [file, expected] of files) {
      if (!libraryMatches(file, expected)) {
        throw new Error(`${file} is not the pinned Bambu plug-in ${BAMBU_NATIVE_PINNED_PLUGIN.version}. ${linuxSetupHint()}`);
      }
    }
  }
  for (const certificate of new Set([certFile, ...BAMBU_NATIVE_CERTIFICATES.slice(1)])) {
    if (!isRegularFile(path.join(certDir, certificate))) {
      throw new Error(`Bambu certificate ${certificate} is missing from ${certDir}. ${linuxSetupHint()}`);
    }
  }
  if (samePath(helper, managed.helper)) {
    // A setup run from another package version builds a different helper.
    let built: unknown;
    try {
      built = JSON.parse(fs.readFileSync(managed.receipt, "utf8")).helperSourceSha256;
    } catch {
      built = undefined;
    }
    if (built !== packagedHelperSha256()) {
      throw new Error(`The installed native helper was built from a different mcp-3d-printer-server version. ${linuxSetupHint()}`);
    }
  }
  return {
    helper,
    env: { BAMBU_NATIVE_PLUGIN: plugin, BAMBU_NATIVE_CERT_DIR: certDir, BAMBU_NATIVE_CONFIG_DIR: configDir },
  };
}

export function assertBambuNativeAvailable(provider?: BambuNativeProvider): void {
  resolveNativeInstall(true, effectiveNativeProvider(provider));
}

/**
 * True when X2D controls should use the native route. macOS keeps its
 * unconditional routing. Linux opts in only with a complete installation, so
 * stop, pause and heater-off keep their MQTT route otherwise.
 */
export function bambuNativeControlsAvailable(): boolean {
  return bambuNativeUnavailableReason() === undefined;
}

/** Why native X2D controls are not used on this host, or undefined when they are. */
export function bambuNativeUnavailableReason(): string | undefined {
  if (effectiveNativeProvider() === "open-bamboo-networking") return openBambooNetworkingUnavailableReason();
  if (process.platform === "darwin") return undefined;
  if (process.platform !== "linux") return "Native X2D controls require macOS or x86-64 Linux.";
  try {
    resolveNativeInstall();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function resolveLinuxHelper(): string {
  const configured = process.env.BAMBU_NATIVE_HELPER?.trim();
  if (configured) {
    if (!firstExistingExecutable([configured])) {
      throw new Error(`BAMBU_NATIVE_HELPER is ${configured}, which is not an executable file. Correct it, or remove it to use the managed helper.`);
    }
    return configured;
  }
  // Linux uses only the setup-managed helper, whose receipt proves it matches
  // this package; a package-local build could be stale after an update.
  const helper = firstExistingExecutable([bambuNativeManagedPaths().helper]);
  if (!helper) {
    throw new Error(`Bambu native helper is not installed. ${linuxSetupHint()} Alternatively set BAMBU_NATIVE_HELPER.`);
  }
  return helper;
}

function boolEnv(value: boolean | undefined, fallback: boolean): string {
  return String(value === undefined ? fallback : value);
}

function tail(value: string, maxLength = 4000): string {
  return value.length > maxLength ? value.slice(-maxLength) : value;
}

type ActiveHelper = { serial: string; interrupt: () => void; closed: Promise<void>; emergency: boolean };
const activeHelpers = new Map<ChildProcess, ActiveHelper>();
process.once("exit", () => {
  // Server shutdown can exit before the asynchronous SIGTERM grace expires.
  for (const child of activeHelpers.keys()) child.kill("SIGKILL");
});

function isEmergencyCommand(messageJson: string): boolean {
  const command = JSON.parse(messageJson).print;
  return command?.command === "stop" ||
    (command?.command === "set_bed_temp" && command.temp === 0) ||
    (command?.command === "set_nozzle_temp" && command.target_temp === 0);
}

/**
 * Interrupt this printer's pending print, upload and heating helpers and
 * resolve once they have exited, so none can still dispatch afterwards.
 */
export async function interruptNativeOperations(serial: string): Promise<void> {
  const pending = [...activeHelpers.values()].filter(helper => helper.serial === serial && !helper.emergency);
  for (const helper of pending) helper.interrupt();
  // Send stop/heater-off only after an older helper can no longer send a
  // delayed print/heating command after that emergency control.
  await Promise.all(pending.map(helper => helper.closed));
}

function runNativeHelper(
  mode: "--check-plugin" | "--probe" | "--print-authorized" | "--upload" | "--command" | "--command-authorized",
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  onUpdate?: BambuNativeUpdateCallback,
  execution: BambuNativeExecution = {}
): Promise<NativeHelperResult> {
  execution.signal?.throwIfAborted();
  execution.assertActive?.();
  const needsAuthorization = mode === "--print-authorized" || mode === "--command-authorized";
  if (needsAuthorization && typeof execution.beforeDispatch !== "function") {
    throw new Error("Native dispatch requires a beforeDispatch fresh-state check.");
  }
  const provider = effectiveNativeProvider(execution.provider);
  const install = resolveNativeInstall(mode === "--print-authorized" || mode === "--upload" || mode === "--check-plugin", provider);
  return new Promise((resolve, reject) => {
    const child = spawn(install.helper, [mode], {
      env: { ...env, ...install.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let markClosed!: () => void;
    const closed = new Promise<void>(resolve => { markClosed = resolve; });
    const updates: string[] = [];
    let stdout = "";
    let stderr = "";
    let settled = false;
    let failure: Error | undefined;
    let dispatchAttempt = 0;
    let authorizedAttempts = 0;
    let authorizing = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      if (settled || failure) return;
      failure = error;
      child.kill("SIGTERM");
      // Do not release the checked snapshot or operation lock until the process
      // has actually exited, even if the plug-in ignores SIGTERM.
      killTimer = setTimeout(() => { child.kill("SIGKILL"); }, 1000);
    };
    const interrupted = (reason: string) => new Error(
      `${reason} The native command may already have reached the printer; verify its state before retrying.`
    );
    const onAbort = () => stop(interrupted("Native request cancelled."));
    const timer = setTimeout(() => stop(interrupted(`Bambu native helper timed out after ${timeoutMs} ms.`)), timeoutMs);
    const guard = execution.assertActive ? setInterval(() => {
      try { execution.assertActive!(); }
      catch (error) { stop(interrupted(error instanceof Error ? error.message : String(error))); }
    }, 25) : undefined;
    const cleanup = () => {
      activeHelpers.delete(child);
      markClosed();
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (guard) clearInterval(guard);
      execution.signal?.removeEventListener("abort", onAbort);
    };
    activeHelpers.set(child, {
      serial: env.BAMBU_NATIVE_SERIAL || "",
      emergency: (mode === "--command" || mode === "--command-authorized") && isEmergencyCommand(env.BAMBU_NATIVE_COMMAND_JSON || "{}"),
      closed,
      interrupt: () => stop(interrupted("Native operation cancelled by stop or heater-off.")),
    });
    execution.signal?.addEventListener("abort", onAbort, { once: true });
    if (execution.signal?.aborted) onAbort();

    const authorizeDispatch = async (line: string) => {
      if (failure || settled) return;
      const match = /^native_dispatch_request=([1-9]\d*)$/.exec(line);
      const attempt = match ? Number(match[1]) : NaN;
      if (!needsAuthorization || authorizing || !Number.isSafeInteger(attempt) || attempt !== dispatchAttempt + 1) {
        stop(new Error("Invalid native dispatch authorization request."));
        return;
      }
      dispatchAttempt = attempt;
      authorizing = true;
      try {
        await execution.beforeDispatch!();
        if (failure || settled) return;
        execution.signal?.throwIfAborted();
        execution.assertActive?.();
        child.stdin.write(`native_dispatch_authorized=${attempt}\n`);
        authorizedAttempts++;
      } catch (error) {
        stop(error instanceof Error ? error : new Error(String(error)));
      } finally {
        authorizing = false;
      }
    };
    child.stdin.on("error", (error) => stop(error));
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          if (trimmed.startsWith("native_dispatch_request=")) {
            void authorizeDispatch(trimmed);
            continue;
          }
          updates.push(trimmed);
          onUpdate?.(trimmed);
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = tail(stderr + chunk.toString("utf8"));
    });
    child.on("error", (error) => {
      // Node emits close after a spawn failure too. Keep one exit/cleanup path.
      failure ??= error;
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (failure) { reject(failure); return; }
      if (needsAuthorization && (code === 0 || updates.includes("native_print result=0") || stdout.trim() === "native_print result=0") && (authorizing || authorizedAttempts === 0)) {
        reject(new Error("Native helper exited without completed dispatch authorization."));
        return;
      }
      const trailing = stdout.trim();
      if (trailing) {
        updates.push(trailing);
        onUpdate?.(trailing);
      }
      resolve({ resultCode: code ?? (signal ? 1 : 0), signal, authorizedAttempts, updates, stderr });
    });
  });
}

const X2D_NATIVE_PRINT_COMMANDS = new Set([
  "ams_change_filament",
  "ams_control",
  "ams_filament_drying",
  "ams_filament_setting",
  "ams_get_rfid",
  "ams_reset",
  "ams_user_setting",
  "auto_stop_ams_dry",
  "back_to_center",
  "buzzer_ctrl",
  "calibration",
  "clean_print_error",
  "close_air_filt",
  "extrusion_cali",
  "extrusion_cali_del",
  "extrusion_cali_get",
  "extrusion_cali_get_result",
  "extrusion_cali_sel",
  "extrusion_cali_set",
  "flowrate_cali",
  "flowrate_get_result",
  "get_auto_nozzle_mapping",
  "holder_nozzle_refresh",
  "idle_ignore",
  "ignore",
  "nozzle_holder_ctrl",
  "nozzle_info_confirm",
  "pause",
  "print_speed",
  "refresh_nozzle",
  "resume",
  "select_extruder",
  "set_against_continued_heating_mode",
  "set_airduct",
  "set_ctt",
  "set_extrusion_length",
  "skip_objects",
  "stop",
  "xyz_ctrl",
]);

const X2D_NATIVE_SYSTEM_COMMANDS = new Set(["ledctrl", "print_cache_set", "set_door_stat", "uiop"]);
const X2D_NATIVE_CAMERA_COMMANDS = new Set([
  "ipcam_cap_pic_set",
  "ipcam_delete_oldest_timelapse",
  "ipcam_get_media_info",
  "ipcam_record_set",
  "ipcam_resolution_set",
  "ipcam_timelapse",
]);
const X2D_NATIVE_XCAM_COMMANDS = new Set(["xcam_control_set"]);

export function buildBambuNativeFanCommand(
  fan: string | number,
  speed: number,
  sequenceId = String(Date.now())
): BambuNativeFanCommand {
  const normalized = String(fan).trim().toLowerCase();
  const fanConfig = normalized === "1" || normalized === "part" || normalized === "part_cooling"
    ? { fan: "part" as const, fanIndex: 1 as const }
    : normalized === "2" || normalized === "aux" || normalized === "auxiliary" || normalized === "left_auxiliary"
      ? { fan: "auxiliary" as const, fanIndex: 2 as const }
      : normalized === "10" || normalized === "right_aux" || normalized === "right_auxiliary"
        ? { fan: "right_auxiliary" as const, fanIndex: 10 as const }
        : normalized === "3" || normalized === "chamber" || normalized === "exhaust"
          ? { fan: "chamber" as const, fanIndex: 3 as const }
          : undefined;
  if (!fanConfig) {
    throw new Error("Unsupported X2D fan. Use part, auxiliary, right_auxiliary, chamber, 1, 2, 3, or 10.");
  }
  if (!Number.isFinite(speed) || speed < 0 || speed > 100) {
    throw new Error("Fan speed must be between 0 and 100 percent.");
  }

  // Preserve the public tool's existing 10% step semantics while sending the
  // command through the signed native network plug-in instead of UI scripting.
  const roundedSpeed = Math.round(speed / 10) * 10;
  return {
    ...fanConfig,
    requestedSpeed: speed,
    speed: roundedSpeed,
    messageJson: JSON.stringify({
      print: {
        command: "set_fan",
        sequence_id: sequenceId,
        fan_index: fanConfig.fanIndex,
        speed: roundedSpeed,
      },
    }),
  };
}

export function buildBambuNativeTemperatureCommand(
  component: string,
  temperature: number,
  sequenceId = String(Date.now())
): BambuNativeTemperatureCommand {
  const normalized = component.trim().toLowerCase();
  const normalizedComponent = normalized === "bed"
    ? "bed" as const
    : ["extruder", "nozzle", "tool", "tool0"].includes(normalized)
      ? "nozzle" as const
      : undefined;
  if (!normalizedComponent) {
    throw new Error("Unsupported X2D temperature component. Use bed, nozzle, extruder, tool, or tool0.");
  }
  const roundedTemperature = Math.round(temperature);
  const maximum = normalizedComponent === "bed" ? 120 : 300;
  if (!Number.isFinite(temperature) || roundedTemperature < 0 || roundedTemperature > maximum) {
    throw new Error(`X2D ${normalizedComponent} temperature must be between 0 and ${maximum}°C.`);
  }

  return {
    component: normalizedComponent,
    requestedTemperature: temperature,
    temperature: roundedTemperature,
    messageJson: JSON.stringify({
      print: normalizedComponent === "bed"
        ? {
            command: "set_bed_temp",
            sequence_id: sequenceId,
            temp: roundedTemperature,
          }
        : {
            command: "set_nozzle_temp",
            sequence_id: sequenceId,
            extruder_index: 0,
            target_temp: roundedTemperature,
          },
    }),
  };
}

export function validateBambuNativeControlMessage(messageJson: string): {
  messageJson: string;
  command: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(messageJson);
  } catch {
    throw new Error("X2D native control message_json must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("X2D native control message_json must be a JSON object.");
  }

  const envelope = parsed as Record<string, unknown>;
  if (Object.keys(envelope).length !== 1) {
    throw new Error("X2D native control accepts exactly one command envelope.");
  }
  const section = Object.keys(envelope)[0];
  const payload = envelope[section];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("X2D native control command envelope must contain an object.");
  }
  const print = payload as Record<string, unknown>;
  const command = typeof print.command === "string" ? print.command : "";
  if (section === "system" && X2D_NATIVE_SYSTEM_COMMANDS.has(command)) {
    return { messageJson: JSON.stringify(parsed), command };
  }
  if (section === "camera" && X2D_NATIVE_CAMERA_COMMANDS.has(command)) {
    return { messageJson: JSON.stringify(parsed), command };
  }
  if (section === "xcam" && X2D_NATIVE_XCAM_COMMANDS.has(command)) {
    return { messageJson: JSON.stringify(parsed), command };
  }
  if (section !== "print") {
    throw new Error(`X2D native control command is not allowed: ${section}.${command || "<missing>"}.`);
  }
  if (command === "set_bed_temp" || command === "set_nozzle_temp") {
    const allowedKeys = command === "set_bed_temp"
      ? new Set(["command", "sequence_id", "temp"])
      : new Set(["command", "sequence_id", "extruder_index", "target_temp"]);
    if (Object.keys(print).some((key) => !allowedKeys.has(key))) {
      throw new Error(`X2D native ${command} contains unsupported fields.`);
    }
    if (typeof print.sequence_id !== "string" || print.sequence_id.length === 0) {
      throw new Error(`X2D native ${command} requires a sequence_id string.`);
    }
    const temperature = Number(command === "set_bed_temp" ? print.temp : print.target_temp);
    const maximum = command === "set_bed_temp" ? 120 : 300;
    if (!Number.isInteger(temperature) || temperature < 0 || temperature > maximum) {
      throw new Error(`X2D native ${command} temperature must be an integer from 0 to ${maximum}°C.`);
    }
    if (command === "set_nozzle_temp" && (!Number.isInteger(print.extruder_index) || Number(print.extruder_index) < 0 || Number(print.extruder_index) > 1)) {
      throw new Error("X2D native set_nozzle_temp extruder_index must be 0 or 1.");
    }
    return { messageJson: JSON.stringify(parsed), command };
  }
  if (command === "gcode_file") {
    if (print.param !== "/usr/etc/print/auto_cali_for_user.gcode") {
      throw new Error("X2D native gcode_file is limited to the built-in user calibration file.");
    }
    return { messageJson: JSON.stringify(parsed), command };
  }
  if (X2D_NATIVE_PRINT_COMMANDS.has(command)) {
    return { messageJson: JSON.stringify(parsed), command };
  }

  if (command === "set_fan") {
    const allowedKeys = new Set(["command", "sequence_id", "fan_index", "speed"]);
    if (Object.keys(print).some((key) => !allowedKeys.has(key))) {
      throw new Error("X2D native set_fan contains unsupported fields.");
    }
    if (typeof print.sequence_id !== "string" || print.sequence_id.length === 0) {
      throw new Error("X2D native set_fan requires a sequence_id string.");
    }
    if (![1, 2, 3, 10].includes(Number(print.fan_index)) || !Number.isInteger(print.fan_index)) {
      throw new Error("X2D native set_fan fan_index must be 1, 2, 3, or 10.");
    }
    if (!Number.isInteger(print.speed) || Number(print.speed) < 0 || Number(print.speed) > 100 || Number(print.speed) % 10 !== 0) {
      throw new Error("X2D native set_fan speed must be an integer from 0 to 100 in 10% steps.");
    }
    return { messageJson: JSON.stringify(parsed), command };
  }

  if (command === "print_option") {
    const optionKeys = [
      "air_print_detect", "air_purification", "auto_recovery", "auto_switch_filament",
      "filament_tangle_detect", "nozzle_blob_detect", "nozzle_blob_detect_v2",
      "option", "sound_enable",
    ];
    const allowedKeys = new Set(["command", "sequence_id", ...optionKeys]);
    if (!optionKeys.some((key) => key in print) || Object.keys(print).some((key) => !allowedKeys.has(key))) {
      throw new Error("X2D native print_option contains no supported option or has unsupported fields.");
    }
    return { messageJson: JSON.stringify(parsed), command };
  }

  if (command === "gcode_line") {
    const param = typeof print.param === "string" ? print.param.trim() : "";
    if (!/^M620\s+[CRP]\d+\s*$/i.test(param)) {
      throw new Error("X2D native gcode_line is limited to AMS M620 C/R/P commands.");
    }
    return { messageJson: JSON.stringify(parsed), command };
  }

  throw new Error(`X2D native control command is not allowed: ${command || "<missing>"}.`);
}

/** Public raw input is limited to metadata and read-only calibration queries. */
export function validateBambuNativeMetadata(messageJson: string): string {
  const validated = validateBambuNativeControlMessage(messageJson);
  const parsed = JSON.parse(validated.messageJson);
  const value = parsed.print;
  const fields: Record<string, string[]> = {
    ams_filament_setting: ["ams_id", "slot_id", "tray_id", "tray_info_idx", "setting_id", "tray_color", "nozzle_temp_min", "nozzle_temp_max", "tray_type"],
    extrusion_cali_sel: ["ams_id", "slot_id", "tray_id", "cali_idx", "filament_id", "nozzle_diameter"],
    extrusion_cali_get: ["filament_id", "nozzle_diameter"],
    extrusion_cali_get_result: ["filament_id", "nozzle_diameter"],
    flowrate_get_result: ["filament_id", "nozzle_diameter"],
  };
  const allowed = value && fields[value.command];
  if (!allowed) throw new Error("Use a dedicated checked tool: raw native control only permits AMS metadata and read-only calibration queries.");
  if (Object.keys(value).some(key => !["command", "sequence_id", ...allowed].includes(key))) {
    throw new Error("Raw native metadata contains unsupported fields.");
  }
  if (typeof value.sequence_id !== "string" || !value.sequence_id.length) throw new Error("Metadata sequence_id is required.");
  for (const key of ["ams_id", "slot_id", "tray_id", "cali_idx", "nozzle_temp_min", "nozzle_temp_max"]) {
    if (value[key] === undefined) continue;
    const number = value[key];
    if (!Number.isInteger(number) || number < (key === "cali_idx" ? -1 : 0) ||
        (key === "ams_id" && ![0, 1, 2, 3, 128].includes(number)) ||
        (key === "slot_id" && number > 3) ||
        (key.startsWith("nozzle_temp_") && number > 300)) throw new Error(`Invalid metadata ${key}.`);
  }
  if (value.nozzle_temp_min > value.nozzle_temp_max) throw new Error("Metadata temperature range is reversed.");
  for (const key of ["tray_info_idx", "setting_id", "tray_color", "tray_type", "filament_id", "nozzle_diameter"]) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || value[key].length > 256)) throw new Error(`Invalid metadata ${key}.`);
  }
  if (["ams_filament_setting", "extrusion_cali_sel"].includes(value.command) &&
      (value.ams_id === undefined || value.slot_id === undefined || (value.ams_id === 128 && value.slot_id !== 0))) {
    throw new Error("Metadata requires a valid AMS unit and slot (AMS-HT has only slot 0).");
  }
  if (["ams_filament_setting", "extrusion_cali_sel"].includes(value.command)) {
    // Studio's filament settings use a unit-local tray_id; PA selection uses
    // GetTrayIdByAmsSlotId: absolute AMS index, or the AMS-HT unit's index.
    const trayId = value.command === "ams_filament_setting" ? value.slot_id :
      value.ams_id === 128 ? 128 : value.ams_id * 4 + value.slot_id;
    if (value.tray_id !== undefined && value.tray_id !== trayId) throw new Error("Metadata tray_id contradicts the AMS unit/slot.");
    value.tray_id = trayId;
  }
  return JSON.stringify(parsed);
}

export async function sendCommandWithBambuNative(options: BambuNativeControlOptions, execution?: BambuNativeExecution): Promise<Record<string, unknown>> {
  const validated = validateBambuNativeControlMessage(options.messageJson);
  execution?.signal?.throwIfAborted();
  const print = JSON.parse(validated.messageJson).print;
  const requiresFreshState = print?.command === "resume" || print?.command === "clean_print_error" ||
    (print?.command === "set_bed_temp" && Number(print.temp) > 0) ||
    (print?.command === "set_nozzle_temp" && Number(print.target_temp) > 0);
  if (requiresFreshState && typeof execution?.beforeDispatch !== "function") {
    throw new Error(`Native ${validated.command} requires a beforeDispatch fresh-state check.`);
  }
  if (isEmergencyCommand(validated.messageJson)) await interruptNativeOperations(options.serial);
  const qos = options.qos === undefined ? 0 : Math.trunc(options.qos);
  const flag = options.flag === undefined ? 0 : Math.trunc(options.flag);
  if (!Number.isFinite(qos) || !Number.isFinite(flag) || qos < 0 || qos > 1 || flag < 0 || flag > 1) {
    throw new Error("X2D native control qos and flag must be 0 or 1.");
  }

  const provider = effectiveNativeProvider(execution?.provider);
  const result = await runNativeHelper(
    execution?.beforeDispatch ? "--command-authorized" : "--command",
    {
      ...process.env,
      BAMBU_NATIVE_COMMAND_CONFIRM: "1",
      BAMBU_NATIVE_HOST: options.host,
      BAMBU_NATIVE_SERIAL: options.serial,
      BAMBU_NATIVE_ACCESS_CODE: options.token,
      BAMBU_NATIVE_COMMAND_JSON: validated.messageJson,
      BAMBU_NATIVE_COMMAND_QOS: String(qos),
      BAMBU_NATIVE_COMMAND_FLAG: String(flag),
    },
    30_000,
    undefined,
    execution
  );
  if (result.resultCode !== 0) {
    if (result.updates.includes("native_command result=-26")) {
      throw new PrinterRefusal("printer-command-rejected", BAMBU_NATIVE_SIGNED_ERROR_MESSAGE);
    }
    const detail = [
      ...result.updates,
      ...(result.stderr ? [result.stderr.trim()] : []),
    ]
      .filter((line) => line.startsWith("native_error=") || line.startsWith("native_command result=") || line.startsWith("local MQTT connection"))
      .join("; ");
    const label = provider === "open-bamboo-networking" ? "Open Bamboo Networking" : "Bambu native X2D";
    throw new Error(`${label} control failed (${result.resultCode})${detail ? `: ${detail}` : "."}`);
  }
  return {
    status: "success",
    route: provider === "open-bamboo-networking" ? "open-bamboo-networking" : "bambu:///local",
    ...(provider === "open-bamboo-networking" ? { provider } : {}),
    command: validated.command,
    updates: result.updates,
  };
}

export async function probeBambuNative(host: string, token: string, provider?: BambuNativeProvider): Promise<Record<string, unknown>> {
  const activeProvider = effectiveNativeProvider(provider);
  const result = await runNativeHelper(
    "--probe",
    {
      ...process.env,
      BAMBU_NATIVE_HOST: host,
      BAMBU_NATIVE_ACCESS_CODE: token,
    },
    20_000,
    undefined,
    { provider: activeProvider }
  );
  if (result.resultCode !== 0) {
    const label = activeProvider === "open-bamboo-networking" ? "Open Bamboo Networking" : "Bambu native";
    throw new Error(`${label} local tunnel probe failed (${result.resultCode}): ${result.updates.join(" | ") || tail(result.stderr, 500)}`);
  }
  return {
    status: "ok",
    route: activeProvider === "open-bamboo-networking" ? "open-bamboo-networking" : "bambu:///local",
    ...(activeProvider === "open-bamboo-networking" ? { provider: activeProvider } : {}),
    updates: result.updates,
  };
}

export async function printWithBambuNative(
  options: BambuNativePrintOptions,
  onUpdate: BambuNativeUpdateCallback | undefined,
  execution: BambuNativeExecution & { beforeDispatch: () => Promise<void> }
): Promise<Record<string, unknown>> {
  if (typeof execution?.beforeDispatch !== "function") {
    throw new Error("Native printing requires a beforeDispatch fresh-state check.");
  }
  const provider = effectiveNativeProvider(execution.provider);
  const result = await runNativeHelper(
    // Older compiled helpers reject this mode before connecting or printing.
    "--print-authorized",
    {
      ...process.env,
      BAMBU_NATIVE_CONFIRM: "1",
      BAMBU_NATIVE_HOST: options.host,
      BAMBU_NATIVE_SERIAL: options.serial,
      BAMBU_NATIVE_ACCESS_CODE: options.token,
      BAMBU_NATIVE_FILE: options.filePath,
      BAMBU_NATIVE_CONFIG_FILE: options.filePath,
      BAMBU_NATIVE_TASK_NAME: options.projectName,
      BAMBU_NATIVE_DST_FILE: options.remoteName || path.basename(options.filePath),
      BAMBU_NATIVE_PROJECT_NAME: options.projectName,
      BAMBU_NATIVE_PRESET_NAME: options.presetName,
      BAMBU_NATIVE_PLATE_INDEX: String(options.plateIndex + 1),
      BAMBU_NATIVE_BED_TYPE: options.bedType,
      BAMBU_NATIVE_USE_AMS: String(options.useAMS),
      BAMBU_NATIVE_AMS_MAPPING: options.amsMapping || "",
      BAMBU_NATIVE_AMS_MAPPING2: options.amsMapping2 || "",
      BAMBU_NATIVE_AMS_MAPPING_INFO: options.amsMappingInfo || "",
      BAMBU_NATIVE_NOZZLE_MAPPING: options.nozzleMapping || "",
      BAMBU_NATIVE_NOZZLES_INFO: options.nozzlesInfo || "",
      BAMBU_NATIVE_BED_LEVELING: boolEnv(options.bedLeveling, true),
      BAMBU_NATIVE_FLOW_CALIBRATION: boolEnv(options.flowCalibration, true),
      // Bambu Studio's Send dialog hard-codes these (SelectMachine.cpp:3344-3356).
      BAMBU_NATIVE_VIBRATION_CALIBRATION: boolEnv(options.vibrationCalibration, false),
      BAMBU_NATIVE_LAYER_INSPECT: boolEnv(options.layerInspect, true),
      ...(options.autoBedLeveling === undefined ? {} : { BAMBU_NATIVE_AUTO_BED_LEVELING: String(options.autoBedLeveling) }),
      ...(options.autoFlowCali === undefined ? {} : { BAMBU_NATIVE_AUTO_FLOW_CALI: String(options.autoFlowCali) }),
      ...(options.autoOffsetCali === undefined ? {} : { BAMBU_NATIVE_AUTO_OFFSET_CALI: String(options.autoOffsetCali) }),
      ...(options.extruderCaliManualMode === undefined ? {} : { BAMBU_NATIVE_EXTRUDER_CALI_MANUAL_MODE: String(options.extruderCaliManualMode) }),
      BAMBU_NATIVE_TIMELAPSE: boolEnv(options.timelapse, false),
      ...(options.externalStorage === undefined ? {} : { BAMBU_NATIVE_TRY_EMMC_PRINT: String(!options.externalStorage) }),
    },
    300_000,
    onUpdate,
    execution
  );
  // An authorized helper can exit without a signal or receipt while Studio is
  // handing off the job. Neither its exit code nor a progress line decides it.
  const accepted = result.updates.includes("native_print result=0");
  const rejected = result.updates.some(line => /^native_print result=-?[1-9]\d*$/.test(line));
  if (result.authorizedAttempts > 0 && (!accepted && !rejected || accepted && (result.resultCode !== 0 || rejected))) {
    throw new Error("Bambu native print dispatch is uncertain. The printer may have accepted this job before the helper exited. Check printer status and the job name before retrying. Do not automatically resend it.");
  }
  if (result.resultCode !== 0 || rejected) {
    if (result.updates.includes("native_print result=-26")) {
      throw new PrinterRefusal("printer-command-rejected", BAMBU_NATIVE_SIGNED_ERROR_MESSAGE);
    }
    const detail = [
      ...result.updates,
      ...(result.stderr ? [result.stderr.trim()] : []),
    ]
      .filter((line) => line.startsWith("native_error=") || line.startsWith("native_print result=") || line.startsWith("local MQTT connection"))
      .join("; ");
    const label = provider === "open-bamboo-networking" ? "Open Bamboo Networking" : "Bambu native";
    throw new Error(`${label} local print failed (${result.resultCode})${detail ? `: ${detail}` : "."}`);
  }
  return {
    status: "success",
    route: provider === "open-bamboo-networking" ? "open-bamboo-networking" : "bambu:///local",
    ...(provider === "open-bamboo-networking" ? { provider } : {}),
    ...(options.externalStorage === undefined ? {} : { storage: options.externalStorage ? "external" : "internal" }),
    updates: result.updates,
  };
}

export async function uploadWithBambuNative(
  options: BambuNativePrintOptions,
  onUpdate?: BambuNativeUpdateCallback,
  execution?: BambuNativeExecution
): Promise<Record<string, unknown>> {
  const provider = effectiveNativeProvider(execution?.provider);
  const result = await runNativeHelper(
    "--upload",
    {
      ...process.env,
      BAMBU_NATIVE_UPLOAD_CONFIRM: "1",
      BAMBU_NATIVE_HOST: options.host,
      BAMBU_NATIVE_SERIAL: options.serial,
      BAMBU_NATIVE_ACCESS_CODE: options.token,
      BAMBU_NATIVE_FILE: options.filePath,
      BAMBU_NATIVE_CONFIG_FILE: options.filePath,
      BAMBU_NATIVE_TASK_NAME: options.projectName,
      BAMBU_NATIVE_DST_FILE: options.remoteName || path.basename(options.filePath),
      BAMBU_NATIVE_PROJECT_NAME: options.projectName,
      BAMBU_NATIVE_PRESET_NAME: options.presetName,
      BAMBU_NATIVE_PLATE_INDEX: String(options.plateIndex + 1),
      BAMBU_NATIVE_BED_TYPE: options.bedType,
      BAMBU_NATIVE_USE_AMS: String(options.useAMS),
      BAMBU_NATIVE_AMS_MAPPING: options.amsMapping || "",
      BAMBU_NATIVE_AMS_MAPPING2: options.amsMapping2 || "",
      BAMBU_NATIVE_AMS_MAPPING_INFO: options.amsMappingInfo || "",
      BAMBU_NATIVE_NOZZLE_MAPPING: options.nozzleMapping || "",
      BAMBU_NATIVE_NOZZLES_INFO: options.nozzlesInfo || "",
      BAMBU_NATIVE_BED_LEVELING: boolEnv(options.bedLeveling, true),
      BAMBU_NATIVE_FLOW_CALIBRATION: boolEnv(options.flowCalibration, true),
      // Bambu Studio's Send dialog hard-codes these (SelectMachine.cpp:3344-3356).
      BAMBU_NATIVE_VIBRATION_CALIBRATION: boolEnv(options.vibrationCalibration, false),
      BAMBU_NATIVE_LAYER_INSPECT: boolEnv(options.layerInspect, true),
      ...(options.autoBedLeveling === undefined ? {} : { BAMBU_NATIVE_AUTO_BED_LEVELING: String(options.autoBedLeveling) }),
      ...(options.autoFlowCali === undefined ? {} : { BAMBU_NATIVE_AUTO_FLOW_CALI: String(options.autoFlowCali) }),
      ...(options.autoOffsetCali === undefined ? {} : { BAMBU_NATIVE_AUTO_OFFSET_CALI: String(options.autoOffsetCali) }),
      ...(options.extruderCaliManualMode === undefined ? {} : { BAMBU_NATIVE_EXTRUDER_CALI_MANUAL_MODE: String(options.extruderCaliManualMode) }),
      BAMBU_NATIVE_TIMELAPSE: boolEnv(options.timelapse, false),
    },
    300_000,
    onUpdate,
    execution
  );
  if (result.resultCode !== 0) {
    if (result.updates.includes("native_upload result=-26")) {
      throw new PrinterRefusal("printer-command-rejected", BAMBU_NATIVE_SIGNED_ERROR_MESSAGE);
    }
    const detail = [
      ...result.updates,
      ...(result.stderr ? [result.stderr.trim()] : []),
    ]
      .filter((line) => line.startsWith("native_error=") || line.startsWith("native_upload result=") || line.startsWith("local MQTT connection"))
      .join("; ");
    const label = provider === "open-bamboo-networking" ? "Open Bamboo Networking" : "Bambu native";
    throw new Error(`${label} local upload failed (${result.resultCode})${detail ? `: ${detail}` : "."}`);
  }
  return {
    status: "success",
    route: provider === "open-bamboo-networking" ? "open-bamboo-networking" : "bambu:///local",
    ...(provider === "open-bamboo-networking" ? { provider } : {}),
    updates: result.updates,
  };
}
