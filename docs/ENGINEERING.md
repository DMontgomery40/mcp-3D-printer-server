# Standalone Engineering Reference

Everyday Counterpart users can print tailored parts right away without opening Material Lab, measuring a coupon, or answering engineering questionnaires. The engine reads live printer facts, loaded spools, and library spares automatically. Engineers and power users can also query `cad_materials` directly from any MCP client without connecting a printer, installing a slicer, creating a CAD model, opening the Counterpart app, or running a physical lab, or ask questions inside Counterpart under `Filament Library › Material Lab › Engineering question` even with Engineering measurements switched off. Every calculation runs locally from pinned datasheets, bundled printed-specimen studies, or caller measurements and returns bounded screens with explicit assumptions and limits.

## Quick setup for standalone questions

`cad_materials` lives in the current development source of `mcp-3d-printer-server`. Build a local checkout (`npm ci && npm run build`) and point any stdio MCP client at `dist/index.js` with no printer environment variables configured. Once released to npm, the same stdio setup works through `npx -y mcp-3d-printer-server`.

```json
{
  "mcpServers": {
    "mcp-3d-printer-server": {
      "command": "node",
      "args": ["/path/to/mcp-3D-printer-server/dist/index.js"]
    }
  }
}
```

Every `cad_materials` call accepts one top-level operation key and returns `schema` `"cad-materials/1"`. Both printer MCP servers expose 30 operations plus `help` (31 keys total). Pass `help` with any operation name to inspect its closed JSON schema.

```json
{
  "help": "screen"
}
```

## Asking one practical, unambiguous engineering question

Whether you ask inside Counterpart or from an external MCP client, one concrete question gives the engine enough information to calculate a direct answer on the first turn. Include five practical details.

- **Geometry.** Name the span, width, thickness, or mating feature size in millimeters.
- **Build orientation and load path.** State flat `xy`, on `edge`, or upright `z`, plus whether the load is cantilever, three-point centre bending, axial pull, flexure rotation, or magnetic closure.
- **Load or travel target.** Give the force in newtons (or mass in grams), or the maximum allowed deflection or angle.
- **Service environment.** State ordinary indoor use, elevated or cold operating temperature, outdoor exposure, or wet contact, plus hold duration if the load stays applied.
- **Inventory, printer hardware, and assembly hardware.** Keep these three inputs distinct. Filament inventory (`loaded` and `sparesOnHand`) lists stocked spools, where spares require loading and generic recipes stay separate from exact grade proof. Printer hardware covers independent melt paths vs. shared-nozzle changers (feed counts and tool-0 status alone leave installed-head count unconfirmed, and off-app `architecture` accepts `simultaneous_paths` for independent usable paths excluding spares and shared tools). Assembly hardware (`architecture.hardware` set to `on-hand`, `obtainable`, or `unknown`) tracks external inserts such as magnets, and safety constraints (`child-accessible`, `field-sensitive`) govern whether magnetic routes apply.

**In Counterpart (app).** Open `Filament Library › Material Lab › Engineering question` (works even with **Engineering measurements** switched off). Select your printer and optionally pick a library spool to resolve "this spool" while keeping all loaded rolls, library spares, and recorded **Nozzles and toolheads** available. Enter your question in **Describe the part, load or finish** and choose **Ask about this setup**. Counterpart returns the plain-text decision first, separate assumptions and limits, expandable **Engine results** showing each recorded tool calculation, and at most one consequential follow-up with 2–5 short choices plus a **Your own answer** write-in (up to three clarification rounds).

**Without the app (any MCP client).** Send that same single-paragraph question to your AI client connected to `dist/index.js`, supplying your stocked spools and planned construction so the client can call `cad_materials` directly (`architecture`, `screen`, `beam`, `magnet`, `coupling`, `flexure`, `section`, `service`, `process`, or `lab`) with zero printer connection or CAD build.

## Bundled evidence at a glance

| Dataset | Scope verified in this checkout |
|---|---|
| Catalog (`materials.json`) | 75 filament entries (45 with pinned reference sheets, 4 with alternate reference revisions) |
| Independent specimens (`comparators.json`) | 56 third-party printed-specimen records |
| In-situ temperature (`temperature-data.json`) | 19 printed series across 8 studies (`T1`–`T6`), 12 polymer families, tensile and flexure |
| Printed service (`service-data.json`) | 25 studies (`M183`–`M432`, `S1`–`S8`), covering 52 creep series, 16 dimensional records (10 with P1P warp scores), 50 fixture records, 101 weathering and conditioning records, 33 cyclic fatigue series, and 12 published PLA fatigue curves |
| Multi-material joints (`interfaces.ts`) | 5 published studies covering support release, shaped tensile joints, Mode I opening energy, and cylinder shear |
| Printed thermal expansion (`expansion.ts`) | 4 published studies covering `PA-CF`, `PA`, `PA12`, `ABS`, `ASA`, `PLA`, `PETG`, `PEBA` by raster and build axis |
| Kinetic sliding (`sliding.json`) | Henrik Buse W1 pin-on-disc runs at 20, 30, 60, and 90 mm/s (kinetic friction only) |
| Soft elastomer tension (`tension.json`) | 6 published soft TPU strip formulations for analogue working-strain scenarios |
| Assembly magnets (`magnets.ts`, `poles.ts`) | 16 named NdFeB remanence ranges (`N33`–`N55`, including `M` and `H` grades) plus custom `br_t` and caller `test` pull curves |
| Material Lab (`material-lab.ts`) | 15 optional local bench protocols, all supporting optional `maxErrors` (± instrument limits) |

## Non-CAD engineering examples (verified against `dist/cad/materials.js`)

### 1. Screen your stock at once (`screen`)

Compare all loaded and spare spools across 1–4 criteria (`flexural_modulus_mpa`, `flexural_strength_mpa`, `tensile_modulus_mpa`, `tensile_strength_mpa`, `tensile_yield_mpa`, `tensile_break_mpa`, `flexural_at_5pct_mpa`, `flexural_break_mpa`, `impact_kj_m2`, `notched_impact_kj_m2`, `hdt_0_45_mpa_c`, `hdt_1_8_mpa_c`). Omit `axis` for HDT, and specify `xy`, `edge`, or `z` for directional properties. Inside a design pass, `screen` reads current stock automatically. Outside the app, pass `loaded` and/or `sparesOnHand`.

