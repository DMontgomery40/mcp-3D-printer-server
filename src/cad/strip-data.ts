import {readFileSync} from "node:fs";
import {key,label} from "./grade-labels.js";

type Series = {grade:string;stress_mpa:number[]};
type Test = {strain_pct:number[];series:Series[];source:string;sha256:string;conditions:string;
  author:string;license:string;changes:string;paper:string};
let data:Test|undefined;
export const study=()=>data??= JSON.parse(readFileSync(new URL("../../src/cad/tension.json",import.meta.url),"utf8")) as Test;
const shortName=(name:string)=>key(name).replace(/^(recreus |fenner drives |fiberlogy |fiberology |guangzhou yousu )/,"");
export function stripGrade(name:string) {
  const candidate=label(name).replace(/^fiberology /,"fiberlogy ")
    .replace(/^(?:ninjatek|fenner drives) ninjaflex(?: 85a)?$/,"fenner drives ninjaflex 85a");
  // A recognized but wrong manufacturer cannot be discarded to make an exact match.
  return study().series.find(r=>key(r.grade)===candidate || shortName(r.grade)===candidate);
}

