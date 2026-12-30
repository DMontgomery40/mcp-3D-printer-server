import test from 'node:test';
import assert from 'node:assert/strict';
import {withPrintQuality,mergeProcessKeys as applyProcessOverrides} from '../dist/slicer/print-quality.js';
import {parseProcessOverrides as parse} from '../dist/slicer/process-overrides.js';
import {orcaProcessOverrides} from '../dist/stl/stl-manipulator.js';

const parseProcessOverrides=(input,nozzle)=>orcaProcessOverrides(parse(input,nozzle));

test('a stronger sheet choice cannot trim the walls or infill of a designed process',()=>{
  const settings=(strength,design_minimums,other={})=>parseProcessOverrides(
    withPrintQuality({strength,design_minimums,...other},0.4),0.4);
  assert.deepEqual(settings('strong',{wall_loops:6,sparse_infill_density:'50%'}),
    {wall_loops_floor:'6',sparse_infill_density_floor:'50%'});
  assert.deepEqual(settings('strong',{strength:'max'}),
    {wall_loops_floor:'6',sparse_infill_density_floor:'40%'});
  assert.deepEqual(settings('max',{wall_loops:3,sparse_infill_density:'73%'}),
    {wall_loops_floor:'6',sparse_infill_density_floor:'73%'});
  assert.deepEqual(settings('strong',{wall_loops:8,sparse_infill_density:'0%'}),
    {wall_loops_floor:'8',sparse_infill_density_floor:'25%'});
  // The direct API's explicit operator choices still have their documented meaning.
  assert.deepEqual(settings('max',undefined,{wall_loops:2,sparse_infill_density:'9%'}),
    {wall_loops:'2',sparse_infill_density:'9%'});
  for(const bad of [{wall_loops:-1},{strength:'nonsense'},{sparse_infill_density:'200%'},{wall_loops:1.5},{copies:5},[],null])
    assert.throws(()=>settings('strong',bad),/design_minimums/);
  assert.throws(()=>settings('standard',{wall_loops:4}),/design_minimums/);
});


test('an STL printer preset cannot bypass a design minimum, including solid infill',()=>{
  const request={strength:'strong',design_minimums:{wall_loops:5,sparse_infill_density:'100%'}};
  const resolve=extra=>parseProcessOverrides(withPrintQuality({...request,...extra},0.4),0.4);
  const overrides=resolve({wall_loops:2,sparse_infill_density:'15%'});
  assert.deepEqual(overrides,{wall_loops_floor:'5',sparse_infill_density_floor:'100%'});
  assert.deepEqual(resolve({wall_loops:8,sparse_infill_density:'47.5%'}),
    {wall_loops_floor:'8',sparse_infill_density_floor:'100%'});
  assert.throws(()=>resolve({wall_loops:4.5}),/wall_loops/);
  assert.throws(()=>resolve({sparse_infill_density:'200%'}),/density/);
  for(const type of ['bambustudio','orcaslicer']) {
    const result=applyProcessOverrides({wall_loops:'9',sparse_infill_density:'25%',sparse_infill_pattern:'gyroid'},overrides,type);
    assert.equal(result.wall_loops,'9');
    assert.equal(result.sparse_infill_density,'100%');
    assert.equal(result.sparse_infill_pattern,type==='bambustudio'?'zig-zag':'rectilinear');
  }
});
