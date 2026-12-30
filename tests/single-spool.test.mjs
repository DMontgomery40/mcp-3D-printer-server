import test from "node:test";
import assert from "node:assert/strict";
import { proposeFilaments, PROPOSE_FILAMENTS_INPUT_PROPERTIES, PROPOSE_FILAMENTS_OUTPUT_SCHEMA } from "../dist/counterpart/filaments.js";

const pla = {slot: 0, label: "A1", feed: "ams", name: "Black PLA", colour: "#000000", material: "PLA",
  filamentId: "GFA00", profile: "/profiles/black.json", sliceable: true};
const petg = {slot: 2, label: "A3", feed: "ams", name: "Teal PETG", colour: "#008080", material: "PETG",
  filamentId: "GFG01", profile: "/profiles/teal.json", sliceable: true};
const choice = ({slot, colour, material, filamentId}) => ({index: 1, slot, colour, material, filamentId});
const propose = (single = {}, extra = {}) => proposeFilaments({filaments: [], trays: [pla, petg], currentSlot: 2, single, ...extra});
function blocked(answer, code) {
  assert.equal(answer.single.needsChoice, true);
  assert.equal(answer.problems[0].code, code);
  assert.equal(answer.mapping, undefined);
  assert.equal(answer.single.selection, undefined);
  assert.equal(answer.single.profile, undefined);
}

test("one spool is opt-in, leaving existing multi-colour and empty requests alone", () => {
  assert.ok(PROPOSE_FILAMENTS_INPUT_PROPERTIES.single);
  assert.ok(PROPOSE_FILAMENTS_OUTPUT_SCHEMA.properties.single);
  const previous = proposeFilaments({trays:[pla, petg], filaments:[]});
  assert.equal(previous.single, undefined);
  assert.equal(previous.mapping, undefined);
  assert.deepEqual(previous.proposal, []);
});

test("the active profile wins within a preference, never just because a spool is loaded", () => {
  assert.equal(propose().single.reason, "current");
  assert.equal(propose().single.proposedSlot, 2);
  const answer = propose({preferredMaterial:"pla"});
  assert.equal(answer.single.proposedSlot, 0);
  assert.equal(answer.single.reason, "preferred-material");
  assert.deepEqual(answer.single.selection, {material:"PLA", useAms:true, amsSlots:[0], autoMatchAms:false});
  assert.equal(answer.single.profile, pla.profile);
  assert.equal(answer.single.colour, "#000000");
  assert.deepEqual(answer.mapping, [{index:1, slot:0}]);
  assert.equal(propose({}, {currentSlot:undefined}).single.reason, "first-loaded");
  const alsoPetg = {...petg, slot: 1, label:"A2"};
  assert.equal(propose({preferredMaterial:"PETG"}, {trays:[alsoPetg, petg]}).single.selectedSlot, 2);
  blocked(propose({material:"ABS"}), "material-not-loaded");
  blocked(propose({material:"PETG"}, {trays:[pla, {...petg, profile:undefined, sliceable:false}]}), "no-profile");
});

test("keep the explicit PETG choice even when PLA was proposed and repeat the check just before sending", () => {
  const chosen = [choice(petg)];
  const answer = propose({preferredMaterial:"PLA"}, {chosen});
  assert.equal(answer.single.proposedSlot, 0);
  assert.equal(answer.single.selectedSlot, 2);
  assert.equal(answer.single.reason, "chosen");
  assert.equal(answer.single.needsChoice, false);
  assert.equal(answer.single.profile, petg.profile);
  assert.deepEqual(answer.mapping, [{index:1, slot:2}]);
  assert.deepEqual(answer.single.selection, {material:"PETG", useAms:true, amsSlots:[2], autoMatchAms:false});
  for (const replaced of [{colour:"#FFFFFF"}, {filamentId:"GFG99"}, {material:"PLA"}, {slot:3}]) {
    blocked(propose({preferredMaterial:"PLA"}, {chosen, trays:[pla, {...petg,...replaced}]}), "spool-changed");
  }
  blocked(propose({}, {chosen:[{index:1,slot:2}]}), "spool-identity-required");
  blocked(propose({}, {chosen, trays:[pla, petg, {...petg}]}), "ambiguous-slot");
  blocked(propose({}, {chosen, trays:[]}), "spool-changed");
  blocked(propose({slot:0}, {chosen}), "conflicting-choices");
});

