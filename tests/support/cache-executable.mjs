import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Key-only fixtures never run. Like the recipe tests, give them a stable
// binary signature. A Node interpreter on its own has only session identity.
export async function identityFixture(root) {
  const file = path.join(root, "slicer-bin");
  await writeFile(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4]), { mode: 0o755 });
  return file;
}

// For end-to-end disk cache tests, launch the existing fake CLI through a real
// executable. Embed the script in the binary so an edit changes its identity.
// No launcher exceptions or overrides are needed in the production cache.
export async function nativeFixture(executable, moduleType = "module") {
  const code = (await readFile(executable, "utf8")).replace(/^#![^\n]*\n/, "");
  const program = moduleType === "module" ? code : "(function () {\n" + code + "\n})();";
  // The Node fixture expects process.argv[1] to name its script.
  const source = [
    "#include <unistd.h>",
    "int main(int n, char **v) {",
    "  char *args[n+6];",
    "  args[0] = " + JSON.stringify(process.execPath) + ";",
    "  args[1] = \"--input-type=" + moduleType + "\";",
    "  args[2] = \"-e\";",
    "  args[3] = " + JSON.stringify(program) + ";",
    "  args[4] = \"--\";",
    "  for (int i=0; i<=n; ++i) args[i+5] = v[i];",
    "  execv(args[0], args);",
    "  return 127;",
    "}",
  ].join("\n");
  execFileSync("cc", ["-x", "c", "-", "-o", executable], { input: source });
}

