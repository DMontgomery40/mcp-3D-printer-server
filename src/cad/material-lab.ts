/** Optional, local bench tests. The app renders this catalog and passes readings back unchanged.
 * CAD outputs are small, fixed inputs without toolpaths, temperatures or printer commands.
 */
import {columns as gaugeColumns,gaugePrediction,gaugeSummary,type GaugeTarget} from "./fit-gauge.js";
import {errorField,instrumentLimits,includeErrors,fixedInputNote,type Metric} from "./measurement-range.js";
import { setupFields, testScope, type Setup } from "./test-conditions.js";
import {sectionObservation} from "./span-test.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";

type Specimen = "section.stl" | "gauge.stl" | "reference.stl" | "soft.stl" | "pad.stl" | "engineering.3mf" | "flex.3mf";
type Test = {
  id: string; title: string; instrument: string; model: Specimen; instructions: string; columns: string[];
  minRows: number; paired: boolean; precision: boolean;
};
function test(id: string, title: string, instrument: string, model: Specimen, instructions: string,
              columns: string[], minRows = 2, precision = false): Test {
  return { id, title, instrument, model, instructions, columns, minRows, paired: model.endsWith(".3mf"), precision };
}
const bend = "Print flat along X, solid. Record actual dimensions and process. Clamp the end with the hole up to 16 mm from its edge. Load at 66 mm, giving a 50 mm span. Zero under self-weight. Include the hanger. Use one load and dwell per run and unload between repeats.";
const shore = "Print the 40 × 40 × 6.4 mm pad solid. Check actual thickness and flatness. On a rigid backer take five readings at the center and at (13,13), (27,13), (13,27), (27,27) mm. Use a calibrated stand and record dwell and face. Compare the same scale only. This is a shop check.";
const paired = "Print flat at 0.20 mm including layer one, solid with no variable layers. Check actual A and B slots before printing. Use equal loads, 50 mm span and matched dwell. A and B are controls. C has B skins and D has A skins. Measure deflection at the load in that order. See bend setup for clamp position.";
const tests = [
  test("dimensions", "Fit and shrinkage", "Calipers or pins", "reference.stl",
    "Measure the cooled 70 × 12 × 1.6 mm strip and its 6 mm bore. Keep the same face, axis and contact pressure. Use pins for the bore if available. Repeat on separate prints to assess process spread.",
    ["Length mm", "Width mm", "Thickness mm", "Bore mm"]),
  test("gauge", "Outside widths and openings", "Calipers or gauge blocks", "gauge.stl",
    "Print three U shapes flat as one set. Keep the widths along X or rotate the whole set 90° for Y. Cool fully. Measure halfway up the walls, 5 mm back from the open ends, with light repeatable contact. Avoid the bottom flare, seams and jaw pressure that bends the arms. Enter the three outside widths smallest to largest, then all three inside gaps. Lift and reseat the gauge for each new row. Repeating on independent prints also captures build scatter. Log which you used and the profile, including XY compensation. Use these measurements for straight walls only.",
    gaugeColumns, 2, true),
  test("bend", "Bending under weights", "Scale and displacement gauge", "reference.stl", bend,
    ["Total g", "Deflection mm"]),
  test("section","Printed beam on two supports","Scale or force gauge and displacement gauge","section.stl",
    "Print the bar flat using the intended settings. Verify the walls, skins and infill in the slice. Centre it on two parallel rounded supports. Select Same dead weight only for one reused mass and hanger. Otherwise include resetting error. Zero at each span under self-weight. Apply the same centre load including the hanger, then measure midspan motion after the same dwell. Unload and check zero. Repeat at least twice per span. One spacing gives the measured response. To separate flex and shear, try 40, 64, 96 and 128 mm with positive instrument error limits. Keep the supports, thickness and contact geometry unchanged. Use small elastic motion and stop if the bar dents or takes a permanent set.",
    ["Support span mm","Total load (N by default, or g)","Centre travel mm"],2,true),
  test("force", "Working force", "Force gauge", "soft.stl",
    "Use the solid 2.4 mm strip printed flat along X. Clamp through x = 16 mm. Impose the same displacement at x = 66 mm each time. Zero under self-weight and unload between repeats. Record actual dimensions, loading or unloading branch, rate and dwell.",
    ["Travel mm", "Force N"]),
  test("tension", "Tension at working strain", "Force gauge and calipers", "soft.stl",
    "Print solid. Grip the ends beyond the hole and mark a 20 mm central gauge length. Track the marks optically. Record the initial width and thickness, force and actual percent extension at one fixed working strain per set. Use fresh specimens at the same rate and dwell. Record direction, temperature, preload and instrument resolution. Exclude slip and local necking. This is a strip comparison, not a standardized dogbone or break test.",
    ["Strain %", "Force N", "Width mm", "Thickness mm"], 2, true),
  test("shore_a", "Shore A", "Shore A durometer", "pad.stl", shore, ["Shore A"], 5),
  test("shore_d", "Shore D", "Shore D durometer", "pad.stl", shore, ["Shore D"], 5),
  test("density", "Effective density", "Scale and calipers", "pad.stl",
    "Use the 40 mm square pad with the planned perimeter and infill settings. Cool and weigh without brim or supports. Measure actual dimensions. Effective density applies to the measured construction.",
    ["Mass g", "X mm", "Y mm", "Z mm"]),
  test("tilt", "Static friction", "Inclinometer", "pad.stl",
    "Tilt the actual counterface slowly until the pad first slides. Record face, direction, counterface, total mass and dwell. Exclude tipping, rolling and snagging. Reposition between runs.",
    ["First slip °"], 3),
  test("slide", "Sliding friction", "Force gauge and scale", "pad.stl",
    "Pull the weighted pad horizontally at steady speed. Include pad and weights in the normal force. Record face, counterface, direction and speed. Exclude the starting peak.",
    ["Normal N", "Steady pull N"], 3, true),
  test("creep", "Creep under load", "Known load and displacement gauge", "soft.stl",
    "Print the 2.4 mm strip flat along X, solid. Clamp through x = 16 mm and zero under self-weight. Keep the load fixed at x = 66 mm. Enter the total load in newtons including hanger in every row (total grams × 0.00980665) and successive times from load application. Include 0 s if measured. Start at the first observation and keep the actual times.",
    ["Elapsed s", "Deflection mm", "Fixed load N"], 3, true),
  test("relaxation", "Force relaxation", "Fixed stop and force gauge", "soft.stl",
    "Clamp the holed end at 16 mm. Hold a fixed deflection at 66 mm. Record elapsed time, force and the same imposed travel in each row, beginning when the stop is reached.",
    ["Elapsed s", "Force N", "Fixed travel mm"], 3, true),
  ...(["engineering", "flex"] as const).map(id => test(id, "Layer transfer · " + (id === "engineering" ? "1.6 mm" : "2.4 mm"),
    "Two materials and known load", id === "engineering" ? "engineering.3mf" : "flex.3mf",
    paired + " Clamp through x = 16 mm. Load at x = 66 mm from the holed end.",
    ["Total g", "A mm", "B mm", "C mm", "D mm"], 2, true)),
];

