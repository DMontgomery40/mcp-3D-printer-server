/** Structured design-knowledge recipes for printed rigid-flexible and graded-elastomer joints.
 * Distinguishes official verified 3MF settings, official showcase architectures, peer-reviewed
 * measurements, and derived guidance. Evaluates dynamic stock and feed constraints without
 * brand hardcodes or silently recommending unavailable materials.
 */
import { catalog } from "./grade-book.js";
import { identity, product } from "./estimate.js";
import { expandedResin } from "./grade-labels.js";

export type JointFunction =
  | "open" | "swap" | "locate" | "breakaway" | "index" | "fold" | "bend"
  | "dampen" | "conform" | "seal" | "split" | "transmit" | "permanent";

export type JointConstraint =
  | "no-inserts" | "no-magnets" | "no-tools" | "field-sensitive" | "child-accessible"
  | "barrier" | "flush" | "reversible" | "no-pause" | "high-cycle" | "shear"
  | "positive-lock" | "one-build";

export type JointKind =
  | "sandwiched_flex_hinge"
  | "strap_rigid_housing"
  | "graded_hardness_elastomer"
  | "ligament_ball_vertebra"
  | "beam_interlock_seam";

export type ServiceEnvironment = "indoor" | "dishwasher" | "outdoor_uv";

export type StockItem = {
  location: "loaded" | "spare";
  index: number;
  grade: string;
  family?: string;
  strandMm?: number;
  slot?: number;
};

export type MachineSummary = {
  inventory?: string;
  tools?: unknown[];
  profileTools?: { nozzleDiametersMm?: number[] };
  chamberHeated?: boolean;
};

export type RecipeNeed = {
  functions: readonly JointFunction[];
  constraints?: readonly JointConstraint[];
  joint_kind?: JointKind;
  service?: ServiceEnvironment;
};

export type RecipeContext = {
  printer?: MachineSummary;
  stock?: readonly StockItem[];
  simultaneous_paths?: number;
};

export type ProvenanceKind =
  | "official_bambu_3mf_verified"
  | "official_slicer_profiles"
  | "official_slicer_source"
  | "documented_practitioner_build"
  | "official_showcase_architecture"
  | "published_peer_reviewed"
  | "derived_engineering_guidance";

export type StockMatchStatus =
  | "original_matched"
  | "on_hand_substitution"
  | "supported_not_on_hand"
  | "unmet_constraint";

export type MaterialClass = "rigid" | "soft_elastomer" | "medium_elastomer" | "firm_elastomer";

export type ShoreHardness = {
  scale: "A" | "D";
  value: number;
};

export type StockClassificationKind =
  | MaterialClass
  | "ungraded_elastomer"
  | "support"
  | "foam"
  | "unknown";

export type ClassifiedStock = {
  kind: StockClassificationKind;
  polymer?: string;
  shore?: ShoreHardness;
  exactGrade?: string;
  strandMm?: number;
};

export type RoleSpec = {
  role: string;
  material_class: MaterialClass;
  reference_example: string;
  purpose: string;
  preferred_strand_mm?: number;
  geometry_grading_fallback?: string;
};

export type RecipeSource = {
  kind: ProvenanceKind;
  label: string;
  url: string;
  conditions: string;
};

export type JointRecipe = {
  id: JointKind;
  title: string;
  provenance: ProvenanceKind;
  min_paths: number;
  preferred_nozzle_mm?: number[];
  roles: RoleSpec[];
  construction: string;
  slicer_knobs: string[];
  device_transfer_note: string;
  verify: string[];
  sources: RecipeSource[];
};

