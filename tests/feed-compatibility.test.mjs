import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {trackedMkdtempSync} from "./support/temp.mjs";
import {cadMaterials} from "../dist/cad/materials.js";
import {compileCustomFilamentProfile} from "../dist/slicer/filament-presets.js";

const matrix=[
  ["PA-CF","PA612-CF"],["PA-CF","PA6-CF20"],["PA-GF","PA12-GF"],
  ["PLA","PLA Matte"],["PLA","PLA+"],["PETG","PET-G"],["TPU","TPU 95A"],
  ["PLA","PLA Pro"],["ABS","ABS+"],["PETG","PETG+"],["PCTG","PCTG"],
  ["PP-CF","PP-CF"],["EVA","EVA"],["PE","HDPE"],["PE-CF","HDPE-CF"],["PHA","PHA"],
  ["ASA","ASA"],["PA6-CF","PA6-CF","Bambu PAHT-CF","GFN04","Polymaker","Fiberon PA6-CF20"],
  ["PCTG","PCTG","Bambu PETG HF","GFG02"],["PETG-GF","PETG-GF","Bambu PETG-CF","GFG50"],
  ["PLA-GF","PLA-GF","Bambu PLA-CF","GFA50"],["PA-GF","PA12-GF","Bambu PA6-GF","GFN08"],
  ["TPU-AMS","TPU for AMS","Bambu TPU for AMS","GFU02"]
];

function recipes() {
  const root=trackedMkdtempSync(path.join(os.tmpdir(),"feed-test-"));
  const folder=path.join(root,"BBL","filament");
  fs.mkdirSync(folder,{recursive:true});
  const add=(name,type,id)=>{
    const leaf=name+" @BBL X1C";
    fs.writeFileSync(path.join(folder,leaf+".json"),JSON.stringify({
      type:"filament",name:leaf,from:"system",instantiation:"true",filament_vendor:["Example"],filament_id:id,
      filament_type:[type],nozzle_temperature:["220"],filament_colour:["#1C141F"],compatible_printers:["Bambu Lab X1 Carbon 0.4 nozzle"]
    }));
  };
  for(const [feed,,base,filamentId] of matrix){
    if(base)add(base,base.slice(6),filamentId);
    else add("Generic "+feed,feed);
  }
  return {profilesRoot:root,tempDir:path.join(root,"compiled"),slicerType:"bambustudio",model:"x1c",nozzleDiameter:"0.4",userFilamentDirs:[]};
}

test("all offered library rows keep the exact reported feed type through compilation",async()=>{
  const options=recipes();
  for(const [tray,material,base,filamentId,vendor="Workshop",name=material] of matrix) {
    const feed={material:tray,filamentId};
    const spec={material,name,vendor,basePreset:base?base+" @BBL X1C":undefined,filamentId,colour:"#BBAAFF"};
    const json=JSON.parse(JSON.stringify({loaded:[feed],sparesOnHand:[{...spec,source:"manual"}]}));
    const answer=await cadMaterials({compatibility:json});
    assert.deepEqual(answer.indices,[[0]],tray+" / "+name);
    const r=await compileCustomFilamentProfile({...spec,reportedFeed:feed},options);
    const overlay=JSON.parse(fs.readFileSync(r.filePath));
    assert.equal(r.provenance.material,material);
    assert.equal(r.provenance.name,name);
    if(base)assert.equal(r.baseLeafName,spec.basePreset);
    assert.deepEqual(overlay.filament_type,[tray]);
    assert.equal(overlay.name,name);
  }
});

test("a client cannot relabel a different loaded material inside the slice request",async()=>{
  const options=recipes();
  for(const [tray,material] of [["PP","PP-CF"],["PC","PC-ABS"],["PA-CF","PA6-GF"],["PLA","PLA-CF"],["TPU-AMS","TPU 90A"]]) {
    const spec={material,name:"Sample",reportedFeed:{material:tray}};
    await assert.rejects(()=>compileCustomFilamentProfile(spec,options),/does not match/);
  }
});

test("an alias cannot raise a declared temperature limit in either direction",async()=>{
  const options=recipes();
  for(const [a,b,threshold] of [["PE","HDPE",230],["PE-CF","HDPE-CF",220]]){
    for(const [material,reported] of [[a,b],[b,a]]){
      const spec={name:material,material,reportedFeed:{material:reported}};
      for(const key of ["nozzleTempInitial","nozzleTemp"]){
        await assert.rejects(compileCustomFilamentProfile({...spec,settings:{[key]:250}},options),new RegExp(threshold+" C"));
      }
      const ok=await compileCustomFilamentProfile({...spec,settings:{nozzleTemp:threshold}},options);
      assert.deepEqual(JSON.parse(fs.readFileSync(ok.filePath)).filament_type,[reported]);
    }
  }
});

test("unconfigured named support resolves its own recipe before the first generic substrate",async()=>{
  const options=recipes();
  const dir=path.join(options.profilesRoot,"BBL","filament");
  const generic=fs.readdirSync(dir).find(p=>p.startsWith("Generic PLA @"));
  const data=JSON.parse(fs.readFileSync(path.join(dir,generic)));
  const name=data.name.replace("Generic PLA","Bambu Support For PLA");
  fs.writeFileSync(path.join(dir,"support.json"),JSON.stringify({...data,name,filament_id:"GFS02"}));
  const spec={name:"Support for PLA",material:"PLA",vendor:"Bambu Lab",reportedFeed:{material:"PLA",filamentId:"GFS02"}};
  const result=await compileCustomFilamentProfile(spec,options);
  assert.equal(result.baseLeafName,name);
});

test("the supported strand diameter follows the installed flow, including an explicitly measured roll",async()=>{
  const loaded=[{material:"TPU",toolFlow:"standard"},{material:"TPU",toolFlow:"tpu285"},{material:"TPU",filamentId:"GFU06"}];
  const sparesOnHand=[
    {material:"TPU",name:"TPU 75A(2.85mm)",filamentId:"GFU06"},
    {material:"TPU",name:"Flexible A",strandMm:1.75},
    {material:"TPU",name:"Flexible B",strandMm:2.85}
  ];
  const answer=await cadMaterials({compatibility:{loaded,sparesOnHand}});
  assert.deepEqual(answer.indices,[[1],[0,2],[0,2]]);
});