```json
{
  "screen": {
    "criteria": [
      { "property": "flexural_modulus_mpa", "axis": "xy", "prefer": "higher" },
      { "property": "hdt_0_45_mpa_c", "minimum": 90 }
    ],
    "loaded": [
      { "vendor": "Bambu Lab", "name": "Bambu PLA Basic", "material": "PLA", "filamentId": "GFA00", "nameSource": "rfid" },
      { "vendor": "Bambu Lab", "name": "Bambu PETG HF", "material": "PETG", "filamentId": "GFG02", "nameSource": "rfid" },
      { "vendor": "Bambu Lab", "name": "Bambu ASA", "material": "ASA", "filamentId": "GFB01", "nameSource": "rfid" }
    ],
    "sparesOnHand": [
      { "vendor": "Bambu Lab", "name": "Bambu PET-CF", "material": "PET-CF", "filamentId": "GFT01", "source": "preset" },
      { "vendor": "Bambu Lab", "name": "Bambu TPU 95A HF", "material": "TPU", "filamentId": "GFU00", "source": "preset" }
    ]
  }
}
```

**Verified result.** `counts` returns `frontier` `1`, `dominated` `1`, `outside` `2`, and `incomplete` `1`. `Bambu PET-CF` (`5050–5590 MPa`, HDT `205 °C`) leads the frontier. `Bambu ASA` (`1790–2050 MPa`, HDT `100 °C`) meets both bounds and is marked `dominated_by` `spare[0]` because both share annealed ISO 178 and ISO 75 conditioning. `Bambu PLA Basic` (`57 °C`) and `Bambu PETG HF` (`69 °C`) fall `outside`, and `Bambu TPU 95A HF` stays visible as `incomplete`. Partial ordering keeps raw intervals intact without inventing a weighted score, and HDT is flagged as a short-term deflection test separate from continuous service temperature.

### 2. Seam architecture and common assembly magnets (`architecture`, `magnet`, and `coupling`)

For flexible joints, count independent material paths. Several spools feeding one shared nozzle still share a path. The graded elastomer recipe can use one grade with different sections. The ligament and ball can share one elastomer with a separate rigid material on a second path. Check the printed stiffness of each region. A two-material beam seam still needs both materials. A tool that accepts either filament diameter can feed only one spool at a time.

Before committing pocket geometry, screen functional routes with `architecture`, size individual sites and pockets with `magnet`, and evaluate multi-site arrays, lift, lateral shift, and polarity reversal with `coupling`.

```json
{
  "architecture": {
    "members": ["lid", "base"],
    "functions": ["open", "locate"],
    "constraints": ["no-tools", "reversible"],
    "hardware": "on-hand",
    "simultaneous_paths": 1
  }
}
```