export const jointRecipes: readonly JointRecipe[] = [
  {
    id: "sandwiched_flex_hinge",
    title: "Sandwiched flex hinge with indexing teeth",
    provenance: "official_showcase_architecture",
    min_paths: 2,
    preferred_nozzle_mm: [0.2, 0.4],
    roles: [
      {
        role: "outer_sandwich_and_teeth",
        material_class: "rigid",
        reference_example: "PLA Matte / PLA-CF / PLA Basic (or stocked rigid polymer)",
        purpose: "Rigid outer shells and indexing ratchet teeth carrying clamping/detent load.",
      },
      {
        role: "compliant_damper_web",
        material_class: "soft_elastomer",
        reference_example: "TPU 75A (2.85 mm) or soft stocked elastomer (85A/90A)",
        purpose: "Trapped flexible web providing compliant bend and tactile damping.",
        preferred_strand_mm: 2.85,
      },
    ],
    construction: "Sandwich the compliant elastomer web between rigid outer shells with integral indexing teeth; capture elastomer ends mechanically (captive-T or through-pin) and keep supports/interlocks out of the active flex span.",
    slicer_knobs: [
      "Optional mixed-nozzle assignment: finer nozzle (e.g. 0.2 mm) for sharp indexing teeth, standard nozzle (0.4 mm) for main body.",
      "Align hinge-web toolpaths along the bending stress direction; avoid Z-layer seams across the flex root.",
    ],
    device_transfer_note: "Showcase reference used a multi-toolhead H3C with 0.2/0.4 mm nozzles and 2.85 mm TPU 75A; on 1.75 mm multi-path printers substitute stocked 85A/90A/95A with adjusted web thickness/span and verify detent torque on a coupon.",
    verify: [
      "Check hinge strain, moment-angle, and radius in cad_materials flexure.",
      "Verify post-slice that no rigid-to-flex interlock beams or supports intrude into the active flex span.",
      "Check detent torque and cyclic set on a short specimen with the same root. For gravity loading match the full static moment with a known mass and perpendicular lever arm, including the specimen's own weight.",
    ],
    sources: [
      {
        kind: "official_showcase_architecture",
        label: "Hinge Lamp (featured creator wuguigui, H3C showcase)",
        url: "https://makerworld.com/en/models/3529063-hinge-lamp",
        conditions: "Showcase architecture description (PLA shells/gears + trapped TPU 75A damper, 0.2+0.4 mm nozzles); raw 3MF behind Cloudflare challenge.",
      },
      {
        kind: "documented_practitioner_build",
        label: "H3C flapping mechanism with TPU 75A hinges inside PLA",
        url: "https://www.reddit.com/r/BambuLab/comments/1yvtpwa/ok_now_im_convinced_by_color_mixing/",
        conditions: "The builder tested shortened wings with added mass and used a removable PLA base strip under TPU. The upright layout needed temporary lateral support. No strength rating was measured.",
      },
      {
        kind: "published_peer_reviewed",
        label: "Balderrama-Armendariz et al. (2019), Int. J. Adv. Manuf. Technol. 105:233-245",
        url: "https://doi.org/10.1007/s00170-019-04196-x",
        conditions: "180-deg FFF cyclic folding endurance (XYZ, 0-deg raster): TPU >2e6, PP >1e6, PETG ~856, PLA ~163 cycles.",
      },
    ],
  },
  {
    id: "strap_rigid_housing",
    title: "Flexible strap anchored into rigid housing",
    provenance: "official_showcase_architecture",
    min_paths: 2,
    preferred_nozzle_mm: [0.2, 0.4],
    roles: [
      {
        role: "rigid_housing",
        material_class: "rigid",
        reference_example: "Rigid structural filament (PLA/PETG/ASA/PC)",
        purpose: "Dimensionally stable case/body with captive anchor pockets (rigid lip >=2.4 mm in XY).",
      },
      {
        role: "flexible_strap",
        material_class: "soft_elastomer",
        reference_example: "TPU 75A/85A/90A/95A",
        purpose: "Conforming band/tether with >=5 mm interlaced or 90-deg captive-T/encapsulated root.",
      },
    ],
    construction: "Terminate the flexible strap inside a 90-deg captive-T, through-key, or 3D-encapsulated pocket (>=5 mm embedment) rather than a flat butt or shallow dovetail, which fails early by peel or elastomeric squeeze-out.",
    slicer_knobs: [
      "Keep fine cosmetic detail on a smaller nozzle when available; route flexible strap on a dedicated direct-drive path.",
      "Keep rigid pocket lip oriented in XY (>=2.4 mm wall) to avoid Z-interlayer lip fracture under pull.",
    ],
    device_transfer_note: "Maker Watch H3C showcase reference (credited to @MakerWorld on the showcase page) used mixed-nozzle rigid case + TPU 75A; anchor geometry rules transfer to any multi-material FFF printer with compatible rigid/elastomer paths.",
    verify: [
      "Verify anchor pull-out and 90-deg peel with zero assumed chemical bond.",
      "Inspect post-slice toolpaths at the strap root to confirm continuous elastomer strands into the captive head.",
    ],
    sources: [
      {
        kind: "official_showcase_architecture",
        label: "Maker Watch (credited to @MakerWorld, H3C showcase)",
        url: "https://bambulab.cn/zh-cn/h3c/showcase",
        conditions: "H3C showcase listing credits @MakerWorld (not established Bambu Lab authorship); 0.2 mm dial + 0.4 mm case + TPU 75A strap; MakerWorld 3MF behind Cloudflare challenge.",
      },
      {
        kind: "published_peer_reviewed",
        label: "Ribeiro et al. (2019) RPJ 25(1):38-46; Dairabayeva et al. (2023) RPJ 29(11):40-52; Miura-Ori (PMC13257836)",
        url: "https://doi.org/10.1108/RPJ-05-2017-0107",
        conditions: "PLA/TPU FFF joints: captive-T and 3D encapsulation outperform flat butt/shallow dovetail; 5 mm interlaced embedment shifts failure to ductile TPU rupture.",
      },
    ],
  },
  {
    id: "graded_hardness_elastomer",
    title: "Graded-hardness elastomer zones (soft + firm)",
    provenance: "official_showcase_architecture",
    min_paths: 2,
    roles: [
      {
        role: "compliant_contact_zone",
        material_class: "soft_elastomer",
        reference_example: "TPU 75A / 85A",
        purpose: "Stretch, pleated flex, or breathable contact zone.",
        preferred_strand_mm: 2.85,
        geometry_grading_fallback: "Lower infill density / gyroid lattice / thinner walls in a single stocked elastomer.",
      },
      {
        role: "structural_rebound_zone",
        material_class: "firm_elastomer",
        reference_example: "TPU 90A / 95A HF / TPU for AMS (68D)",
        purpose: "Higher-rebound midsole, load-bearing rib, or anti-tear frame.",
        geometry_grading_fallback: "Higher wall count / denser infill in a single stocked elastomer.",
      },
    ],
    construction: "Separate stretch/cushion zones from load-bearing or anti-tear frames using distinct elastomer grades in one build, or substitute local infill/wall-count grading when only one elastomer grade is stocked. Note: jumping from 95A HF (~9.8 MPa) to 68D TPU-AMS (~1190 MPa on its data sheet, worth confirming with a coupon) is a ~120x stiffness step and requires mechanical interlocking.",
    slicer_knobs: [
      "Match volumetric speed limits per elastomer grade (e.g. H3C profiles: 85A 3 mm^3/s, 90A 5.6 mm^3/s, 75A 2.85 mm 10 mm^3/s, TPU-AMS 12 mm^3/s).",
      "Dry hygroscopic TPUs before printing; keep soft TPU <=95A off standard AMS auto-feeders (use bypass/external direct path).",
    ],
    device_transfer_note: "BounceBerry X and SVEINS Ridgeline Gather Bag showcase multi-toolhead 75A/90A/95A on H3C; on 2-path or 1-path printers, substitute two stocked grades or single-grade lattice/wall grading and measure force-travel directly.",
    verify: [
      "Never infer stiffness from Shore A/D (Gent 1958 gives about 0.5x to 5.9x the published modulus of printed TPU); measure a printed compression/bend coupon.",
      "Verify inter-zone seam adhesion or mechanical interlock on the actual slice.",
    ],
    sources: [
      {
        kind: "official_showcase_architecture",
        label: "BounceBerry X (featured creator CloudBerry) & SVEINS Ridgeline Gather Bag (featured creator @riccky.svg)",
        url: "https://makerworld.com/en/models/3539336-bounceberry-x-a-dual-material-print-trainer",
        conditions: "H3C showcase multi-hardness TPU 75A + 90A/95A architectures; raw 3MFs behind Cloudflare challenge.",
      },
      {
        kind: "official_slicer_profiles",
        label: "BambuStudio H3C TPU filament profiles (master)",
        url: "https://github.com/bambulab/BambuStudio/tree/master/resources/profiles/BBL/filament",
        conditions: "Official H3C system JSON profiles (GFSU06_00 75A 2.85mm, GFSU04_13 85A, GFSU03_20 90A, GFSU00_16 95A HF, GFSU02_17 TPU-AMS).",
      },
    ],
  },
  {
    id: "ligament_ball_vertebra",
    title: "Soft ligament + medium ball + rigid vertebra articulated joint",
    provenance: "official_showcase_architecture",
    min_paths: 3,
    roles: [
      {
        role: "rigid_vertebra",
        material_class: "rigid",
        reference_example: "PLA / PETG / ASA / PA-CF",
        purpose: "Rigid structural segments carrying primary load and travel stops.",
      },
      {
        role: "soft_ligament",
        material_class: "soft_elastomer",
        reference_example: "TPU 75A / 85A",
        purpose: "Low-stiffness tensile/bending tethers spanning across rigid vertebrae.",
        preferred_strand_mm: 2.85,
        geometry_grading_fallback: "Thinner/narrower tether cross-section in a single stocked elastomer.",
      },
      {
        role: "medium_ball_damper",
        material_class: "medium_elastomer",
        reference_example: "TPU 90A / 95A HF",
        purpose: "Damped spherical/pivot bearing core between rigid segments.",
        geometry_grading_fallback: "Same elastomer as ligament with thicker/denser core section.",
      },
    ],
    construction: "Decouple compression/centering (medium elastomer ball) from tension/articulation (soft elastomer ligaments) between rigid vertebrae, with rigid end-stops limiting peak ligament strain.",
    slicer_knobs: [
      "Requires 3 independent paths for three distinct materials (or 2 paths if ball and ligament share one elastomer with different local section thickness/infill).",
      "Route rigid supports exclusively to the rigid extruder; keep supports out of ligament clearances.",
    ],
    device_transfer_note: "Frostspine showcase used H3C (PLA + TPU 90A + TPU 75A 2.85 mm); on 2-path printers collapse ball+ligament into one stocked soft elastomer with distinct core/tether geometry.",
    verify: [
      "Check ligament strain and multi-zone rotation share in cad_materials flexure.",
      "Verify ligament root anchorage inside rigid vertebrae and check clearance post-slice.",
    ],
    sources: [
      {
        kind: "official_showcase_architecture",
        label: "Frostspine Bionic Mechanical Dragon Bust (featured creator Yikisue, H3C showcase)",
        url: "https://makerworld.com/en/models/3540272-frostspine-bionic-mechanical-dragon-bust",
        conditions: "Showcase architecture (PLA vertebrae + TPU 90A balls + TPU 75A ligaments); raw 3MF behind Cloudflare challenge.",
      },
    ],
  },
  {
    id: "beam_interlock_seam",
    title: "Slicer beam-interlocking + thermal-regime rigid/flex seam",
    provenance: "official_bambu_3mf_verified",
    min_paths: 2,
    roles: [
      {
        role: "rigid_body",
        material_class: "rigid",
        reference_example: "PAHT-CF (official 3MF) or PLA/PETG/ABS/ASA",
        purpose: "Rigid half of an abutting multi-material seam; also carries tree/interface supports.",
      },
      {
        role: "flexible_body",
        material_class: "firm_elastomer",
        reference_example: "TPU 95A HF (official 3MF) or stocked TPU",
        purpose: "Flexible half stitched into the rigid body by slicer-generated voxel beams.",
      },
    ],
    construction: "Use flat abutting CAD volumes only where slicer beam interlocking is enabled on BOTH touching parts, paired with an explicit high-chamber or low-chamber thermal profile. Do NOT assume beams exist from nominal wall thickness alone: actual beam survival depends on voxel grid alignment, interlocking_beam_width, interlocking_boundary_avoidance, interlocking_depth, and embedding_wall_into_infill.",
    slicer_knobs: [
      "Enable interlocking_beam=1 on BOTH touching parts (defaults in BambuStudio PrintConfig.cpp: beam_width=0.8 mm, beam_layer_count=2, depth=2 cells, boundary_avoidance=2 cells, orientation=22.5 deg).",
      "Assign support_filament and support_interface_filament to the rigid extruder (official 3MF uses tree(auto) on rigid PAHT-CF, not TPU).",
      "Match chamber/bed thermal regime explicitly (official H2D 3MF pair: high-chamber uses 60 C chamber + 100 C TPU bed override; low-chamber uses 0 C chamber + 35 C TPU bed).",
      "Where thin sections risk air-voxel pruning, adjust boundary_avoidance/beam_width or add CAD mechanical interlocks and verify post-slice.",
    ],
    device_transfer_note: "Verified directly from Bambu Lab's two official H2D PAHT-CF + TPU 95A HF 3MF files (Bambu Studio 02.00.00.87) and BambuStudio master InterlockingGenerator.cpp; thermal overrides are printer/material-specific and must be adapted to the target printer's chamber/bed capability.",
    verify: [
      "Mandatory post-slice check: confirm interlocking beam extrusions actually appear across the seam on sliced layers (never infer from a fixed wall-thickness rule).",
      "Confirm chamber and bed temperatures stay within both materials' safe envelopes on the target printer.",
    ],
    sources: [
      {
        kind: "official_bambu_3mf_verified",
        label: "Bambu Lab Official H2D Soft/Hard Multi-Material 3MF Pair (High & Low Chamber)",
        url: "https://wiki.bambulab.com/en/h2/manual/soft-and-hard-filament-multi-material-printing-guide",
        conditions: "Directly inspected high_chamber_temperature_tpu_95a_hf_paht-cf.3mf and low_chamber_temperature_tpu_95a_hf_paht-cf.3mf (Bambu Studio 02.00.00.87, H2D 0.4 mm).",
      },
      {
        kind: "official_slicer_source",
        label: "BambuStudio InterlockingGenerator.cpp & PrintConfig.cpp (master)",
        url: "https://github.com/bambulab/BambuStudio/blob/master/src/libslic3r/Interlocking/InterlockingGenerator.cpp",
        conditions: "Verified C++ voxel grid (cell_width = 2*beam_width, air_filtering = boundary_avoidance > 0, generate_embedding_wall).",
      },
    ],
  },
];

