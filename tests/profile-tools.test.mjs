import test from "node:test";
import assert from "node:assert/strict";
import {prusaProfileTools} from "../dist/counterpart/profile-tools.js";
import {genericDesignContext} from "../dist/counterpart/design-context.js";
test("XL config, MMU config and a physical tool-zero report stay separate",()=>{
 const p=prusaProfileTools("printer_model = XL5\nnozzle_diameter = 0.4,0.4,0.4,0.6,0.8\nsingle_extruder_multi_material = 0");
 assert.deepEqual(p,{model:"XL5",nozzleDiametersMm:[.4,.4,.4,.6,.8],singleExtruderMultiMaterial:false});
 const r=genericDesignContext({profileTools:p,observedAt:1000,facts:{nozzleReport:{toolIndex:0,diameterMm:.4,mmu:false}}});
 assert.equal(r.tools,undefined);assert.equal(r.externalHolders,undefined);assert.equal(r.observedAt,"1970-01-01T00:00:01.000Z");
 assert.equal(r.profileTools.nozzleDiametersMm.length,5);
 assert.equal(prusaProfileTools("nozzle_diameter = 0.4,0.4,0.4,0.4,0.4\nsingle_extruder_multi_material = 1").singleExtruderMultiMaterial,true);
 for(const s of ["[printer:XL2]\nnozzle_diameter=0.4","nozzle_diameter=0.4\nnozzle_diameter=.8","nozzle_diameter=.4,bad","filament_diameter=1.75"])assert.equal(prusaProfileTools(s),undefined);
});

