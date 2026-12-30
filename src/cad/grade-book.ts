import {readFileSync} from "node:fs";
import type {Grade} from "./materials.js";

let records: Grade[] | undefined;
export function catalog() {
  return records ??= JSON.parse(readFileSync(new URL("../../src/cad/materials.json", import.meta.url), "utf8")) as Grade[];
}
