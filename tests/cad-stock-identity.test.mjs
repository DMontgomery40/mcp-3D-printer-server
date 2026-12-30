import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {cadMaterials as run} from "../dist/cad/materials.js";

const data=name=>JSON.parse(readFileSync(new URL("../src/cad/"+name+".json",import.meta.url)));
const catalog=data("materials");
const products=catalog.filter(r=>r.reference);
const labels=products.map(r=>({vendor:"Bambu Lab",name:r.grade.slice(6),material:r.polymer}));
const probes=async(sparesOnHand,loaded=[])=> (await run({inventory:{loaded,sparesOnHand}})).candidates;
const basePreset=family=>"Generic "+family+" @BBL H3C";

test("library entry, imported profile, identified feed and saved link agree for every registered product",async()=>{
  for(const [source,suffix] of [["manual"," Black"],["slicer-import"," 10101"],["manual"," (Jade White)"]]){
    const entries=labels.map((r,i)=>({...r,source,name:r.name+suffix,alsoLoaded:i}));
    const spares=await probes(entries);
    const loaded=await probes([],labels.map((r,i)=>({...r,nameSource:"manual",slot:i,linked:true})));
    const rfid=await probes([],products.map((r,i)=>({nameSource:"rfid",slot:i,filamentId:r.id,material:r.polymer})));
    for(const list of [loaded,spares,rfid]){
      assert.deepEqual(list.map(r=>r.grade),products.map(r=>r.grade),source+suffix);
      assert.deepEqual(list.map(r=>r.role),products.map(r=>r.role));
    }
  }
  // A manually selected tray profile or a generic preset does not identify the product.
  const bare=await probes([],products.map((r,i)=>({...labels[i],slot:i,nameSource:"manual",filamentId:r.id})));
  assert.ok(bare.every(r=>r.status==="unverified"&&r.estimate.basis!=="grade"));
  const profiles=catalog.filter(r=>!r.reference);
  const recipes=await probes(profiles.map(r=>({material:r.polymer,name:r.grade,filamentId:r.id})));
  assert.ok(recipes.every(r=>r.status==="unverified"&&r.estimate.basis!=="grade"));
});

test("other manufacturers using generic presets remain in the comparison with the best available evidence",async()=>{
  const entries=[
    ["Prusament","ASA Orange","ASA"],["Stratasys","ASA","ASA"],["Prusa","PC Blend","PC"],["eSUN","PLA-Silk","PLA"],
    ["Overture","PLA Matte Black","PLA"],["Hatchbox","ABS True Black","ABS"],["SUNLU","PLA Silk Gold","PLA"],
    ["Polymaker","ASA Grey","ASA"],["Elegoo","PLA Basic White","PLA"],["Siraya Tech","PA6-CF","PA-CF"],
    ["BASF Forward AM","Ultrafuse HiPS","HIPS"],["Spectrum","HIPS-X","HIPS"]
  ].map(([vendor,name,material])=>({vendor,name,material,basePreset:basePreset(material)}));
  entries[9].material="PA6-CF"; // narrower than the PA-CF preset
  const rows=await probes(entries);
  assert.deepEqual(rows.map(r=>r.status),entries.map((_,i)=>i<4||i>=10?"reference":"unverified"));
  const groups=[];
  for(let start=0;start!==undefined;){
    const x=await run({screen:{criteria:[{property:"flexural_modulus_mpa",axis:"xy",prefer:"higher"}],view:"all",sparesOnHand:entries,start}});
    groups.push(...x.candidates);
    start=x.next;
  }
  assert.deepEqual(groups.flatMap(r=>r.spare).sort((a,b)=>a-b),entries.map((_,i)=>i));
  const report=JSON.stringify(groups);
  assert.doesNotMatch(report,/identity_conflict|special_process/);
  assert.match(report,/Prusament ASA/);
  assert.match(report,/HIPS-X/);
});

