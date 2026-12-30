import assert from "node:assert/strict";
import test from "node:test";
import { projectProcessForTarget } from "../dist/slicer/project-process.js";

const source = Object.freeze({
  from:"project",version:"02.05.03.00",printer_model:"Source",print_settings_id:"old",
  different_settings_to_system:["enable_support;support_filament;interlocking_beam;wall_loops;top_surface_pattern","wall_filament"],
  wall_filament:"1",sparse_infill_filament:"1",solid_infill_filament:"1",support_filament:"2",wall_loops:"5",
  enable_support:"1",interlocking_beam:"1",layer_height:"0.16",top_surface_pattern:"monotonic",
  print_extruder_variant:["old"],machine_start_gcode:"old machine",print_extruder_id:["1","2"],
});
const target = {printer_model:"Target", default_print_profile:"target normal"};
test("implicit legacy tool selectors follow part assignments across printer changes",()=>{
  for (const machine of [target,{...target,printer_model:"Source"}]) {
    const adapted=projectProcessForTarget(source,machine);
    assert.deepEqual([adapted.wall_filament,adapted.sparse_infill_filament,adapted.solid_infill_filament],["0","0","0"]);
    assert.equal(adapted.support_filament,"2");
    assert.equal(adapted.wall_loops,"5");
    assert.equal(adapted.top_surface_pattern,"monotonic");
    assert.equal(adapted.interlocking_beam,"1");
    assert.equal(adapted.layer_height,"0.16");
    assert.equal(source.wall_filament,"1");
  }
  const adapted=projectProcessForTarget(source,target);
  assert.equal(adapted.print_settings_id,"target normal");
  for(const key of ["machine_start_gcode","print_extruder_variant","print_extruder_id"])
    assert.equal(adapted[key],undefined);
});
test("explicit walls, custom presets, and current Studio selectors survive",()=>{
  const custom={...source,different_settings_to_system:["wall_filament;solid_infill_filament"]};
  assert.equal(projectProcessForTarget(custom,target).wall_filament,"1");
  assert.equal(projectProcessForTarget(custom,target).sparse_infill_filament,"0");
  assert.equal(projectProcessForTarget({...source,from:"user"},target).wall_filament,"1");
  assert.equal(projectProcessForTarget({...source,different_settings_to_system:undefined},target).wall_filament,"1");
  for(const version of ["02.09.00.00","02.10.03.00","03.00.00.00"]) {
    assert.equal(projectProcessForTarget({...source,version},target).wall_filament,"1");
  }
});

