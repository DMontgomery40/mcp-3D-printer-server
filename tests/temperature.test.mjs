import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {cadMaterials} from "../dist/cad/materials.js";
import {temperature} from "../dist/cad/temperature.js";
const get=(grade,q={})=>cadMaterials({service:{kind:"temperature",grade,...q}});
const table=JSON.parse(await readFile(new URL("../src/cad/temperature-data.json",import.meta.url)));
const close=(x,y)=>assert.ok(Math.abs(x-y)<1e-5,String(x)+" vs "+y);

test("PLA tensile stiffness and strength change independently under load. Bending uses a distinct test",async()=>{
  const common={temperature_c:50,reference_c:25,axis:"xy"};
  const t=await get("Bambu PLA Basic",{...common,area_mm2:12,length_mm:40});
  assert.equal(t.match,"family_reference");
  const [a]=t.rows;
  assert.equal(a.grade,"SMARTFIL PLA");
  close(a.uniform_tension.nominal_peak_n,23.66*12);
  close(a.uniform_tension.axial_stiffness_n_mm,2443*12/40);
  assert.equal(a.uniform_tension.nominal_yield_n,undefined);
  close(a.relative_to_reference.modulus,2443/3001);
  close(a.relative_to_reference.strength,23.66/57.26);
  const b=await get("SMARTFIL PLA",{...common,test_mode:"flexure",initial_travel_mm:1.5});
  assert.equal(b.match,"reported_grade");
  close(b.rows[0].relative_to_reference.modulus,2350/2890);
  close(b.rows[0].relative_to_reference.strength,49.32/90.59);
  close(b.rows[0].sensitivity_travel_mm,1.5*2890/2350);
  assert.equal(b.rows[0].points,undefined);
  assert.match(b.sources.T6.method,/D790/);
});

test("ABS has a bracketed estimate, never extrapolates past the observed range or borrows a filled material",async()=>{
  const [a]=(await get("Bambu ABS",{temperature_c:50,reference_c:20})).rows;
  assert.equal(a.at_temperature.basis,"linear_between_tests");
  close(a.at_temperature.values.modulus_mpa,1150);
  close(a.at_temperature.values.strength_mpa,18.5);
  assert.equal(a.at_temperature.values.pm_strength_mpa,undefined);
  assert.equal(a.at_temperature.bracket[0].pm_strength_mpa,2);
  assert.equal(a.at_reference.values.strength_mpa,32);
  assert.equal(a.leave_one_temperature_out.strength_mpa.levels,2);
  assert.equal((await get("ABS",{temperature_c:70})).rows[0].at_temperature.basis,"outside_observations");
  assert.equal((await get("ASA",{study:"T4",temperature_c:60})).status,"no_matched_test");
  assert.equal((await get("Bambu ASA-CF",{temperature_c:60})).rows[0].at_temperature.values.strength_mpa,33.1);
  assert.equal((await get("ABS",{axis:"z",study:"T3"})).status,"no_matched_test");
  assert.equal((await get("ABS",{axis:"edge",study:"T3"})).status,"no_matched_test");
});

test("heat treatment and test temperature remain independent. Even at equal loads unannealed PAHT is non-monotone",async()=>{
  const [cold]=(await get("Bambu PAHT-CF",{temperature_c:70,reference_c:110})).rows;
  close(cold.relative_to_reference.modulus,.25);
  assert.equal(cold.room_unspecified.strength_mpa,89.1);
  assert.equal(cold.at_temperature.values.yield_mpa,6.4);
  const a=await get("Sunlu ePAHT-CF15",{treatment:"annealed",temperature_c:60,detail:true});
  assert.equal(a.total,3);
  assert.equal(a.next_offset,2);
  assert.equal((await get("PAHT-CF",{treatment:"annealed",detail:true,offset:2})).rows.length,1);
  const [hot]=(await get("PAHT-CF",{anneal_c:150,temperature_c:60})).rows;
  assert.equal(hot.at_temperature.values.strength_mpa,54.2);
  assert.equal(hot.room_unspecified,undefined);
  assert.equal((await get("PAHT-CF",{temperature_c:23})).rows[0].at_temperature.values,undefined);
  assert.equal((await get("PAHT-CF",{anneal_c:110})).status,"no_matched_test");
});