const FLEX_POLYMERS = new Set(["TPU", "TPU-AMS", "TPE", "TPEE", "TPC", "TPV", "PEBA", "EVA"]);
const SUPPORT_RE = /\b(?:support|pva|bvoh|soluble|breakaway)\b/i;
const FLEX_RE = /\b(?:tpu|tpe|tpee|tpc|tpv|peba|eva|flex(?:ible)?)\b/i;

/** An AMS designation describes feeding. Only an identified product or an explicit label
 * establishes a nominal durometer. A range or two different scales is not one rating. */
export function parseShoreHardness(text: string): ShoreHardness | undefined {
  return ratingFromLabel(text, product(text, catalog())?.nominal_shore);
}

function ratingFromLabel(text: string, nominal?: ShoreHardness): ShoreHardness | undefined {
  if (nominal) return { ...nominal };
  const ratings = new Map<string, ShoreHardness>();
  for(const m of text.matchAll(/(?:(?<![\w.])|(?<=tpu|tpe|peba))(?:(\d{2,3})\s*([AD])|([AD])\s*(\d{2,3}))\b/gi)){
    const scale=(m[2] ?? m[3])!.toUpperCase() as "A"|"D";
    const value=Number(m[1] ?? m[4]);
    if(value<10 || value>100)return;
    ratings.set(scale+value,{scale,value});
  }
  if (/\d\s*(?:-|–|to|\/)\s*\d{2,3}\s*[AD]\b/i.test(text)) return;
  return ratings.size===1 ? [...ratings.values()][0] : undefined;
}