**Verified `architecture` result.** Returns two physical routes, `magnetically preloaded seat` and `guided removable seam`, with explicit checks (`coupling`, `magnet`, shear support on a shoulder or rail, and release access). Setting `child-accessible` or `field-sensitive` excludes magnetic routes even when inserts are on hand. For the ingestion hazard see the [CPSC guidance on magnets](https://www.cpsc.gov/Safety-Education/Safety-Education-Centers/Magnets). For a flush, tool-free joint, check recessed release access with the assembled tolerances. Use a positive bearing surface for shear and specify the load cycle for any service-life claim. Passing `joint_kind` inspects one of five bundled co-printed or captured joint recipes (`sandwiched_flex_hinge`, `strap_rigid_housing`, `graded_hardness_elastomer`, `ligament_ball_vertebra`, `beam_interlock_seam`) against supplied inventory and `simultaneous_paths`.

For two opposing `6 × 3 mm` `N52` disc pairs separated by `1.3 mm` total gap (`0.6 mm` cover + `0.6 mm` mate cover + `0.1 mm` clearance), screen normal preload, shear demand, and after-print pocket sizing with `magnet`.

```json
{
  "magnet": {
    "diameter_mm": 6,
    "thickness_mm": 3,
    "mate": "identical",
    "grade": "N52",
    "sites": 2,
    "cover_mm": 0.6,
    "mate_cover_mm": 0.6,
    "clearance_mm": 0.1,
    "service_c": 25,
    "load": { "normal_n": 2.0, "tangent_n": 3.0, "mu": 0.25, "factor": 1.5 },
    "install": "after",
    "xy_allowance_mm": 0.2,
    "top_allowance_mm": 0.2
  }
}
```

**Verified `magnet` result.** `gap_mm` is `1.3`, `per_site_n` is `[5.42, 5.65] N`, `available_normal_n` is `10.84 N`, and `pocket` drafts a `6.2 mm` diameter × `3.2 mm` deep after-print seat (`0.2 mm` headroom, zero layer pause). Under `2.0 N` normal plus `3.0 N` tangent load at `mu` `0.25` and factor `1.5`, `demand.result` flags `shortfall` (`per_site_required_n` `10.5 N`, `minimum_mu` `0.574`) and notes that a printed lip, boss, or rail carries shear separately from magnetic preload. Supply `test` with measured pull points at increasing gaps to replace nominal remanence screens with local stock data.

Include any unfilled recess in `clearance_mm`. Pocket headroom may be filled by adhesive, so the pull model uses the separation you enter. A demand at the pull or friction limit has zero holding margin.

In a `PURPOSE` assembly, an off-centre magnetic pull can concentrate pressure near one corner. The same shear then needs extra friction to balance twist. The reported `required_mu` includes a lower bound from the static moment about the pressure centre. This bound can disprove a proposed grip. It cannot establish a feasible contact distribution during a shock.

To inspect an actual two-site array (`x = ±20 mm`, alternating `N` and `S` poles) across lift, lateral offset, and 180° reversal, call `coupling`.

```json
{
  "coupling": {
    "diameter_mm": 6,
    "thickness_mm": 3,
    "gap_mm": 1.3,
    "grade": "N52",
    "fixed": [
      { "x_mm": -20, "y_mm": 0, "pole": "N" },
      { "x_mm": 20, "y_mm": 0, "pole": "S" }
    ],
    "opening_n": 2.0,
    "release_max_n": 12.0,
    "path": [{ "lift_mm": 0 }, { "lift_mm": 2 }, { "dx_mm": 3 }, { "turn_deg": 180 }]
  }
}
```

**Verified `coupling` result.** Seated pull spans `[10.84, 11.29] N` (nominal `11.07 N`). Along `path`, lifting `2 mm` drops pull to `3.90 N`, shifting `3 mm` along X drops pull to `4.44 N` with `-5.19 N` restoring shear force, and turning `180°` produces `-11.07 N` repulsion. Cautions stay explicit. Named temperature suffixes (`M`, `H`) identify specific NdFeB grades while actual operating limits depend on shape, grade, and load line, and enclosed pauses (`install` `"enclose"`) require verifying insert heat exposure and nozzle clearance in the slice.

The pull range allows each magnet’s remanence to vary separately. Large arrays may use a conservative bound. A torque depends on the chosen reference point, which moves with the moving layout. A restoring moment about that point alone cannot establish registration. For a release stroke, read the peak sampled effort and where it occurs. Pull can peak between the endpoints. Review weight, surface slip, twisting, mechanical interference and any unresolved intervals separately.

### 3. Compliant bridge and notch hinges (`flexure`)

For a printed hinge, keep the same root, span through the flexing region, layer orientation and material transitions in a short trial. Match the working gravity moment by adjusting a known mass and its perpendicular distance from the hinge, including the moving sample's own weight. A shorter arm can reproduce static torque while changing inertia and the load on the joint. Test travel, recovery and the loaded interface separately.

In a [documented H3C wing mechanism](https://www.reddit.com/r/BambuLab/comments/1yvtpwa/ok_now_im_convinced_by_color_mixing/), the builder tested a shorter arm with added mass, used temporary braces and put a removable PLA strip beneath plate-facing 75A TPU. When the selected tools and stock support that PLA and 75A build, try the strip on a small hinge first. Check that it releases cleanly and keep braces and anchoring beams out of the flexing span.

For `flexure`, choose `target_angle_deg` or `moment_n_mm` for pure bending of flat strips or circular notches in series. A separate `end_load_n` with an optional rigid `lever_arm_mm` solves a transverse dead load for flat, linear strips. These are independent load cases. Use library grades with a stated `axis` or supply `modulus_mpa`, `measured_stress_strain` or `measured_moment_angle`. The stress curve assumes symmetric tensile and compressive response. The solver integrates the supplied linear intervals and declines extrapolation. A moment curve must have a unique inverse.

Check the status at each point of `moment_angle_curve`. A valid working angle can coexist with a requested sample beyond a measured curve, the 2% linear screen or the declared reversible strain limit. Soft and stiff shapes show two cases. Their coordinates do not bound every combination of segment stiffness.

For transverse loads, a stiff tip can increase the moment at a soft root by keeping the lever arm long. The engine checks mixed stiffness cases and gives a per-segment `strain_screen`. A conservative upper bound uses the whole remaining strip length plus the rigid lever, with the segment’s lowest bending rigidity. When only this bound exceeds the limit, the interval remains unresolved. Neither a linearity screen nor a supplier elongation establishes recovery or cycle life.

The rotational comparison for circular notches uses [Schotborgh et al., equations 3–4](https://wp.optics.arizona.edu/optomech/wp-content/uploads/sites/53/2016/10/Schotborgh-2005.pdf#page=3) over the thickness-to-radius range 0.05 to 0.65 compared by [Yong, Lu and Handley](https://www.precisionmechatronicslab.com/wp-content/uploads/2017/11/Yong_Review.pdf). The alternative one-dimensional beam calculation outside that range is approximate. Neither fit establishes local yield or folding endurance.

```json
{
  "flexure": {
    "width_mm": 12,
    "target_angle_deg": 30,
    "segments": [
      { "kind": "flat", "length_mm": 18, "thickness_mm": 1.2, "grade": "Bambu PETG HF", "axis": "xy" }
    ]
  }
}
```

**Verified result.** `status` `"screen"`, `initial_rotational_stiffness_n_mm_per_rad` `[185.28, 208.32]`, `pure_moment.moment_n_mm` `[97.01, 109.08] N·mm`, `max_peak_strain` `1.75%` (`linear_small_strain`), `min_bend_radius_mm` `34.38 mm`, and `foreshortening_mm` `0.81 mm`. The tool leaves Shore hardness and elongation at break separate from working stiffness and recoverable strain. Linear predictions beyond the 2% screen or a declared reversible strain limit are outside the model. Declaring `anchorage` leaves pull-out, slip, lip fracture and peel to be verified.

### 4. Assumed sparse section estimate vs. measured printed beam (`beam.printed`, `lab` `section`, and `beam.measured_section`)

A solid datasheet alone cannot describe a sparse printed bar. `beam` keeps assumed section estimates strictly separate from measured section properties. For Bambu's control 3MF, H3C behavior, and printed beam toolpaths, see [docs/printed-beams.md](printed-beams.md).

- **Assumed section estimate (`beam` with `printed`).** Models a uniform single-material bar from actual `wall_mm`, `top_mm`, and `bottom_mm`, or from `wall_loops`, line widths, layer counts, and `layer_height_mm` (missing path details fall back to labeled starting assumptions under `basis` `"assumed_paths"`). Nominal stiffness scales the interior core by `infill_fraction²` while also reporting shell-only (`0`), linear-fill (`infill_fraction`), and directional `G/E` shear sensitivity scenarios (`[0.18, 0.40]` for standard XY or edge builds, `[0.08, 0.40]` for reinforced grades or Z). `pattern` is recorded for traceability. Of 58 reported cases in four studies, 18 were softer than the shell-only calculation and 11 were stiffer than the linear-fill calculation. Fifteen lay outside the wider scenarios. The largest nominal stiffness error was 83%. Some groups share dense controls, so these counts cannot estimate a failure probability. You can optionally supply `measured_core`, a matching solid `dense_control` modulus (always from a dense build, leaving already-infilled bar data separate), or measured `shear` rigidity.
- **Measured printed beam (`lab` `test` `"section"` → `beam.measured_section` or `beam.calibration`).** Print the `160 × 12 × 3.2 mm` `section.stl` bar flat with your planned walls, skins, and infill (supports off). Load it at midspan on two rounded supports at one fixed centre load (`N` by default or `g`), recording at least two repeats per span and re-zeroing after unloading. A single spacing gives direct observed travel. Four to six distinct non-overlapping spans (within `24–150 mm`, suggested `40, 64, 96, 128 mm`, span minus error ≥ 8× depth, travel plus error ≤ 5% of span minus error, bending strain ≤ 2%) with positive `maxErrors` (`span mm, load in chosen unit, travel mm`) solve a feasible nonnegative polyhedron for `travel = a(L/100)³ + b(L/100) + c`, separating matched bending rigidity `EI` (`N·mm²`), effective shear rigidity `kGA` (`N`), and a nonnegative contact and fixture intercept `c` without hidden negative compliance. Select `Same dead weight` only for one reused mass and hanger, or leave `Reset each time` so independent resetting error enters every span.

```json
{
  "lab": {
    "action": "observe",
    "test": "section",
    "readings": "40, 5, 0.291\n40, 5, 0.301\n64, 5, 0.790\n64, 5, 0.800\n96, 5, 2.201\n96, 5, 2.211\n128, 5, 4.841\n128, 5, 4.851",
    "setup": {
      "nozzleMm": "0.4", "layerMm": "0.2", "walls": "2", "infillPct": "20",
      "axis": "X", "ambientC": "23", "process": "0.20 Standard, dry, as printed",
      "dwellS": "5", "loadUnit": "N", "moisture": "Indoor", "treatment": "As printed",
      "loadHistory": "Same dead weight", "widthMm": "12", "thicknessMm": "3.2",
      "interior": "Gyroid, default rotation",
      "shell": "0.42/0.45 mm lines, 0.8/0.8 mm skins",
      "fixture": "5 mm rollers and nose, centre relative to supports",
      "maxErrors": "0.2, 0.05, 0.01"
    }
  }
}
```

**Verified comparison at 80 mm span (`Bambu PETG HF`, `12 × 3.2 mm`, three-point `5 N`, 2 walls, 4 top and bottom layers, 20% gyroid).**

- **Assumed `beam.printed` estimate.** Returns `basis` `"assumed_paths"`, `relative_ei` `0.897`, `travel_mm` `[0.852, 0.980] mm`, `core_sensitivity_mm` `[0.821, 0.993] mm`, and assumed `shear_mm` `[0.016, 0.039] mm`.
- **Measured `lab` `section` + `beam.measured_section`.** `lab` returns `reusable` `true`, `EI` `46803–52061 N·mm²`, and `kGA` `276.83–1238.3 N` (coupled inverse mid-compliance ranges where the two representative values need not form a feasible pair). Passing those measured intervals into `beam.measured_section` at `80 mm` returns `method` `"section_interpolation"`, `bending_range_mm` `[1.024, 1.140] mm`, `shear_mm` `[0.081, 0.361] mm`, and `travel_mm` `[1.105, 1.501] mm`.

**Repeat runs, `beam.calibration`, and limits.** Inside Counterpart, repeated `section` runs with identical printer, spool, setup, conditions, and exact `regime` (`Centre load 5 N · spans 40, 64, 96, 128 mm`) are grouped together automatically. Calling `beam.calibration` at a directly tested span and load returns `status` `"observed"` spanning all matching runs, repeats, and travel error (including contact and fixture motion). Calling `beam.calibration` at an intermediate span or lower load within the tested range evaluates each run's matched `EI` and `kGA` pair separately — keeping runs unmixed — and unions the intervals under `status` `"estimate"` (`section_interpolation`), excluding fixture motion and indentation. If shear or bending is consistent with zero, that reciprocal stays unresolved. Limitations stay explicit. Readings cover three-point uniform symmetric builds at the tested load, rate, and dwell only, with zero extrapolation outside tested spans or above tested load. Stop if the bar dents or takes a permanent set, and treat one dwell as immediate response only (`sustained_days` points to `creep`).

A fit also has to explain every repeat within the supplied error limits. A wide spread at one spacing cannot by itself make incompatible readings consistent. The displayed sensitivity uses the outer envelope. If no common response can explain the repeats, retain the measured travel and investigate the support spacing, zero, load and fixture. The engine rechecks stored inverse fits before interpolation.

### 5. In-service temperature vs. HDT (`service` `kind` `"temperature"` and `expansion`)

HDT leaves in-service stiffness and strength loss unmeasured. Use `service` with `kind` `"temperature"` to query static in-situ printed coupon series (`temperature_c`, optional `through_c` for non-monotone interval minima, `reference_c` for same-protocol ratios, `area_mm2` and `length_mm` for tensile, or `initial_travel_mm` for flexure).

```json
{
  "service": {
    "kind": "temperature",
    "grade": "PA12-CF",
    "temperature_c": 80,
    "reference_c": 23,
    "test_mode": "tensile",
    "axis": "xy"
  }
}
```

**Verified result.** `Fiberlogy PA12 CF15` (`T2A`, XY tensile, measured directly at both temperatures) drops from `2180 ± 180 MPa` modulus, `49.07 ± 0.88 MPa` strength, and `21.59 ± 1.14 MPa` yield at `23 °C` to `820 ± 20 MPa`, `26.6 ± 1.15 MPa`, and `9.05 ± 1.32 MPa` at `80 °C` (`relative_to_reference` modulus `0.376`, strength `0.542`, yield `0.419`, and `compliance_multiplier` `2.659`). On `SMARTFIL PLA` (`T6`, XY `flexure`, `50 °C` vs. `25 °C` with `initial_travel_mm` `1.0`), modulus drops from `2890` to `2350 MPa` (`compliance_multiplier` `1.230`, `sensitivity_travel_mm` `1.230 mm`) and flexural strength drops from `90.59` to `49.32 MPa`. Requests outside measured temperatures return `outside_observations` with zero extrapolation.

For free thermal movement by build and raster direction, `expansion` on a `100 mm` `PA-CF` bar from `25 °C` to `40 °C` returns `13–15 ppm/K` (`0.0195–0.0225 mm`) `along` the raster vs. `83–89 ppm/K` (`0.1245–0.1335 mm`) `across` it.

### 6. Environment, moisture, sustained loads, and fatigue (`service`, `estimate`, `beam.sustained_days`)

- **Weathering and conditioning (`service` `kind` `"weather"`).** Every change is compared against the same study's unaged control (`all_products` summarizes the full span across matching formulations). For `PLA` (`metric` `"tensile"`), S1, S2, and S8 records span `-27.9%` to `-2.3%` after 100 h condensation (`S1`) and `-10.2%` after 5 weeks in 30 °C and 80% RH soil (`S8`), whereas `ASA` stays within `-4.3%` to `+0.2%` in condensation and `-2.9%` to `0%` after 100 h UV (`S1`). Results stay anchored to the stated test hours without converting to outdoor years.
- **Moisture exposure (`estimate` and `beam`).** `exposure` defaults to `"indoor"` (room air, assumed without prompting), while `"dry"`, `"conditioned"`, and `"wet"` stay distinct. On `Polymaker Fiberon PA6-CF20`, `"indoor"` returns `6832.2–7243 MPa` with a room-humidity note, while `"wet"` selects water-conditioned specimens (`2101–2471.4 MPa`).
- **Held-load creep (`beam.sustained_days` and `service` `kind` `"creep"`).** Adding `sustained_days` `5` to a `64 × 12 × 4 mm` `PETG` cantilever (`2 N`) returns `status` `"sensitivity"` with a C-bend deflection ratio range of `1.150–1.440` (`sensitivity_travel_range_mm` `1.610–2.016 mm` across 6 records from 5 studies). On annealed `Bambu ASA` (`sustained_days` `7`), the engine keeps unannealed creep ratios separate, returns `status` `"unresolved"`, and points to the optional `creep` lab test.
- **Cyclic fatigue (`service` `kind` `"fatigue"`).** Accepts either `min_mpa` + `max_mpa` or `amplitude_mpa` + `stress_ratio`, computes Kaplan–Meier survival and log-center cycles with censored run-outs kept separate from failures, and compares `same_amplitude`, `same_peak`, and `same_elastic_SWT` sensitivities without inventing a polymer endurance limit. The S7 curves give fitted amplitudes for 50% survival in the test. A specified stress ratio selects only matching curves. A ratio or frequency outside those tests withholds the fitted amplitude.

### 7. Homogeneous ASA vs. centered-core hook arm (`beam` and `section`)

Consider a straight rectangular cantilever (`64 mm` span, `12 mm` width, `4 mm` total thickness, `L / t = 16`) under `2 N` transverse tip load. Both `Bambu ASA` (`GFB01`, `1920 ± 130 MPa` XY) and `Bambu PET-CF` (`GFT01`, `5320 ± 270 MPa` XY) carry pinned ISO 178 sheets annealed and dried at 80 °C for 12 h.

```json
{
  "beam": {
    "grade": "Bambu ASA",
    "axis": "xy",
    "span_mm": 64,
    "width_mm": 12,
    "thickness_mm": 4,
    "force_n": 2,
    "core": { "grade": "Bambu PET-CF", "axis": "xy", "thickness_mm": 2 }
  }
}
```

In a `section` calculation the layers run from the first face to the last. Transverse force points toward the first face by default. Use `force_direction` set to `"toward_last_face"` for the reverse. A positive `signed_moment_n_mm` stretches the last face. With the default direction the last face is in tension near the cantilever clamp and in compression at midspan of a three-point fixture. The displacement sign follows the applied force, including the projection of any thermal bow.

Asking `beam` for a `Bambu TPU 95A HF` core returns `status` `"unknown"` because Shore hardness and elongation at break leave bending modulus unmeasured. Calling `section` with explicit moduli (ASA `1920 MPa`, PET-CF `5320 MPa`, illustrative shear `700` and `1400 MPa`, and illustrative TPU `E = 40 MPa`, `G = 14 MPa`) exposes through-thickness shear and interface shear.

| Construction | Core fraction | Share of `I` (`f^3`) | Bending (`mm`) | `beam` bending range (`mm`) | Shear (`mm`) | Total (`mm`) | Skin stress (`MPa`) | Interface shear (`MPa`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Homogeneous `Bambu ASA` | 0% | 0.0% | 1.422 | 1.331–1.525 | 0.005 | 1.427 | 4.00 | — |
| `Bambu ASA` skins + `Bambu PET-CF` core | 25% (`1 mm`) | 1.56% | 1.384 | 1.296–1.482 | 0.004 | 1.387 | 3.89 | 0.057 |
| `Bambu ASA` skins + `Bambu PET-CF` core | 50% (`2 mm`) | 12.5% | 1.164 | 1.095–1.242 | 0.003 | 1.167 | 3.28 | 0.038 |
| `Bambu ASA` skins + `Bambu PET-CF` core | 75% (`3 mm`) | 42.2% | 0.814 | 0.771–0.863 | 0.003 | 0.817 | 2.29 | 0.016 |
| `Bambu ASA` skins + illustrative TPU core | 25% (`1 mm`) | 1.56% | 1.444 | — | 0.100 | 1.544 | 4.06 | 0.060 |
| `Bambu ASA` skins + illustrative TPU core | 50% (`2 mm`) | 12.5% | 1.621 | — | 0.159 | 1.780 | 4.56 | 0.053 |
| `Bambu ASA` skins + illustrative TPU core | 75% (`3 mm`) | 42.2% | 2.423 | — | 0.185 | 2.609 | 6.82 | 0.047 |

A centered core scales with `f^3`, so a 50% `Bambu PET-CF` core cuts bending deflection by 18.1% (`1.422` to `1.164 mm`, with `beam` total `travel_mm` `1.097–1.251 mm` including directional shear sensitivity), while a 75% illustrative soft core adds `0.185 mm` of shear and raises outer ASA skin stress to `6.82 MPa` (+70.4%). For curved hook roots, neutral-axis shift, inner-fillet concentration, layer lines, and peel govern separately.

The section solver checks peak shear strain in each layer, including a soft core that contributes little bending stiffness. With a measured shear rigidity it also checks the effective strain from shear force divided by that rigidity. The 5% strain screen limits linear calculations. It does not measure the material’s damage threshold. A bending-only result leaves total displacement unresolved. A successful immediate estimate can also coexist with an unresolved sustained hold.

### 8. Uniaxial tension, ply rotation, fits, contact, elastica, and histories

- **Uniaxial tension (`tension`) and eccentric pull (`section`).** `Bambu TPU 95A HF` (`20 mm²`, `10%` strain) returns `analogue_scenarios` across six published soft TPU strips (`1.33–2.84 MPa`, `26.6–56.79 N`). `Bambu ASA` at `0.2%` (`<= 0.25%`) returns `initial_linear_estimate` (`4.36–5.44 MPa`, `87.2–108.8 N`), and refuses `1%` without a caller `branch`. Pulling `100 N` at the `1.5 mm` mid-plane of an asymmetric `50 × 10 mm` strap (`1.5 mm` ASA + `1.5 mm` PET-CF, stiffness centroid `1.852 mm`) adds `-35.22 N·mm` bending moment, raising outer ASA stress from `1.77` to `3.61 MPa` and elongation from `0.0460` to `0.0552 mm`.
- **Ply rotation (`section` with `axes`).** Rotating an illustrative filled lamina (`along 5000`, `across 2000`, `G12 1000 MPa`, `nu12 0.35`) on a `60 × 10 × 2 mm` cantilever under `0.5 N` drops effective modulus from `5000.0` (`0°`) to `2564.1` (`45°`) to `2000.0 MPa` (`90°`) and increases deflection from `1.080` to `2.106` to `2.700 mm`.
- **Thermal fit (`fit`), opposed-jaw grip (`contact`), and kinetic sliding (`sliding`).** Cooling a `20.00 mm` aluminum pin in a `20.20 mm` ASA bore by `-43 °C` shifts worst-case clearance from `[+0.030, +0.270] mm` (`gap`) to `[-0.033, +0.221] mm` (`indeterminate`). Opposed ASA jaws (`19.6 mm` opening on `20.0 mm` rod, `18–22 N/mm`, `mu 0.22–0.28`, `0.65–0.75` dwell retention, `1.0–1.4 N` demand) return `friction_capacity_n [0.721, 2.402] N` and `outcome` `"uncertain"`. Bundled `sliding` data (`Zenodo 10.5281/zenodo.24507898`) report kinetic friction only, keeping static holding friction separate.
- **Large deflection (`elastica`) and timed holds (`history`).** Deflecting a `60 × 8 × 1.2 mm` `Bambu PETG Basic` strip (`1900–2000 MPa`) by `12 mm` requires `0.381–0.401 N` (`17.33°` tip angle, `0.00611` root strain vs. `12.518 mm` linear). Cantilever `beam` calls also integrate coupled finite-rotation and shear seamlessly above 5% deflection up to 2% bending strain and 5% shear strain. A `24 h` clip relaxation log (`8.0 → 5.2 N`) interpolates `5.593 N` at `6 h` and refuses `48 h` (`unknown`) with zero extrapolation.

For `history`, negative force in a relaxation calculation requires a fixture that can pull. Check `first_tensile_check_s` even when the final sample is positive. A loose jaw can separate during unloading. Once separation occurs the later superposition result does not predict one-sided grip. Between input steps, the screen bounds the contribution from each load change over the interpolated time interval, subdividing where the sum could turn negative. A reported time is evidence of tension somewhere in that interval. Separation may have started earlier. If `unresolved_contact_from_s` appears, the screen could not establish continuous contact. Check the complete unloading path experimentally.

## Reading assembly and cavity checks

Use the operating pose in `use()` for gravity checks. A lid laid flat for printing may have an entirely different load path in service. A key can appear to rest on a sloping wall while it can still slide out of a channel. Where the fitted faces surround a slide, the engine checks the geometric stop against straight descent and the downhill direction allowed by those faces. It assumes no bond, squeeze or friction in that test.

- Declare payloads in `PURPOSE["holds"]` with mass and model them in `use()` as `held:<name>`. If a reference product is a holder and the new assembly carries only its own parts, declare `"holds": []`. A real held body or a stated load-carrying purpose still requires a payload.
- For a loose part on one support, read `purpose.not_checked` for possible sliding or tipping. An open chute may need friction or a stop. With a corner ledge, check where the centre of mass projects relative to the bearing area. The calculation leaves unmeasured friction and external restraints open.
- Inspect `purpose.gravity_stops` for the bearing, supported member, tested directions and allowed play in millimetres. A recorded pass means the rigid bodies obstruct that motion near the seat. The check does not establish pull-out force, resistance to rotation, elastic release, tearing or life under repeated use.
- A shallow guide can support a part vertically while allowing it to slide downhill. In that case `required_static_mu` gives the static friction demand for an equivalent incline under gravity, `tan(angle)` measured from horizontal. A resting member within the 0.4 screening assumption gets a `friction_required` note with status `not_checked`. It earns no stop credit. Measure first slip or add a stop. The screen cannot establish the actual friction between those printed surfaces.
- A free path requires a real seat or another supported connection. An incomplete probe is marked `not_checked`. Inspect that pair and the remaining directions before relying on the joint.
- `solid_count` uses the STEP solids when present. `mesh_components` counts connected boundary surfaces. Two printed panels with two sealed cavities each have six surfaces, two material bodies and four cavities. For a mesh whose shells can be classified, read `mesh_solids` and `internal_cavities`. A null count means classification was inconclusive. For a negative inner shell against an outer shell above 4,096 faces, the winding test samples one facet centroid to limit total work. Keep the separate manifold and collision checks.

### Matching a slice to the printer

[The H3C O-ring comparison](https://github.com/maziggy/bambuddy/issues/3987) shows why matching a profile name and a primary nozzle diameter is insufficient. The working Studio file uses a nine-position hybrid rack with a 0.4 mm TPU285 hotend. A second file declares a Standard hotend for the same 2.85 mm filament. Compare the selected plate's tool assignments, diameters, flow types and slice information with its project declarations. A project group number identifies the sliced hotend. Match it separately to a live feed and its compatible hardware.

[Studio's send dialog](https://github.com/bambulab/BambuStudio/blob/v02.09.02.65/src/slic3r/GUI/SelectMachine.cpp#L3557-L3584) defaults flow calibration to off if all mapped feeds are TPU or Aero and the control is visible. The servers approximate that choice with the selected plate's material declarations, then check live assignments independently. A mixed PLA/TPU job keeps the ordinary setting. Unused materials on another plate have no vote. An explicit send option takes precedence. Check the reported transmitted fields because some direct routes carry a Boolean and the vendor SDK also carries a three-state value.

In a manufacturing report, read `resolved_process.depositing_tools` for the logical T number, material and settings of each tool that actually extruded on the selected plate. A shared material or temperature is omitted if the depositing tools disagree. These are nominal settings, not thermal measurements. The PETG grid warning follows the deposited sparse infill. A bridge-speed warning follows the tool that laid the bridge. [Run the Studio controls](../scripts/material-validation/README.md#check-an-installed-studio-build-against-the-h3c-rack) after a slicer upgrade.

### Adding a material grade

A spool in the library can be considered for a design even when a supplier hasn't published every property. Check whether the answer uses a measurement, a published value or an estimate from similar grades. PCTG, PHA, EVA, PE and PE-CF already have independent heater limits. A material estimate does not set a new maximum heater temperature.

For an additional grade without a built-in limit, a shop can set `COUNTERPART_MATERIAL_LIMITS` in the MCP host environment before starting the server. Supply a JSON array of up to 256 records. Each record contains exactly three fields.

| Field | What to supply |
| --- | --- |
| `material` | A unique grade label matching the material declaration, compared without regard to case |
| `max_nozzle_c` | A positive number in °C supported by the grade's documentation or a qualified shop test |
| `source` | The document, revision or test record for that limit |

Use the measured or specified ceiling for that grade. This entry supplies no mechanical data and cannot change a built-in limit or raise the machine maximum. The host log identifies malformed rows. Duplicate names invalidate both entries. Other valid grades remain available.

## Optional manual calibration (15 protocols by instrument)

Material Lab is off by default. Turn it on only when you want printer- and spool-specific readings. Every protocol accepts optional `maxErrors` (`Optional ± limits`) in the test's stated units to propagate worst-case instrument intervals (`boundedMin` and `boundedMax`), and only complete setups matching the reference protocol become reusable (`reusable` `true`) when printer, physical spool and recipe, optional partner, installed nozzle, test, regime or load, and exact setup and conditions match. RFID-tagged spools link persistently by tag, while manual untagged feeds link for the active companion session until swapped or restarted.

| Instrument | `lab` test ID | Specimen | Min rows | Columns & optional `maxErrors` units |
|---|---|---|---:|---|
| Calipers or pins | `dimensions` | `reference.stl` | 2 | `Length mm, Width mm, Thickness mm, Bore mm` (`length, width, thickness, bore mm`) |
| Calipers or gauge blocks | `gauge` | `gauge.stl` | 2 | `Outside 12/32/52 mm, Opening 6/16/26 mm` (`outside mm, opening mm`) |
| Scale + displacement gauge | `bend` | `reference.stl` | 2 | `Total g, Deflection mm` (`g, travel, width, thickness, span mm`) |
| Scale or force gauge + displacement gauge | `section` | `section.stl` | 2 | `Support span mm, Total load (N by default, or g), Centre travel mm` (`span mm, load in chosen unit, travel mm`) |
| Force gauge | `force` | `soft.stl` | 2 | `Travel mm, Force N` (`travel mm, N`) |
| Force gauge + calipers | `tension` | `soft.stl` | 2 | `Strain %, Force N, Width mm, Thickness mm` (`strain points, N, width, thickness mm`) |
| Shore A durometer | `shore_a` | `pad.stl` | 5 | `Shore A` (`Shore A`) |
| Shore D durometer | `shore_d` | `pad.stl` | 5 | `Shore D` (`Shore D`) |
| Scale + calipers | `density` | `pad.stl` | 2 | `Mass g, X mm, Y mm, Z mm` (`g, X, Y, Z mm`) |
| Inclinometer | `tilt` | `pad.stl` | 3 | `First slip °` (`angle °`) |
| Force gauge + scale | `slide` | `pad.stl` | 3 | `Normal N, Steady pull N` (`normal N, pull N`) |
| Known load + displacement gauge | `creep` | `soft.stl` | 3 | `Elapsed s, Deflection mm, Fixed load N` (`s, travel mm, load N`) |
| Fixed stop + force gauge | `relaxation` | `soft.stl` | 3 | `Elapsed s, Force N, Fixed travel mm` (`s, force N, travel mm`) |
| Two materials + known load | `engineering` / `flex` | `engineering.3mf` / `flex.3mf` | 2 | `Total g, A mm, B mm, C mm, D mm` (`g, A, B, C, D mm`, 0.20 mm layers) |

### Fit gauge example with ± limits (`lab` `test` `"gauge"`)

```json
{
  "lab": {
    "action": "observe",
    "test": "gauge",
    "readings": "12.06, 32.02, 51.96, 5.84, 15.82, 25.78\n12.08, 32.04, 51.98, 5.86, 15.84, 25.80",
    "setup": {
      "nozzleMm": "0.4", "layerMm": "0.2", "walls": "2", "infillPct": "100",
      "axis": "X", "ambientC": "23", "process": "0.20 Standard, dry, as printed",
      "maxErrors": "0.02, 0.02"
    },
    "gauge": { "feature": "opening", "target_mm": 20, "allowed_error_mm": 0.1 }
  }
}
```

**Verified result.** `reusable` `true`, middle-size linearity residual `+0.01 mm` (overlaps endpoint chord), `drawing_mm` `20.187` (`+0.187 mm`), `finished_range_mm` `[19.97, 20.03] mm`, and feasible `decision.drawing_window_mm` `[20.116, 20.257] mm` (`within_interpolated_inputs`). Applies to straight walls on the recorded X or Y axis only, with zero extrapolation beyond measured sizes and zero diameter or Z compensation.

## Practiced maker settings (`process` and `palette`, 16 outcome goals)

`cad_materials.process` maps 16 outcome goals to bounded, practitioner-backed starting settings. Explicit print settings always win, speed ceilings never raise lower profile speeds, and conflicting goals on one plate are rejected (`gyroid-infill` conflicts with `noncrossing-infill` and `clear-through`, `noncrossing-infill` conflicts with `clear-through`, `smooth-top` conflicts with `smooth-highest`, `clear-through` conflicts with `diffuser`, `shell-strength` conflicts with `compliant`, and `outside-fit` conflicts with `short-bridges`).

- **Surface and optical.** `smooth-top` and `smooth-highest` (optional `direction_deg` 0–179° and PLA 0.4 mm trials `flat-60` at 60 mm/s 30% 0.15 mm or `flat-65` at 65 mm/s 22% 0.15 mm, or `preset`), `clear-through` (100% infill, aligned dense roads for flat faces and continuous walls for upright shells, 20 mm/s cap preserving contours, plus documented H3C 0.4 mm PETG Translucent trial cautions), `diffuser` (45 mm/s outer and top cap, monotonic top), `even-sheen` (45 mm/s outer and top cap), and `optical-mix` (paired with `palette` for Studio CMYKW, CMYW, and RYBW blends).
- **Infill patterns and multi-material anchoring.** `noncrossing-infill` (alternating rectilinear paths, serialized as `zig-zag` in Studio and `rectilinear` in Orca and Prusa, avoiding same-layer grid crossings such as PETG nozzle pickup while preserving density, skins, and wall count), `gyroid-infill` (continuous curved sparse core without same-layer crossings, requiring sparse density strictly between 0% and 100%), and `beam-interlocking` (enables alternating beam deposits across touching nonoverlapping multi-material volumes of one registered object, keeping interlocks inside substantial anchors clear of bending spans and verifying alternating deposits in the slice). Changing infill pattern invalidates core-specific section measurements.
- **Fit, strength, feed, and geometry.** `outside-fit` (55 mm/s outer cap, outer-before-inner wall sequence on supported contours), `shell-strength` (4-wall floor when wall count is unset, 80 mm/s cap), `layer-bond` (80 mm/s cap), `compliant` (30 mm/s bridge cap only, keeping each feed's own volumetric limit so rigid inserts and skins stay full speed), `steady-feed` (explicit slow trial capping walls, solids, infill, top, and bridges at 30 mm/s across every material on the plate while keeping each filament's volumetric cap), `curl-control` (outer brim ≥ 5 mm when auto or no brim was selected), and `short-bridges` (25 mm/s bridge cap).

### When a small change matters

- Keep a spool's exact product, profile, preparation and build direction with the answer. The [holdout scripts](../scripts/material-validation/README.md) show where substituting a different grade works poorly. For an unknown spool, read the comparable grades, their spread, the number of eligible peers and the observed substitution errors. A wider spread can change which test is useful.
- A slender, solid cantilever with a published initial tensile modulus and no bending measurement can return `tensile_small_strain_scenario` separately. For example, try `{"beam":{"grade":"Bambu TPU 90A","axis":"xy","span_mm":50,"width_mm":12,"thickness_mm":1.6,"force_n":0.005}}`. The calculation substitutes the tensile slope in an elastica solution only while the estimated root strain remains at most 2%. The bending property stays unknown. Use a measured curve for larger travel or sustained force.
- For a removable closure, check the half-turn reversal, mechanical keying, peel direction and release path with the entire assembly present. A small attractive force can still pull the halves into the wrong position. Align captive pocket roofs when practical, then check where the slicer actually stops relative to the roof. A bonded insert needs assembly instructions instead of a pause. [Printed joints](printed-beams.md) covers soft regions and captive connections.
- In a mixed-material model, `process_intent.clear_slots` lists **one-based model slots** for clear-through work. An example is `{"goals":["clear-through"],"clear_slots":[2]}`. Keep this separate from feeder positions and nozzle numbers. A conflicting explicit profile needs correction. Check the returned optical path report and any limitations for other materials sharing the plate.

### From a design trial to the print sheet

During a Counterpart design pass, an accepted `slice_stl` call can supply the print defaults for that result. Its record in the pass's `design-slices.ndjson` binds the model digest, zero-based plate, printer model and process nozzle where known. The process nozzle on a mixed rack can differ from the first tool. Preview and Print still need the actual tools and feeds in model order.

- A later trial on another machine or plate keeps the original setup intact. A refusal or a result needing review supersedes the earlier trial on that same setup. A recipe lookup or a cache check leaves it alone.
- A design's explicit declaration takes priority over the trial. The handoff reads only process choices such as layer height, walls, infill, strength, supports and the appearance goal. Spool locations and printer commands come from the current print setup.
- With Strong or Max, `design_minimums` keeps the larger wall count and the larger infill percentage independently. For example, a design with five walls and solid fill must retain both even when a printer profile starts at two walls and 12%. A change of layer height still requires the slicer to accept it.
- An unchanged reviewed slice can be opened again or sent as is. A change to geometry, process settings, mapping or the selected hardware can require a new slice. Recheck insert stops against the new layer heights. Keep the slicer's actual warnings and refusals visible.

For clear-through work, inspect gap fill along with walls and solid roads. In a two-material Studio test, about 168 m of narrow PETG fill inherited rapid moves despite the wall cap. Limiting the clear regions' gap-fill speed to 20 mm/s increased the slicer's estimate by 1 h 49 min for that model. Its flexible regions kept their own speeds. The first layer, bridge behavior, cooling, volumetric limits and the measured clarity of the finished surface are separate checks. A G-code feed rate describes a command. Measuring motion or transparency takes a physical test.

## Complete operations reference (30 operations plus `help`)

| Operation | Purpose |
|---|---|
| `help` | Return the closed JSON schema for any operation |
| `catalog` | List all 75 bundled filament grades, profile IDs, and roles |
| `lookup` | Return pinned TDS URL, SHA-256, conditioning, raw XY and Z rows, and warnings |
| `estimate` | Return grade or family property range with `exposure` (`indoor`, `dry`, `wet`, `conditioned`) and `treatment` |
| `screen` | Compare available stock across 1–4 criteria by partial ordering of observed intervals |
| `architecture` | Compare seam separation and cooperative joint routes from required functions, constraints, hardware availability, inventory, and `simultaneous_paths` |
| `magnet` | Screen axial disc or block magnetic preload, shear and moment demand, and `after` or `enclose` pocket geometry from nominal NdFeB grades, `br_t`, or caller pull tests |
| `coupling` | Evaluate multi-site parallel axial disc arrays across seated pull, lift, lateral shift, rotation, and polarity reversal |
| `flexure` | Screen series `flat` or `circular_notch` compliant hinges for rotational stiffness, finite-rotation moment, peak strain, and foreshortening |
| `beam` | Screen a prismatic cantilever or three-point bar with `printed` construction, dense `core`, `measured_section`, `calibration`, or `sustained_days` |
| `section` | Compute bonded bending, shear compliance, eccentric tension (`load_line_mm`), ply rotation (`axes`), and thermal bow (`delta_c`) |
| `tension` | Compute uniaxial tension from small-strain slopes (`<= 0.25%`), soft TPU analogue scenarios, or caller `branch` |
| `elastica` | Solve large-deflection planar bending for a thin straight strip from load or travel |
| `fit` | Compute worst-case linear clearance or interference with optional thermal expansion (`shared_coefficient`) |
| `expansion` | Compute free printed thermal movement (and optional mating clearance screen) from measured directional CTEs |
| `sliding` | Query Henrik Buse W1 pin-on-disc kinetic friction runs by ordered pin, disc, and speed |
| `friction` | Compute Coulomb static (tilt-angle) or kinetic (pull-force) friction range from caller readings |
| `contact` | Evaluate two opposed flexible jaws gripping a centered body with fit, stiffness, dwell relaxation, and static `mu` |
| `history` | Evaluate isothermal step creep or stress relaxation within the recorded time horizon |
| `curve` | Perform single-branch interpolation (log-time for timed holds above zero, linear for force–travel) |
| `coupon` | Extract apparent bending rigidity and flexural modulus from one tip-loaded cantilever reading |
| `transfer` | Check whether matched single-material controls predict half-thickness symmetric sandwich deflections |
| `interface` | Query published multi-material joint and support-release studies by ordered pair and loading mode |
| `service` | Query printed evidence for `temperature`, `creep`, `dimension`, `warp`, `fixture`, `weather`, and `fatigue` |
| `process` | Return practitioner-backed process constraints and bounded speed, wall, pattern, interlocking, and brim intent for 16 outcome goals |
| `palette` | Rank stocked Studio optical color mixtures or 2-color Z gradients against target hex swatches |
| `inventory` | Classify supplied `loaded` and `sparesOnHand` spools while keeping recipes separate from proof |
| `compatibility` | Map each loaded feed to compatible `sparesOnHand` indices by reported material class and optional RFID link check |
| `stock` | Read pass stock, saved setups, nozzle compatibility, timed-hold interpolation (`hold_s`), `section` records, and `gauge` predictions |
| `lab` | List the 15 bench protocols, export fixed unsliced specimens, or summarize manual readings with optional `maxErrors` |
| `decision` | Ask one concise multiple-choice preference only when an unknown materially changes geometry, function, finish, or cost |

## Cost, limits, and unknowns

- **Low friction, honest cost.** Standalone MCP calls run locally with zero printer, slicer, or filament overhead. Optional Material Lab tests cost one small specimen and a few minutes on the bench. Finish intents like `clear-through` or `steady-feed` trade speed for optical or feed stability.
- **Provenance stays separate.** Pinned datasheets, independent studies, analogue scenarios, assumed sparse constructions, nominal magnet grades, and local bench readings never merge silently. Reported ranges show observed spreads directly, leaving statistical confidence bounds and certified design allowables outside scope.
- **Refusals and out-of-scope mechanics.** The tool refuses Shore-to-modulus conversion in `beam` and `flexure`, extrapolation past recorded `history`, `curve`, `temperature`, `section`, or `gauge` horizons, static grip from kinetic `sliding` tables, continuous operating temperatures from HDT or magnet grade suffixes alone, and small-strain `tension` extension past `0.25%` without a matched `branch`. Curved root stress concentrations, peel and delamination strength, eccentric jaw moments in `contact`, magnetic insert containment under abuse, fatigue life guarantees, and fracture toughness require matched testing or dedicated analysis.