test("a separate control never becomes a synthetic in-situ measurement. Missing modulus isn't guessed from strength",async()=>{
  const [r]=(await get("PA12-CF",{temperature_c:82,reference_c:21,axis:"z"})).rows;
  assert.equal(r.source,"T1");
  assert.equal(r.at_reference.basis,"separate_room_control");
  assert.equal(r.relative_to_reference,undefined);
  assert.equal(r.external_control.modulus_mpa,3000);
  assert.equal(r.at_temperature.values.modulus_mpa,1210);
  const [hi]=(await get("Stratasys ULTEM 9085 resin",{temperature_c:145,reference_c:132,area_mm2:8,length_mm:21})).rows;
  assert.ok(hi.at_temperature.values.strength_mpa>21.7);
  assert.ok(hi.at_temperature.values.strength_mpa<27.6);
  assert.equal(hi.relative_to_reference.modulus,undefined);
  assert.equal(hi.uniform_tension.axial_stiffness_n_mm,undefined);
  const [xy]=(await get("PA12-CF",{temperature_c:23,axis:"xy"})).rows;
  assert.equal(xy.source,"T2A");
  assert.equal(xy.at_temperature.values.modulus_mpa,2180);
  assert.equal(xy.scatter,"SD");
});

test("relative data stay dimensionless and never convert to loads. CNC controls are excluded",async()=>{
  const [p]=(await get("3DXtech CarbonX PEEK + CF10",{temperature_c:130,reference_c:110,area_mm2:10})).rows;
  assert.equal(p.at_temperature.values.strength_fraction_of_room,.65);
  close(p.relative_to_reference.modulus,.88/.91);
  assert.equal(p.uniform_tension,undefined);
  assert.equal((await get("PEEK",{study:"T5A"})).status,"no_matched_test");
  const [cryogenic]=(await get("PEEK-CF",{temperature_c:-175,reference_c:25})).rows;
  assert.ok(cryogenic.relative_to_reference.strength<.16);
  assert.ok(cryogenic.relative_to_reference.modulus>1);
  const [gf]=(await get("PA6-GF",{temperature_c:90,study:"T4",area_mm2:10})).rows;
  assert.equal(gf.uniform_tension,undefined);
  assert.ok(gf.at_temperature.values.modulus_mpa>190);
});

test("inconsistent thermal requests fail visibly instead of mixing load modes or data",async()=>{
  await assert.rejects(get("ABS",{reference_c:20}),/temperature_c/);
  await assert.rejects(get("ABS",{temperature_c:25,length_mm:4}),/area_mm2/);
  await assert.rejects(get("ABS",{test_mode:"flexure",temperature_c:25,area_mm2:4}),/tensile/);
  await assert.rejects(get("PLA",{temperature_c:30,initial_travel_mm:2,reference_c:25}),/flexure/);
  await assert.rejects(get("PAHT-CF",{treatment:"as_printed",anneal_c:150}),/conflict/);
  await assert.rejects(get("ABS",{family:"PETG"}),/Conflicting/);
  await assert.rejects(get("ASA",{nozzle_c:260}),/do not apply/);
  await assert.rejects(get("ASA",{temperature_c:-274}),/cad_materials/);
});

test("every point round-trips through the actual tool and the table has no repeated temperature or dangling source",async()=>{
  for(const s of table.series){
    const query={grade:s.grade,kind:"temperature",axis:s.axis,study:s.source,test_mode:s.mode,...(s.anneal_c?{anneal_c:s.anneal_c}:{})};
    const y=await cadMaterials({service:query});
    assert.equal(y.match,"reported_grade",s.grade);
    assert.equal(y.total,1,s.grade);
    assert.ok(table.sources[s.source].sha256.match(/^[a-f0-9]{64}$/));
    assert.ok(table.sources[s.source].url.startsWith("https://"));
    assert.deepEqual(y.rows[0].points,s.points);
    let last=-Infinity;
    for(const p of s.points){
      assert.ok(p.c>last); last=p.c;
      const z=temperature({...query,temperature_c:p.c},[],table);
      assert.deepEqual(z.rows[0].at_temperature.values,p);
      for(const [k,v] of Object.entries(p))if(k!=="c")assert.ok(Number.isFinite(v)&&v>0);
      if(p.yield_mpa)assert.ok(p.strength_mpa>=p.yield_mpa);
    }
  }
});