/** Coarse heuristic grouping for recipe role matching only — NOT a Shore A↔D conversion,
 * standard equivalence, or modulus estimate. Always verify actual stiffness on a printed coupon. */
function classifyShoreHeuristic(shore: ShoreHardness): Exclude<MaterialClass, "rigid"> {
  if (shore.scale === "A") {
    if (shore.value <= 85) return "soft_elastomer";
    if (shore.value <= 92) return "medium_elastomer";
    return "firm_elastomer";
  }
  if (shore.value <= 35) return "soft_elastomer";
  if (shore.value <= 45) return "medium_elastomer";
  return "firm_elastomer";
}

function inferredStrandMm(item: StockItem): number | undefined {
  if (typeof item.strandMm === "number" && Number.isFinite(item.strandMm) && item.strandMm > 0) return item.strandMm;
  const m = `${item.grade} ${item.family ?? ""}`.match(/\b(2\.85|1\.75)\s*mm\b/i);
  return m ? Number(m[1]) : undefined;
}

/** Shared stock classifier for printed-joint recipes and architecture.ts.
 * Uses existing catalog/identity/grade-labels helpers; never treats unknown grades as exact rigid
 * or ungraded elastomers as exact medium. */
export function classifyRecipeStock(item: StockItem): ClassifiedStock {
  const grade = (item.grade ?? "").trim();
  const family = (item.family ?? "").trim();
  const combined = `${family} ${grade}`.trim();
  const all = catalog();
  const idGrade = grade ? identity(grade, all) : undefined;
  const strandMm = inferredStrandMm(item) ?? idGrade?.exact?.diameter_mm;

  if (!combined || /^unresolved$/i.test(grade)) {
    return { kind: "unknown", ...(strandMm !== undefined ? { strandMm } : {}) };
  }

  const idFamily = family ? identity(family, all) : undefined;
  const exact = idGrade?.exact ?? idFamily?.exact;

  if (exact?.role === "support" || SUPPORT_RE.test(combined)) {
    return {
      kind: "support",
      polymer: exact?.polymer ?? idGrade?.polymer ?? idFamily?.polymer,
      ...(exact ? { exactGrade: exact.grade } : {}),
      ...(strandMm !== undefined ? { strandMm } : {}),
    };
  }

  if (exact?.role === "foam" || expandedResin(grade) || (family && expandedResin(family))) {
    return {
      kind: "foam",
      polymer: exact?.polymer ?? expandedResin(grade) ?? (family ? expandedResin(family) : undefined),
      ...(exact ? { exactGrade: exact.grade } : {}),
      ...(strandMm !== undefined ? { strandMm } : {}),
    };
  }

  // identity already resolves compound, marketed and qualified family labels.
  const polymer = exact?.polymer ?? idGrade?.polymer ?? idFamily?.polymer;

  const isFlex =
    exact?.role === "flexible" ||
    (polymer !== undefined && FLEX_POLYMERS.has(polymer.toUpperCase())) ||
    FLEX_RE.test(combined);

  if (isFlex) {
    const shore = ratingFromLabel(grade, idGrade?.exact?.nominal_shore) ??
      (combined !== grade ? parseShoreHardness(combined) : undefined);
    return {
      kind: shore ? classifyShoreHeuristic(shore) : "ungraded_elastomer",
      polymer: polymer ?? "TPU",
      ...(shore ? { shore } : {}),
      ...(exact ? { exactGrade: exact.grade } : {}),
      ...(strandMm !== undefined ? { strandMm } : {}),
    };
  }

  if (exact && (exact.role === "standard" || exact.role === "filled")) {
    return {
      kind: "rigid",
      polymer: exact.polymer,
      exactGrade: exact.grade,
      ...(strandMm !== undefined ? { strandMm } : {}),
    };
  }

  if (polymer) {
    return {
      kind: "rigid",
      polymer,
      ...(strandMm !== undefined ? { strandMm } : {}),
    };
  }

  return { kind: "unknown", ...(strandMm !== undefined ? { strandMm } : {}) };
}

/** Alias exported for architecture.ts and external consumers. */
export const classifyStockItem = classifyRecipeStock;

function isElastomerKind(kind: StockClassificationKind): boolean {
  return kind === "soft_elastomer" || kind === "medium_elastomer" || kind === "firm_elastomer" || kind === "ungraded_elastomer";
}

function isHardShoreD(cls: ClassifiedStock): boolean {
  return cls.polymer?.toUpperCase() === "TPU-AMS" ||
    (cls.shore?.scale === "D" && cls.shore.value >= 50);
}

function canFillRole(needed: MaterialClass, cls: ClassifiedStock): "exact" | "substituted" | undefined {
  if (cls.kind === "support" || cls.kind === "foam" || cls.kind === "unknown") return undefined;
  if (needed === "rigid") return cls.kind === "rigid" ? "exact" : undefined;
  if (!isElastomerKind(cls.kind)) return undefined;
  // Semi-rigid Shore >=50D / TPU-AMS (~1,190 MPa) cannot substitute for a soft 75A-85A strap or hinge.
  if (needed === "soft_elastomer" && isHardShoreD(cls)) return undefined;
  if (cls.kind === "ungraded_elastomer") return "substituted";
  return cls.kind === needed ? "exact" : "substituted";
}