const find = (id?: string) => {
  const row = tests.find(t => t.id === id);
  if (!row) throw new Error("Choose a listed test.");
  return row;
};
export type LabRequest = { gauge?:GaugeTarget;action: "catalog" | "model" | "observe"; test?: string; readings?: string; materials?: string[]; setup?:Setup; report_input_errors?: boolean };
export function observe(id: string, raw: string, setup?:Setup) {
  const t = find(id);
  const {maxErrors,...controls}=setup??{};
  const errorSpec=instrumentLimits(id,maxErrors);
  const e=errorSpec?.absolute??[];
  const scope=testScope(t,controls);
  const width=Number(scope.setup.widthMm),thickness=Number(scope.setup.thicknessMm);
  const lines = raw.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.length < t.minRows || lines.length > 128) throw new Error("Enter " + t.minRows + " to 128 rows for this test.");
  const rows = lines.map((line, index) => {
    const fields = line.split(/\s*,\s*|\s+/);
    const numbers = fields.map(Number);
    const max = id === "tilt" ? 89 : id.startsWith("shore_") ? 100 : 1e9;
    const zero = ["tilt", "shore_a", "shore_d", "creep", "relaxation"].includes(id);
    if (fields.length !== t.columns.length || fields.some((s,i) =>
        !/^(?:\d+\.?\d*|\.\d+)$/.test(s) || numbers[i] > max ||
        (numbers[i] < 1e-9 && !(numbers[i] === 0 && (zero || (i === 1 && ["slide","force"].includes(id)))))))
      throw new Error("Check row " + (index+1) + ". Expected " + t.columns.join(", ") + ". Use decimal points.");
    return numbers;
  });
  if(id==="section")return sectionObservation(scope,rows,t.columns,errorSpec);
  const column = (i: number) => rows.map(row => row[i]);
  const metric = (quantity:string,unit:string,values:number[]):Metric=>{
    const mean=values.reduce((a,b)=>a+b,0)/values.length;
    return {quantity,unit,min:Math.min(...values),max:Math.max(...values),mean,
      ...(values.length>1?{sampleSd:Math.sqrt(values.reduce((sum,v)=>sum+(v-mean)**2,0)/(values.length-1))}:{})};
  };
  const metrics:Metric[]=[];
  const trace = id === "creep" || id === "relaxation";
  if (trace) {
    if (rows.some((r,i) => i && r[0] <= rows[i-1][0])) throw new Error("Enter times in increasing order for one trace.");
    if(rows[0][2]<=0 || rows.some(r=>r[2]!==rows[0][2])) throw new Error("Keep the same positive load or imposed travel for the full trace.");
    const unit = id === "creep" ? "mm" : "N";
    metrics.push(metric("Initial at " + rows[0][0] + " s", unit, [rows[0][1]]),
      metric("Final at " + rows.at(-1)![0] + " s", unit, [rows.at(-1)![1]]));
  } else if (id==="gauge") {
    if(rows.some(v=>!(v[0]<v[1]&&v[1]<v[2]&&v[3]<v[4]&&v[4]<v[5]&&v.slice(0,3).every((x,i)=>x>v[i+3]))))
      throw new Error("Enter the three increasing outside widths, then their three increasing inside gaps.");
    gaugeColumns.forEach((label,i)=>metrics.push(metric(label,"mm",column(i))));
  } else if (id === "dimensions") {
    [70,12,1.6,6].forEach((nominal,i) =>
      metrics.push(metric(t.columns[i].split(" ")[0] + " error", "mm", column(i).map(v => v - nominal))));
  } else if (id === "density") {
    metrics.push(metric("Effective density", "g/cm³", rows.map(([g,x,y,z]) => 1000*g/(x*y*z))));
    if (metrics[0].max > 25) throw new Error("Check grams and millimeter dimensions.");
  } else if (id.startsWith("shore_")) {
    metrics.push(metric("Hardness", t.columns[0], column(0)));
  } else if (id === "tilt" || id === "slide") {
    if (id === "slide" && column(0).some(v => v !== rows[0][0]))
      throw new Error("Keep the normal load fixed within a set of sliding repeats.");
    metrics.push(metric(id === "tilt" ? "Static μ" : "Kinetic μ", "",
      rows.map(([a,b]) => id === "tilt" ? Math.tan(a*Math.PI/180) : b/a)));
  } else {
    if (column(0).some(v => v !== rows[0][0])) throw new Error("Keep the same load or same imposed travel for one set of repeats.");
    if (id === "tension") {
      const stresses=rows.map(([,load,width,thickness])=>load/(width*thickness));
      metrics.push(metric("Nominal stress","MPa",stresses),
        metric("Secant modulus","MPa",stresses.map(s=>s*100/rows[0][0])));
    } else if (id === "force") {
      metrics.push(metric("Force at " + rows[0][0] + " mm", "N", column(1)));
    } else if (id === "bend") {
      const k = rows.map(([g,d]) => g*0.00980665/d);
      metrics.push(metric("Secant stiffness", "N/mm", k));
      // Withhold small-deflection quantities if even one reading plus the
      // supplied absolute error could be outside the beam approximation.
      const shortest=50-(e[4]??0);
      if (Math.max(...column(1))+(e[1]??0) <= .05*shortest) {
        const ei=k.map(v => v*50**3/3);
        metrics.push(metric("Apparent EI at 50 mm", "N·mm²",ei));
        if (width>0 && thickness>0 && shortest>=16*(thickness+(e[3]??0))) {
          metrics.push(metric("Apparent bending modulus", "MPa",ei.map(v=>v*12/(width*thickness**3))));
        }
      }
    } else {
      if (rows.some(row => row.slice(1).some(d => d > 2.5)))
        throw new Error("Transfer comparison requires deflection ≤ 2.5 mm. Reduce the common load.");
      for (const c of [true,false]) metrics.push(metric((c ? "C" : "D") + " observed minus ideal", "mm",
        rows.map(([,a,b,x,y]) => c ? x - 8/(7/b+1/a) : y - 8/(7/a+1/b))));
    }
  }
  const show = (v: number) => String(Number(v.toPrecision(4)));
  const control = t.paired || ["bend","force","slide","tension"].includes(id);
  // A different load or imposed travel is a different observation, even with identical free-text notes.
  const regime = control ? t.columns[0] + " = " + column(0)[0] : trace ? t.columns[2]+" = "+rows[0][2]+", trace to "+rows.at(-1)![0]+" s" : "Same protocol";
  const controlSummary = control ? regime + " · " + (id === "force" ? "" : t.columns.slice(1).map((label,i) => {
    const v = column(i+1), a = Math.min(...v), b = Math.max(...v);
    return label + " " + show(a) + (a === b ? "" : "–" + show(b));
  }).join(" · ") + " · ") : "";
  const results=includeErrors(id,rows,metrics,errorSpec,width,thickness);
  const fixed=fixedInputNote(id,errorSpec,results.length);
  const summary = (id==="gauge"?gaugeSummary(results)+" · ":"") + controlSummary + results.map(m => m.quantity + " " + show(m.mean) +
    (m.min !== m.max ? " [" + show(m.min) + "–" + show(m.max) + "]" : "") + (m.unit ? " " + m.unit : "")+
    (m.boundedMin!==undefined&&m.boundedMax!==undefined?" (with error ≈ "+show(m.boundedMin)+" to "+show(m.boundedMax)+")":"")).join(" · ")+
    (errorSpec?" · ± "+errorSpec.absolute.join(", ")+" for "+errorSpec.inputs:"")+(fixed?" · "+fixed:"");
  return { test: t.id, summary, metrics:results, regime, count: rows.length, columns: t.columns,
    ...scope,...(errorSpec?{errorSpec}:{}), ...(control?{referenceInput:rows[0][0]}:{}), ...(trace?{trace:rows.map(([x,y])=>[x,y]),referenceInput:rows[0][2]}:{}),
    limits: errorSpec?"Only this setup. Brackets show observed extrema. Error spans cover direct inputs to each calculation at the recorded controls. No confidence level, fixture correction or different load assumed."+(fixed?" "+fixed:""):
      "Within this setup only. Brackets show observed extrema. No instrument accuracy supplied. No certification or conversion across properties." };
}