test("product qualifiers and compatible broad labels narrow in one direction only",async()=>{
  const r=await probes([
    {vendor:"Bambu Lab",name:"PLA",finish:"Matte",material:"PLA",basePreset:"Bambu PLA Matte @BBL H3C"},
    {vendor:"Bambu Lab",name:"PETG",opacity:"translucent",material:"PETG",filamentId:"GFG01",basePreset:"Bambu PETG Translucent @BBL H3C"},
    {vendor:"Bambu",name:"PLA Basic Black",material:"PLA",basePreset:basePreset("PLA")},
    {vendor:"Polymaker",name:"Fiberon PA6-CF20",material:"PA",basePreset:basePreset("PA-CF")},
    {vendor:"Bambu Lab",name:"ASA CF",material:"ASA",basePreset:basePreset("ASA")},
    {vendor:"Bambu Lab",name:"PLA Aero",material:"PLA"},
    {vendor:"Bambu",name:"PLA Matte",material:"PLA",basePreset:"Bambu PLA Basic @BBL H3C"},
    {vendor:"Bambu",name:"ASA experimental",material:"ASA",basePreset:"Bambu ASA @BBL H3C"},
    {vendor:"Other",name:"PLA",finish:"Matte",material:"PLA",basePreset:"Bambu PLA Matte @BBL H3C"},
    {vendor:"Bambu",name:"ASA",material:"ASA-CF"},
    {vendor:"Polymaker",name:"Fiberon PA6-CF20",material:"PA-GF"},
    {vendor:"Bambu",name:"TPU for AMS",material:"TPU 90A"},
    {vendor:"Bambu",name:"TPU 90A",material:"TPU",filamentId:"GFU02"},
    {vendor:"Bambu",name:"PLA",material:"PLA",finish:"Silk",basePreset:"Bambu PLA Matte @BBL H3C"},
  ]);
  assert.deepEqual(r.slice(0,6).map(v=>v.grade),["Bambu PLA Matte","Bambu PETG Translucent","Bambu PLA Basic","Polymaker Fiberon PA6-CF20","Bambu ASA-CF","Bambu PLA Aero"]);
  assert.equal(r[5].estimate.basis,"process");
  assert.deepEqual(r.slice(6).map(v=>v.status),["conflict","unverified","unverified",...Array(5).fill("conflict")]);
  const broadConflicts=await probes([["3DXTech THERMAX PPS","PP"],["Raise3D Hyper Core PPA GF25","PP"],["Stratasys PC-ABS","PC"]].map(([name,material])=>({name,material})));
  assert.ok(broadConflicts.every(e=>e.status==="conflict"),"sharing a prefix is not polymer equivalence");
  const common=[["Support For PLA/PETG","PETG"],["PA6-CF","PA-CF"],["PA6-GF","PA-GF"],["PLA-CF","PLA"],["ASA-Aero","ASA"],["Support For PA/PET","PA/PET"],["Support For PLA/PETG","PLA/PETG"]];
  const loaded=await probes([],common.map(([name,material])=>({material,nameSource:"rfid",filamentId:products.find(g=>g.grade==="Bambu "+name).id})));
  assert.deepEqual(loaded.map(l=>l.grade),common.map(([name])=>"Bambu "+name));
  assert.ok(loaded.slice(-3).every(l=>l.estimate.basis==="process"));
});

test("every independent study and strip can be located through both stock and lookup without losing conditions",async()=>{
  const studies=[...new Map(data("comparators").map(r=>[r.grade,r])).values()];
  const strips=data("tension").series.map(x=>({...x,polymer:"TPU"}));
  const all=[...studies,...strips];
  const entries=all.map(({polymer:material,grade})=>({name:grade+" Black",material}));
  assert.deepEqual((await probes(entries)).map(r=>r.grade),all.map(r=>r.grade));
  for(const {grade} of all){
    const x=await run({lookup:{grade}});
    assert.equal(x.status,"independent",grade);
    const study=x.studies[0];
    assert.equal(study.grade,grade);
    assert.match(study.sha256,/^[a-f0-9]{64}$/);
    assert.ok(study.conditions||study.conditioning);
  }
});