type ToolFeedSummary = {
  reported: boolean;
  totalTools: number;
  known285: number;
  known175: number;
  unknownStrand: number;
  nozzleDiametersMm: number[];
};

/** Summarize actual live toolhead metadata (including H3C {dock, flow:'standard'|'highflow'|'tpu285', diameterMm, slot}
 * and generic {filamentDiameterMm, strandMm, supportedDiametersMm}). Preserves unknown when only some tools report strand info. */
function summarizeTools(printer?: MachineSummary): ToolFeedSummary {
  const nozzles = new Set<number>(printer?.profileTools?.nozzleDiametersMm ?? []);
  const tools = printer?.inventory === "unknown" ? undefined : printer?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    return { reported: false, totalTools: 0, known285: 0, known175: 0, unknownStrand: 0, nozzleDiametersMm: [...nozzles] };
  }
  let known285 = 0;
  let known175 = 0;
  let unknownStrand = 0;
  for (const t of tools) {
    if (!t || typeof t !== "object") {
      unknownStrand++;
      continue;
    }
    const rec = t as Record<string, unknown>;
    if (typeof rec.diameterMm === "number" && Number.isFinite(rec.diameterMm) && rec.diameterMm > 0) {
      nozzles.add(rec.diameterMm);
    }
    const flow = typeof rec.flow === "string" ? rec.flow.toLowerCase()
      : typeof rec.toolFlow === "string" ? rec.toolFlow.toLowerCase() : undefined;
    const strandValues: number[] = [];
    if (typeof rec.strandMm === "number" && Number.isFinite(rec.strandMm)) strandValues.push(rec.strandMm);
    if (typeof rec.filamentDiameterMm === "number" && Number.isFinite(rec.filamentDiameterMm)) strandValues.push(rec.filamentDiameterMm);
    if (Array.isArray(rec.supportedDiametersMm)) {
      for (const d of rec.supportedDiametersMm) {
        if (typeof d === "number" && Number.isFinite(d)) strandValues.push(d);
      }
    }
    const supports285 = flow === "tpu285" || strandValues.some((d) => Math.abs(d - 2.85) <= 0.15);
    const supports175 = flow === "standard" || flow === "highflow" || flow === "high_flow" || strandValues.some((d) => Math.abs(d - 1.75) <= 0.15);
    if (supports285) known285++;
    if (supports175) known175++;
    if (!supports285 && !supports175) unknownStrand++;
  }
  return {
    reported: true,
    totalTools: tools.length,
    known285,
    known175,
    unknownStrand,
    nozzleDiametersMm: [...nozzles],
  };
}

function strandCompatibility(strandMm: number | undefined, tools: ToolFeedSummary): "compatible" | "incompatible" | "unknown" {
  if (strandMm === undefined || !tools.reported) return "unknown";
  const is285 = strandMm > 2.5;
  if (is285) {
    if (tools.known285 > 0) return "compatible";
    return tools.unknownStrand === 0 && tools.known175 > 0 ? "incompatible" : "unknown";
  }
  if (tools.known175 > 0) return "compatible";
  return tools.unknownStrand === 0 && tools.known285 > 0 ? "incompatible" : "unknown";
}

export type RoleAssignment = {
  role: string;
  required_class: MaterialClass;
  status: "exact" | "substituted" | "geometry_graded" | "missing";
  chosen?: { grade: string; location: "loaded" | "spare"; index: number; slot?: number; strandMm?: number };
  note?: string;
};

export type JointRecipeRecommendation = {
  id: JointKind;
  title: string;
  provenance: ProvenanceKind;
  stock_status: StockMatchStatus;
  assignments: RoleAssignment[];
  substitutions: string[];
  missing_roles: string[];
  warnings: string[];
  construction: string;
  slicer_knobs: string[];
  device_transfer_note: string;
  verify: string[];
  sources: RecipeSource[];
};

function matchesNeed(recipe: JointRecipe, need: RecipeNeed): boolean {
  if (need.joint_kind) return recipe.id === need.joint_kind;
  const has = (...fns: JointFunction[]) => fns.some((f) => need.functions.includes(f));
  switch (recipe.id) {
    case "sandwiched_flex_hinge":
      return has("fold", "bend") && has("index", "dampen");
    case "strap_rigid_housing":
      return has("bend", "fold", "conform") && (has("permanent") || !has("index"));
    case "graded_hardness_elastomer":
      return has("conform", "dampen", "seal");
    case "ligament_ball_vertebra":
      return has("bend", "fold") && has("dampen") && has("locate", "transmit", "conform");
    case "beam_interlock_seam":
      return has("permanent", "seal", "dampen", "conform", "bend", "fold");
  }
}

type CandidateEntry = {
  item: StockItem;
  idx: number;
  cls: ClassifiedStock;
  /** Hardness identity for elastomers: "A:90", "D:68", or "ungraded" (two colourways of same hardness share one key). */
  hardnessKey: string;
  strandBucket: "2.85" | "1.75" | "unspecified";
  compat: "compatible" | "incompatible" | "unknown";
};

type PlanStep = {
  cand?: CandidateEntry;
  matchKind: "exact" | "substituted" | "geometry_graded" | "missing";
};

/** O(N) non-dominated pruning so 320+ spool libraries reduce to <= 24 candidates before optimal assignment.
 * Preserves exactness, strand diversity, distinct proven hardnesses, and loaded-over-spare preference. */
function pruneNonDominatedCandidates(candidates: readonly CandidateEntry[], roleCount: number): CandidateEntry[] {
  const usable = candidates.filter((c) => c.compat !== "incompatible" && c.cls.kind !== "support" && c.cls.kind !== "foam" && c.cls.kind !== "unknown");
  const sorted = [...usable].sort((a, b) =>
    Number(a.compat !== "compatible") - Number(b.compat !== "compatible") ||
    Number(a.item.location !== "loaded") - Number(b.item.location !== "loaded") ||
    a.idx - b.idx,
  );
  // Keep at most 1 best representative per (kind, hardnessKey, strandBucket) — since two items in the exact
  // same bucket are interchangeable for class, proven hardness, and strand feed, and loaded/compatible sorts first —
  // AND cap distinct hardnessKeys per (kind, strandBucket) at roleCount (at most roleCount roles can use them).
  const byExactBucket = new Set<string>();
  const countPerClassStrand = new Map<string, number>();
  const pruned: CandidateEntry[] = [];
  for (const c of sorted) {
    const exactBucket = `${c.cls.kind}|${c.hardnessKey}|${c.strandBucket}`;
    if (byExactBucket.has(exactBucket)) continue;
    const classStrand = `${c.cls.kind}|${c.strandBucket}`;
    const used = countPerClassStrand.get(classStrand) ?? 0;
    if (used >= roleCount) continue;
    byExactBucket.add(exactBucket);
    countPerClassStrand.set(classStrand, used + 1);
    pruned.push(c);
  }
  return pruned;
}