export async function materialLab(q: LabRequest) {
  if(q.gauge && (q.test!=="gauge"||q.action!=="observe"))throw new Error("Use gauge only with observe on the fit gauge.");
  if (q.action === "catalog") return { status: "lab", tests:tests.map(t=>{
    const errors=errorField(t.id);
    return {...t,setupFields:[...setupFields(t),...(errors?[errors]:[])]};
  }) };
  const t = find(q.test);
  if (q.action === "observe") {
    try {
      const observation=observe(t.id,q.readings??"",q.setup);
      return {status:"observation",observation,...(q.gauge?{prediction:gaugePrediction(observation.metrics,q.gauge)}:{})};
    }
    catch (error) {
      if (q.report_input_errors && error instanceof Error) return {status:"invalid_readings", message:error.message};
      throw error;
    }
  }
  let bytes = await readFile(new URL("../../src/cad/specimens/" + t.model, import.meta.url));
  if (t.paired) {
    const names = q.materials;
    if (!names || names.length !== 2 || names.some(s => !s.trim() || /[\x00-\x1f;]/.test(s))) throw new Error("Select both material slots.");
    // Only change slot declarations in the bundled design. No access to user paths or G-code.
    const zip = await JSZip.loadAsync(bytes);
    const config = "Metadata/project_settings.config";
    const settings = JSON.parse(await zip.file(config)!.async("string"));
    zip.file(config, JSON.stringify({ ...settings, filament_type: names }), {date: new Date("1980-01-01T00:00:00Z")});
    bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  }
  // The recipe belongs to these bytes. The client forwards it only while the specimen is unchanged.
  // Single-material solids can use the current tool's layer profile. The equal-layer laminate cannot.
  const process = t.id==="density" || t.id==="section" ? {enableSupport:false} : { wallLoops: 2, sparseInfillDensity: "100%", enableSupport: false, ...(t.paired ? { layerHeightMm: 0.2 } : {}) };
  return {status:"specimen", process, model: { name: t.model, sha256: createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64") }};
}