test("manufacturer and SKU spelling is shared by inventory, lookup and calculations",async()=>{
  const pairs=[
    ["Prusa","PC Blend CF","Prusament PC Blend Carbon Fiber"],
    ["BASF","Ultrafuse PP","Ultrafuse PP"],
    ["BASF Forward AM","Ultrafuse PET","BASF Ultrafuse PET"],
    ["BASF Forward AM","Ultrafuse HiPS","BASF Ultrafuse HiPS"],
    ["Ultrafuse","BVOH","BASF Forward AM Ultrafuse BVOH"],
    ["eSUN","ePLA-Silk","eSUN PLA-Silk"],
    ["Polymaker","PolyMide PA6-CF","Polymaker Fiberon PA6-CF20"],
    ["Fiberon","PA6-CF20","Polymaker Fiberon PA6-CF20"],
    ["NinjaTek","NinjaFlex","Fenner Drives NinjaFlex 85A"],
    ["3DXTech","CarbonX PA12-CF","3DXTech CarbonX PA12+CF"],
    ["3D-Fuel","Pro PCTG","3D-Fuel Pro PCTG"],
    ["Stratasys","Nylon 12","Stratasys FDM Nylon 12"]
  ];
  const entries=await probes(pairs.map(([vendor,name])=>({vendor,name})));
  assert.deepEqual(entries.map(v=>v.grade),pairs.map(r=>r[2]));
  for(const [vendor,name,expected] of pairs){
    const grade=vendor+" "+name;
    assert.equal((await run({lookup:{grade}})).studies[0].grade,expected);
    const {basis,range}=await run({estimate:{grade}});
    const standard=await run({estimate:{grade:expected}});
    assert.equal(basis,standard.basis,grade);
    assert.deepEqual(range,standard.range,grade);
  }
  const wrong=await probes([{name:"Ultrafuse PP",vendor:"Other"},{name:"Fiberon PA6-CF20",vendor:"Prusa"},
    {name:"Filaflex 82A",vendor:"NinjaTek"},{name:"NinjaFlex 90A",vendor:"NinjaTek"}]);
  assert.ok(wrong.every(w=>!w.grade&&w.estimate.basis!=="grade"));
});

test("engineering spools retain their chemistry on nearby presets across stock, estimates and screening",async()=>{
  const entries=[
    ["PP-CF","PP","Generic PP","PP-CF"],["PETG-CF","PETG","Generic PETG","PETG-CF"],
    ["PA12-CF","PA-CF","Generic PA-CF","PA12-CF"],["PA6-CF15","PA","Generic PA-CF","PA6-CF"],
    ["PA46-CF","PA","Generic PA-CF","PA46-CF"],["PA6","PA","Generic PA","PA6"],
    ["PC-ABS","PC-ABS","Generic PC","PC-ABS"],["PEBA","PEBA","Generic TPU","PEBA"],["PVB","PVB","Generic PLA","PVB"],
    ["PCTG","PCTG","Generic PETG","PCTG"],["PA6-GF","PA6-GF","Generic PA-CF","PA6-GF"],
    ["Polymaker Fiberon PA6-GF25","PA6-GF","Generic PA-CF","PA6-GF"],
    ["Polymaker PolySmooth","PVB","Generic PLA","PVB"],["Polymaker Fiberon PA612-CF15","PA-CF","Bambu PAHT-CF","PA612-CF"],
    ["LDPE","LDPE","Generic PE","LDPE"],["PPA","PPA","Generic PA","PPA"],["PET","PET","Generic PETG","PET"],
  ];
  const sparesOnHand=entries.map(([name,material,preset])=>({name,material,basePreset:preset+" @BBL H3C"}));
  const values=await probes(sparesOnHand);
  const screened=[];
  for(let start=0;start!==undefined;){
    const page=await run({screen:{sparesOnHand,criteria:[{property:"flexural_modulus_mpa",axis:"xy",prefer:"higher"}],start}});
    screened.push(...page.candidates);start=page.next;
  }
  for(const [i,[grade,family,_,expected]] of entries.entries()){
    const stock=values[i];
    const estimate=await run({estimate:{grade,family,axis:"xy"}});
    const screen=screened.find(g=>g.spare.includes(i));
    assert.notEqual(stock.status,"conflict",grade);
    assert.equal(estimate.polymer,expected,grade);
    assert.equal(stock.family,expected,grade);
    assert.deepEqual(stock.estimate.flexural_mpa,estimate.flexural_mpa,grade);
    assert.notEqual(screen.results[0].basis,"identity_conflict",grade);
    assert.deepEqual(screen.results[0].range,estimate.flexural_mpa,grade);
  }
  for(const i of [6,7,8,9,10,11,12,13])assert.ok(values[i].recipe_differs,entries[i][0]);
  const mistaken=await probes([], [{nameSource:"rfid",filamentId:"GFN05",material:"PLA"}]);
  assert.equal(mistaken[0].status,"conflict");
});