/** Globally optimal role assignment over the O(1)-bounded non-dominated candidate pool.
 * Enforces:
 * - Separate proven hardnesses for distinct non-geometry elastomer roles (two colourways of same rated hardness
 *   or two ungraded elastomers cannot claim two distinct hardnesses; second role uses geometry_graded fallback).
 * - Per-strand toolhead feed capacity (e.g. 2 distinct 2.85 mm grades cannot both mount on 1x tpu285 + 1x standard).
 * - Prefer a complete plan within the independent path budget, then distinct grades, exact class and
 *   strand matches, known hardness, confirmed tools, loaded grades and finally lower inventory indices. */
function assignRolesOptimally(
  roles: readonly RoleSpec[],
  candidates: readonly CandidateEntry[],
  tools: ToolFeedSummary,
  paths: number | undefined,
): PlanStep[] {
  const pool = pruneNonDominatedCandidates(candidates, roles.length);
  const max285Feeds = tools.reported ? tools.known285 + tools.unknownStrand : Number.POSITIVE_INFINITY;
  const max175Feeds = tools.reported ? tools.known175 + tools.unknownStrand : Number.POSITIVE_INFINITY;

  let bestScore: number[] | undefined;
  let bestPlan: PlanStep[] = roles.map(() => ({ matchKind: "missing" }));

  const scoreOf = (plan: PlanStep[]): number[] => {
    let filled = 0;
    let distinctNonGeo = 0;
    let exactMatches = 0;
    let strandExact = 0;
    let knownHardness = 0;
    let confirmedTool = 0;
    let loadedCount = 0;
    let indexPenalty = 0;
    const distinctHardness = new Set<string>();
    for (let i = 0; i < plan.length; i++) {
      const step = plan[i]!;
      const role = roles[i]!;
      if (step.matchKind === "missing" || !step.cand) continue;
      filled++;
      if (step.matchKind !== "geometry_graded") {
        distinctNonGeo++;
        distinctHardness.add(`${step.cand.cls.kind}:${step.cand.hardnessKey}`);
      }
      if (step.matchKind === "exact") {
        exactMatches++;
        if (!role.preferred_strand_mm || !step.cand.cls.strandMm ||
            (step.cand.cls.strandMm > 2.5) === (role.preferred_strand_mm > 2.5)) {
          strandExact++;
        }
      }
      if (step.cand.cls.kind !== "ungraded_elastomer") knownHardness++;
      if (step.cand.compat === "compatible") confirmedTool++;
      if (step.cand.item.location === "loaded") loadedCount++;
      indexPenalty -= step.cand.idx;
    }
    // Keep a complete over-budget plan only to explain an unavoidable shortfall.
    // A geometry-graded role reuses a selected spool, so only distinct roles need feeds.
    const fitsPaths = paths === undefined || distinctNonGeo <= paths;
    return [filled, Number(fitsPaths), distinctNonGeo, exactMatches, distinctHardness.size, strandExact, knownHardness, confirmedTool, loadedCount, indexPenalty];
  };

  const better = (a: number[], b: number[]): boolean => {
    for (let i = 0; i < a.length; i++) {
      if (a[i]! !== b[i]!) return a[i]! > b[i]!;
    }
    return false;
  };

  const current: PlanStep[] = new Array(roles.length);
  const usedIdx = new Set<number>();
  const usedElastomerHardness = new Set<string>();
  const used285Idx = new Set<number>();
  const used175Idx = new Set<number>();

  const fitsFeedCapacity = (cand: CandidateEntry): boolean => {
    const next285 = cand.strandBucket === "2.85" && !used285Idx.has(cand.idx) ? used285Idx.size + 1 : used285Idx.size;
    const next175 = cand.strandBucket === "1.75" && !used175Idx.has(cand.idx) ? used175Idx.size + 1 : used175Idx.size;
    return next285 <= max285Feeds && next175 <= max175Feeds;
  };

  const dfs = (pos: number) => {
    if (pos === roles.length) {
      // A fallback may precede the role it shares with. At the end it must
      // reference a real selected grade, never a second, uncounted spool.
      if (current.some(s => s.matchKind === "geometry_graded" && !usedIdx.has(s.cand!.idx))) return;
      const sc = scoreOf(current);
      if (!bestScore || better(sc, bestScore)) {
        bestScore = sc;
        bestPlan = current.map((s) => ({ ...s }));
      }
      return;
    }
    const role = roles[pos]!;
    const isElastRole = role.material_class !== "rigid";

    // 1. Try assigning a distinct stock item (for elastomer roles, require a distinct proven hardnessKey
    //    so two colourways of the same rated hardness or two ungraded TPUs never falsely claim multi-hardness).
    for (const cand of pool) {
      if (usedIdx.has(cand.idx)) continue;
      const fill = canFillRole(role.material_class, cand.cls);
      if (!fill) continue;
      if (isElastRole && usedElastomerHardness.has(cand.hardnessKey)) continue;
      if (!fitsFeedCapacity(cand)) continue;

      const added285 = cand.strandBucket === "2.85" && !used285Idx.has(cand.idx);
      const added175 = cand.strandBucket === "1.75" && !used175Idx.has(cand.idx);
      usedIdx.add(cand.idx);
      if (isElastRole) usedElastomerHardness.add(cand.hardnessKey);
      if (added285) used285Idx.add(cand.idx);
      if (added175) used175Idx.add(cand.idx);

      current[pos] = { cand, matchKind: fill };
      dfs(pos + 1);

      usedIdx.delete(cand.idx);
      if (isElastRole) usedElastomerHardness.delete(cand.hardnessKey);
      if (added285) used285Idx.delete(cand.idx);
      if (added175) used175Idx.delete(cand.idx);
    }

    // 2. Intentional single-grade geometry fallback (reusing an already-mounted or compatible elastomer).
    if (role.geometry_grading_fallback) {
      for (const cand of pool) {
        if (!canFillRole(role.material_class, cand.cls)) continue;
        if (!fitsFeedCapacity(cand)) continue;
        const added285 = cand.strandBucket === "2.85" && !used285Idx.has(cand.idx);
        const added175 = cand.strandBucket === "1.75" && !used175Idx.has(cand.idx);
        if (added285) used285Idx.add(cand.idx);
        if (added175) used175Idx.add(cand.idx);

        current[pos] = { cand, matchKind: "geometry_graded" };
        dfs(pos + 1);

        if (added285) used285Idx.delete(cand.idx);
        if (added175) used175Idx.delete(cand.idx);
      }
    }

    // 3. Allow leaving this role missing so an earlier role never blocks a later exact match.
    current[pos] = { matchKind: "missing" };
    dfs(pos + 1);
  };

  dfs(0);
  return bestPlan;
}

