import {assertNonStudioClaritySafe,globalControls,readSlotProfiles} from "./clarity.js";
import {inspectSafe3mfFile} from "../safety/archive.js";
import { changedControls } from "./compare-controls.js";
import type { NativeNotice } from "./slice-notices.js";
import type { RegionalSetting } from "./section-settings.js";
import { includeMixedSlots } from "./optical.js";
import { type Controls, withProjectControls } from "./process-project.js";
import { mismatch } from "./slice-review.js";
import { checkProcess } from "./verify-process.js";

/** Shared boundary for manual slicing, template slicing, cached results and
 * print-time slicing. A model with a virtual mixture carries its own intent. */
export type SlicePlan=Awaited<ReturnType<typeof checkProcess>>;
export async function runProcessSlice<T extends {path:string;notices?:NativeNotice[]}>(
    model:string,slicer:string,plate:number|undefined,original:Controls,
    run:(file:string,keys:Controls,clearSlots?:number[])=>Promise<T>,
    stage:"final"|"measure-pauses"="final",loadFilaments?:string):Promise<T&{process_plan?:SlicePlan;source_regions?:RegionalSetting[]}>{
  const initial=original.process_intent?JSON.parse(original.process_intent):undefined;
  const {process_intent:requested}=await includeMixedSlots({stl_path:model,process_intent:initial});
  const controls=requested?{...original,process_intent:JSON.stringify(requested)}:original;
  const dialect=slicer==="prusaslicer"?"prusa":slicer==="bambustudio"?"studio":"orca";
  if(requested?.goals.includes("beam-interlocking") && (dialect==="prusa" || !/\.3mf$/i.test(model)))
    throw new Error("Beam interlocking needs a compatible multi-material 3MF with touching volumes. Use geometric anchors for this path.");
  if(requested?.goals.includes("optical-mix")&&dialect!=="studio")
    throw new Error("Virtual color sublayers require a compatible Studio slice. Check the selected slicer.");
  if(requested?.clear_slots?.length){
    if(dialect!=="studio")
      throw new Error("Per-slot clear-through (process_intent.clear_slots) requires Bambu Studio with a multi-material 3MF so non-viewing parts keep their own process. On this slicer, slice the viewing part on its own plate without clear_slots.");
    if(!/\.3mf$/i.test(model))
      throw new Error("process_intent.clear_slots requires a multi-material 3MF with per-part filament assignments. For a single-material STL, omit clear_slots.");
  }else if(requested?.goals.includes("clear-through")&&dialect!=="studio"&&/\.3mf$/i.test(model)){
    const {archive}=await inspectSafe3mfFile(model);
    await assertNonStudioClaritySafe(archive);
  }
  const suppliedProfiles=dialect==="studio"&&requested?.goals.includes("clear-through")?await readSlotProfiles(loadFilaments):[];
  return withProjectControls(model,controls,dialect,async(file,adjusted,limits,regional,scope)=>{
    // A flat export can discard every per-object or layer override.
    const clearSlots=dialect==="studio"&&requested?.goals.includes("clear-through")?scope?.slots??[]:undefined;
    const sliced=await run(file,scope?globalControls(controls):controls,clearSlots);
    const output={...sliced,source_regions:regional};
    // A private first pass supplies layer heights and opening geometry only.
    // Only the returned, paused artifact can establish process compliance.
    if(stage==="measure-pauses")return output;
    const index=plate&&plate>0?plate-1:undefined;
    // Bambu Studio CLI only accepts support_threshold_angle 1..90, so 0 leaves Studio's own angle in place.
    // Orca and Prusa still receive 0 and must keep verifying it.
    const verifyControls = dialect === "studio" && controls.support_threshold_angle === "0"
      ? { ...controls, support_threshold_angle: undefined }
      : controls;
    if(!requested){
      const updates=await changedControls(output.path,index,verifyControls).catch(():NativeNotice[]=>[
        {kind:"advice",text:"The slice settings could not be compared with this request. Inspect the selected plate."}]);
      return updates.length ? {...output,notices:[...(output.notices??[]),...updates]} : output;
    }
    const verified=await checkProcess(output.path,index,requested,verifyControls,adjusted,limits,regional,scope)
      .catch(error=>{throw mismatch(output,error)});
    return {...output,process_plan:verified};
  },suppliedProfiles);
}