test("a preset alone cannot lend its stiffness to another polymer, including unknown filled families",async()=>{
  const sparesOnHand=[["PPSU","PC"],["ULTEM","PC"],["PC-PBT","PC"],["PVDF","PP"],
    ["PETG-GF","PETG"],["PEEK-CF","PPS-CF"],["PPS-GF","PPS"],["unknown42","PLA"]]
    .map(([material,other])=>({material,basePreset:basePreset(other)}));
  for(const {material,estimate,status} of await probes(sparesOnHand)){
    assert.notEqual(status,"conflict",material);
    assert.equal(estimate.flexural_mpa,undefined,material);
  }
  const [unlabelled]=await probes([{basePreset:basePreset("PC")}]);
  assert.equal(unlabelled.estimate.flexural_mpa,undefined);
});

test("foams and release layers cannot borrow bulk substrate or permanent-joint evidence",async()=>{
  for(const grade of ["colorFabb LW-PLA","Polymaker PolyLite LW-PLA","Overture Air PLA","Bambu PLA Aero","Bambu Support For PLA","Support for ABS"]){
    const family=grade.includes("ABS")?"ABS":"PLA";
    const [entry]=await probes([{name:grade,material:family,basePreset:basePreset(family)}]);
    assert.equal(entry.estimate.flexural_mpa,undefined,grade);
    assert.equal((await run({estimate:{grade,family}})).basis,"process",grade);
    const beam={grade,family,axis:"xy",span_mm:60,width_mm:15,thickness_mm:3,force_n:.1};
    assert.equal((await run({beam})).status,"unknown",grade);
    const joint=await run({interface:{base:grade,next:"PETG"}});
    assert.ok(joint.groups.every(g=>g.mode==="support"),grade);
    const shift=await run({expansion:{from_c:20,to_c:40,part:{grade,family,length_mm:50}}});
    assert.equal(shift.status,"unknown",grade);
    for(const args of [{kind:"creep"},{kind:"fixture"},{kind:"temperature",temperature_c:30,axis:"xy"}]){
      assert.equal((await run({service:{grade,family,...args}})).status,"no_matched_test",grade);
    }
  }
  const release=await run({interface:{base:"Bambu Support for ABS",next:"PETG",mode:"support"}});
  assert.ok(release.groups[0].measurements.length);
});

test("service records preserve the original formulation and survive colour suffixes",async()=>{
  for(const kind of ["fixture","creep"]){
    for(const grade of ["Siraya Tech PET-CF","Polymaker PolyLite ASA","Polymaker PolyMide PA6-CF"]){
      const read=name=>run({service:{grade:name,kind}});
      const a=await read(grade), b=await read(grade+" Grey");
      assert.notEqual(a.status,"no_matched_test",grade);
      assert.equal(a.status,b.status,grade);
      assert.doesNotMatch(JSON.stringify(b),/family_reference/);
      assert.ok(JSON.stringify(b).includes(grade));
    }
  }
});

test("a linked feed is the same spool for comparisons and stays addressable by its raw index",async()=>{
  const spare={name:"Black",material:"PP-CF",alsoLoaded:5};
  const loaded={...spare,alsoLoaded:undefined,material:"PP-CF",reportedMaterial:"PP",linked:true,slot:5};
  const message={sparesOnHand:[spare,{material:"ASA"}],loaded:[loaded]};
  const a=await run({inventory:message});
  assert.equal(a.candidates.length,3);
  assert.equal(a.candidates[0].family,"PP-CF");
  assert.deepEqual(a.candidates[0].estimate,a.candidates[1].estimate);
  const x=await run({screen:{criteria:[{property:"flexural_modulus_mpa",prefer:"higher",axis:"xy"}],...message}});
  assert.equal(x.spools,2);
  assert.deepEqual(x.candidates.flatMap(c=>c.loaded),[0]);
  assert.deepEqual(x.candidates.flatMap(c=>c.spare),[1]);
});

