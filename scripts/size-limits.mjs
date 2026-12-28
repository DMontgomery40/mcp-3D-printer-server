import fs from "node:fs";
import path from "node:path";

/**
 * Shipped package size ceilings for the bundled mcp-3d-printer-server package
 * (measured baseline on Linux x64: package/ 7.79 MB & 192 files, dist/bundle/ 4.21 MB,
 * npm tarball 2.19 MB, installed tree with sharp 28.32 MB & 319 files).
 * Limits leave headroom for normal growth while failing CI if unbundled dependencies
 * or large fixtures slip into the release.
 */
export const PACKAGE_SIZE_LIMITS = {
  packageBytes: 12_000_000,
  packageFiles: 300,
  bundleBytes: 6_500_000,
  tarballBytes: 3_500_000,
  installedBytes: 42_000_000,
  installedFiles: 500,
};

const fmtMB = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;

export function measureTree(root) {
  let bytes = 0;
  let files = 0;
  const largest = [];
  for (const entry of fs.readdirSync(root, { recursive: true })) {
    const full = path.join(root, entry);
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) continue;
    bytes += stat.size;
    files += 1;
    largest.push({ path: String(entry).split(path.sep).join("/"), size: stat.size });
  }
  largest.sort((a, b) => b.size - a.size);
  return { bytes, files, largest: largest.slice(0, 8) };
}

function topSummary(largest) {
  return largest.map((entry) => `${entry.path} (${fmtMB(entry.size)})`).join(", ");
}

export function checkPackageDirLimits(packageDir, limits = PACKAGE_SIZE_LIMITS) {
  const pkg = measureTree(packageDir);
  if (pkg.bytes > limits.packageBytes) {
    throw new Error(
      `Package size limit exceeded: ${packageDir} is ${fmtMB(pkg.bytes)} (limit ${fmtMB(limits.packageBytes)}). Largest files: ${topSummary(pkg.largest)}`
    );
  }
  if (pkg.files > limits.packageFiles) {
    throw new Error(
      `Package file count limit exceeded: ${packageDir} has ${pkg.files} files (limit ${limits.packageFiles}).`
    );
  }
  const bundleDir = path.join(packageDir, "dist/bundle");
  const bundle = fs.existsSync(bundleDir) ? measureTree(bundleDir) : { bytes: 0, files: 0, largest: [] };
  if (bundle.bytes > limits.bundleBytes) {
    throw new Error(
      `Bundle size limit exceeded: ${bundleDir} is ${fmtMB(bundle.bytes)} (limit ${fmtMB(limits.bundleBytes)}). Largest files: ${topSummary(bundle.largest)}`
    );
  }
  return { pkg, bundle };
}

export function checkTarballLimits(tarballPath, limits = PACKAGE_SIZE_LIMITS) {
  const bytes = fs.statSync(tarballPath).size;
  if (bytes > limits.tarballBytes) {
    throw new Error(
      `npm tarball size limit exceeded: ${path.basename(tarballPath)} is ${fmtMB(bytes)} (limit ${fmtMB(limits.tarballBytes)}).`
    );
  }
  return { bytes };
}

export function checkInstalledTreeLimits(nodeModulesDir, limits = PACKAGE_SIZE_LIMITS) {
  const tree = measureTree(nodeModulesDir);
  if (tree.bytes > limits.installedBytes) {
    throw new Error(
      `Installed package size limit exceeded: ${nodeModulesDir} is ${fmtMB(tree.bytes)} (limit ${fmtMB(limits.installedBytes)}). Largest files: ${topSummary(tree.largest)}`
    );
  }
  if (tree.files > limits.installedFiles) {
    throw new Error(
      `Installed package file count limit exceeded: ${nodeModulesDir} has ${tree.files} files (limit ${limits.installedFiles}).`
    );
  }
  return tree;
}