test("a single external spool has an explicit mapping, two externals require a choice", () => {
  const left = {...petg, feed:"external", slot:254, label:"Left external"};
  const right = {...pla, feed:"external", slot:255, label:"Right external"};
  const answer = propose({feed:"external"}, {trays:[pla, left]});
  assert.equal(answer.single.selectedSlot, 254);
  assert.deepEqual(answer.single.selection, {material:"PETG", useAms:false, amsSlots:[254], autoMatchAms:false});
  blocked(propose({feed:"external"}, {trays:[left, right]}), "choose-external");
  assert.equal(propose({slot:255}, {trays:[left, right]}).single.selectedSlot, 255);
  blocked(propose({feed:"ams"}, {trays:[right]}), "no-spools");
  assert.equal(propose({slot:128}, {trays:[{...petg,slot:128}]}).single.selection.useAms, true);
});

test("an invalid single-spool request cannot be treated as an automatic choice", () => {
  for (const single of [null, "PLA", true, [], {preferedMaterial:"ABS"}, {slot:-1}, {material:"  "}, {feed:"other"}]) {
    assert.throws(() => propose(single), /single/i);
  }
  for (const extra of [{filaments:[{index:1}]}, {painted:[{index:2}]}, {sliced:true}, {chosen:[]}]) {
    assert.throws(() => propose({}, extra), /single/i);
  }
});

test("a saved spool needs the entire reported identity, including a syntactically valid colour", () => {
  for (const colour of ["#008080garbage", "#0080809", "#008080  ", 123]) {
    blocked(propose({}, {chosen:[{...choice(petg), colour}]}), "spool-identity-required");
  }
  assert.equal(propose({}, {chosen:[{...choice(petg), colour:"#008080FF"}]}).single.selectedSlot, 2);
  for (const extra of [{filaments:true}, {painted:42}, {sliced:"true"}, {chosen:null}, {chosen:"0"}])
    assert.throws(() => propose({}, extra), /single/i);
});

test("a fixed feed distinguishes a profile from a configured material and rejects ambiguous reports", () => {
  const fixed = (single, ...fixedFeeds) => propose(single, {trays:[], fixedFeeds});
  const live = {material:"PETG", profile:"teal.json"};
  assert.deepEqual(fixed({preferredMaterial:"PLA"}, live).single.selection, {material:"PETG"});
  assert.equal(fixed({}, live).single.profile, live.profile);
  blocked(fixed({preferredMaterial:"PLA"}), "no-profile");
  blocked(fixed({}, {material:"PLA"}), "no-profile");
  blocked(fixed({}, {source:"spoolman"}), "no-profile");
  blocked(fixed({}), "no-profile");
  const unseen = fixed({}, {source:"unknown", profile:"/defaults/prusa.ini"}).single;
  assert.equal(unseen.useSlicerDefault, true);
  assert.equal(unseen.selection, undefined);
  assert.equal(unseen.profile, undefined);
  assert.equal(fixed({}, live).single.useSlicerDefault, undefined);
  blocked(fixed({preferredMaterial:"PLA"}, {profile:"/old-petg.ini"}), "no-profile");
  blocked(fixed({material:"PLA"}, live), "material-not-loaded");
  for (const feed of ["ams", "external"]) {
    blocked(fixed({feed}, live), "spool-changed");
    blocked(fixed({feed}, {source:"unknown"}), "spool-changed");
  }
  blocked(fixed({preferredMaterial:"PLA"}, live, live), "ambiguous-feed");
  blocked(fixed({preferredMaterial:"PLA"}, {material:"PETG"}), "no-profile");
  blocked(fixed({preferredMaterial:"PLA"}, {material:"PLA"}), "no-profile");
  blocked(fixed({preferredMaterial:"PETG", material:"PETG"}, {}), "material-unverified");
  const configured = propose({preferredMaterial:"  PLA "}, {trays:[], fixedFeeds:[{}], preferredProfile:"/pla.ini"});
  assert.equal(configured.single.selection.material, "PLA");
  assert.equal(configured.single.reason, "configured");
  assert.equal(configured.single.profile, "/pla.ini");
  const fixedFeed = propose({}, {fixedFeeds:[live]});
  assert.deepEqual(fixedFeed.trays, [], "a fixed feed has no selectable trays");
  assert.ok(!("unavailable" in fixedFeed), "or unavailable ones");
});