test("match the reported feed class independently of property data and the preset name",async()=>{
  const materials=["PA612-CF","PA66-CF","PA11-CF","PA6-CF20","Nylon-CF","PA6-GF","HDPE","HDPE-CF",
    "PP-CF","PP","PC-ABS","PC","PEEK-CF","EVA","PCTG","PHA","TPU 90A","TPU-AMS","ASA","PETG-GF"];
  const input={loaded:["PA-CF","PA-GF","PE","PE-CF","PP","PC","PC-ABS","PEEK-CF","EVA","PCTG","PHA","TPU","TPU for AMS","ASA","PETG-CF"].map(material=>({material})),
    sparesOnHand:materials.map(material=>({material}))};
  const result=await run({compatibility:input});
  assert.equal(result.status,"feed_classes");
  assert.deepEqual(result.indices,[[0,1,2,3,4],[5],[6],[7],[9],[11],[10],[12],[13],[14],[15],[16],[17],[18],[]]);
  assert.deepEqual((await run({compatibility:{loaded:[{material:"TPU",filamentId:"GFU02"},{material:"PA6-CF"}],sparesOnHand:input.sparesOnHand}})).indices,[[17],[3,4]]);
  assert.deepEqual((await run({compatibility:{loaded:[{material:"PP"},{material:"PP-CF"},{material:"PLA"}],sparesOnHand:[
    {name:"PP-CF",material:"PP"},{name:"Bambu Support For PLA",material:"PLA"},{material:"PLA Matte"}
  ]}})).indices,[[/* no unfilled PP */],[0],[2]]);
  assert.deepEqual((await run({compatibility:{loaded:[{material:"PC"}],sparesOnHand:[]}})).indices,[[]]);
});


test("declared materials survive assignment to a printer recipe, independent of the manufacturer",async()=>{
  for (const [material,filamentId,basePreset,name,broad] of [
    ["PA6-CF","GFN04","Bambu PAHT-CF","Fiberon PA6-CF20","PA-CF"],
    ["PA612-CF15","GFN04","Bambu PAHT-CF","PA612-CF15","PA-CF"],
    ["PCTG","GFG02","Bambu PETG HF","PCTG","PCTG"],
    ["PETG-GF","GFG50","Bambu PETG-CF","PETG-GF","PETG-GF"],
    ["PA12-GF","GFN08","Bambu PA6-GF","PA12-GF","PA-GF"],
    ["PLA-GF","GFA50","Bambu PLA-CF","PLA-GF","PLA-GF"],
    ["PLA Pro","GFA00","Bambu PLA Basic","PLA Pro","PLA"],
    ["ABS+","GFB00","Bambu ABS","ABS+","ABS"],
    ["PETG+","GFG02","Bambu PETG HF","PETG+","PETG"],
    ["Rapid PETG","GFG02","Bambu PETG HF","Rapid PETG","PETG"],
    ["Silk PLA","GFA00","Bambu PLA Basic","Silk PLA","PLA"],
    ["PETG Pro","GFG02","Bambu PETG HF","PETG Pro","PETG"]
  ]) {
    const loaded=[{material,filamentId,name,nameSource:"manual"},{material:broad,filamentId}];
    const sparesOnHand=[{material,name,vendor:name.startsWith("Fiberon")?"Polymaker":"Third party",source:"manual",filamentId,basePreset:basePreset+" @BBL H3C"}];
    const args={loaded,sparesOnHand};
    const c=await run({compatibility:args});
    assert.deepEqual(c.indices,[[0],[0]],material);
    const inventory=await run({inventory:args});
    assert.ok(!inventory.candidates.some(s=>s.status==="conflict"),material);
  }
  const selected={material:"PLA",vendor:"Bambu Lab",name:"PLA Matte",basePreset:"Bambu PLA Basic @BBL H3C"};
  assert.deepEqual((await run({compatibility:{loaded:[{material:"PLA"}],sparesOnHand:[selected]}})).indices,[[0]]);
  const pa={material:"PA6-CF",name:"PA6-CF",vendor:"Bambu Lab",filamentId:"GFN98",basePreset:"Generic PA-CF"};
  const loaded=[{material:"PA-CF",filamentId:"GFN05",profileSource:"rfid"}];
  const compare={loaded,sparesOnHand:[pa,{...pa,material:"PA12-CF",name:"PA12-CF"}]};
  assert.deepEqual((await run({compatibility:{...compare,link:true}})).indices,[[0]]);
  for(const g of data("materials").filter(r=>/^Bambu Support/i.test(r.grade))){
    const profile={material:g.polymer,filamentId:g.id,basePreset:g.grade+" @BBL H3C",name:g.grade};
    const args={loaded:[{material:g.polymer,filamentId:g.id},{material:g.polymer}],sparesOnHand:[profile,{material:g.polymer}]};
    assert.deepEqual((await run({compatibility:args})).indices,[[0],[1]],g.grade);
  }
});

