#!/usr/bin/env node
// Builds what users install. npm ships package/, never the checkout:
//   - the server and its JavaScript dependencies as one bundle, so an install is tens of files instead of thousands;
//   - a small dist/index.js that keeps V8's compiled code beside the server, so later starts skip parsing.
// tsc's dist/ stays as it is for development and tests.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { checkPackageDirLimits } from "./size-limits.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = "dist/index.js";
/** Files that keep their path in the package because something outside the server loads them by it. */
const LOADED_BY_PATH = ["dist/bambu-native.js", "scripts/setup-bambu-native.mjs"];
/** Installed by npm as an optional dependency, not bundled: it is a native library for the user's own platform. */
const NATIVE = ["sharp"];
/** CadEngine.fingerprint() reads these bytes. Shipping them unchanged keeps existing CAD setups valid. */
const FINGERPRINTED = ["dist/cad-engine.js", ...["process", "storage", "serial", "refusal", "contracts", "trim", "design-checks", "connection-checks"].map(name => `dist/cad/${name}.js`)];
/** The two HTTP commands only set the transport and then start dist/index.js. */
const COMMANDS = ["dist/http-server.js", "dist/sse-server.js"];
const COPIED = ["src", "docs/CAD.md", "README.md", "CHANGELOG.md", "CONTRIBUTORS.md", "LICENSE", "server.json",
  "scripts/build-bambu-native.sh", "dist/safety/hms-messages.json.gz", ...COMMANDS, ...FINGERPRINTED];
const NATIVE_SOURCES = ["native/bambu-native-print.cpp", "native/bambu-native-mac.cpp"];
const RELEASE_HELPER = "native/macos-universal/bambu-native-print";
/** A 4.9 MB fixture for this repository's own tests. */
const LEFT_OUT = new Set(["__pycache__", "src/test"]);
/** Licenses that may be combined with this GPL-2.0 server. Anything else stops the build until someone decides. */
const LICENSES = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "BlueOak-1.0.0", "0BSD", "(MIT AND Zlib)", "(MIT OR GPL-3.0-or-later)"]);

const posix = file => file.split(path.sep).join("/");
const sha256 = data => createHash("sha256").update(data).digest("hex");

function write(out, name, text, mode = 0o644) {
  const file = path.join(out, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

function copy(root, out, name) {
  if (LEFT_OUT.has(name) || LEFT_OUT.has(path.basename(name))) return;
  const source = path.join(root, name), stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`Release inputs must not be symbolic links: ${source}`);
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(source)) copy(root, out, `${name}/${child}`);
    return;
  }
  write(out, name, fs.readFileSync(source), stat.mode & 0o777);
}

/** The installed package a bundled file came from. */
function owner(file) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const manifest = path.join(dir, "package.json");
    if (!fs.existsSync(manifest)) continue;
    const { name, version, license, author } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (name && version) return { dir, name, version, license, author };
  }
  throw new Error(`No package.json owns the bundled file ${file}.`);
}

function notices(packages) {
  const sections = packages.map(({ dir, name, version, license, author }) => {
    if (!LICENSES.has(license)) throw new Error(`${name}@${version} is licensed ${JSON.stringify(license)}. Decide whether it may be bundled, then add it to LICENSES in scripts/build-package.mjs.`);
    const files = fs.readdirSync(dir).filter(file => /^(licen[cs]e|copying|notice)/i.test(file)).sort();
    const holder = typeof author === "string" ? author : author?.name;
    const text = files.map(file => fs.readFileSync(path.join(dir, file), "utf8").trim()).join("\n\n")
      || `The package has no license file. Its package.json declares ${license}${holder ? ` and the author ${holder}` : ""}.`;
    return `## ${name} ${version}\n\nLicense: ${license}\n\n\`\`\`\`text\n${text}\n\`\`\`\`\n`;
  });
  return `# Third-party notices\n\nThis package bundles the following software.\n\n${sections.join("\n")}`;
}

