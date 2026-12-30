import {readFile} from "node:fs/promises";
import {test} from "node:test";
import assert from "node:assert/strict";
import {cadMaterials} from "../dist/cad/materials.js";
import {endurance} from "../dist/cad/service.js";
const get=(kind,grade,options={})=>cadMaterials({service:{kind,grade,...options}});
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-5, String(a)+" versus "+b);
test("C-bend under sustained load uses initial deflection, separates one-hour oven steps, and keeps tests separate",async()=>{
  const q=await get("creep","GFB00",{days:5,study:"M432",detail:true,initial_travel_mm:2});
  assert.equal(q.match,"reported_grade");
  assert.equal(q.rows.length,2);
  assert.equal(q.rows[0].grade,"Bambu ABS");
  near(q.rows[0].sensitivity_travel_mm,2*1.42/1.08);
  near(q.rows[1].sensitivity_travel_mm,2*5.83/4.51);
  assert.equal(q.rows[1].mass_g,1500);
  const lab=(await get("creep","Polymaker PolyLite PLA")).rows[0];
  near(lab.drift_mm,2.53);
  near(lab.separate_heat_step.increment_mm,6.09);
  assert.equal(lab.separate_heat_step.temperature_c,47);
  assert.ok((await get("creep","Fiberlogy PCTG",{days:3.5})).rows[0].method.includes("log_time"));
  const early=(await get("creep","Bambu PPA-CF",{days:.5,study:"M408"})).rows[0];
  near(early.reading_mm,12.35+.04*(.5**early.shape.exponent));
  assert.match(early.subday,/Projection/);
  assert.equal(early.shape.series,27);
  assert.equal((await get("creep","Bambu ASA",{days:60,study:"M416"})).rows[0].reading_mm,undefined);
  assert.equal((await get("creep","Polymaker PolyMide PA12-CF",{initial_travel_mm:.3})).rows[0].sensitivity_travel_mm,undefined);
  assert.equal((await get("creep","Bambu ASA",{study:"M398",days:6})).rows[0].fixture_deflection_ratio,undefined);
  assert.equal((await get("creep","Bambu ASA",{fixture_mass_g:240})).status,"no_matched_test");
  near((await get("creep","Bambu PA6-GF",{treatment:"annealed"})).rows[0].drift_mm,1.33);
});
test("Independent lengths, warping and fastener trials retain each machine, material and process",async()=>{
  const a=await get("dimension","Bambu ASA",{length_mm:160});
  assert.deepEqual(a.rows.map(x=>x.signed_error_mm).sort(),[-.38,-.45].sort());
  assert.deepEqual(a.rows.map(x=>x.proportional_scenario_mm).sort(),[159.24,159.1].sort());
  assert.ok(a.rows.every(x=>x.printer==="X1C"&&!x.warp));
  const m=await get("dimension","Bambu PA6-CF",{treatment:"as_printed"});
  near(m.rows[0].signed_error_mm,.35);
  const w=await get("warp","Bambu ASA");
  assert.equal(w.rows[0].score,1);
  assert.equal(w.rows[0].printer,"P1P");
  const [plain,cf]=await Promise.all(["Bambu ASA","Bambu ASA-CF"].map(g=>get("fixture",g).then(x=>x.rows[0])));
  assert.ok(plain.hook_break_n>cf.hook_break_n && plain.bend_30s_mm>cf.bend_30s_mm);
  assert.deepEqual(cf.retighten_deg,[17,23]);
  assert.ok(plain.impact_j>cf.impact_j);
  const first=await get("warp","ASA");
  const rest=await get("warp","ASA",{offset:first.next_offset});
  assert.equal(new Set([...first.rows,...rest.rows].map(x=>x.grade)).size,10);
});
test("Weathering changes use the same grade and color controls without confusing outdoor service and accelerated tests",async()=>{
  const a=await get("weather","Bambu ASA",{regime:"outdoor_weather_98d"});
  assert.equal(a.match,"family_reference");
  assert.equal(a.total,3);
  for(const row of a.rows){
    const [age]=row.observations;
    assert.match(age.condition,/covered/);
    near(age.change_pct,100*(age.value-row.control.value)/row.control.value);
  }
  const q=(await get("weather","ABS",{regime:"xenon_112h",metric:"tensile"})).rows[0];
  near(q.control.value,33.46);
  near(q.observations[0].value,31.3);
  assert.equal(q.observations[0].table,"Table 4");
  const color=await get("weather","ABS",{regime:"xenon_450h",metric:"delta_e"});
  assert.equal(color.rows[0].observations[0].change_pct,undefined);
  const shore=await get("weather","PLA",{regime:"uv_100h",metric:"shore_d"});
  assert.equal(shore.rows[0].observations[0].change_pct,undefined);
  assert.equal((await get("weather","PLA",{regime:"uvb_310nm_24h_3cycles"})).total,1);
});
test("Failure cycles and run-outs stay distinct. No extrapolation, transfer across stress ratios or stress-curve fitting through a run-out",async()=>{
  const run=await get("fatigue","ASA",{amplitude_mpa:4,target_cycles:1e6});
  const l=run.rows[0].levels[0];
  assert.deepEqual([l.failed,l.censored,l.observed_median_cycles,l.observed_survival_fraction],[0,1,undefined,1]);
  const failures=await get("fatigue","Bambu ASA",{amplitude_mpa:4.32,target_cycles:240000,detail:true});
  assert.equal(failures.rows[0].levels[0].observed_survival_fraction,.5);
  assert.equal(failures.rows[0].levels[0].points.length,2);
  const beyond=await get("fatigue","ASA",{amplitude_mpa:4,target_cycles:2e6});
  assert.equal(beyond.rows[0].levels[0].observed_survival_fraction,undefined);
  for(const [amplitude_mpa,basis] of [[3,"nearest_only_outside_range"],[4.2,"bracket_only"],[4.6,"within_fixture_log_log"]])
    assert.equal((await get("fatigue","ASA",{amplitude_mpa})).rows[0].basis,basis);
  const diff=(await get("fatigue","ASA",{amplitude_mpa:4.6,stress_ratio:-1})).rows[0];
  assert.equal(diff.basis,"bracket_only");
  assert.deepEqual(diff.different,["stress ratio"]);
  const pla=(await get("fatigue","PLA",{mode:"rotating_bending_fully_reversed",amplitude_mpa:7.5,nozzle_mm:.2,print_speed_mm_s:5,nozzle_c:180}));
  assert.equal(pla.total,1);
  assert.equal(pla.rows[0].levels[0].flagged_failures,1);
  assert.equal(pla.rows[0].hz,100);
  const probs=[{cycles:10,outcome:"runout"},{cycles:10,outcome:"failure"},{cycles:15,outcome:"failure"}];
  near(endurance(probs,10).observed_survival_fraction,2/3);
  assert.equal(endurance(probs,15).observed_median_cycles,15);
});
test("Service results are paged, validated references only, never an extra entry in stock",async()=>{
  await assert.rejects(get("fixture","Bambu ASA",{family:"PLA"}),/Conflicting/);
  await assert.rejects(get("dimension","Bambu ASA",{days:3}),/do not apply/);
  await assert.rejects(get("weather","PLA",{metric:"universal_life"}));
  const d=JSON.parse(await readFile(new URL("../src/cad/service-data.json",import.meta.url),"utf8"));
  const numeric=[...d.creep,...d.fixtures,...d.dimensions,...d.weather,...d.cycles];
  for(const row of numeric){
    assert.match(d.sources[row.source].url,/^https:\/\//);
    assert.match(d.sources[row.source].sha256,/^[a-f0-9]{64}$/);
  }
  assert.equal(d.cycles.flatMap(g=>g.specimens).length,236);
  assert.equal(d.weather.reduce((n,w)=>n+w.observations.length+Number(!!w.control),0),422);
  assert.equal(new Set(d.creep.map(c=>JSON.stringify(c.reading_mm))).size,d.creep.length);
});

test("Creep scenarios use source-held-out shape, avoid the small gap ratio and separate future assumptions",async()=>{
  const a=await get("creep","Bambu PA6-CF",{days:5});
  assert.equal(a.annealed_available,1);
  assert.ok(a.rows.every(r=>!r.anneal));
  const b=await get("creep","Bambu PA6-CF",{days:5,treatment:"annealed",initial_travel_mm:2});
  assert.equal(b.rows[0].fixture_deflection_ratio,undefined);
  near(b.rows[0].drift_mm,.84);
  const m=await get("creep","Bambu ASA",{days:1,study:"M432"});
  const v=m.rows[1];
  assert.equal(v.method,"first_interval_power");
  near(v.drift_mm,1.48*.2**v.shape.exponent);
  assert.ok(v.shape_sensitivity_mm[0]<v.reading_mm&&v.shape_sensitivity_mm[1]>v.reading_mm);
  const p=await get("creep","Bambu ASA",{days:30,study:"M416"});
  const row=p.rows[0];
  assert.equal(row.reading_mm,undefined);
  assert.equal(row.projection.time_multiple,6);
  assert.ok(row.projection.scenario_reading_mm[0]<=row.projection.reading_mm);
  assert.equal(p.sustained,undefined);
  const args={grade:"Bambu PETG Basic",axis:"xy",width_mm:12,thickness_mm:2,span_mm:50,force_n:.2,travel_limit_mm:.65};
  assert.equal((await cadMaterials({beam:args})).sustained,undefined);
  const hold=await cadMaterials({beam:{...args,sustained_days:5}});
  assert.equal(hold.comparison.relation,"within_inputs");
  assert.equal(hold.sustained.some_scenarios_exceed_limit,true);
  assert.equal(hold.sustained.ratios_used,1);
  assert.equal(hold.sustained.optional_test,"creep");
  for(const mods of [{axis:"z"},{exposure:"wet"},{core:{grade:"Bambu ASA",axis:"xy",thickness_mm:1}}]){
    const {sustained}=await cadMaterials({beam:{...args,sustained_days:5,...mods}});
    assert.equal(sustained.status,"unresolved");
    assert.equal(sustained.sensitivity_travel_range_mm,undefined);
  }
});
test("Fixture process changes, off-section failures, individual readings, no-breaks, daily retightening and heat are separate",async()=>{
  const cf=(await get("fixture","Bambu ASA-CF",{study:"M416"})).rows[0];
  near(cf.interlayer_trial.change_pct,100*(31.55/22.1-1));
  assert.deepEqual(cf.interlayer_break_kgf,[21.8,22.4]);
  const z=(await get("fixture","Bambu PPA-CF",{study:"M431"})).rows[0];
  assert.deepEqual(z.survived_tensile_kgf,[205.5]);
  assert.equal(z.tensile_break_kgf.length,1);
  near(z.hook_break_n,Number((64.8*9.80665).toPrecision(7)));
  assert.equal((await get("fixture","Fiberlogy PCTG")).rows[0].vertical_to_flat_break_ratio,undefined);
  const cop=(await get("fixture","Polymaker PolyMide CoPA")).rows[0];
  assert.equal(cop.retighten_daily_deg[1],30.5);
  assert.deepEqual(cop.alternate_interlayer.break_kgf,[60.2,53]);
  assert.equal(cop.after_heat.retighten_deg,47.5);
  const red=(await get("fixture","eSUN eASA")).rows[0];
  assert.equal(red.impact_j,undefined);
  assert.equal(red.impact_exceeds_j,5.37);
});
test("Weather summary covers other pages, elongation and estimates of sampling noise",async()=>{
  const p=await get("weather","PETG");
  assert.equal(p.next_offset,3);
  assert.equal(p.all_products.tensile_uvb_310nm_24h_3cycles.lowest,"PrimaSelect PETG");
  assert.equal(p.all_products.tensile_uvb_310nm_24h_3cycles.change_pct[0],-36.2);
  assert.ok(p.sources.S2.url);
  const e=await get("weather","eSUN ABS Plus",{regime:"xenon_450h"});
  assert.equal(e.total,5);
  assert.equal(e.match,"reported_grade");
  assert.deepEqual(e.all_products.elongation_xenon_450h.change_pct,[-55.8,-29]);
  assert.equal(Object.keys(e.all_products).length,2);
  const y=e.rows[0],m=y.observations[0];
  near(m.difference_se,Math.hypot(m.sd/Math.sqrt(m.n),y.control.sd/Math.sqrt(y.control.n)));
  for(const name of ["Prusament PLA","Prusament PETG"])assert.equal((await get("weather",name)).match,"reported_grade");
});
test("Fatigue past complete failure, stress bounds, mismatch and the geometric center of a tiny sample",async()=>{
  const f=await get("fatigue","ASA",{amplitude_mpa:13.6,target_cycles:1e6});
  assert.equal(f.rows[0].levels[0].observed_survival_fraction,0);
  const g=(await get("fatigue","ASA",{amplitude_mpa:4.32})).rows[0].levels[0];
  assert.equal(g.observed_median_cycles,192376);
  assert.equal(g.log_center_cycles,Number(Math.sqrt(192376*320571).toPrecision(7)));
  assert.equal(g.sparse,true);
  const a=(await get("fatigue","ASA",{min_mpa:0,max_mpa:9.2,frequency_hz:1})).rows[0];
  assert.equal(a.basis,"bracket_only");
  assert.equal(a.interpolated_fixture_cycles,undefined);
  assert.equal(a.sensitivity.cases.length,3);
  assert.equal(a.sensitivity.at_test_hz,10);
  near(a.sensitivity.cases[2].reference_amplitude_mpa,4.6*Math.sqrt(.95));
  const m=(await get("fatigue","ASA",{amplitude_mpa:4.6})).rows[0];
  assert.equal(m.assumed_test_conditions.stress_ratio,.05);
  assert.equal(m.interpolation_check.compared,22);
  for(const o of [{min_mpa:5},{min_mpa:-11,max_mpa:10},{min_mpa:0,max_mpa:10,stress_ratio:.01}])
    await assert.rejects(get("fatigue","ASA",o));
  assert.equal((await get("fatigue","Nylon 12")).rows[0].polymer,"PA12");
  const bad=(await get("fatigue","PLA",{mode:"rotating_bending_fully_reversed",amplitude_mpa:7.5,nozzle_mm:.2,print_speed_mm_s:5,nozzle_c:180})).rows[0];
  assert.equal(bad.levels[0].log_center_cycles,undefined);
});
test("Published 50% survival curves retain the printed angle, load ratio and fit domain, apart from raw failures",async()=>{
  const x=await get("fatigue","New Verbatim PLA",{target_cycles:2e6,detail:true});
  assert.equal(x.total,0);
  const f=x.published_curves.fits;
  assert.equal(f.length,12);
  assert.equal(f.reduce((sum,p)=>sum+p.n,0),143);
  assert.equal(f.find(p=>p.r===0&&p.angle===0).amplitude_mpa,6.1);
  const a=await get("fatigue","PLA",{target_cycles:1e6,study:"S7",print_angle_deg:30});
  assert.equal(a.published_curves.fits.length,4);
  near(a.published_curves.fits[0].amplitude_mpa,4.5*2**(1/4.3));
  assert.equal((await get("fatigue","PLA",{study:"S7",target_cycles:3e6})).published_curves.fits[0].amplitude_mpa,undefined);
  assert.equal((await get("fatigue","PLA",{mode:"rotating_bending_fully_reversed"})).published_curves,undefined);
});
test("An annealed modulus never silently borrows as-printed creep data. Missing unloaded references allow a named peer scenario",async()=>{
  const estimate=async (grade,family)=>(await cadMaterials({beam:{grade,...(family?{family}:{}),axis:"xy",
    width_mm:12,thickness_mm:2,span_mm:50,force_n:.2,sustained_days:5}})).sustained;
  for(const g of ["Bambu ASA","Bambu PA6-CF","Bambu PC","Bambu ABS-GF"]){
    const a=await estimate(g);
    assert.equal(a.starting_treatment,"annealed",g);
    assert.equal(a.status,"unresolved");
    assert.equal(a.ratios_used,undefined);
  }
  const gf=await estimate("Bambu PA6-GF");
  assert.equal(gf.fixture_filter,"annealed");
  assert.match(gf.conditioning[0],/90 min/);
  near(gf.deflection_ratio_range[0],(14.41-12)/(13.08-12));
  for(const g of ["SUNLU ASA","Prusament ASA","eSUN eASA","Overture ASA"]){
    const a=await estimate(g,"ASA");
    assert.equal(a.status,"sensitivity");
    assert.equal(a.match,"family_reference");
    assert.equal(a.ratios_used,5);
    assert.equal(a.starting_treatment,"unreported");
    assert.ok(a.sources.M416);
  }
  const s=await get("creep","SUNLU ASA");
  assert.equal(s.match,"reported_grade");
  assert.equal(s.sustained.ratio_match,"family_reference");
  assert.equal(s.rows.length,1);
  assert.equal((await get("creep","Polymaker PolyMide PA12-CF")).sustained,undefined);
});
test("All reported axial stress pairs round trip with source rounding, while changes in R stay explicit",async()=>{
  const data=JSON.parse(await readFile(new URL("../src/cad/service-data.json",import.meta.url),"utf8"));
  let checked=0;
  for(const s of data.cycles.filter(r=>r.mode==="axial_tension_tension")){
    for (const {min_mpa,max_mpa,amplitude_mpa} of s.specimens){
      const r=(await get("fatigue",s.grade,{min_mpa,max_mpa,frequency_hz:s.hz})).rows[0];
      assert.equal(r.basis,"tested_amplitude");
      assert.equal(r.levels[0].amplitude_mpa,amplitude_mpa);
      assert.equal(r.reported_pair.reported_r,s.r);
      checked++;
    }
  }
  assert.equal(checked,61);
  const notSame=(await get("fatigue","ASA",{min_mpa:.909,max_mpa:9.09})).rows[0];
  assert.equal(notSame.reported_pair,undefined);
  assert.ok(notSame.different.includes("stress ratio"));
  const fit=(await get("fatigue","New Verbatim PLA",{target_cycles:500,print_angle_deg:0})).published_curves.fits;
  const p=fit.find(a=>a.r===.3);
  assert.equal(p.peak_mpa,undefined);
  assert.ok(p.withheld);
  assert.equal(p.uts_mpa,42.6);
});


test("H2C humidity exposure and dry heat are matched post-conditioning comparisons, not temperatures at load",async()=>{
  const ask=(grade,metric,regime="soil_30C_80rh_5w")=>get("weather",grade,{study:"S8",metric,regime});
  const a=await ask("Bambu PLA Basic","tensile_modulus");
  assert.equal(a.match,"family_reference");
  const [v]=a.rows;
  assert.equal(v.settings.printer,"Bambu Lab H2C");
  assert.equal(v.settings.chamber_C,40);
  assert.equal(v.settings.wall_count,4);
  assert.equal(v.control.value,2058.4);
  const [wet]=v.observations;
  assert.equal(wet.tested,"after_lab_conditioning");
  assert.equal(wet.reported_pm,38.4);
  assert.deepEqual(wet.replicates,[1857.8,1853,1834.8]);
  assert.ok(wet.sd>12.12 && wet.sd<12.14);
  near(wet.difference_se,Math.hypot(v.control.sd,wet.sd)/Math.sqrt(3));
  const [abs]=(await ask("Bambu ABS","flexural_strength")).rows;
  assert.equal(abs.observations[0].reported_pm,1.2);
  assert.ok(abs.observations[0].sd>3);
  const [pla]=(await ask("PLA","charpy_energy","air_70C_168h")).rows;
  assert.equal(pla.unit,"J");
  assert.match(pla.method,/90°/);
  near(pla.observations[0].change_pct,100*(.112/.061-1));
  const [pet]=(await ask("PETG-CF","tensile")).rows;
  assert.equal(pet.settings.nozzle_C,255);
  assert.equal(pet.observations[0].value,35);
  assert.equal((await ask("PETG","compression")).status,"no_matched_test");
  const shore=await ask("ABS","shore_d");
  assert.equal(shore.total,4);
  for(const row of shore.rows){
    assert.ok(row.geometry);
    assert.equal(row.observations[0].difference_se,undefined);
    assert.equal(row.observations[0].change_pct,undefined);
  }
});

test("a fatigue fit cannot silently substitute another load ratio or cycling rate",async()=>{
  const query={study:"S7",target_cycles:1e6,print_angle_deg:0,stress_ratio:0,frequency_hz:10};
  const fit=async extra=>(await get("fatigue","New Verbatim PLA",{...query,...extra})).published_curves;
  const matched=await fit({});
  assert.deepEqual(matched.fits.map(f=>f.r),[0]);
  near(matched.fits[0].amplitude_mpa,6.698994);
  const fast=await fit({frequency_hz:30});
  assert.equal(fast.different_frequency,true);
  assert.ok(fast.fits.every(f=>!f.amplitude_mpa&&!f.peak_mpa&&f.withheld.includes("frequency")));
  const offset=await fit({stress_ratio:.05});
  assert.equal(offset.different_load_ratio,true);
  assert.ok(offset.fits.length&&offset.fits.every(f=>!f.amplitude_mpa&&!f.peak_mpa&&f.withheld.includes("ratio")));
  const pair=await fit({stress_ratio:undefined,min_mpa:3,max_mpa:10});
  assert.deepEqual(pair.fits.map(f=>f.r),[.3]);
});

test("roundoff when half the specimens remain does not shift the survival median one failure later",()=>{
  const points=Array.from({length:24},(_,i)=>({amplitude_mpa:10,cycles:i+1,outcome:"failure"}));
  const row=endurance(points,12);
  assert.equal(row.observed_survival_fraction,.5);
  assert.equal(row.observed_median_cycles,12);
  assert.equal(endurance(points.map((p,i)=>i>=12?{...p,outcome:"runout"}:p)).observed_median_cycles,12);
});
