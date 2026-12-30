import {proposalMaterial, key, label, familyIncludes} from "../cad/grade-labels.js";
import {catalog} from "../cad/grade-book.js";
import {identity, product} from "../cad/estimate.js";
import {labelledProduct,gradeShore,statedShore,strandDiameter} from "../cad/stock-identity.js";

type Feed={
  material?:string;
  filamentId?:string;
  name?:string;
  opacity?:string;
  colour?:string;
  nozzle?:{diameter?:number;flow?:string;type?:string};
  profileSource?:string;
  nameSource?:string;
};

const TRANSLUCENT_RE=/\b(?:translucent|transparent|clear)\b/i;

function trayIsTranslucent(tray:Feed, recipeGrade?:string):boolean {
  if(tray.opacity==="translucent"||tray.opacity==="clear")return true;
  if(tray.opacity==="opaque")return false;
  if(tray.colour && /^#?[0-9a-f]{6}(?:[0-9a-f]{2})$/i.test(tray.colour.trim())) {
    const alpha=tray.colour.trim().slice(-2).toUpperCase();
    if(alpha!=="FF")return true;
  }
  return TRANSLUCENT_RE.test(tray.name??"") || TRANSLUCENT_RE.test(recipeGrade??"");
}

/** For an unsliced design only. A specific product may live under a
 * broad tray class, but never automatically match a conflicting grade,
 * hardness, filler, diameter, support/foam role, or opacity.
 * Do not widen a sliced project or a dispatch identity. */
export function matchesColourSlot(wanted:string|undefined,tray:Feed) {
  return matchesStock(wanted,tray,"colour");
}

export function matchesDesign(wanted:string|undefined,tray:Feed) {
  return matchesStock(wanted,tray,"design");
}

function matchesStock(wanted:string|undefined,tray:Feed,purpose:"colour"|"design") {
  // "Clear" can be both a colour suffix and an optical finish.
  const base=proposalMaterial(wanted?.replace(/\bclear$/i, "transparent"));
  const reported=proposalMaterial(tray.material);
  if(!base || !reported)return false;
  const all=catalog();
  const exact=labelledProduct(wanted,all);
  const recipe=tray.filamentId?product(tray.filamentId,all):undefined;
  const known=recipe?.reference && (tray.nameSource==="rfid"||tray.profileSource==="rfid");
  const tag=known?recipe:undefined;
  const trayNamed=tray.name?.trim()?labelledProduct(tray.name,all):undefined;

  // Authoritative RFID tag contradiction.
  if(tag && exact && tag.id!==exact.id)return false;

  // Support and foaming profiles are functionally different even when
  // Studio reports only the substrate or the base resin on the slot.
  if(recipe?.role==="foam" && key(base)!==key(recipe.polymer))return false;
  if(recipe?.role==="support" && recipe.id!==exact?.id &&
      label(recipe.grade).replace(/^bambu(?: lab)? /,"")!==key(recipe.polymer)) {
    if(base.startsWith("SUPPORT-"))return base===proposalMaterial(recipe.grade);
    return false;
  }

  // Check stated strand dimensions against the physical tool independently
  // of the design's wording. A generic "75A" alone does not imply a diameter.
  const desired=strandDiameter({name:wanted},all) ?? exact?.diameter_mm;
  const stock=strandDiameter({name:tray.name,material:tray.material,filamentId:tray.filamentId},all);
  const tool=strandDiameter({toolFlow:tray.nozzle?.flow},all);
  const diameters=[desired,stock,tool].filter((n):n is number=>n!==undefined);
  if(diameters.some(n=>n>2.5) && diameters.some(n=>n<=2.5))return false;

  // A generic AMS feed class has no implied Shore value. An explicit Shore
  // request can match a product with a rating on the same scale.
  const amsLabel=/^(?:generic )?tpu (?:for )?ams$/.test(key(wanted!));
  const amsFeed=reported==="TPU-AMS" || recipe?.polymer==="TPU-AMS" || trayNamed?.polymer==="TPU-AMS";
  const wantedShore=statedShore(wanted) ?? (amsLabel ? undefined : gradeShore(exact));
  const trayShore=gradeShore(tag) ?? statedShore(tray.name) ?? statedShore(tray.material)
    ?? gradeShore(trayNamed) ?? gradeShore(recipe);
  if(wantedShore && wantedShore!==trayShore)return false;
  if(recipe?.role==="filled" && key(base)!==key(recipe.polymer))return false;
  if(amsLabel) return amsFeed && familyIncludes(reported,"TPU-AMS");
  // An unsliced colour slot can contain Studio's broad "TPU" feed label.
  // It carries no hardness requirement. Keep the real grade on the proposal
  // and never transfer this match to a flexible design, an explicit grade
  // or a pre-sliced file. Diameter and tool checks above still apply.
  if(amsFeed && purpose==="colour" && key(wanted!)==="tpu" && familyIncludes("TPU",reported))return true;
  if(amsFeed && base!=="TPU-AMS" && !wantedShore)return false;

  // Optical translucency/clarity request requires translucent/clear tray evidence.
  const wantsClear=TRANSLUCENT_RE.test(wanted??"");
  if(wantsClear && !trayIsTranslucent(tray, recipe?.grade))return false;

  // Generic polymer request (no specific grade, hardness, or optical finish requested):
  // compatible with any non-conflicting standard spool of the same base polymer.
  const isSpecific=Boolean(exact || wantedShore || wantsClear || base!==reported);
  if(!isSpecific && base===reported)return true;

  // Explicit manual / third-party / display-alias exact name match (when not contradicting RFID).
  if(!tag && tray.name?.trim()) {
    const wantedKey=key(wanted!);
    const trayKey=key(tray.name.split(" @")[0]!);
    if(wantedKey && trayKey===wantedKey) {
      const wantedPolymer=exact?.polymer ?? identity(wanted!,all).polymer;
      if(!wantedPolymer || familyIncludes(reported,wantedPolymer)) return true;
    }
  }

  // Non-catalog specific Shore hardness request (e.g. "TPU 95A" without "HF"):
  // already verified trayShore === wantedShore above; confirm TPU family.
  if(!exact && wantedShore) return reported==="TPU" || reported==="TPU-AMS";

  // Non-catalog translucent/clear base-polymer request (e.g. "Clear PETG"):
  // already verified translucent evidence above; confirm base polymer agrees.
  if(!exact && wantsClear && base===reported)return true;

  // Catalog-identified grade (e.g. PLA Matte, PLA Basic, PETG HF, PETG Translucent, TPU 90A, TPU 75A, PLA-CF).
  if(!exact || !familyIncludes(reported,exact.polymer))return false;
  if(tag)return tag.id===exact.id;
  if(trayNamed && trayNamed.id!==exact.id)return false;

  const named=label(tray.name??"").replace(/^bambu(?: lab)? /,"");
  const expected=label(exact.grade).replace(/^bambu(?: lab)? /,"");
  if(!/^generic /.test(named) && (named===expected || named.endsWith(" "+expected)))return true;

  // Selected printer preset ID (distinguished from RFID proof): accepts an exact preset match
  // when the tray carries no conflicting product name (e.g. external 7-Ext set to GFU03 TPU 90A).
  return Boolean(recipe?.reference && recipe.id===exact.id);
}
