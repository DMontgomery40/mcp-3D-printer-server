import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {cadMaterials} from "../dist/cad/materials.js";
import {passGuidance} from "../dist/cad/design-pass.js";
const grades=["Bambu ASA","Bambu PETG HF","Bambu ABS","Bambu PAHT-CF","Bambu PLA Basic","Bambu ASA-CF","Bambu PET-CF"];
const sparesOnHand=grades.map(name=>({name,material:name,vendor:"Bambu Lab",source:"preset"}));
const impact={property:"impact_kj_m2",axis:"z",prefer:"higher"};
const bend={property:"flexural_modulus_mpa",axis:"xy",prefer:"higher"};
const heat={property:"hdt_0_45_mpa_c",minimum:80};
const compare=(criteria,params={})=>cadMaterials({screen:{criteria,sparesOnHand,...params}});
const at=(v,id)=>v.candidates.find(c=>c.spare.includes(id));
test("an XY and interlayer trade-off compares two directions independently instead of naming a universal winner",async()=>{
 const v=await compare([impact,{...impact,axis:"xy"}],{sparesOnHand:sparesOnHand.slice(0,3)});
 assert.deepEqual(v.counts,{frontier:3});
 assert.equal(v.spools,3);
 assert.deepEqual(at(v,0).results.map(r=>r.range),[[4.3,5.5],[38.7,43.3]]);
 assert.deepEqual(at(v,1).results[0].range,[6.9,11.8]);
 assert.equal(at(v,1).results[0].basis,"editions_or_conditions");
 assert.match(at(v,0).results[0].sample,/80 °C/);
 assert.ok(at(v,1).results[1].range[1]<at(v,0).results[1].range[0]);
 assert.equal(at(v,2).results[0].representative,7.4);
});
test("comparable full ranges, not centers, govern dominance in either direction",async()=>{
 const subset={sparesOnHand:[sparesOnHand[0],sparesOnHand[2]]};
 const high=await compare([impact],subset);
 assert.deepEqual(high.counts,{dominated:1,frontier:1});
 assert.deepEqual(at(high,0).dominated_by,{location:"spare",index:1});
 const low=await compare([{...impact,prefer:"lower"}],subset);
 assert.equal(at(low,1).dominated_by.index,0);
 assert.equal((await compare([bend],subset)).counts.frontier,2);
 const various=await compare([bend],{sparesOnHand:[sparesOnHand[0],sparesOnHand[4]]});
 assert.equal(various.counts.frontier,2); // Different conditioning
 const threshold=await compare([{...impact,minimum:5}],subset);
 assert.equal(at(threshold,0).condition,"overlap");
 assert.deepEqual(threshold.counts,{overlap:1,frontier:1});
 const onlyHeat=await compare([heat]);
 assert.equal(at(onlyHeat,1).condition,"outside");
 assert.equal(at(onlyHeat,0).condition,"within");
 assert.equal(at(onlyHeat,0).dominated_by,undefined);
 assert.deepEqual((await compare([heat],{view:"outside"})).candidates.map(g=>g.grade),[grades[1],grades[4]]);
});
test("full 320-spool snapshot is accounted for, grouped independently of color. Conflicts and engineering grades stay accessible",async()=>{
 const materials=["ASA","PE-CF","PE","PHA","PCTG","EVA","New polymer","ASA-CF"];
 const list=Array.from({length:256},(_,i)=>({name:"Example "+i,material:materials[i%8]}));
 const loaded=Array.from({length:64},(_,i)=>({material:"PLA",slot:i}));
 const all={sparesOnHand:list,loaded};
 const v=await compare([bend],all);
 assert.equal(v.spools,320);
 assert.equal(v.groups,9);
 assert.equal(v.candidates.reduce((s,x)=>s+x.loaded.length+x.spare.length,0),320);
 assert.ok(JSON.stringify(v).length<7500);
 assert.equal(at(v,255).grade,"ASA-CF");
 assert.ok(v.counts.incomplete>0);
 const filtered=await compare([bend],{...all,location:"loaded"});
 assert.equal(filtered.spools,64);assert.equal(filtered.groups,1);
 assert.ok(filtered.candidates.every(c=>!c.spare.length));
 const conflict=await compare([bend],{sparesOnHand:[{name:"Bambu ASA",material:"PLA",vendor:"Bambu Lab",filamentId:"GFB01"}]});
 assert.equal(at(conflict,0).identity,"conflict");
 assert.equal(at(conflict,0).condition,"incomplete");
 assert.equal(at(conflict,0).results[0].range,undefined);
});
test("pass stock overrides caller-supplied material lists. Measured spools remain separate for condition matching",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"compare-inventory-"));
 const old={...process.env};
 t.after(()=>{for(const s of ["COUNTERPART_DESIGN_PASS","COUNTERPART_PASS_STOCK"]) {
   if(old[s]===undefined)delete process.env[s];else process.env[s]=old[s];
 }rmSync(dir,{recursive:true,force:true})});
 process.env.COUNTERPART_DESIGN_PASS="question";delete process.env.COUNTERPART_PASS_STOCK;
 assert.equal((await compare([bend])).status,"unknown");
 const path=join(dir,"pass.json");
 writeFileSync(path,JSON.stringify({version:1,printer:{loaded:[]},sparesOnHand:[
   sparesOnHand[0],sparesOnHand[0],{...sparesOnHand[0],observations:[{test:"bend",conditions:"private measurement description"}]}
 ]}));
 process.env.COUNTERPART_PASS_STOCK=path;
 const v=await compare([bend]);
 assert.equal(v.groups,2);assert.equal(v.spools,3);
 assert.deepEqual(at(v,2).tests,["bend"]);
 assert.deepEqual(at(v,0).spare,[0,1]);
 assert.ok(!JSON.stringify(v).includes("measurement description"));
 assert.ok(v.candidates.every(r=>r.grade==="Bambu ASA"));
});
test("paging and eligibility preserve missing measurements and handle unknown stock",async()=>{
 const criteria=[impact,bend,heat];
 const first=await compare(criteria),second=await compare(criteria,{start:first.next}),last=await compare(criteria,{start:second.next});
 assert.equal(first.next,3);assert.equal(second.next,6);assert.equal(last.next,undefined);
 assert.deepEqual([first,second,last].flatMap(g=>g.candidates.flatMap(c=>c.spare)).sort(),[0,1,2,3,4,5,6]);
 assert.deepEqual((await compare([bend],{sparesOnHand:[]})).candidates,[]);
 assert.equal((await cadMaterials({screen:{criteria}})).status,"unknown");
 await assert.rejects(compare([impact,impact]),/Combine/);
 await assert.rejects(compare([{...impact,axis:undefined}]),/axis/);
 await assert.rejects(compare([{...heat,axis:"xy"}]),/HDT/);
 await assert.rejects(compare([{property:"flexural_strength_mpa",axis:"xy"}]),/preference/);
 await assert.rejects(compare([{...heat,maximum:75}]),/Minimum/);
 const hint=brief=>passGuidance(JSON.stringify({question:true,brief}),{},"").design;
 assert.match(hint("Which filaments on hand resist impact?"),/cad_materials.screen/);
 assert.doesNotMatch(hint("Help me with a simple badge"),/cad_materials.screen/);
});