test("a range includes the interior minimum and excludes properties and spans with missing data",async()=>{
  const [pa]=(await get("PAHT-CF",{temperature_c:100,through_c:60})).rows;
  assert.deepEqual(pa.interval.extrema.modulus_mpa,{min:350,at_min_c:70,max:1000,at_max_c:100});
  assert.equal(pa.interval.extrema.strength_mpa.at_min_c,80);
  const [abs]=(await get("ABS",{temperature_c:35,through_c:50})).rows;
  assert.deepEqual(abs.interval.temperatures_c,[35,40,50]);
  assert.equal(abs.interval.extrema.modulus_mpa.min,1150);
  const [cf]=(await get("PA12-CF",{axis:"z",temperature_c:-40,through_c:82})).rows;
  assert.equal(cf.interval.basis,"separate_room_control");
  const [pei]=(await get("Stratasys ULTEM 9085 resin",{temperature_c:82,through_c:149})).rows;
  assert.equal(pei.interval.extrema.modulus_mpa,undefined);
  assert.equal(pei.interval.extrema.strength_mpa.at_min_c,149);
  const [pla]=(await get("PLA",{temperature_c:25,through_c:65})).rows;
  assert.equal(pla.interval.basis,"incomplete_coverage");
  await assert.rejects(get("PLA",{through_c:40}),/temperature_c/);
});

test("interval calculations return each governing temperature, including reverse sweeps",async()=>{
  for(const [from,through] of [[25,50],[50,25]]){
    const [a]=(await get("PLA",{temperature_c:from,through_c:through,area_mm2:10,length_mm:20})).rows;
    close(a.uniform_tension.nominal_peak_n,236.6);
    assert.equal(a.uniform_tension.governing_peak_c,50);
    close(a.uniform_tension.axial_stiffness_n_mm,1221.5);
    const [b]=(await get("PLA",{test_mode:"flexure",temperature_c:from,through_c:through,reference_c:25,initial_travel_mm:1.5})).rows;
    close(b.sensitivity_travel_mm,1.5*2890/2350);
    assert.equal(b.governing_travel_c,50);
  }
  const [pa]=(await get("PAHT-CF",{temperature_c:60,through_c:110,area_mm2:10,length_mm:20})).rows;
  assert.equal(pa.uniform_tension.governing_peak_c,80);
  assert.equal(pa.uniform_tension.governing_stiffness_c,70);
  const [partial]=(await get("PLA",{temperature_c:25,through_c:55,area_mm2:12})).rows;
  assert.equal(partial.uniform_tension,undefined);
});

test("room proxies use a separate sensitivity and never extend the measured series",async()=>{
  const [p]=(await get("PLA",{temperature_c:50,reference_c:23,initial_travel_mm:1.5,test_mode:"flexure"})).rows;
  assert.equal(p.reference_sensitivity.basis,"nearby_test");
  assert.equal(p.reference_sensitivity.offset_c,2);
  assert.equal(p.sensitivity_travel_mm,undefined);
  close(p.reference_sensitivity.sensitivity_travel_mm,1.5*2890/2350);
  const a=await get("PAHT-CF",{temperature_c:70,reference_c:23});
  assert.equal(a.annealed_available,3);
  assert.deepEqual(a.anneal_options_c.sort(),[150,175,200]);
  const [b]=a.rows;
  assert.equal(b.reference_sensitivity.basis,"unspecified_room");
  close(b.reference_sensitivity.relative_to_reference.modulus,350/6600);
  const [cold]=(await get("PLA",{temperature_c:40,reference_c:10})).rows;
  assert.equal(cold.reference_sensitivity,undefined);
  assert.ok(cold.next);
});

test("generic filled PA may be refined by the actual matrix but an identified product may not",async()=>{
  assert.equal((await get("Generic PA-CF",{family:"PA12-CF",axis:"xy"})).rows[0].grade,"Fiberlogy PA12 CF15");
  await assert.rejects(get("Generic PA-CF",{family:"PET-CF"}),/Conflicting/);
  await assert.rejects(get("Bambu PAHT-CF",{family:"PA12-CF"}),/Conflicting/);
});

test("compact units in user requests trigger the operating-temperature hint",async()=>{
  const {passGuidance}=await import("../dist/cad/design-pass.js");
  const guidance=brief=>passGuidance(JSON.stringify({brief,question:true,printer:{}}),{},"").design;
  for(const t of ["60C","60°C","60 °C","140 F","60 degrees C","60 degrees Celsius","140°F"])
    assert.match(guidance("Will it retain its shape at "+t+"?"),/temperature_c/,t);
  assert.doesNotMatch(guidance("Bright orange pencil box"),/temperature_c/);
});