test("broad tray labels distinguish a declared foam or filled recipe from a plain tagged spool",async()=>{
  for(const [material,name,filamentId,basePreset] of [
    ["PLA","ePLA-LW","GFL99","Generic PLA"],["PLA","LW-PLA","GFA11","Bambu PLA Aero"],
    ["ABS","ABS-GF","GFB50","Bambu ABS-GF"],["PLA","PLA-CF","GFA50","Bambu PLA-CF"]
  ]) {
    const filled={material,name,filamentId,basePreset,source:"manual",vendor:name.endsWith("LW")||name.startsWith("LW")?"Third party":"Bambu Lab"};
    const ordinary={material,filamentId:material==="PLA"?"GFA00":"GFB00",profileSource:"rfid"};
    const inputs={loaded:[{material,filamentId},ordinary],sparesOnHand:[filled,{material}]};
    const result=await run({compatibility:inputs});
    assert.ok(result.indices[0].includes(0),name);
    assert.deepEqual(result.indices[1],[1],name);
    if(!basePreset.startsWith("Generic"))assert.deepEqual(result.indices[0],[0],name);
  }
});

test("product and hardness conflicts do not transfer measurements when the manufacturer is blank",async()=>{
  for(const [material,filamentId,claim,matching] of [
    ["TPU","GFU00","TPU 85A","TPU 95A HF"],["PLA","GFA00","PLA Matte","PLA Basic"],
    ["PETG","GFG02","PETG Basic","PETG HF"],["TPU","GFU03","TPU 87A","TPU 90A"]
  ]){
    const loaded=[{material,filamentId,profileSource:"rfid"}];
    const sparesOnHand=[{material,name:claim},{material:claim},{material,name:matching}];
    const r=await run({compatibility:{loaded,sparesOnHand,link:true}});
    assert.deepEqual(r.indices,[[2]],claim);
    const inv=await run({inventory:{loaded:[{...loaded[0],linked:true,name:claim}]}});
    assert.equal(inv.candidates[0].status,"conflict",claim);
  }
});

test("a named support and a modified polymer keep their own role on a broad feeder",async()=>{
  for(const g of data("materials").filter(v=>v.reference&&v.role==="support")){
    const spare={material:g.polymer,name:g.grade.replace(/^Bambu /,""),vendor:"Bambu Lab"};
    const loaded=[{material:g.polymer,filamentId:g.id},{material:g.polymer}];
    const r=await run({compatibility:{loaded,sparesOnHand:[spare,{material:g.polymer}]}});
    const selfSupporting=g.grade.replace(/^Bambu /,"")===g.polymer;
    assert.deepEqual(r.indices,selfSupporting?[[0,1],[0,1]]:[[0],[1]],g.grade);
  }
  for(const [name,material,vendor] of [["HT-PLA Pro","PLA","Polymaker"],["Z PCTG","PCTG","Ultrafuse"],["PETG-ESD","PETG","Workshop"]]){
    const loaded=[{material},{material:material+"-CF"}];
    const r=await run({compatibility:{loaded,sparesOnHand:[{name,material,vendor}]}});
    assert.deepEqual(r.indices,[[0],[]],name);
  }
});