export function selectJointRecipes(need: RecipeNeed, context?: RecipeContext): JointRecipeRecommendation[] {
  return selectIdentifiedJointRecipes(need, {
    ...context,
    stock: context?.stock?.map(item => ({ item, cls: classifyRecipeStock(item) })),
  });
}

/** Reuse the architecture's current inventory for every shortlisted recipe.
 * Discard it after this request. A later read may have different grades or tools. */
export function selectIdentifiedJointRecipes(
  need: RecipeNeed,
  context: Omit<RecipeContext, "stock"> & {
    stock?: readonly { item: StockItem; cls: ClassifiedStock }[];
  },
): JointRecipeRecommendation[] {
  const candidates = jointRecipes.filter((r) => matchesNeed(r, need));
  if (!candidates.length) return [];

  const tools = summarizeTools(context?.printer);
  const paths = tools.reported
    ? Math.min(tools.totalTools, context.simultaneous_paths ?? tools.totalTools)
    : context.simultaneous_paths;
  const nozzles = tools.nozzleDiametersMm;
  const classified: CandidateEntry[] | undefined = context?.stock?.map(({ item, cls }, idx) => {
    const hardnessKey = isElastomerKind(cls.kind)
      ? (cls.shore ? `${cls.shore.scale}:${cls.shore.value}` : "ungraded")
      : "rigid";
    const strandBucket: "2.85" | "1.75" | "unspecified" =
      cls.strandMm === undefined ? "unspecified" : cls.strandMm > 2.5 ? "2.85" : "1.75";
    const compat = strandCompatibility(cls.strandMm, tools);
    return { item, idx, cls, hardnessKey, strandBucket, compat };
  });

  return candidates.map((recipe) => {
    const warnings: string[] = [];
    const substitutions: string[] = [];
    const missing_roles: string[] = [];
    const assignments: RoleAssignment[] = [];
    const assignedClasses: ClassifiedStock[] = [];

    // Grounded service-environment risk notes (no assumed sanitize-cycle numbers or unstocked material recommendations).
    if (need.service === "dishwasher") {
      warnings.push("Dishwasher service: hot wash/dry cycles and alkaline detergents can soften low-HDT polymers, hydrolyze susceptible polyester TPUs, and stress multi-material seams via differential thermal expansion; check the selected grade's HDT/chemical resistance and verify warping and retention on a wash-cycle test.");
    } else if (need.service === "outdoor_uv") {
      warnings.push("Outdoor UV service: prolonged UV, moisture, and thermal cycling can embrittle unstabilized rigid polymers and degrade exposed elastomers; verify weathering resistance for the stocked grade and inspect for surface crazing or stiffening.");
    }

    if (recipe.preferred_nozzle_mm?.includes(0.2) && nozzles.length && !nozzles.some((d) => d <= 0.25)) {
      warnings.push(`Reference used a 0.2 mm nozzle for fine detail, but available nozzles are [${nozzles.join(", ")}] mm; scale teeth/feature pitch to actual nozzle width.`);
    }

    let anySubstituted = false;
    let anyMissing = false;
    let anyIncompatibleTool = false;

    if (!classified) {
      for (const role of recipe.roles) {
        assignments.push({
          role: role.role,
          required_class: role.material_class,
          status: "missing",
          note: `No inventory supplied; requires ${role.material_class} (reference: ${role.reference_example}).`,
        });
        missing_roles.push(role.role);
      }
      anyMissing = true;
    } else {
      const plan = assignRolesOptimally(recipe.roles, classified, tools, paths);

      // Track distinct 2.85 mm / 1.75 mm feeds used by the chosen plan for capacity & partial-unknown warnings.
      const chosen285 = new Set<number>();
      const chosen175 = new Set<number>();
      for (const step of plan) {
        if (step.matchKind === "missing" || !step.cand) continue;
        if (step.cand.strandBucket === "2.85") chosen285.add(step.cand.idx);
        if (step.cand.strandBucket === "1.75") chosen175.add(step.cand.idx);
      }

      for (let i = 0; i < recipe.roles.length; i++) {
        const role = recipe.roles[i]!;
        const step = plan[i]!;

        if (step.matchKind === "missing" || !step.cand) {
          const possible = classified.filter(c => canFillRole(role.material_class, c.cls));
          const blockedByStrand = possible.every(c => c.compat === "incompatible") ? possible[0] : undefined;
          const fullFeed = tools.reported && !blockedByStrand && possible.find(c =>
            c.compat !== "incompatible" && (
              (c.strandBucket === "2.85" && chosen285.size >= tools.known285 + tools.unknownStrand) ||
              (c.strandBucket === "1.75" && chosen175.size >= tools.known175 + tools.unknownStrand)
            ));
          if (blockedByStrand) {
            anyIncompatibleTool = true;
            warnings.push(
              `${role.role}: on-hand "${blockedByStrand.item.grade}" (${blockedByStrand.cls.strandMm} mm) is incompatible with the printer's reported toolhead strand diameter.`,
            );
          } else if (fullFeed) {
            anyIncompatibleTool = true;
            const size = fullFeed.strandBucket;
            const count = size === "2.85" ? tools.known285 : tools.known175;
            warnings.push(`${role.role}: requires an additional independent ${size} mm feed. The printer reports ${count} confirmed ${size} mm toolhead(s).`);
          }
          anyMissing = true;
          missing_roles.push(role.role);
          assignments.push({
            role: role.role,
            required_class: role.material_class,
            status: "missing",
            note: blockedByStrand
              ? `On-hand "${blockedByStrand.item.grade}" (${blockedByStrand.cls.strandMm} mm) does not fit this printer's toolheads; requires compatible ${role.material_class}.`
              : fullFeed
                ? `Insufficient independent ${fullFeed.strandBucket} mm feeds on this printer for another distinct grade.`
                : `Not in on-hand inventory (requires ${role.material_class}, e.g. ${role.reference_example}). Do not assume available.`,
          });
          continue;
        }

        const { item, cls, compat } = step.cand;
        assignedClasses.push(cls);
        const { grade, location, index, slot } = item;
        const strandMm = cls.strandMm;
        const chosen = { grade, location, index, slot, strandMm };

        if (location === "spare") {
          warnings.push(`${role.role}: matched on-hand spare "${grade}" (requires loading before print).`);
        }
        if (strandMm && strandMm > 2.5 && compat === "unknown") {
          warnings.push(
            `${role.role}: "${grade}" uses ${strandMm} mm strand; printer toolhead diameter compatibility is unverified—confirm a ${strandMm} mm direct-drive path is installed.`,
          );
        }

        if (step.matchKind === "exact") {
          if (role.preferred_strand_mm && strandMm && (strandMm > 2.5) !== (role.preferred_strand_mm > 2.5)) {
            anySubstituted = true;
            substitutions.push(`${role.role}: using ${strandMm} mm "${grade}" instead of reference ${role.preferred_strand_mm} mm (${role.reference_example}); verify extruder path and stiffness.`);
          }
          const classNote = isElastomerKind(cls.kind)
            ? `Matched ${role.material_class} class heuristically by stated Shore ${cls.shore?.value}${cls.shore?.scale} (not a reference-grade certification or modulus conversion); verify stiffness on a coupon.`
            : undefined;
          assignments.push({
            role: role.role,
            required_class: role.material_class,
            status: "exact",
            chosen,
            ...(classNote ? { note: classNote } : {}),
          });
        } else if (step.matchKind === "substituted") {
          anySubstituted = true;
          const note = cls.kind === "ungraded_elastomer"
            ? `Unverified hardness elastomer "${grade}" substituted for ${role.material_class} (${role.reference_example}); hardness is not specified—measure stiffness/strain on a printed coupon.`
            : `Substituted on-hand ${cls.kind} "${grade}" for reference ${role.material_class} (${role.reference_example}); verify stiffness/strain on coupon.`;
          if (cls.kind === "ungraded_elastomer") {
            warnings.push(`${role.role}: "${grade}" has no stated Shore A/D hardness; treat elastomer compliance as unverified until coupon-tested.`);
          }
          substitutions.push(`${role.role}: ${note}`);
          assignments.push({ role: role.role, required_class: role.material_class, status: "substituted", chosen, note });
        } else {
          anySubstituted = true;
          const note = `Single-grade geometry fallback using "${grade}": ${role.geometry_grading_fallback}`;
          substitutions.push(`${role.role}: ${note}`);
          assignments.push({ role: role.role, required_class: role.material_class, status: "geometry_graded", chosen, note });
        }
      }

      if (tools.reported && tools.unknownStrand > 0) {
        // A tool that accepts either diameter can still take only one spool at once.
        if (chosen285.size <= tools.known285 && chosen175.size <= tools.known175 &&
            chosen285.size + chosen175.size > tools.totalTools - tools.unknownStrand) {
          warnings.push("The two strand sizes share a compatible tool. An additional independent feed is unverified.");
        }
        if (chosen285.size > tools.known285) {
          warnings.push(`Plan needs ${chosen285.size} independent 2.85 mm feed(s); only ${tools.known285} toolhead(s) confirmed 2.85 mm (${tools.unknownStrand} toolhead(s) have unverified strand capability).`);
        }
        if (chosen175.size > tools.known175) {
          warnings.push(`Plan needs ${chosen175.size} independent 1.75 mm feed(s); only ${tools.known175} toolhead(s) confirmed 1.75 mm (${tools.unknownStrand} toolhead(s) have unverified strand capability).`);
        }
      }
    }

    const distinctStockedPathsNeeded = new Set(
      assignments.filter((a) => a.chosen).map((a) => `${a.chosen!.location}:${a.chosen!.index}`),
    ).size;
    // Reused grades share a feed. Keep the reference requirement for incomplete plans.
    const allRolesFilled = !anyMissing;
    const effectiveMinPaths = allRolesFilled && distinctStockedPathsNeeded > 0
      ? distinctStockedPathsNeeded
      : Math.max(distinctStockedPathsNeeded, recipe.min_paths);
    const pathUnmet = paths !== undefined && paths < effectiveMinPaths;

    if (pathUnmet) {
      warnings.push(`Printer reports ${paths} simultaneous path(s), below ${effectiveMinPaths} needed for same-build execution; use separate assembly with captive mechanical retention or single-material compliance.`);
    } else if (paths === undefined) {
      warnings.push(`Simultaneous material-path count is unknown; confirm printer supports at least ${effectiveMinPaths} independent path(s) for same-build execution.`);
    }

    let stock_status: StockMatchStatus;
    if (pathUnmet || anyIncompatibleTool) {
      stock_status = "unmet_constraint";
    } else if (anyMissing) {
      stock_status = "supported_not_on_hand";
    } else if (anySubstituted) {
      stock_status = "on_hand_substitution";
    } else {
      stock_status = "original_matched";
    }

    // This is a fixture choice before slicing, never a global change to
    // the support material, plate or adhesion settings for another part.
    const releaseTrial = recipe.id === "sandwiched_flex_hinge" && !pathUnmet &&
      !anyIncompatibleTool && !anyMissing &&
      assignedClasses.some(c => c.polymer === "PLA") &&
      assignedClasses.some(c => c.polymer === "TPU" && c.shore?.scale === "A" && c.shore.value === 75);
    return {
      id: recipe.id,
      title: recipe.title,
      provenance: recipe.provenance,
      stock_status,
      assignments,
      substitutions,
      missing_roles,
      warnings,
      construction: recipe.construction,
      slicer_knobs: releaseTrial ? [...recipe.slicer_knobs,
        "If 75A would touch the plate, trial a removable PLA strip beneath that region. Inspect the first layers, brace tall thin panels away from the flex span and check clean release. Keep the slicer's plate and tool restrictions.",
      ] : recipe.slicer_knobs,
      device_transfer_note: recipe.device_transfer_note,
      verify: recipe.verify,
      sources: recipe.sources,
    };
  });
}
