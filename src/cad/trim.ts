import fs from "node:fs/promises";
import path from "node:path";

/** Files of the pinned packages that nothing at run time reads: web textures, the CAD kernel's type stubs. */
const UNUSED = [
  ["threejs_materials", "pbr_properties", "_assets"],
];
/** Packages whose own test suites come with their wheels. */
const TESTED = ["ezdxf", "fontTools", "joblib", "narwhals", "networkx", "numpy", "scipy", "shapely", "skimage", "sklearn", "trimesh"];

/** Removes what the engine never loads from its private packages. Setup proves the result before it is used. */
export async function trimPackages(runtime: string): Promise<void> {
  const lib = path.join(runtime, "lib");
  for (const python of await fs.readdir(lib).catch(() => [] as string[])) {
    const site = path.join(lib, python, "site-packages");
    for (const parts of UNUSED) await fs.rm(path.join(site, ...parts), { recursive: true, force: true });
    for (const name of TESTED) await each(path.join(site, name), (file, directory) => directory && path.basename(file) === "tests");
    await each(path.join(site, "OCP"), (file, directory) => !directory && file.endsWith(".pyi"));
  }
}

async function each(folder: string, unused: (file: string, directory: boolean) => boolean): Promise<void> {
  for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(folder, entry.name);
    if (unused(file, entry.isDirectory())) await fs.rm(file, { recursive: true, force: true });
    else if (entry.isDirectory()) await each(file, unused);
  }
}
