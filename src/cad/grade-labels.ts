/** Product names and chemistry are separate. These aliases describe labels,
 * never a conversion of strength, stock availability or print compatibility. */
export const key=(v:string)=>v.trim().replace(/[®™]/g,"").replace(/\s*\(/g,"(").replace(/[\s_\/-]+/g," ").toLowerCase();

// Accept a trailing colour or five-digit colour code only after a complete
// product name. Never drop arbitrary trailing words, percentages or hardness.
const colours=new Set(("black blue brown clear cyan gold gray green grey ivory lime magenta natural navy orange pink purple red silver tan teal turquoise violet white yellow").split(" "));
const shade=new Set(("apple army ash bright candy charcoal cold dark desert forest ice jade jet light marine mint ocean pastel sky solid stone true warm").split(" "));
function suffix(v:string){
  const tokens=v.split(" ");
  const last=tokens.at(-1)??"";
  return tokens.length===1 && (/^\d{5}$/.test(last)||/^#[\da-f]{6}(?:[\da-f]{2})?$/.test(last)) ||
    colours.has(last) && (tokens.length===1||tokens.length===2 && shade.has(tokens[0]));
}
export function label(value:string){
  let s=key(value);
  for(let pass=0;pass<2;pass++){
    const note=s.match(/\(([^()]+)\)$/);
    if(note && suffix(note[1])){s=s.slice(0,-note[0].length);continue;}
    const tail=s.split(" ").slice(-2);
    const token=tail.length===2 && suffix(tail.join(" ")) ? tail.join(" ") : tail.at(-1)!;
    if(!suffix(token)||token.length===s.length)break;
    s=s.slice(0,-token.length-1).trimEnd();
  }
  return s;
}

export function productKey(v:string) {
  return label(v).replace(/^bambu lab /,"bambu ")
    .replace(/^bambu pla (tough|silk) plus$/,"bambu pla $1+")
    .replace(/^bambu tpu 75a(?:\(2\.85 ?mm\)| 2\.85 ?mm)$/,"bambu tpu 75a(2.85mm)");
}
// Alternate manufacturer's labels. Keep comparison joins on the canonical
// spelling in the published observations, including the explicit grade suffix.
export function otherKey(v:string) {
  return label(v)
    .replace(/^3dfuel /,"3d fuel ")
    .replace(/^prusa(?: research)? /,"prusament ")
    .replace(/^prusament pc blend cf$/,"prusament pc blend carbon fiber")
    .replace(/^stratasys nylon (6|12)$/,"stratasys fdm nylon $1")
    .replace(/^esun epla silk$/,"esun pla silk")
    .replace(/^3dxtech carbonx (?:nylon ?|pa)12(?: |\+)cf$/,"3dxtech carbonx pa12+cf")
    .replace(/^fiberon /,"polymaker fiberon ")
    .replace(/^polymaker polymide pa6 cf$/,"polymaker fiberon pa6 cf20")
    .replace(/^flashforge ppa gf$/,"flashforge ppa gf(luvocom ppa gf base)")
    .replace(/^(?:basf )?(?:forward am )?ultrafuse pp gf ?30$/,"basf forward am ultrafuse pp gf30")
    .replace(/^flashforge ppa cf$/,"flashforge ppa cf(luvocom ppa cf base)")
    .replace(/^(?:basf )?(?:forward am )?ultrafuse (pa|bvoh|tpu (?:85|95) ?a)$/,"basf forward am ultrafuse $1")
    .replace(/^(?:basf )?(?:forward am )?ultrafuse (hips|pet)$/,"basf ultrafuse $1")
    .replace(/^(?:basf )?(?:forward am )?ultrafuse (pp|z pctg)$/,"ultrafuse $1")
    .replace(/^(basf forward am ultrafuse tpu (?:85|95)) a$/,"$1a");
}

/** Direction matters. A broad tray label can describe a more specific
 * confirmed product. The inverse (or a different filler) is not implied. */
export function familyIncludes(broad:string,product:string){
  const a=key(broad), b=key(product);
  if(a===b)return true;
  if(a==="tpu" && b==="tpu ams")return true;
  if(a==="pe" && /^[hl]dpe(?: cf)?$/.test(b)||a==="pe cf"&&b==="hdpe cf")return true;
  const nylon=b.match(/^pa(?:6|11|12|46|66|610|612|ht)(?: (cf|gf))?$/);
  if(nylon && (a==="pa" || nylon[1] && a==="pa "+nylon[1]))return true;
  return / (?:cf|gf|aero|esd|ht)$/.test(b) && b.slice(0,b.lastIndexOf(" "))===a;
}

/** Family labels may be more specific than Studio's classification. Keep
 * modifiers (including unlisted ones) rather than treating a reinforced
 * compound as its unfilled base. No prefix tests on unrelated polymers. */
export function compound(value:string){
  const s=label(value).replace(/\bpet g\b/g,"petg").replace(/\b(?:pa|nylon)(?: ?(\d+))?\b/g,"pa$1")
    .replace(/\b(carbon|glass) fib(?:re|er)\b/g,(_,f)=>f==="carbon"?"cf":"gf")
    .replace(/\+| +/g," ").replace(/ +/g," ");
  if(FOAM_OR_SUPPORT.test(s)||HEAVY_FILLER.test(s))return;
  const variant=s.match(/(?:^| )(pla|petg|pctg|abs|asa|pc|pp|pa(?:6|12)?|tpu) (ht|esd)$/);
  if(variant)return (variant[1]+"-"+variant[2]).toUpperCase();
  if(/^(?:polymaker )?ht pla(?: pro)?$/.test(s))return "PLA-HT";
  const reinforcement=s.match(/(?:^| )(pla|petg|pctg|pet|pe|hdpe|ldpe|pekk|peek|pei|pa(?:6|11|12|46|66|610|612|ht)?|ppa|pp|pps|abs|asa|pc|tpu) ?(?:blend )?(cf|gf)(?: ?\d{1,2}%?)?$/);
  if(reinforcement)return (reinforcement[1]+"-"+reinforcement[2]).toUpperCase();
  if(/^(?:pa|nylon) ?(?:6|11|12|46|66|610|612)$/.test(s))return s.replace(" ","").toUpperCase();
  if(/(?:^| )(pc (?:pbt|abs)|ppsu|ultem|pvdf)$/.test(s))return s.match(/(?:^| )(pc (?:pbt|abs)|ppsu|ultem|pvdf)$/)![1].toUpperCase().replace(" ","-");
}
const FOAM_OR_SUPPORT=/\b(?:aero|lw|light ?weight|foaming|foamed|air|support|pva|bvoh|soluble|breakaway)\b/;
const HEAVY_FILLER=/\b(?:metal|steel|stainless|bronze|copper|brass|iron|tungsten|ceramic|stone|marble|wood|cork|barium|lead|magnetic|conductive|(?:metal|steel|bronze|copper|brass|iron|tungsten|wood|cork|bamboo)fill)\b/;
const KNOWN_POLYMER_RE=/\b(?:peek|pekk|pei|ultem|ppsu|psu|pvdf|ppa|pps|petg|pctg|eva|peba|hdpe|ldpe|pha|pla|abs|asa|tpu|tpee|tpc|tpe|pvb|pva|bvoh|hips|pp|pom|pet|pbt|pe|pa(?:6|11|12|46|66|610|612|ht)?|pc|nylon)\b/g;
const TRAILING_VARIANT=new Set(("pro plus rapid silk matte basic high speed hs hyper fast flow hf tough transparent translucent clear galaxy sparkle glitter blend max lite flex").split(" "));
/** Only familiar unbranded/Bambu marketing variants. Never strip third-party
 * maker prefixes here so proposalMaterial() preserves exact spool identity. */
export function marketed(value:string){
  const s=label(value).replace(/^(?:bambu(?: lab)?|generic) /,"").replace(/\bpet g\b/g,"petg");
  const resin="(pla|petg|pctg|abs|asa|pc|pp)";
  const variant="(?:pro|plus|rapid|silk|matte|basic|high speed|hs|hyper|fast|high flow|hf|tough|transparent|translucent|clear)";
  const match=s.match(new RegExp("^"+resin+"(?:\\+| "+variant+"\\+?)$"))??s.match(new RegExp("^"+variant+" "+resin+"\\+?$"));
  return match?.[1].toUpperCase();
}
/** Qualified polymer family for calculation and thermal policy only (never for
 * physical spool identity or dispatch matching). Resolves ordinary maker- and
 * colour-qualified single-polymer labels while rejecting foams, supports, heavy
 * fillers, multi-polymer blends, uncaptured reinforcements and unknown suffixes. */
export function qualifiedFamily(value:string){
  const s=label(value).replace(/^(?:bambu(?: lab)?|generic) /,"").replace(/\bpet g\b/g,"petg")
    .replace(/([a-z0-9])\+(?=[a-z])/g,"$1 ")
    .replace(/\be(pla|petg|pctg|abs|asa|tpu|pc|pa\d*)\b/g,"$1")
    .replace(/\bnylon(?: ?(\d+))?\b/g,(_,n)=>"pa"+(n??""))
    .replace(/\btpu(?: ?(75|85|90|95))a?\b/g,"tpu $1a")
    .replace(/\btpu ?68d\b/g,"tpu 68d")
    .replace(/\btpu (?:for )?ams\b/g,"tpu ams");
  if(!s||/[?*]/.test(s)||FOAM_OR_SUPPORT.test(s)||HEAVY_FILLER.test(s))return;
  if(/\b(?:cf|gf|esd|ht)(?:\d{1,2}%?)?\b|\b(?:carbon|glass) fib(?:re|er)\b|\bht ?pla\b/.test(s))return;
  const polymers=new Set((s.match(KNOWN_POLYMER_RE)??[]).map(t=>t==="nylon"?"pa":t));
  if(polymers.size!==1)return;
  const poly=[...polymers][0];
  if(!/^(?:pla|petg|pctg|abs|asa|tpu|pc|pa|pa6|pa12|pp|pe|hdpe|ldpe|pet|hips|eva|pha|pvb|tpe|tpee|tpc|peba|pps|ppa)$/.test(poly))return;
  const tokens=s.replace(/\+/g,"").split(" ").filter(Boolean);
  const idx=tokens.lastIndexOf(poly);
  if(idx<0)return;
  const tail=tokens.slice(idx+1);
  if(poly==="tpu"){
    if(tail.length===1&&(tail[0]==="ams"||tail[0]==="68d"))return "TPU-AMS";
    if(tail.every(t=>TRAILING_VARIANT.has(t)||/^(?:75|85|90|95)a$/.test(t)))return "TPU";
    return;
  }
  if(!tail.every(t=>TRAILING_VARIANT.has(t)))return;
  return poly==="tpc"?"TPEE":poly.toUpperCase();
}
export function expandedResin(v:string) {
  const match=label(v).replace(/\bepla lw$/,"pla lw").match(/(?:^| )(?:lw|light ?weight|foaming|foamed|air|aero) (pla|asa|petg|tpu|abs)$|(?:^| )(pla|asa|petg|tpu|abs) (?:lw|light ?weight|foaming|foamed|aero)$/);
  return match?(match[1]??match[2]).toUpperCase()+"-AERO":undefined;
}

/** Match a design label to the class reported by the feeder. A loaded
 * spool still has to pass the separate, exact recheck before dispatch.
 * Preserve unfamiliar suffixes instead of guessing the first word. */
export function proposalMaterial(value:string|undefined) {
  const raw=value?.trim().toUpperCase().replace(/^BAMBU(?: LAB)?\s+/,"").replace(/^GENERIC\s+/,"");
  if(!raw)return;
  if(/^TPU\s+(?:FOR\s+)?AMS(?:\b|$)/.test(raw))return "TPU-AMS";
  if(/^SUPPORT(?:\s+FOR)?\s+(?:PLA(?:\/PETG)?|W)(?:\b|$)/.test(raw))return "SUPPORT-PLA";
  if(/^SUPPORT(?:\s+FOR)?\s+(?:PA(?:\/PET)?|G)(?:\b|$)/.test(raw))return "SUPPORT-PA";
  if(/^TPU[ -]\d{2,3}\s?A(?: HF)?$/.test(raw))return "TPU";
  if(/^PET[ -]G$/.test(raw))return "PETG";
  return expandedResin(raw)??compound(raw)??marketed(raw)??raw;
}