/** Bundled modules sit in dist/bundle/, so each one's import.meta.url is written as the path it was compiled to. */
const keepModulePaths = root => ({
  name: "keep-module-paths",
  setup(builder) {
    builder.onLoad({ filter: /\.m?js$/ }, async ({ path: file }) => {
      const text = await fs.promises.readFile(file, "utf8");
      if (!text.includes("import.meta.url")) return undefined;
      const name = posix(path.relative(root, file));
      if (!/^(?:dist|scripts)\//.test(name)) throw new Error(`${name} reads files beside itself, which a bundle would break.`);
      const url = `new URL(${JSON.stringify(posix(path.relative("dist/bundle", name)))}, import.meta.url).href`;
      return { contents: text.replaceAll("import.meta.url", url), loader: "js" };
    });
  },
});

/**
 * Node.js gives import() of a CommonJS package its named exports; esbuild's split bundle gives only the default one, so
 * (await import("xml2js")).parseStringPromise would work in a checkout and be undefined in the package. This adds the
 * names Node.js finds.
 */
const keepCommonJsNames = {
  name: "keep-commonjs-names",
  setup(builder) {
    builder.onResolve({ filter: /^[^./]/ }, async ({ path: specifier, kind, resolveDir, importer, pluginData }) => {
      if (kind !== "dynamic-import" || pluginData === "resolved" || specifier.startsWith("node:")) return undefined;
      const found = await builder.resolve(specifier, { kind, resolveDir, importer, pluginData: "resolved" });
      if (found.external || found.errors.length) return found;
      const loaded = await import(pathToFileURL(found.path));
      const names = Object.keys(loaded).filter(name => name !== "default" && name !== "module.exports");
      const commonJs = loaded.default != null && names.every(name => loaded.default[name] === loaded[name]);
      return commonJs ? { path: found.path, namespace: "commonjs-names", pluginData: names } : found;
    });
    builder.onLoad({ filter: /.*/, namespace: "commonjs-names" }, ({ path: file, pluginData: names }) => ({
      contents: `import module from ${JSON.stringify(file)};\nexport default module;\n${names.map(name => `export const ${name} = module[${JSON.stringify(name)}];`).join("\n")}\n`,
      resolveDir: path.dirname(file),
    }));
  },
};

/** The settings every bundled file is built with. */
export const bundleSettings = root => ({
  absWorkingDir: root,
  entryNames: "[name]", chunkNames: "[name]-[hash]",
  bundle: true, splitting: true, format: "esm", platform: "node", target: "node18",
  external: NATIVE,
  // Names are kept, so a stack trace in a bug report still says which function failed.
  minifyWhitespace: true, minifySyntax: true, legalComments: "none",
  // Bundled CommonJS packages still require Node.js built-ins.
  banner: { js: 'import{createRequire as __createRequire}from"node:module";const require=__createRequire(import.meta.url);' },
  plugins: [keepModulePaths(root), keepCommonJsNames],
  metafile: true, logLevel: "warning",
});

const START = `#!/usr/bin/env node
import module from "node:module";
import { fileURLToPath } from "node:url";

// V8's compiled code is kept inside this install and is removed with it. Where the folder is read-only, or Node.js is
// older than 22.1, the server only starts a little slower.
module.enableCompileCache?.(fileURLToPath(new URL("./.compile-cache", import.meta.url)));
await import("./bundle/server.js");
// Clients usually stop a server with a signal, and Node.js saves the cache itself only on a normal exit.
setTimeout(() => module.flushCompileCache?.(), 1000).unref();
`;

export async function buildPackage({ root = ROOT, out = path.join(root, "package") } = {}) {
  root = fs.realpathSync(root);
  out = path.resolve(out);
  fs.rmSync(out, { recursive: true, force: true });
  for (const name of COPIED) copy(root, out, name);
  for (const name of NATIVE_SOURCES) copy(root, out, name);
  if (fs.existsSync(path.join(root, RELEASE_HELPER))) copy(root, out, RELEASE_HELPER);

  const chunkName = name => name.replace(/^dist\//, "").replace(/\.m?js$/, "").replaceAll("/", "-");
  const { metafile } = await build({
    ...bundleSettings(root),
    entryPoints: { server: SERVER, ...Object.fromEntries(LOADED_BY_PATH.map(name => [chunkName(name), name])) },
    outdir: path.join(out, "dist/bundle"),
    define: { __PACKAGED_SERVER__: "true" },
  });

  write(out, SERVER, START, 0o755);
  for (const name of COMMANDS) fs.chmodSync(path.join(out, name), 0o755);
  for (const name of LOADED_BY_PATH) {
    const bundled = posix(path.relative(path.dirname(name), `dist/bundle/${chunkName(name)}.js`));
    const executable = name.startsWith("scripts/");
    write(out, name, `${executable ? "#!/usr/bin/env node\n" : ""}export * from ${JSON.stringify(bundled.startsWith(".") ? bundled : `./${bundled}`)};\n`, executable ? 0o755 : 0o644);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const packages = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const found = owner(path.resolve(root, input.replace(/^commonjs-names:/, "")));
    if (found.dir !== root) packages.set(found.dir, found);
  }
  const bundled = [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  write(out, "THIRD-PARTY-NOTICES.md", notices(bundled));

  // counterpart_self_check compares the install with this list. It covers every folder, because the server also runs files
  // outside dist/ (the CAD engine's Python in src/cad). Top-level files are documents, and npm's own package.json.
  const files = {};
  for (const name of fs.readdirSync(out, { recursive: true }).map(posix).sort()) {
    const file = path.join(out, name);
    if (name.includes("/") && fs.statSync(file).isFile()) files[name] = sha256(fs.readFileSync(file));
  }
  const direct = Object.keys(manifest.dependencies);
  const versions = Object.fromEntries(direct.map(name => {
    const found = packages.get(fs.realpathSync(path.join(root, "node_modules", name)));
    if (!found) throw new Error(`${name} is a dependency, but nothing from it was bundled.`);
    return [name, found.version];
  }));
  write(out, "dist/bundle.json", `${JSON.stringify({ dependencies: versions, files }, null, 1)}\n`);

  const { scripts, devDependencies, dependencies, files: _files, ...published } = manifest;
  write(out, "package.json", `${JSON.stringify({
    ...published,
    scripts: { start: scripts.start, "start:stdio": scripts["start:stdio"], "start:http": scripts["start:http"] },
    files: ["dist", "!dist/.compile-cache", "src", "docs/CAD.md", ...NATIVE_SOURCES, ...(fs.existsSync(path.join(out, RELEASE_HELPER)) ? [RELEASE_HELPER] : []),
      "scripts/build-bambu-native.sh", "scripts/setup-bambu-native.mjs", "THIRD-PARTY-NOTICES.md", "CHANGELOG.md", "CONTRIBUTORS.md", "server.json"],
  }, null, 2)}\n`);
  checkPackageDirLimits(out);
  return { out, metafile, bundled };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--refuse-checkout")) {
    console.error("The checkout is not what users install. Run npm run build:package, then npm publish ./package.");
    process.exit(1);
  }
  const { out, bundled } = await buildPackage();
  const sizes = fs.readdirSync(path.join(out, "dist/bundle")).map(name => fs.statSync(path.join(out, "dist/bundle", name)).size);
  console.log(`${out}: ${sizes.length} bundle files, ${(sizes.reduce((a, b) => a + b, 0) / 1e6).toFixed(1)} MB, ${bundled.length} packages bundled`);
}
