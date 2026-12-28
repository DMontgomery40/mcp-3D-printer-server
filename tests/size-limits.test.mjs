import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PACKAGE_SIZE_LIMITS,
  checkInstalledTreeLimits,
  checkPackageDirLimits,
  checkTarballLimits,
} from "../scripts/size-limits.mjs";

test("size-limit checks pass under budget and fail clearly when exceeded", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "multi-size-limits-"));
  try {
    const pkgDir = path.join(tmp, "package");
    fs.mkdirSync(path.join(pkgDir, "dist/bundle"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "dist/bundle/server.js"), Buffer.alloc(1024));
    fs.writeFileSync(path.join(pkgDir, "README.md"), Buffer.alloc(512));
    const tarball = path.join(tmp, "pkg.tgz");
    fs.writeFileSync(tarball, Buffer.alloc(2048));

    const measured = checkPackageDirLimits(pkgDir, { ...PACKAGE_SIZE_LIMITS, packageBytes: 4096, bundleBytes: 2048, packageFiles: 10 });
    assert.equal(measured.pkg.files, 2);
    assert.equal(measured.pkg.bytes, 1536);
    assert.equal(checkTarballLimits(tarball, { ...PACKAGE_SIZE_LIMITS, tarballBytes: 4096 }).bytes, 2048);
    assert.equal(checkInstalledTreeLimits(pkgDir, { ...PACKAGE_SIZE_LIMITS, installedBytes: 4096, installedFiles: 10 }).files, 2);

    assert.throws(
      () => checkPackageDirLimits(pkgDir, { ...PACKAGE_SIZE_LIMITS, packageBytes: 1000 }),
      /Package size limit exceeded.*server\.js/
    );
    assert.throws(
      () => checkPackageDirLimits(pkgDir, { ...PACKAGE_SIZE_LIMITS, bundleBytes: 500 }),
      /Bundle size limit exceeded/
    );
    assert.throws(
      () => checkPackageDirLimits(pkgDir, { ...PACKAGE_SIZE_LIMITS, packageFiles: 1 }),
      /Package file count limit exceeded/
    );
    assert.throws(
      () => checkTarballLimits(tarball, { ...PACKAGE_SIZE_LIMITS, tarballBytes: 1024 }),
      /npm tarball size limit exceeded/
    );
    assert.throws(
      () => checkInstalledTreeLimits(pkgDir, { ...PACKAGE_SIZE_LIMITS, installedBytes: 1000 }),
      /Installed package size limit exceeded/
    );
    assert.throws(
      () => checkInstalledTreeLimits(pkgDir, { ...PACKAGE_SIZE_LIMITS, installedFiles: 1 }),
      /Installed package file count limit exceeded/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