test("a fresh report cannot turn a missing, fractional or ambiguous AMS address into a physical slot", async () => {
  const { checkedSpoolModel } = await import("../dist/counterpart/single-spool.js");
  for (const [unit, id] of [[null, 2], [undefined, 2], [0, ""], [0, 1.2], [0, "02"], [4, 0], [15, 3], [128, 1], [254,0], [1, [2]], [" 1", 0]]) {
    const ams = {ams:[{id:unit, tray:[{id, state:11, tray_info_idx:"GFA00"}]}]};
    for (const report of [{raw:{ams}}, {ams}])
      assert.throws(() => checkedSpoolModel({model:"P1S", ...report}), /ambiguous/);
  }
  for (const id of [[2], undefined]) {
    const tray = {id, state:0, tray_type:"PLA", tray_color:"000000FF", tray_info_idx:"GFA00"};
    const ams = {tray_exist_bits:"40", ams:[{id:"1", tray:[{id:"2", state:0}, {}, tray]}]};
    assert.throws(() => checkedSpoolModel({model:"P1S", raw:{ams}}), /ambiguous/);
    assert.throws(() => checkedSpoolModel({model:"P1S", ams:{...ams, ams:[{id:"1", tray:[tray]}]}}), /ambiguous/);
  }
  assert.throws(() => checkedSpoolModel({model:"P1S"}, "x1c"), /does not match/);
});

test("single-spool choices require distinct physical addresses, even when a duplicate is empty", async () => {
  const { checkedSpoolModel } = await import("../dist/counterpart/single-spool.js");
  const loaded = {id:"0", state:11, tray_info_idx:"GFA00", tray_type:"PLA"};
  const empty = {id:0, state:0};
  for (const units of [
    [{id:1, tray:[empty, loaded]}],
    [{id:"1", tray:[loaded]}, {id:1, tray:[empty]}],
  ]) assert.throws(() => checkedSpoolModel({model:"P1S", ams:{ams:units}}), /ambiguous/);
  assert.throws(() => checkedSpoolModel({model:"H2D", raw:{vir_slot:[{...loaded, id:"255"}, {id:255, tray_type:""}]}}), /ambiguous/);
  for (const [unit, id] of [[3,"3"], [128,"0"], [253,0]]) {
    assert.equal(checkedSpoolModel({model:"P1S", ams:{ams:[{id:unit, tray:[{...loaded, id}]}]}}), "p1s");
  }
});

test("design material aliases do not let an unfilled feed stand in for a reinforced part",()=>{
  for(const [design,tray,other] of [
    ["PLA CF","PLA-CF","PLA"],["PA6 glass fibre","PA6-GF","PA6-CF"],
    ["PP CF20","PP-CF","PP"],["PC ABS","PC-ABS","PC"],["ABS GF","ABS-GF","ABS"],
    ["PA 612 CF15","PA612-CF","PA-CF"],["ePLA-LW","PLA-AERO","PLA"],
    ["TPU for AMS","TPU-AMS","TPU"],["PET-G","PETG","PET"],["PETG Pro","PETG","PCTG"]
  ]){
    const fill=material=>({...pla,material,name:material});
    const candidate=material=>propose({material:design},{trays:[fill(material)]});
    assert.equal(candidate(tray).single.selection?.material,tray,design);
    blocked(candidate(other),"material-not-loaded");
    if(tray!==design)blocked(propose({material:design},{chosen:[choice(fill(design))],trays:[fill(tray)]}),"spool-changed");
  }
});

test("every catalogued product can be proposed by name across single and equal-colour part requests",async()=>{
  const {catalog}=await import("../dist/cad/grade-book.js");
  let count=0;
  for(const g of catalog().filter(g=>g.reference)){
    const material=g.grade.replace(/^Bambu /,"");
    const own={...pla,slot:1,name:g.grade,material:g.polymer,filamentId:g.id,profileSource:"rfid"};
    const other={...(g.polymer==="PETG"?pla:petg),slot:0,colour:own.colour};
    const trays=[other,own];
    for(const single of [{preferredMaterial:material},{material},{material:g.grade}]){
      const a=propose(single,{trays,currentSlot:0});
      assert.deepEqual(a.single.selection?.amsSlots,[1],JSON.stringify([g.grade,single,a.problems]));
    }
    const f={index:1,name:"Part",material,colour:own.colour};
    const a=proposeFilaments({filaments:[f],trays});
    assert.equal(a.proposal[0]?.slot,1,g.grade);
    count++;
  }
  assert.ok(count>=40);
  const wrong={...pla,profileSource:"rfid"};
  blocked(propose({material:"PLA Matte"},{trays:[wrong]}),"material-not-loaded");
  blocked(propose({material:"PLA"},{trays:[{...wrong,filamentId:"GFS02"}]}),"material-not-loaded");
});

test("loaded third-party named spool matches preferentially without fuzzy polymer substitution or blaming TPU285 8-Ext",()=>{
  const bambuPetg={...petg,slot:0,label:"1-1 · 0.4 mm standard",name:"Bambu PETG Translucent",filamentId:"GFG01",nameSource:"rfid",profileSource:"rfid"};
  const inlandClear={...petg,slot:1,label:"2-1 · 0.4 mm standard",name:"Inland PETG Translucent Clear",filamentId:"GFG99",nameSource:"manual"};
  const inlandRed={...petg,slot:2,label:"3-1 · 0.4 mm standard",name:"Inland PETG Translucent Red",filamentId:"GFG99",nameSource:"manual"};
  const ext285={slot:248,label:"8-Ext",feed:"external",toolFlow:"tpu285",nozzleIssue:"No filament is set for the external spool 8-Ext. Set its 2.85 mm TPU on the printer or in Bambu Studio, then refresh the spools."};

  // When actually loaded in AMS slot 1, Inland PETG Translucent Clear matches slot 1 directly.
  const loaded=propose({material:"inland petg translucent clear"},{printerModel:"h3c",trays:[bambuPetg,inlandClear,inlandRed],incomplete:[ext285]});
  assert.deepEqual(loaded.problems,[]);
  assert.equal(loaded.single.selectedSlot,1);

  // When NOT loaded, never substitute and never blame 8-Ext 2.85 mm TPU.
  const unloaded=propose({material:"inland petg translucent clear"},{printerModel:"h3c",trays:[bambuPetg,inlandRed],incomplete:[ext285]});
  blocked(unloaded,"material-not-loaded");
  assert.doesNotMatch(unloaded.problems[0].message,/8-Ext|2\.85 mm TPU/);

  // Non-H3C printer (P1S) + different polymer family (ABS).
  const absRoll={...pla,slot:3,material:"ABS",name:"Polymaker PolyLite ABS Black",filamentId:"GFB99",nameSource:"manual"};
  const loadedAbs=propose({material:"polymaker polylite abs black"},{printerModel:"p1s",trays:[pla,absRoll]});
  assert.deepEqual(loadedAbs.problems,[]);
  assert.equal(loadedAbs.single.selectedSlot,3);
  const unsetAms={slot:2,label:"AMS A3",feed:"ams"};
  const p1sUnset=propose({material:"polymaker polylite abs black"},{printerModel:"p1s",trays:[pla],incomplete:[unsetAms]});
  blocked(p1sUnset,"spool-unidentified");
  assert.match(p1sUnset.problems[0].message,/AMS A3/);
});
