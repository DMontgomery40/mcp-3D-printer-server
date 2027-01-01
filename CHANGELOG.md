# Changelog

## [1.2.120] – 2027-01-01

- Add pure-Python CAD studio hero renderer (`studio_perspective`: float64 z-buffer, 2× supersampling, 3-point studio lighting, satin specular, Fresnel rim, SSAO, soft ground shadow, dark/light/warm studio backdrops, and focus-ball near-plane clipping) and automatic exploded **"Inside"** assembly diagram (`exploded_view`: vertical tier explosion, non-crossing leader lines, color swatches, dimensions, and material labels), matching `bambu-printer-mcp` `1.1.152` ([#179](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/179)).
- Emit structured `showcase` metadata (`part_count`, `parts`, `estimated_grams`, `hardware`, `mechanisms`, optional `SHOWCASE` `tagline` / `how_it_works` / `highlight`, `hero`, and `exploded`) from `cad_run`, honoring `project_3mf` per-part `color`/`palette` and excluding `world:`/`held:`/`hardware:`/`screen:` proxy bodies.
- Extend `cad_view` with `style: "studio" | "technical"`, `backdrop: "dark" | "light" | "warm"`, and `exploded: true`.

## [1.2.119] – 2026-12-31

- Add first-class **Open Bamboo Networking (`open_bamboo_networking`)** support for Bambu Lab printers as an optional, LAN-only, fail-closed print route using the SHA-256-pinned `ClusterM/open-bamboo-networking` `v2.4.1` plug-in (ABI `02.09.02`) through the native helper, matching `bambu-printer-mcp` `1.1.151` ([docs/OPEN-BAMBOO-NETWORKING.md](docs/OPEN-BAMBOO-NETWORKING.md)).
- Add `open_bamboo_networking_status`, `mcp-3d-printer-native-setup --provider open-bamboo-networking` (`--verify` / `--check-update`), and `counterpart_print_route` support so Counterpart clients can select Open Bamboo Networking directly in Settings → Printers.
- License separation preserved: `mcp-3d-printer-server` remains GPL-2.0 and never vendors or redistributes AGPL-3.0 Open Bamboo Networking binaries or source.

## [1.2.118] – 2026-12-30

- Accept an X1C's clean canceled-job report (`gcode_state: FAILED`, `print_error: 0`, `fail_reason` `0300400C`, a named job), matching X2D, H2C, and H2D (ported from [bambu-printer-mcp#277](https://github.com/DMontgomery40/bambu-printer-mcp/pull/277) / `1.1.150`). The X1C keeps reporting it after a user-canceled job and `clean_print_error`, so the next print was refused with `Printer state FAILED is not safely idle`. Other errors, `print_error: 0300400C`, active HMS entries, and reports without a job name stay blocked.
- Hardware evidence comes from a contributor's X1C on firmware `01.12.01.00`; validation uses offline unit, package, and site checks with mocked reports and no physical print.
- Refresh locked transitive `ws` to `8.23.4` in `package-lock.json` (`GHSA-rx28-c24h-x234`, `GHSA-w7p6-25gg-jppr`).

## [1.2.117] – 2026-12-30

- Correct design and physics engine errors found in a third audit. Every fix has a regression test with an expected value from a catalogue, data sheet, real slice or hand calculation.
  - A part that rests on something must stay up at the weight of a light everyday slice, not only as solid plastic. The `phone_stand` example used to tip at Bambu Studio's stock settings and has a deeper foot.
  - A screw mount needs a screw hole or a modelled screw, and the report gives the pull on the most loaded one. Held objects inside a wall and press fits above 0.15 mm per side are refused.
  - Wording such as "car keys" or "model car" no longer counts as a part used in a vehicle.
  - Magnet pull on steel stays at or below twelve published ratings instead of 23–34% above them. `service_c` lowers a named grade's weak end, and plain N52 and N55 stop at 60 °C.
  - Indoor nylon beams use damp specimens as well as dried ones. `beam` compares root stress with published bending strength and says when the part can break inside its travel limit.
  - Overhang checks flag a shallow slope over its whole length, pass round holes, and report a small room's true width.
  - The sliced-toolpath check measures the gap to supported material instead of the path length, adds `longest_unsupported_path_mm`, no longer refuses a wide flange as floating, sees a 0.3 mm clearance as a gap, and checks vase walls that step out too far.
  - The hinged box, threaded jar, cable clip and trigger capo stay correct when their sizes change.
  - Two-nozzle advice is specific to H2D, H2C and X2D. Chamber heat is no longer suggested for PLA, PETG or TPU.
  - The pull on the most loaded screw follows the usual rigid-plate bolt-group rule. Self-tapping screws, heat-set inserts and flexible parts are not refused as brutal press fits; `hardware` entries take `"fit": "thread"`, `"heat_set"` or `"press"`.
  - Dried nylon strength is not taken for its strength in a room (`damp_low_mpa`), and a magnet of unknown grade stops at 60 °C.
  - The sliced-toolpath check also catches slopes of 12–15° and short arms held at one end.
  - Scan touch-up keeps the size of boxes, balls and pencil points, closes the underside of a ring as a ring, and leaves off a separate turntable. A flat piece that might be part of the object is reported as `possible_support` instead of removed.
  - A ball held in its socket counts as retained, and a ball that fits through the mouth does not.
- Slicing a 3MF with several plates in Bambu Studio keeps its layout. Studio used to move everything to the first plate, so a request for plate 2 came back empty and was reported as a success. A plate that comes out without G-code is now an error. Projects written by the design engine are placed on the bed they are sliced for, checked with real two-plate slices for the A1 mini, X1C, H2D and H2C.
- The prime tower has its own position on every plate, and stays on an A1 mini's bed. Two-colour projects used to fail there with "G-code outside of the printable area".
- Custom filament settings keep the separate values of each nozzle. Bambu's own ASA and PPA-CF temperatures are accepted on printers without a heated chamber.
- `support_threshold_angle: 0` leaves Bambu Studio's own angle in place, because Studio's command line accepts only 1 to 90; OrcaSlicer keeps verifying `0` (PrusaSlicer still refuses support overrides).
- Follow-up audit fixes across CAD, slicing, and cache safety:
  - Layered beams retain per-layer strength, humidity, and conditioning evidence, calculate finite-rotation skin stress from each skin's actual modulus and solved strain, and preserve humidity and unknown-strength caveats in engineering answer receipts.
  - Screw pull-out checks include pressing (`press_n`) and worst-direction shock loads; only explicitly identified fasteners crossing the mounting face count as anchors or receive wall-interference exemptions; vehicle-qualified mounts (`car door`, `car seat`, `truck bed`) stay classified as vehicle parts; and soft material elsewhere no longer exempts rigid bearing bores.
  - Standalone magnetic coupling shares grade temperature ceilings with assembly checks, and local magnet pull readings must match service temperature and cannot override grade limits.
  - Lower slopes no longer hide unrelated overhead cantilevers; bridge direction rows stay paired with their own anchor fraction; `cad_run` body blockers consistently set `ready: false`; `hinged_box` validates `lo >= 0`; scan repair checks coplanarity/adjacent geometry before joining opposite rims; and turntable removal shifts profile sampling to `h - cut` while requiring proximity and footprint overlap.
  - Large multi-hundred-strand bridges sample every clipped interval's midpoint and report `coverage: "partial"` when a region exhausts its sampling budget; `effect_plate_temp` is included in `CONFIG_BLOCK` parsing; H3C High Flow custom filament provenance reads the compiled variant and validates proportionally scaled MVS bounds; incomplete multi-plate or zero-G-code slices fail before entering the cache; standalone processes keep `curr_bed_type` overrides; explicit `arrange: false` fits multi-plate layouts to the target bed; saved multi-plate 3MFs declaring another printer's bed and prime tower (such as X1C projects sliced for H2D or A1 mini) relocate plates and recompute unreachable per-plate tower coordinates; `sliceCacheKey` only hashes file-valued CLI arguments; and Bambu slicing & filament preset discovery include explicit `x2d` and `h2dpro` parity.
  - 3MF plate discovery, filament assignment, bed-relocation splices, and skip-object parsing now run on streaming W3C XML (`saxes`) with root-namespace validation, full Unicode attribute handling, bounded nesting depth, >128 MiB streaming without tag truncation, accurate root/partial component part-mesh IDs, and single-plate unsliced `plate_1.json` base-filament preservation.

## [1.2.116] – 2026-12-29

- Add `3d_effect_plate` (`"3D Effect Plate"`) across `bed_type` schemas, `inspectPrintFile`, Bambu Studio CLI slicing, and `manufacturing-check`, and clarify bed-type mismatch refusals so they name both the sliced file's plate and whether the compared plate came from `bed_type`, `BED_TYPE`, or the default `textured_plate` (ported from `bambu-printer-mcp` 1.1.145 / [#266](https://github.com/DMontgomery40/bambu-printer-mcp/issues/266)).
- Add `BAMBU_DEFAULT_TIMELAPSE` (`true`/`false`, overridden by an explicit `timelapse` argument) and include the resolved `timelapse` boolean in Bambu `print_3mf` and `bambu_network` replies (ported from `bambu-printer-mcp` 1.1.145 / [#265](https://github.com/DMontgomery40/bambu-printer-mcp/issues/265)).
- Validation ran offline `npm test`, `npm run test:package`, and `npm --prefix site run build`; no physical print was started.

## [1.2.115] – 2026-12-28

- A cleaned-up scan in several colours is no longer reported as an invalid design. A scanned body often touches itself along an edge, which leaves four faces on that edge. The engine took that for a hole: it stacked the colour parts instead of fusing them, answered `valid: false` with no volume, and the Counterpart app threw the finished model away. Such a body now counts as watertight, is fused with its other colours, and has a volume and a correct piece count.
  - A missing face, a face turned over and separate bodies that touch each other still fail, as before.
  - `cad_view` reports these bodies as watertight and fills their cut faces, and `cad_check_fit` accepts them.

## [1.2.114] – 2026-12-28

- The design engine is in by default. The first `cad_run` sets it up by itself, once, and then runs the design; the install's time is added to that call's own deadline. Nobody has to call `cad_setup` first, and installing the server still downloads nothing until a design is asked for. On a clean Linux computer the first finished design took 21 seconds, install included, and on a Mac without `uv` 35 seconds.
  - It brings its own `uv` when the computer has none: a pinned release, checked against its SHA-256 before it is unpacked, and deleted afterwards. Linux still needs `bubblewrap`; setup says so, and checks for free space, before it downloads anything. A failed install answers with its reason in a sentence, and a disk that filled up gets its space back.
  - It takes about 500 MB on macOS and 850 MB on Linux, instead of up to 1.5 GB: setup deletes the download cache and files the engine never reads, and 13 packages that nothing loaded are gone from the pins. An existing setup is brought up to date by the next `cad_run`.
  - `cad_setup` with `remove: true` takes it out, frees the space and leaves saved designs alone. It then stays out, across updates too, until `cad_setup` with `install: true`. `cad_status` reports `removed`. `CAD_ENABLED=0` still hides its tools.
  - A remote client with the "design" scope can now cause that first pinned install through `cad_run`. `cad_setup` with `install` or `remove` still needs the "raw" scope.
- Add `cad_view`, a small viewer made for agents. It returns a picture and the measurements of an STL, OBJ, PLY, GLB, 3MF or STEP file, scans included: up to six sides, a close-up, a cutaway with the cut faces in red, or a second model laid over the first with the distance between them in colour and millimetres. It reads files only, runs in the engine's sandbox and takes one to four seconds.
- The design prompt, tool descriptions and documentation no longer send anyone to Blender or Fusion. The `blender_mcp_*` and Fusion bridges are unchanged for people who already use them.
- A 3MF that carries Studio's name but no print settings slices once and is then found in the slice cache. Its cleaned copy held the current time, so the same model could be sliced again.

## [1.2.113] – 2026-12-28

- Ship the server as one bundle instead of a checkout. The npm package now contains what `npm run build:package` makes: the server and its JavaScript dependencies in a few shared files, and a `dist/index.js` that keeps V8's compiled code beside them (`dist/.compile-cache`, removed with the install; Node.js 22.1 or later). On Node 24.22.2 for Linux, median time to the first `initialize` answer drops from 226–232 ms to 103–104 ms, and idle memory from 62–64 MB to 48 MB (PSS). A global install goes from 7,352 files and 106 MB to 318 files and 28 MB, 20 MB of it `sharp`.
  - The tool list is unchanged. The optional `sharp` is the only dependency npm installs. The three commands and both transports work as before on Node.js 18, 20, 22 and 24.
  - Because dependencies are in the bundle, a fix in one of them reaches users with the next release of this server, not with their next install.
  - `counterpart_self_check` compares every file of the server, including the CAD engine's Python, with the SHA-256 it was published with, and reports the version of each bundled dependency.
  - `dist/cad-engine.js` and the CAD files it fingerprints ship byte for byte as compiled, so an existing CAD setup stays valid.
  - `THIRD-PARTY-NOTICES.md` carries the license of every bundled package. The build stops on a license that has not been reviewed.
- Merge duplicate STL vertices with typed arrays (`src/stl/merge-vertices.ts`), used by `merge_vertices`. A 1.13-million-triangle mesh takes about 0.5 s instead of 3.4–4.9 s, with byte-identical output. Unusual geometry still goes through Three.js.
- Fail the build on unused variables and parameters, and when the package, its bundle, the npm tarball or an installed copy passes its size or file-count limit (`scripts/size-limits.mjs`).
- Validation ran full `npm test`, `npm run test:package`, the hosted suites on Node.js 18, 20, 22 and 24, and `npm --prefix site run build`; no physical print was started.

## [1.2.112] – 2026-12-28

- Reduce cold-start time, idle memory footprint, npm tarball size, 3MF I/O, and hot-loop CPU overhead without relaxing any safety or preflight check:
  - Lazy-load printer adapters on demand in `PrinterFactory` (`octoprint`, `klipper`, `duet`, `repetier`, `bambu`, `prusa`, `creality`) plus heavy optional modules (`three`, `STLLoader`, `STLExporter`, `BufferGeometryUtils`, `JSZip`, `xml2js`, `StreamableHTTPServerTransport`, and cached `AjvJsonSchemaValidator` / MCP bridge clients); median cold `initialize` drops from 735 ms to 388 ms (-47%) on Bambu and 692 ms to 414 ms (-40%) on OctoPrint, and idle RSS drops from 119.9 MB to 101.8 MB (-18.1 MB per process).
  - Replace the 855 KB `src/safety/hms-messages.ts` / `dist/safety/hms-messages.js` generated source tables with an 88 KB gzipped asset (`hms-messages.json.gz`) loaded lazily on first lookup via `Proxy`, and remove the 4.9 MB `src/test/3DBenchy.3mf` test fixture and `dist/test` from the published npm tarball (cutting package size from 6.3 MB to 1.7 MB, -73%).
  - Add selective verified ZIP entry reading (`inspectSafe3mfEntries` / `inspectSafe3mfFile`) backed by native `zlib.crc32` (7.8× faster) so metadata, plate lists, filament lookups, part meshes, and preview snapshots only inflate requested entries instead of decompressing every mesh in a 3MF (193× faster metadata reads on a 4.9 MB 3MF), while `inspectPrintFile` continues verifying every archive entry.
  - Replace 50 ms polling in `BambuClientStore.refreshStatus` with event-driven `reportWaiters` (with a safe fallback for unmanaged test stubs), skip redundant 1,500 ms inventory retries when an AMS block or populated external spool is already present, and wake `set_ams_slot` immediately on matching `ams_filament_setting` replies.
  - Speed up preview rendering (`src/safety/print-preview.ts`), G-code inspection (`src/safety/print-file.ts`), part-mesh extraction (`src/counterpart/part-meshes.ts`), slicer profile flattening and filament preset discovery (`src/slicer/profile-flatten.ts`, `src/slicer/filament-presets.ts`), slice-cache key hashing (`src/slicer/slice-cache.ts`), and `CadEngine.fingerprint()` stat caching.
- Validation ran full `npm test`, `npm run test:package`, `npm --prefix site run build`, cold-start/RSS measurements across 5 stdio launches per backend, and hot-loop microbenchmarks.

## [1.2.111] – 2026-12-27

- Refresh mirrored Bambu English HMS tables (`src/safety/hidden-hms.ts` for printable prefixes `093`, `094`, `20P`, `22E`, `239`, and `31B`, keeping H3C `32X` status-only; and `src/safety/hms-messages.ts`) from Bambu's live HMS endpoint (`https://e.bambulab.com/query.php`, table version `202612261603`, alongside Bambu Studio `v02.09.02.65`), ported from `bambu-printer-mcp` 1.1.139:
  - Unblocks Bambu Lab P2S (`22E`) printing when the printer reports Bambu's silent boot-time camera HMS `0500-0600-0002-0070` (reported by Erik Hanchett / `ErikCH` in `bambu-printer-mcp#242`) or silent Wi-Fi reconnect HMS `0500-0200-0003-000A` (reported by `chasemakes` in `bambu-printer-mcp#206`), while preserving fail-closed blocking for unlisted, fatal, documented, and foreign-prefix codes.
- Normalize hyphenated `PET-G` / `PET G` spellings (e.g. `PET-G`, `PET-G Translucent`, `PET-G+`, `PET-G-CF`) to `PETG` in `normalizeMaterial` (`src/safety/limits.ts`) and `matchFilamentPreset` / `presetPolymerFamily` (`src/slicer/filament-presets.ts`), preventing `PET-G` labels from falling through to `PET` while keeping `PET`, `PET-CF`, and `PET-GF` distinct.
- Validation ran `tests/safety/printer-state.test.mjs`, `tests/counterpart-progress.test.mjs`, `tests/counterpart-tools.test.mjs`, `tests/filament-presets.test.mjs`, `tests/behavior.test.mjs`, full `npm test`, `npm run test:package`, and `npm --prefix site run build`; no physical P2S print was run on maintainer hardware.

## [1.2.110] – 2026-12-26

- Accept Bambu Studio 2.9.2's exact single-nozzle prime-tower reheat marker `M104 T<heater> S<target> N0 W` in Bambu file inspection (reported and fixed by Alex Romanov / `netflash` in `bambu-printer-mcp#243` / `#244` for P2S multi-filament slices), while preserving independent hardware/material temperature limits, `T` nozzle checks, exact `N0` syntax, and rejection of single-nozzle `C` and malformed `W` forms.
- Validation ran `tests/safety/print-file.test.mjs`, `tests/behavior.test.mjs`, `npm test`, `npm run test:package`, and `npm --prefix site run build`, alongside the contributor's offline inspection of a real Studio `02.09.02.65` P2S 3-PLA `.gcode.3mf` slice in `bambu-printer-mcp`; no physical print was started.

## [1.2.109] – 2026-12-25

- Fix Bambu Lab FTPS transfers on printers that refuse `EPSV` and answer `PASV` with `0.0.0.0` (reported and fixed by Doug Alcorn / `dougalcorn` in `bambu-printer-mcp#240` for the A1 mini), where `basic-ftp` 6 rejected every data connection with `PASV returned another host (0.0.0.0)`:
  - Add `acceptUnspecifiedPasvHost` (`src/printers/ftp-passive.ts`), apply it to every `basic-ftp` client in `src/printers/bambu.ts`, and pin `basic-ftp` to `6.2.6`. It tries `EPSV` first, treats a `PASV` host of `0.0.0.0` as the already-connected control host, and keeps refusing any other mismatched host without enabling `allowSeparateTransferHost`.
- Validation ran `tests/ftp-passive.test.mjs`, `tests/bambu-ftps.test.mjs`, `tests/behavior.test.mjs`, `npm test`, `npm run test:package`, and `npm --prefix site run build`, alongside the contributor's live read-only `list_printer_files` check on an A1 mini with unpatched `basic-ftp` 6.2.6 in `bambu-printer-mcp`; no maintainer physical print was started.

## [1.2.108] – 2026-12-24

- Support 1.75 mm external dock spools (such as Bambu TPU 90A `GFU03` on `7-Ext` / slot `249`) on standard and high-flow H3C docks in `counterpart_design_context`, `counterpart_propose_filaments`, and `trayColour` (`src/counterpart/design-context.ts`, `src/counterpart/service.ts`, `src/ams-mapping.ts`, `src/index.ts`) alongside `TPU285` docks.
- Validation ran `tests/counterpart-design-context.test.mjs`, `tests/bambu-status-only.test.mjs`, `tests/bambu-filament-inventory.test.mjs`, `tests/behavior.test.mjs`, `npm test`, and `npm run test:package`; no physical print was started.

## [1.2.107] – 2026-12-24

- Accelerate CAD inspection, motion, structural FEA, and rendering in `cad_run` while improving numerical precision (`#917`):
  - Overlap confined inspection worker startup with `build()` via a private host-controlled stdin gate (`src/cad/process.ts`, `src/cad/worker.py`, `src/cad-engine.ts`) with full dual-worker settlement on exit, failure, timeout, or abort.
  - Replace repeated `trimesh.proximity.closest_point` calls with exact float64 Ericson §5.1.5 point-to-triangle distance and two-tier sorted-AABB proximity (`src/cad/geometry.py`), fixing degenerate/rotated-collinear triangles, removing stale sub-floor vertex upper-bound shortcuts in pose ranking (`spring_grip_mount` `Bridge/Foot` `0.022 → 0.009 mm` and `Cap/Foot` `0.022 → 0.010 mm` verified within `8.7e-19 mm` of Trimesh), and using graph connected-component counting and concurrent byte-identical PNG rendering.
  - Reuse enumerated `use.step` solids, body meshes, reach-aware contact footprints, per-inspection bounding boxes, facet `STRtree` spatial indexes, and batched OCCT surface-distance checks in `src/cad/purpose.py` and `src/cad/structural_binding.py`.
  - Add conservative transformed-AABB collision screening, deduplicated sampled edge midpoints, closed-form 2×2 Jacobian normal equations with `lstsq` fallback, and 32× finer bearing-transition localization (14 bisections with unrounded cache keys) in `src/cad/motion.py`.
  - Add closed-form degree 0–4 Legendre basis/integrals, transposed LAPACK `dtrtri` block inversion, `_Level` sparsity reuse, and bounded parallel row-striped BSR solves in `src/cad/structural.py` (preserving all 12 eigenvalue iterations and cutting `tests/cad-structural.test.mjs` wall time by ~30%).
- Validation ran sequential idle-host benchmarks (`1.253×` combined speedup across `spring_grip_mount`, `spring_grip_gauge`, and `axial_bar`, 27/27 byte-identical PNGs, 15/15 STL and 2/2 3MF SHA-256 parity), `tests/cad-engine.test.mjs`, `tests/cad-lifecycle.test.mjs`, `tests/cad-purpose.test.mjs`, `tests/cad-motion.test.mjs`, `tests/cad-structural.test.mjs`, and `npm test`; no physical print was started.

## [1.2.106] – 2026-12-24

- Add optional `match` input (`material`, `finish`, `vendor`, `opacity`, `basePreset`) and `matchedMaterial` / `matchedPreset` outputs to `counterpart_filament_presets` (`matchFilamentPreset`, `parseFilamentPresetMatch`) across Bambu Studio, OrcaSlicer, PrusaSlicer, and Slic3r catalogs so slicer-aware filament preset matching for spool label scanning lives in the MCP rather than the client app.
- Validation ran `tests/filament-presets.test.mjs` (unit + real Bambu Studio stdio MCP end-to-end tests) and `npm test`; no physical print was started.

## [1.2.105] – 2026-12-24

- Add Phase 3 CAD physics and verification engine to `cad_run`: linear static displacement solver (`src/cad/structural.py`) with print-to-use binding and mesh/B-rep verification (`src/cad/structural_binding.py`), sampled motion/clearance/stop/spring kinematics (`src/cad/motion.py`), and deterministic revision-bound `design_checks` evidence (`src/cad/design-checks.ts`, `stl_sha256`, `three_mf_sha256`, `parameters_sha256`) with deterministic 3MF ZIP timestamps.
- Extend `src/cad/purpose.py` with multi-part 3MF assembly evaluation, per-filament weighing, worst-direction jolt and screen/side press solvers, joint torque checks, bought hardware support, and rigid-body settling/bearing physics (`_gaps`, `_settles`, `LEVEL_MM`, `BORE_MM`) while preserving `_material_density()`, `material_declared`, and exact graded TPU Shore densities.
- Add `example` input support to `cad_run` and ship new parametric cookbook examples (`spring_grip_mount`, `spring_grip_gauge`, and `axial_bar`), plus `threadpoolctl==3.8.0` in `src/cad/requirements.in`.
- Validation runs the full live Python + `build123d` CAD test suite (`cad-purpose`, `cad-structural`, `cad-motion`, `cad-measure`, `cad-design-checks`, `cad-engine`, `cad-examples`, `cad-project-3mf`) and `design-guidance`; no physical print was run.

## [1.2.104] – 2026-12-24

- Gate design and slicing guidance strictly by printer hardware profile (`PrinterGuidanceContext`, `fdmCoreForPrinter`, `fdmMulticolorForPrinter`, `fdmFlexuresForPrinter`, `slicingGuidance`, `designPromptText`) across H3C (9-dock AMS-3H, soft-TPU bypass dock rules, external TPU285 2.85 mm, and PLA Palette CMYKW optical color mixing), dual-nozzle Bambu (H2D/H2D Pro/H2C/X2D), enclosed single-nozzle Bambu (X1C/X1E/P1S/P2S/H2S/X1), open-frame Bambu (A1/A1 mini/P1P), Prusa (single-extruder / Nextruder), generic non-Bambu (Klipper/OctoPrint/Duet/Repetier/FlashForge), and neutral unconfigured fallback — removing all hardcoded H3C/AMS-3H/TPU285 text from shared base constants and keeping non-Bambu profiles free of Bambu/AMS references.
- Wire configured printer context into `GetPromptRequestSchema` and `design_guidance`, add optional `bambu_model`, `printer_type`, and `available_printers` inputs to `DESIGN_GUIDANCE_TOOL`, and return resolved `printer_profile` metadata alongside `{ name, title, text }`.
- Add MCP elicitation (`elicitInput`) to `design_guidance` for 0 / 1 / >1 printers: auto-select a single configured printer or single `available_printers` entry with zero elicitation, elicit printer type/model when 0 printers are configured, elicit from connected printers when >1 printers are provided via `available_printers` or `PRINTERS`/`BAMBU_PRINTERS`, cache accepted choices per session, and fall back gracefully to conservative neutral guidance when elicitation is unsupported or declined.
- Validation uses offline unit and stdio MCP regressions covering `design-guidance` (all Bambu, non-Bambu, neutral, and 0/1/>1 elicitation paths), `cad-purpose`, `cad-examples`, and `counterpart-design-context`; no physical print was run.

## [1.2.103] – 2026-12-24

- Add verified Bambu Lab Technical Data Sheet elastomer and TPU guidance to `fdm_flexures` (TPU 85A, TPU 90A, TPU 95A HF, and Shore 68D TPU for AMS densities, tensile and impact properties, multi-shore polyurethane thermal fusion vs. mechanical interlocks against rigid polymers, overhang/bridging rules, and drying).
- Clarify H3C toolchanger TPU routing across `fdm_multicolor`, `fdm_flexures`, and `fdm_slicing` so 1.75 mm TPU (both TPU for AMS and soft 85A/90A/95A) is treated as directly feedable across the 9-dock AMS-3H rack for multi-shore printing while TPU285 (`HT**`) docks remain dedicated to 2.85 mm external TPU spools.
- Update `fdm_design` (`FDM_CORE`) and `fdm_multicolor` to direct designs to select the right filament from either `printer.loaded` or the Filament Library (`sparesOnHand`) and note which spare spool to load when it is not currently loaded.
- Expand `src/cad/purpose.py` density resolution to recognize exact TPU Shore grades (`TPU 75A`, `TPU 85A`, `TPU 90A`, `TPU 95A` / `TPU 95A HF`, `TPU for AMS` / `TPU 68D`) across whitespace and hyphen spellings while preserving `material_declared`.
- Validation uses offline unit and stdio MCP regressions covering `cad-purpose`, `design-guidance`, and `counterpart-design-context`; no physical print was run.

## [1.2.102] – 2026-12-24

- Add `counterpart_filament_presets` to list installed Bambu Studio, OrcaSlicer, and PrusaSlicer system and user filament presets with flattened, editable temperature, flow, volumetric speed, cooling, retraction, drying, and opacity defaults, and advertise `capabilities.filamentPresets` and `capabilities.customFilaments` in `counterpart_printer_info`.
- Add `custom_filaments` to `slice_stl` and `slice_with_template` so custom Filament Library profiles compile into real slicer filament files (JSON for Bambu Studio and OrcaSlicer, INI for PrusaSlicer/Slic3r), enforcing per-model Bambu limits and generic heater ceilings.
- Preserve translucent (`#RRGGBBAA`) and clear (`#00000000`) filament colours and `opacity` (`opaque`, `translucent`, `clear`) across `get_printer_filaments`, `counterpart_propose_filaments`, `counterpart_design_context`, and slicing, keeping Clear distinct from Black in OKLab matching and spool-change validation.
- Raise single-part 3MF model limits from 64 MiB to 128 MiB (within the existing 256 MiB total budget) across `list_3mf_plates`, `counterpart_part_meshes`, and `counterpart_make_3mf` edits so large MakerWorld meshes keep full filament lists and 3D previews; stop unsliced Bambu Studio 2.9 `plate_N.json` files with empty `filament_ids` from clearing derived plate filaments, stop unread oversized meshes from stamping object 1's name onto other filaments, and sanitize partial Bambu Studio/OrcaSlicer 3MFs lacking `project_settings.config` before CLI slicing to prevent `SIGSEGV`.
- Enable read-only H3C live observation in `counterpart_design_context` (reporting `externalHolders` and `slicing.mixedAmsAndExternal` while preserving all H3C print/control restrictions), update `fdm_multicolor` / `fdm_slicing` guidance for H3C mixed AMS-3H + external TPU285 multi-part `.3mf` projects, and return `purpose.material_declared` from `cad_run` to distinguish explicit material requirements from default PLA density fallback.
- Harden PrusaSlicer custom filament compilation against INI newline/control-character injection and `basePreset` directory traversal, enforce `archive.ts` bounds before inflating `3D/3dmodel.model` in `sanitizePartialStudio3mf`, strip mismatched template `flush_volumes_matrix` / `flush_volumes_vector`, and expand/merge `custom_filaments` colours positionally across multi-slot projects and mixed `custom`/`null` arrays.
- Validation uses offline unit and stdio MCP regressions, PrusaSlicer INI compilation checks, real Bambu Studio P1S slices inspecting `project_settings.config`, and local verification on a 72.3 MB unpacked 863,040-triangle MakerWorld 3MF; no physical print was run.

## [1.2.101] – 2026-12-24

- Show the active spool’s Studio location and, when confirmed, its RFID catalogue name or the name entered with `set_ams_slot`. Match product and opacity, keep manual names off the printer, and discard them on observed spool changes.
- Use AMS-3H locations and tray IDs for H3C progress and inventory. H3C support in this server remains read-only.
- Keep plate names and filament materials in generated 3MF projects.
- Use a compatible fill pattern when slicing at 100% density.

## [1.2.100] – 2026-12-23

- Update Axios to 1.23.0 to address [GHSA-26pv-57r2-4g6r](https://github.com/advisories/GHSA-26pv-57r2-4g6r).
- Show loaded spools that a plate cannot use in a separate optional `unavailable` list in `counterpart_propose_filaments`. Each row explains why the spool is unavailable. A pre-sliced plate can still use a matching spool without a local slicing profile. A fresh AMS sensor reading takes precedence over stored colours and slot state, including on AMS HT units. Tests cover simulated inventories and changes between reads. H3C support remains status only in this server.

## [1.2.99] – 2026-12-23

- Decode Bambu Lab P3C (`N11`) live seven-nozzle reports through the shared read-only `toolRack` shape in `get_printer_status`, including its calibrated B-type holder, seven nozzle entries, optional non-negative `sourceId`/`targetId` swap IDs and seven-tray `AMS-B` unit, ported from bambu-printer-mcp 1.1.124. The H3C and P3C remain status-only: no printing, upload, heating, resume or AMS writes.
- Guard the 32-bit `nozzle.exist` (`id < 32`) and `holder.info2` (`5 + addr_id < 32`) bit checks so out-of-range IDs omit `present`/`dockCalibrated` instead of reporting `false`, and omit negative `src_id`/`tar_id` sentinels.
- Add `counterpart_design_context`, ported from bambu-printer-mcp: build volume, heater limits, installed nozzles, feed capacity and loaded spools for a design worker, with `inventory` (`unknown`, `partial`, `reported`) and `observedAt`. Bambu printers use the model's machine limits and one fresh MQTT report under 30 seconds old from the configured model. OctoPrint adds a rectangular printer profile's volume and nozzle; Klipper, Creality (Moonraker) and PrusaLink add the configured nozzle diameter; Spoolman's active spool becomes slot 254. Other printer types report `maxC` only when all three `PRINTER_MAX_*_TEMP` settings are set. `configured_only` contacts nothing, and live reads are bounded to 3 seconds (`DESIGN_CONTEXT_LIVE_MS`). It never returns serials, hosts, credentials, paths or job details, and never authorizes a print. The status-only H3C and P3C report their model only.
- Add `layout: "plate"` to `counterpart_make_3mf`, ported from bambu-printer-mcp's Print Together: 2 to 64 independent STLs on one plate at full size and orientation, sharing or separating filament groups, within the plate area of Bambu Studio 02.08.02.61's P1P, P1S, X1 Carbon, X1E, A1, A1 mini and H2D machine presets. A layout that does not fit writes nothing. `counterpart_printer_info` advertises `capabilities.plateLayout` for those printable Bambu models on a Bambu-compatible slicer; H3C and P3C stay status-only, and `plateFilamentLimit` is not reported.
- Recheck an unchanged build123d installation when macOS renumbers its disk (`st_dev`): internal storage, file ownership, Python, pinned packages and the confined STL and STEP round trip are verified again before readiness is reported. Ported from bambu-printer-mcp.
- Handle macOS temporary directories in the confined Python runtime: Seatbelt rules are written under both the `/var` and `/private/var` spellings, and read-only inputs stay protected under each.
- Speed up the eight CAD review views by batching each view's drawing, and skip solid-engine imports for `mode: "mesh"` builds, including mesh edits to existing 3MF projects.
- Re-read slicer filament profiles when the profile tree changes, so a newly installed slicer or preset is used without a restart. When the printer reports loaded spools but the slicer has no matching profile, `counterpart_propose_filaments` says so (`no-profile`) and names the printer model, instead of reporting nothing loaded.
- `counterpart_propose_filaments` reads a fresh Bambu report for every proposal, not only single-spool ones, so a multi-colour proposal never uses a cached display report.
- Bambu HMS text falls back to the Bambu Studio installation `SLICER_PATH` selects, so error descriptions work before Studio's first launch has filled its own HMS cache.
- Validation for these changes uses offline unit tests, stdio MCP tests against loopback OctoPrint and Moonraker mocks, stubbed Bambu reports and the local CAD runtime. A three-project, two-filament P1S plate from `layout: "plate"` sliced with local Bambu Studio 02.08.02.61, both with the CLI's own arrangement and with `arrange: false`, using both filaments and a prime tower. No printer was contacted and no physical print was run.
- Thanks to [@Fzhiyu1](https://github.com/Fzhiyu1) for contributing [bambu-printer-mcp#226](https://github.com/DMontgomery40/bambu-printer-mcp/pull/226) and the sanitized live P3C status report. Validation uses offline unit and fixture regressions without a P3C on hand.

## [1.2.98] – 2026-12-16

- Detect Bambu Authorization Control from `raw.fun` bit 29 (`0x20000000`, `MQTT_SIGNATURE_REQUIRED`), surface `mqttSignatureRequired` on Bambu `get_printer_status` when `raw.fun` is present, and emit an optional `printAdvisory` (`code: "authorization-control-active"`) on `counterpart_print_progress` when the active route requires unsigned local commands (direct `lan_mqtt_ftps` or macOS `bambu_native`), matching `bambu-printer-mcp`. Kept separate from `problems[]` so idle status reads never trigger live print-failure alerts, and omitted when Developer Mode is enabled (`fun` bit 29 clear), on `bambu_network` / `bambu_connect` / Linux `bambu_native`, on status-only printers, or when `raw.fun` is absent.
- Thanks to [@fishfisher](https://github.com/fishfisher) for supplying the live cloud-connected X2D firmware `01.03.00.00` status sample in [scan-to-make#904](https://github.com/DMontgomery40/scan-to-make/issues/904) confirming `raw.fun` bit 29 against the LAN Only + Developer Mode X2D baseline.
- Validation uses offline unit and schema-validated progress regressions against both live X2D `raw.fun` samples; no physical print was run.

## [1.2.97] – 2026-12-16

- Report `BAMBU_NETWORK_SIGNED_ERROR` (`-26`) from Bambu's networking plug-in on FULU bridge prints as a structured `printer-command-rejected` refusal (`printOutcome: "rejected"`) with an explanatory message instead of an uncertain dispatch failure, keeping parity with `bambu-printer-mcp`.
- Report `type: "lan"` instead of the unused `bambu_network` `"cloud"` fallback on `lan_mqtt_ftps`, `bambu_native`, and `bambu_connect` connections in `counterpart_print_route`.
- Validation uses offline unit and stdio MCP regressions with mocked bridge transports; no physical print was run.

## [1.2.96] – 2026-12-12

- Use the wall, solid infill and sparse infill settings together when listing spools for an unsliced 3MF. A lid made entirely in a different colour no longer asks for its unused base spool.
- Read a single-volume Studio object's base colour from the object. When a design changes the part's filament, update the object as well so Studio slices the new colour. Keep separate feature colours and the other objects intact. Adding another part keeps the first one in its original base colour.

Checked seven variations of a two-plate project against local Bambu Studio 02.08.02.61 slices, including an edited lid. No physical print was run. These checks do not cover height-range overrides.

## [1.2.95] – 2026-12-12

- `rotate_stl` accepts the axis angles Counterpart sends when it sizes a scan. Existing rotation names keep working. Conflicting values for the same axis return an error before writing a file. Tested over stdio with local STL files. No printer is involved.

## [1.2.94] – 2026-12-11

- OctoPrint discovery keeps the advertised web path on macOS and Linux. Two printers behind the same proxy stay separate, and setup tells clients how to recognize equivalent addresses. An explicit port stays in effect, and a saved API key stays with its own printer path. Tested with simulated Bonjour records and simulated OctoPrint responses.

## [1.2.93] – 2026-12-11

- A fixed-feed printer without a filament sensor can keep its normal slicer preset when no material is requested. Counterpart gets a reminder to check the loaded spool. A requested material still needs a matching report. The active Spoolman ID distinguishes two spools of the same colour and material. Moonraker access errors and incomplete Spoolman replies stop the choice. Creality also rechecks a missed Moonraker service before offering the preset. Tested with local OctoPrint, Moonraker and Creality fixtures.

## [1.2.92] – 2026-12-11

- Tell the design worker which prompts to load, including when to ask for guidance on fits and flexible parts. This works offline.
- Show which spool is proposed and which one was selected for a single-colour model. The printer service checks a saved choice against a new report, including the slot, colour, material and filament ID. A changed spool requires a new choice.
- Wait for the AMS when an empty external slot arrives first. Treat a single external spool as slot 254 even when X1C reports it as 255. Keep the two slots separate on dual-nozzle printers. Exclude abstract or incompatible profiles from the choices.
- For a single fixed feed, distinguish a configured material from a verified one. Stop if a required material cannot be checked or the reported spool lacks a matching profile.
- Show the model label when a Bambu network announcement omits the printer’s name or repeats a firmware code such as C12. Keep distinct names like Workshop P1S.
- Inspect Bambu Studio plates with a skip-object mask containing text such as `g0` or `g8`. The multi-printer server now accepts the same single base64 mask as the Bambu server. An extra command on that line still stops inspection.
- Validation uses an existing P1S plate, simulated printer reports and local Bambu Studio slices of black PLA and teal PETG through both MCPs. No print was sent.

## [1.2.91] – 2026-12-11

- Fix Linux CAD setup when the data folder is under `/tmp`. The sandbox now prevents writes beside a job on either temporary filesystem. Python can still create temporary files inside the job.
- Validation uses bubblewrap 0.11.1 on Linux and the pinned build123d 0.13.0 runtime. Setup, restarts, STEP and STL exports, and rendering pass with temporary storage. The previous behavior affected the sandbox’s own temporary filesystem. Files on the host stayed unchanged.

## [1.2.90] – 2026-12-11

- Report H3C and P3C connections as status only in Counterpart. A saved P1S setting can no longer make an H3C serial advertise P1S printing, resume or AMS spool choices. Keep the stop action available.
- Offer named monitoring connections to compatible Add Printer forms. Discovery and setup identify them separately from printable models, including an announcement that supplies only a known model ID and an unfamiliar serial prefix.
- Refuse print, upload, resume and AMS changes on a known status-only target before choosing a transport. Emergency pause, stop and heater-off stay available. Even an upload without printing checks the Bambu printer’s identity over MQTT before writing files. An AMS change checks the returned model too.
- Recognize the H3C and P3C model IDs and serial prefixes in status. Decode the H3C rack for display. Keep rack data out of filament routing, temperature limits and print approval.
- Keep the same CPU activity threshold at shorter slicer timeouts. A busy Mac could otherwise stop a working slice with a one-second stall setting. The default timeout is unchanged.
- Validation uses simulated MQTT reports and Bambu Studio [H3C](https://github.com/bambulab/BambuStudio/blob/v02.09.02.65/resources/printers/N10.json) and [P3C](https://github.com/bambulab/BambuStudio/blob/v02.09.02.65/resources/printers/N11.json) definitions. Neither printer has been tested on hardware.

## [1.2.89] – 2026-12-11

- Wait for the printer to accept its MQTT report subscription. Share a pending connection only with the same host, serial and LAN code. Drop a closed socket and its reports together, ignore its late events, and let the next request reconnect. Keep one report parser per connection and preserve the time a status report arrived across polls, version replies and command acknowledgements.
- Recognize an A1 or A1 mini by its configured model when a serial prefix is unknown on the configured printer. Keep explicit `/<file>` SD-root paths distinct from bare cache filenames. Thanks to [@kolyan94](https://github.com/kolyan94) for the A1 mini firmware report and root-path verification in [#209](https://github.com/DMontgomery40/bambu-printer-mcp/issues/209).
- Show the active V2 extruder and both nozzle readings in `get_printer_status` where available. Reject ambiguous extruder IDs. Thanks to [Paolo Fedele](https://github.com/fedeleinformatico) for the H2D captures and analysis in [#212](https://github.com/DMontgomery40/bambu-printer-mcp/issues/212).
- Distinguish missing folders from empty ones. Create a missing `/cache` only after checking the root, refuse filename collisions, and explain 553 storage refusals. Use the same pinned Bambu Studio descriptions and hidden-notice classification as the Bambu server. Consult local downloads for missing display text only. Thanks to [@chasemakes](https://github.com/chasemakes) for [the storage report](https://github.com/DMontgomery40/bambu-printer-mcp/issues/207) and [Studio lookup evidence](https://github.com/DMontgomery40/bambu-printer-mcp/issues/206).
- Let `counterpart_printer_info` answer from configuration with `configured_only: true`. Treat failed authentication or an unavailable proxy as a failed identity check. Mark an unreachable printer's fallback as `live: false` and keep the stream capability of an explicitly configured HTTP camera.
- Pass cancellation to the slicer and stop before print dispatch. Bound cancellation and timeout even if a child process keeps output pipes open.
- Stop a cancelled CAD runtime re-check before starting its verification process, interrupt a busy wait at the call deadline and remove temporary verification files on success or failure.
- Forward interrupted test runs to their child processes and wait for test servers to exit before checking temporary files.
- Validation uses simulated reports, local MQTT and FTP over TLS, and local slicer processes. No physical print or firmware recovery was tested.

## [1.2.88] – 2026-12-09

- Upload A1 and A1 mini direct `print_3mf` jobs to SD root (`/<file>`) and reference them via `file:///sdcard/<file>` with `project_file` ([bambu-printer-mcp#209](https://github.com/DMontgomery40/bambu-printer-mcp/issues/209), reported and verified on A1 mini firmware `01.09.00.00` by Mykola, @kolyan94), and expose A1/A1 mini root `/<file>` entries in `list_files`, file metadata lookup, and explicit `/<file>` paths while bare names keep referring to `cache/`. P1/X1 stay on `/cache/` and H2 stays on its root `ftp:///` route.
- Accept a fresh P2S user-canceled terminal report (`gcode_state: "FAILED"`, `fail_reason: 50348044` / `0x0300400C`, `print_error: 50348044` or `0`, and a named prior job) as ready for the next print or AMS slot edit while preserving HMS, fresh identity, nozzle/material, and terminal-job preflight checks ([bambu-printer-mcp#210](https://github.com/DMontgomery40/bambu-printer-mcp/issues/210), reported and verified on P2S by @lamadejs19). Other print errors, non-cancel `fail_reason` codes, non-`FAILED` states (including `PAUSE`), and models without hardware evidence remain blocked. Maintainer validation uses offline mocked-transport regressions; no maintainer physical A1 mini or P2S print is claimed.

## [1.2.87] – 2026-12-06

- Add real Counterpart app screenshots to the README showcase strip, the documentation site homepage, and [docs/COUNTERPART.md](./docs/COUNTERPART.md).
- Strip EXIF, GPS, and XMP metadata from all setup photos and documentation images in `docs/images/`.

## [1.2.86] – 2026-12-06

- Harden `counterpart_diagnostics` redaction for the remaining re-check variants (#121): decode HTML named entities (`&lt;`, `&gt;`, `&amp;`, `&quot;`, `&apos;`) and double-encoded (`%25xx` / `&amp;lt;`) held secrets, redact N-element secret tuples (`["BAMBU_TOKEN", "…", "scope"]`), match hyphenated name fields (`env-name`, `setting-name`) separator-agnostically, recognize timestamp-prefixed `Content-Disposition` multipart headers with a 200-line cap when no closing boundary is present, withhold bearer tokens wrapped across two or more unindented lines without swallowing following log lines, and reword the permanent plug-in/native-helper diagnostics note so it survives companion re-cleaning.
- Harden CAD purpose checks and add CI coverage (#120): measure maximum local penetration depth (in addition to average overlap thickness) so a deep post cannot hide inside a wide shallow contact, reject mirrored chiral parts in `use()` while accepting genuine rigid rotations, match multi-solid parts one solid at a time via exact bipartite matching so multi-bracket designs can move apart into their used spacing without losing chiral validation, and add a path-filtered `cad-purpose` GitHub Actions workflow running `tests/cad-purpose.test.mjs` against the pinned `build123d` runtime.
- Add [Counterpart and the standalone code-CAD engine](./docs/COUNTERPART.md) (plus README section and docs-site page) documenting the open-source Counterpart app, its zero-tracking network model, the standalone `build123d` CAD engine, prompts/cookbook, physics verification math, and real physical prints vs software-verified checks.

## [1.2.85] – 2026-12-06

- Bind configured environment credentials (`API_KEY`, `BAMBU_TOKEN`, `BAMBU_SERIAL`) to the configured default host (and configured port for HTTP printer backends) across tool calls, `printer://<host>/...` resource URIs, and internal status/file helpers, preventing per-call host overrides or URL-userinfo tricks from sending environment secrets to a caller-chosen host. Targeting another printer continues to work when its own credentials are passed explicitly; stock Bambu self-signed LAN TLS compatibility is preserved. Reported via static code review in [#132](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/132) by Dmitry Sergeev (@SergeevDmitry); verified with offline unit, loopback HTTP, and stdio MCP regressions without physical printer traffic.

## [1.2.84] – 2026-12-06

- Port `set_ams_slot` from [bambu-printer-mcp#191](https://github.com/DMontgomery40/bambu-printer-mcp/issues/191) / [#193](https://github.com/DMontgomery40/bambu-printer-mcp/pull/193) (contributed by Andrew Pond, @apond308): declare an AMS slot's or external spool's filament over LAN MQTT (`ams_filament_setting`) with `filament_profile` (resolved through `inherits`, including nested `BBL/filament` brand subdirectories) or explicit `tray_info_idx`/`tray_type`/`color`/temperatures, or `clear: true`. Refuses non-Bambu targets, X2D, and active jobs before sending; reads fresh reports back to report `applied`, `unchanged`, `mismatch`, or `unconfirmed`; and notes that manual declarations do not prove what is physically loaded. Maintainer validation uses offline unit and mocked-MQTT tests; dual-nozzle external spools remain untested on hardware.
- Normalize numeric MQTT `sequence_id` fields to strings in `StringSequenceBambuClient.publish` (covering unpatched `bambu-node` connect and `getStatus` `PushAllCommand` / `GetVersionCommand` frames) so P2S firmware 01.03.00.00 does not silently ignore them ([bambu-printer-mcp#182](https://github.com/DMontgomery40/bambu-printer-mcp/issues/182), reported by Rylan Davis, @RADavis03). Verified with offline client/payload regressions; no physical P2S test is claimed.
- Bind the official Bambu startup `M620.10 A0`/`A1` flush setup pair on X2D, H2D, H2D Pro, H2C, H2S and P2S to the initial filament loaded by the immediately following `M620 S<id>A`, instead of checking `T` (`flush_temperatures`) and `P` (`nozzle_temperature_initial_layer`) against every declared material. Multi-material jobs whose initial filament flushes above another declared filament's policy limit (such as PETG at 270 °C alongside a PLA support interface) now pass inspection. Binding applies once during startup before any filament selection or deposition, requires an identical `A0`/`A1` pair with only matching `M620.11` / balanced `M628 S1`–`M629` setup commands before `M620 S<id>A`, keeps both `T` and `P` checked against the hardware and initial-filament ceilings, and falls back to every declared material for other models or malformed/intervening commands. Ported from Bambu fork #184/#185 (credit Ryan `@milkyskies`). Validation uses offline regressions and installed Bambu Studio 02.08 templates; no physical print is claimed, and internal model safety coverage does not expand the public print model allowlist.
- Port the H2D chipless-nozzle `stat: 5` preflight fix from [bambu-printer-mcp#187](https://github.com/DMontgomery40/bambu-printer-mcp/issues/187): accept exact `stat: 5` (unreliable + unknown) with `sn: "N/A"` on freshly observed H2D alongside H2S, while retaining diameter, type, flow-variant, material and fresh identity checks. Models without hardware evidence (including H2D Pro, H2C, X2D and P1S), chipped unknown nozzles, abnormal states and non-exact stat values stay blocked. Thanks to @asafweis for the H2D firmware 01.03.00.00 report and diagnosis. Validation uses offline regressions; no physical printer operation is claimed, and internal safety coverage does not expand the public print model allowlist.
- Automatically pass `--ensure-on-bed` to Bambu Studio CLI when `scale` (other than 1), `rotate_x`, or `rotate_y` is requested and `ensure_on_bed` is not explicitly set, preventing empty-layer failures on downscales and silent below-bed truncation on upscales or tilts while honoring an explicit `ensure_on_bed: false`. Ports the fix prompted by Andrew Pond (@apond308) in Bambu fork #189; verified with offline CLI-argument regressions and isolated macOS Bambu Studio 02.08.02.61 slicing without physical printer actions.
- Export binary STL instead of ASCII STL in `saveSTL` and `extend_stl_base` (covering `lay_flat`, `scale_stl`, `rotate_stl`, `translate_stl`, `modify_stl_section`, `merge_vertices`, `center_model`, `extend_stl_base`, and OrcaSlicer's pre-transform helper), keeping intermediate meshes ~6× smaller. Ports the fix prompted by Andrew Pond (@apond308) in Bambu fork #190.
- Port the narrow A1 mini finished-idle `FAILED` recovery from bambu-printer-mcp#195 (reported and locally verified by Mykola, @kolyan94): accept an A1 mini retaining `gcode_state: "FAILED"` after a stopped job only when the fresh report explicitly shows `print_type: "idle"`, `print_error: 0`, an empty `hms` array, and a named prior job, while keeping active errors, non-empty HMS entries, identity conflicts, and other models blocked. Maintainer validation uses offline regressions; no maintainer physical printing is claimed.
- Resolve Bambu `get_printer_filaments` profiles via inherited `filament_id` and `compatible_printers` (including nested `BBL/filament` brand subdirectories) before falling back to name heuristics or uninstantiable `@base` profiles, preventing printers such as P1S 0.6 mm from receiving `@base` templates instead of shared family profiles like `PolyLite PETG @BBL X1C.json`. Port the fix prompted by Andrew Pond (@apond308) in bambu-printer-mcp#198; validation uses offline fixture regressions and installed Bambu Studio profile checks, and no physical print is claimed.
- Port the H2D canceled-job recovery and Bambu Studio startup `M620.17 T<0|1> S<target> L0` fallback from bambu-printer-mcp#200 (reported and locally verified on H2D firmware 01.03.00.00 with Bambu Studio 02.09.01.70 by [snorkleboy13](https://github.com/snorkleboy13)):
  - Accept a fresh H2D report retaining `gcode_state: "FAILED"` after a stopped job when `print_error: 0`, `fail_reason: 0300400C` (`50348044`), and a prior job name or file are reported, keeping HMS, identity, nozzle, material, and preflight job-binding checks intact while models without hardware evidence remain blocked.
  - Treat startup `M620.17 T<0|1> S<target> L0` on X2D, H2D, and H2D Pro like OrcaSlicer's `L-1` form before deposition when `plate_N.json` `filament_ids` excludes filament 0, checking `S` against the model hardware limit and every declared material without requiring a physical spool mapping for unused filament 0.
  - Maintainer validation uses offline regressions and installed Bambu Studio templates; no maintainer physical printing is claimed.

## [1.2.83] – 2026-12-02

- Update the locked WebSocket dependency to ws 8.23.1, including the automatic-pong memory-exhaustion fix for GHSA-37g9-w4hg-h9qr. Preserve printer adapters and safety gates; validation uses offline tests, loopback software and fresh package installation, not physical printers.

## [1.2.82] – 2026-12-01

- Read Blender Lab's JSON and structured `stdout` export receipts for both scene export and STL editing, preserving error handling, exact request/path checks, finite geometry validation and no-overwrite behavior. Port the fix prompted by @miserani in Bambu issue #177; fixture regressions cover quoted output paths, wrong receipts and errors after export. Actual Blender Lab 1.0.3 with isolated factory-settings Blender 5.0.1 verifies tool discovery, edit/export, unchanged scene state, no overwrite and propagated errors.
- Refresh MQTT.js to 5.17.0 for its secure-protocol and malformed-packet fixes, and cross-spawn to 7.1.2 for the Windows batch-file argument injection advisory GHSA-ghv9-86vm-4v8m. Keep the MCP SDK and bambu-node versions unchanged.
- Update optional sharp to 0.35.6 with its bundled libvips fixes; retain the existing Node/platform fallback. Dependency verification uses installed software and local test services, not physical printer actions.

- Inspect the Snapmaker U1's stock start G-code instead of refusing it. Every G-code from Snapmaker Orca's U1 profile failed `confirm_temperatures`, `upload_gcode` with `print=true` and `start_print` with "does not name its heater".
  - `SET_PURIFIER_MODE` is skipped like `SET_TEMPERATURE_FAN_TARGET`: its `DESIRE_TEMP` and `ALARM_TEMP` are chamber thresholds for the exhaust and circulation fans (Klipper `[purifier]` on the `cavity` sensor). The U1's only heaters are `heater_bed` and `extruder`–`extruder3`.
  - `M104`/`M109` accept the U1's extruder-map flag `A0`/`A1` (Snapmaker u1-klipper `extruder.py`). `A1`, the default, maps `T` through the slicer's filament mapping as before; `A0` names a physical toolhead, so its target must satisfy every declared material. Other `A` values reject.
  - `SM_PRINT_EXTRUDER_PREHEAT EXTRUDER=<n> TEMP=<t>` is a nozzle target: the stock macro runs `M104 S{TEMP} T{EXTRUDER} A0`, so it is checked like `A0`. Missing, non-literal or extra parameters reject.
  - `SM_PRINT_AUTO_FEED` and `SM_PRINT_FLOW_CALIBRATE` take `EXTRUDER=<n>` as a toolhead index; it is no longer reported as a 0–3 °C nozzle target. It must be a literal integer, and their other parameters are checked as before (a `FLOW_CALIBRATE` `TEMP` still rejects as an unnamed heater).
  - Evidence: offline regressions with the stock start lines, and a real Snapmaker Orca U1 G-code (PETG on T1 at 245/70 °C; the other toolheads preheated to 140 °C and switched off with `A0`) scanned offline. Contributor evidence includes the heater list, `[purifier]` settings and macro body read from a U1's Moonraker; maintainer review also checks pinned official Snapmaker source. No print was started.

## [1.2.81] – 2026-11-24

- Hash semicolons in model filenames correctly when reusing slices; keep ordered `--load-settings` and `--load-filaments` profile lists content-sensitive. Port d0ukan's Bambu fork #175 fix.
- Accept Studio 2.9.1/2.9.2's exact dual-nozzle `M104 T… S… N0 W|C` markers while retaining independent heater/material ceilings and rejecting malformed forms (Razorback16, Bambu fork #171).
- Send H2 project files to the FTPS root with the documented FTP URL and complete positional AMS/external-spool packet. List root files as `/<name>` and preserve that path in metadata lookup and remote starts; bare read/start names still mean `cache/<name>`. Bare H2 upload-only requests return a unique root name. Other printer backends and legacy routes retain their behavior.
- Port the exact H2C canceled-job and H2S chipless-nozzle `stat: 5` checks, preserving fresh identity, nozzle configuration and material checks. Bind terminal jobs across project/raw/FULU preflight so a changed job stops dispatch. Thanks to Razorback16 and Jan Jaap (@jappyjan) for the reports, fixes and hardware evidence.
- Validation uses offline regressions, mocked MQTT/FTPS/FULU transports and retained isolated official Studio/Orca output. No physical printer operation is claimed. The public print model allowlist stays at seven models; H2S/H2C internal safety coverage does not enable their public print routes. Native X2D and P3C/H3C device support remain outside this server's implemented routes.

## [1.2.80] – 2026-11-17

### Fixed

- A slice in two or more colours no longer goes through silently on a printer that can't feed them. Beta 8's DAD replay sliced a two-colour 3MF with declared colours for a P1S with no AMS: it succeeded with 85 filament changes and no warning, and would have been sent as a print that stops 85 times.
  - Every multi-colour slice from `slice_stl` carries `filament_feed`: the colours, the filament changes the slicer reports, and whether the printer can feed them.
  - The printer can feed its AMS trays, or without an AMS one external spool per nozzle, read from a fresh status report. A connected printer whose report's AMS block lists no unit (or reports `ams_exist_bits` of zero) has no AMS; a partial block without its unit list is unknown. Two external spools on a dual-nozzle printer without an AMS feed two colours only with each on its own nozzle, which isn't read here, so that slice is flagged rather than passed; likewise one colour more than the AMS holds on a dual-nozzle printer, which the other nozzle's external spool may feed. An AMS unit reported without its tray list counts as its kind holds (one for an AMS HT, four for an AMS). The model alone never decides it. Colours are counted per plate, the changes of every multi-colour plate are added up, and a slice with no filament change is never refused. The printer's report is the one its status read returns; whether that report is fresh rather than cached is not yet checked.
  - When the printer is known not to feed the colours, the slice is refused with the 1.1.97 shape: code `needs-more-filaments`, `filament_slots`, plus the new `filament_changes`, and a plain `slicer_report.message`. Example: "This prints in 2 colours. Your printer has no AMS, so it would stop 85 times for you to change filament. Print it in one colour instead, or print each colour as its own part."
  - `manual_filament_changes: true` returns the slice instead, for a person who will change filament by hand, and says how often it stops.
  - When the printer can't be asked (no credentials, unreachable, `use_printer_filaments: false`, or a printer type other than Bambu, which reports no multi-material unit), the slice succeeds, flagged, and its message gives the number of changes.
  - `fdm_multicolor` makes a copy in one colour by default on a printer that can't feed its colours, and the summary says why ("Your printer has no AMS, so it's one colour; ask for two colours if you'll change filament by hand"). `cad_design` and `fdm_slicing` point to it.
  - Tested with the DAD-shaped two-colour slice result (69.4 g + 43.8 g, 85 changes) on a stubbed P1S report with no AMS, one with an AMS, and no printer; nothing was sent to a printer.

## [1.2.79] – 2026-11-16

### Added

- `counterpart_part_meshes` (counterpart/1) writes one STL per printable part of any 3MF into a new folder inside `out_dir`. The 3MF can be a pass's, `counterpart_make_3mf`'s, `cad_run`'s `project_3mf`, or a designer's Bambu Studio, OrcaSlicer or plain 3MF.
  - It returns `units: "mm"`, `folder` and `parts: [{id, name, plate?, color?, filament?, painted?, stl_path, triangles, size_mm}]`.
  - Each STL is in the 3MF's build frame, with component transforms, build-item transforms and the model's unit applied, so the parts line up when drawn together.
  - `color` is the 3MF's own filament colour. A part beyond the read limits is listed in `skipped` with the reason.
  - One mesh placed twice as a component gives two parts. A mirrored placement keeps its surface facing out. A sub-file component that shares its root object's id is read as that component. One call writes at most 4 million triangles, checked while nested components are expanded; the rest go in `skipped`.
  - `list_3mf_plates` adds `components` to a part its object places more than once, and `parts_truncated` to a plate with more than 1000 parts. A plain 3MF's part names come from its objects' own names.
  - `counterpart_printer_info` advertises it as `capabilities.partMeshes`.
  - Tested with a hand-built two-plate project (sub-file components, a rotated copy, a modifier, a non-printable item, centimetre units) and with the DAD pass's own 3MF: two parts, read in under a second. Refs DMontgomery40/scan-to-make#691 and #845.
- `counterpart_make_3mf` takes an optional `parts[].color` (`#RRGGBB`), and so does `cad_run`'s `project_3mf().add_part(..., color=)` for a new project.
  - When every filament has one, the 3MF declares them in `project_settings.config` `filament_colour`, as Bambu Studio does. `slice_stl` and `counterpart_part_meshes` then read them back.
  - Without colours, the file is unchanged.
  - Sliced with Bambu Studio 02.08.02.61 on macOS for a P1S from the DAD pass's parts: two slots and plate G-code with one profile per slot, with one profile for both, and with no profiles given. The sliced file kept both colours. No printer was contacted.
- When a slice that worked warns of floating regions, `slice_stl` adds `next`, the stop rule: one targeted fix and one re-slice, then report it or slice with supports on.
  - The rule says that a separate body in mid-air, or a region on a feature that carries load or makes a fit, is not cosmetic.
  - For an STL the slicer did not turn or scale, it also adds `floating_regions`. Each region gives where it starts (`z` above the model's lowest point), how far it hangs (`depth_mm`), and the box of what hangs, in the STL's own x and y.
  - The slicer itself gives no location. These come from a sweep over the STL's surface for downward-facing low points above the plate. Each box covers the whole hanging surface up to where it joins the rest, whatever the facet order.
  - Tested on synthetic meshes and with a mocked slicer result. Refs DMontgomery40/scan-to-make#859.

- `measure_scan(scan)` in `cad_run` scripts measures a captured object once, before any design (scan-to-make #859; the DAD pass wrote two measuring scripts of its own).
  - It keeps the scan's main piece and removes the turntable or support it stands on (its plane fitted, even when tilted) and any floating pieces.
  - Removed pieces count nowhere in the size or profile, and the profile is the surface's own cross-section at each height, so a mesh of large triangles still has one.
  - It removes a support only when it is round and well wider than what stands on it. When it does, the result also gives `uncut_size_mm` and a note to check the photos, since the cut piece may be the object's own base. A lamp's own square base is kept.
  - It prints `scan_measure`: the object's size in its own frame (long side on x), its length and depth at ten heights, and what it removed. It saves `scan-measure.png`, the silhouettes from three sides with 10 mm ticks, and returns the object alone as a mesh.
  - `cad_design` tells the worker to design from it.
  - On the DAD pass's own scan (copied read-only from the capture), it finds the sign alone, 196 × 22.6 × 103.2 mm, without the 1° tilted turntable disc or the floating chunk, in under 3 seconds. A synthetic fixture is in the suite; the real scan runs only where `DAD_SCAN_MESH` points to it.

### Changed

- `blender_mcp_setup`'s answer for an unset Blender is a plain sentence a new tester can read: "Blender isn't connected to your printer software yet. Scan cleanup can use it once it is; printing never needs it." The settings it needs (`BLENDER_MCP_COMMAND`, `BLENDER_MCP_ARGS`) are in a new `settings` field. Refs DMontgomery40/scan-to-make#851.
- The design guidance builds early, in pieces (scan-to-make #859; one pass spent 42 minutes thinking before its first geometry).
  - `cad_design` asks for a rough but complete first `cad_run` within the first few turns, then one body or mechanism per run: never a whole multi-part script planned in one thought.
  - The steps before the first build (bought products, the cookbook example, the mechanism) are a sentence each. `PURPOSE` and the concept docstring start with the first build and grow with it; `use()` follows once the main bodies exist.
  - Every check still applies, as soon as the geometry it checks exists. `cad_run` calls go one at a time, because parallel calls only queue.
  - Colour parts come from the same run as the model (`project_3mf`), never from re-running the script once per colour.
  - `fdm_design`, `fdm_after_slice` and `fdm_slicing` add the slicer-warning stop rule. `fdm_multicolor` adds the one-run colour rule.

### Fixed

- A slice with more filament colours than filament slots now refuses with code `needs-more-filaments`, `filament_slots: {colours, slots}`, and a plain `slicer_report.message` a client can show.
  - Example: "This design is in 2 colours, but only 1 filament is available to print it. It needs a printer with an AMS loaded with 2 colours, or it can print in one colour."
  - Before, it gave only "2 filament colours were supplied for 1 filament slots" (the DAD pass, scan-to-make #858).
  - Tested with a mocked slicer, and with Bambu Studio 02.08.02.61 on macOS for the DAD pass's own call (a 3MF without declared colours, two colours, one filament). Nothing was sent to a printer.
  - A 3MF that declares its colours slices into one slot per colour even with a single filament profile. Whether that printer has an AMS for it is then a question at print time.
- `counterpart_printer_info` no longer waits on an unreachable printer (scan-to-make #815).
  - The printer gets `PRINTER_INFO_LIVE_MS` (default 10 s) to give its identity and live capabilities, and the answer is then as before, with `live: true`. Ten seconds is under the companion's 15 s timeout, and the companion keeps the answer it read at connect, so a slow but reachable printer still answers live.
  - Otherwise the answer comes from configuration alone, with `live: false`. Layers, pause and camera are then reported as not available rather than guessed.
  - Tested with a mock printer that accepts connections and never answers.
- `scan_touchup`'s `regions()` no longer raises `IndexError` when a colour region is one or two vertices on a coarse scan. That happened on the DAD sign at the defaults of 6 clusters and 3 mm². A synthetic regression fails before the fix. Refs DMontgomery40/scan-to-make#858.

## [1.2.78] – 2026-11-16

### Fixed

- Detect Fusion command-path hangs even when ping and the active-design read succeed. `fusion_mcp_status` runs a fresh no-op through the pinned add-in’s mutation handler within five seconds and reports `responsive`, `state` (`starting`, `ready`, `unresponsive`) and a plain `reason`. It uses Fusion’s own startup flag, closes failed sessions without replay and never opens or edits a document. Thanks to David Montgomery for [Bambu issue #167](https://github.com/DMontgomery40/bambu-printer-mcp/issues/167). Validated with isolated MCP fixtures and pinned add-in source, not live Fusion or physical printers.

## [1.2.77] – 2026-11-15

### Added

- A design's purpose is now data the code engine evaluates (scan-to-make #608). A `cad_run` script declares `PURPOSE` (what it is for, the bought product it follows, what it holds, what carries the load, where its user's eye is) and `use()`, which returns the part as used with `held:<name>` and `world:<name>` bodies. The inspection process compiles the purpose into requirements, adding those its words imply (a holder must name what it holds and mounts to; a vehicle takes 1.5 g jolts; a held screen faces the user), computes the force and moment at each mount from the geometry, and checks tape against 3M VHB's published stresses and that a resting part does not tip, lift or slide. It returns `purpose`, `ready` and `renders.use`. `final: true` is recorded only when the design is ready; otherwise `final_refused` gives the reasons. It fails closed where it cannot compute (tape on a contact that is not one flat patch, a mount declared `other` that carries a held body), still checks tape within a mix of mount kinds, holds the designer's numbers to floors (a held mass that fits the held body's size, at least a 1.5 N press, at most 25° off the user's eye for a screen), and needs each tape or rest surface to be a real slab rather than a block shaped to the part. Mesh mode and 3MF projects are unchanged. Three cookbook examples (`desk_edge_cable_holder`, `desk_clamp_hook`, `phone_stand`) carry a purpose and `use()`.
- `cad_run` takes `role` (`"design"` by default, `"check"` for a fit-check part or reference export) and records it on every receipt; a check run is never final and evaluates no purpose. Every valid run that is not final carries `draft_reasons`, plain sentences saying why, for a client that keeps the last valid run as a draft (scan-to-make #790). Receipts without `role` are design runs. Tested with build123d fixtures of the Nov 11 phone holder (a phone square to the cabin on a 30 mm taped strip is refused; the same phone aimed on a 60 mm pad is ready), a stand that tips, a mount not modelled and no purpose, and with a Sonnet-class capability test; nothing was printed or sliced.
- `counterpart_diagnostics` (counterpart/1) returns this server's own redacted diagnostics bundle for a tester's bug report, `{package, version, files: [{name, content, truncated}], notes}`, so a client's Export Diagnostics can include the MCP's logs without knowing their paths: the configured printer (kind, host, model, serial, connection; firmware is not read), its settings, slicer path and version (never by running the slicer), CAD runtime status, recent tool errors, this run's stderr (printer connection and Bambu MQTT messages), redacted as it is captured. The Bambu network plug-in and native helper logs are left out: other programs write them, and they can hold secrets this server cannot recognise. Redaction fails closed: the configured secrets and secret tool arguments go wherever they appear, also URL-encoded, JSON-escaped or base64 (and before a long line is cut); a logged object is redacted by key before it is written, and an object whose field names a secret loses its other values; JSON files are redacted by structure and stay valid; settings show values only for known non-secret settings; and any log line that names a secret, in any spelling or encoding, is withheld whole with the lines that continue it, keeping its time and level. Serial numbers, error codes, firmware versions and whether a secret is set stay. Names, contents and notes never exceed `max_bytes` (default 4 MiB, at most 8 MiB); a missing file is a note. `counterpart_printer_info` advertises it as `capabilities.diagnostics`. Contacts no printer; tested with mocked logs and no printer. Ported from bambu-printer-mcp, sharing `src/counterpart/diagnostics.ts` verbatim. Refs DMontgomery40/scan-to-make#799.

### Fixed

- `cad_run`'s purpose check fails a held body that sits inside the part (more than 1 mm³ and 0.5 mm deep, or more than half of the body) rather than on it, and a part in `use()` that has `build()`'s volume but not its shape (surface area and principal moments of inertia, within 2%).

## [1.2.76] – 2026-11-12

### Added

- `cad_run` writes a multi-part, multi-colour 3MF project when a design script returns `project_3mf()`: a new project (parts with names and filaments, grouped into objects, on plates laid out as Bambu Studio lays them out) or an edit of a declared input 3MF (add a part to an object, replace a part's mesh, rename or recolour a part) that copies every file it does not change byte for byte, so the designer's print settings, painting and plates stay. Replacing a mesh that other objects share gives the edited object its own copy, so the others keep the original. The run's checks see each object's parts fused into one body, as a new solid project's STEP does, so touching colour parts pass and a part with a hole still fails. The sandbox only meshes the parts; the MCP writes the 3MF with `counterpart_make_3mf`'s writer and escaped names, and returns `three_mf` with the file read back per plate. A real `cad_run` on Linux edited Bambu Studio 02.08.02.61's two-plate, three-filament project and made a new two-plate project, both read back with their parts and colours; neither has been opened in Bambu Studio's GUI, sliced or printed (no profile tree on the test machine). Refs DMontgomery40/scan-to-make#642.
- `list_3mf_plates` reports each plate's root `build_items` (0-based) and `parts` (`object_id`, `path` when the mesh is in another model part, `build_object_id`, `name`, 1-based `filament`, `painted: true` for slicer painting), so a client draws each plate and each part in its own colour from the open 3MF standard alone. Additive to `counterpart/1`. Refs DMontgomery40/scan-to-make#645.
- `counterpart_make_3mf` (counterpart/1), ported from bambu-printer-mcp with the same contract: it combines separately exported STL parts into one new 3MF assembly for multi-colour printing. The parts keep their relative positions and each prints with its own filament number (default: part order); the assembly is centred on the `BAMBU_MODEL` bed, else a 256 mm bed. It refuses existing files, missing directories, unknown arguments and invalid meshes, and never overwrites. Declares an outputSchema; its errors are text only. Covered by unit tests on generated STLs and an MCP stdio call; the written 3MF has not been sliced or printed from this server. Refs DMontgomery40/scan-to-make#643.
- `list_3mf_plate_objects`, ported from bambu-printer-mcp: lists a sliced plate's skippable object copies with their `identify_id` from `slice_info.config`, name, `skipped` state and `labelObjectEnabled`, plus first-layer area and box where the name is unique. Read-only. Tested against the existing Bambu Studio GUI and 02.08.02.61 CLI fixtures; no printer is contacted. Refs DMontgomery40/scan-to-make#643.

### Fixed

- Refuse CAD inspection of imported 3MF projects with negative volumes until subtraction is supported, rather than return an uncut inspection STL that differs from the preserved project. A real Python fixture reproduces the 1000 mm³ uncut body before the fix and verifies a clear refusal with no inspection output afterwards; no printer contact.

- Refuse CAD inspection of nested or empty component assemblies instead of silently dropping an unselected assembly from the inspection STL and renders. A Python regression checks refusal before output; archive-writer preservation of shared nested references remains covered separately.

## [1.2.75] – 2026-11-12

### Added

- `counterpart_self_check` (counterpart/1) reports whether this install's own runtime dependencies loaded: one check per dependency in `package.json`, with the installed version (an exact pin, `^` or `~` range must be met; any other form fails as one the check cannot judge), and one that the global Web Crypto API is present. `sharp`, an optional dependency, is marked `optional` and does not make `ok` false. It loads modules from the server's own install and contacts no printer. The packed-tarball check runs it against the installed package. bambu-printer-mcp returns the same shape (Counterpart #644).
- `package.json` has a `counterpart` field, readable with `npm view mcp-3d-printer-server counterpart` before downloading: `contract` (`counterpart/1`), one sentence of `notes` about the release, and `autoUpdate`, which a release sets to false to opt out of the app's automatic update. The MCP `initialize` version stays the package version, now also covered by the counterpart tests (Counterpart #644).
- `counterpart_printer_info` returns `printer.displayName` for a Bambu printer: the model with its maker as Bambu names it ("Bambu Lab P1S"), from the serial's prefix, else the reported model, so a client shows it as given. bambu-node's own model reads the A1 and A1 mini prefixes the other way round, so the prefix comes first. Other firmware does not report its maker, and their printers have no `displayName` (Counterpart #698).

### Fixed

- At the start of a Bambu print, `counterpart_print_progress` could read the previous job's last layer against the new job's layer count ("315/150") for one poll, because a P1/A1 printer's first pushes for the new job carry its name and layer count before its layer number. A report that names a different job (name, file or task id), prepares after any end, or runs after a finished or idle job now leaves out the previous job's layer, percentage and remaining time until the printer reports the new job's own; bambu-printer-mcp reports the same. A job running again straight after FAILED is that job resuming, and a revised layer count is the same job, so neither loses its progress. Empty values and LAN's task id "0" name no job. Checked with bambu-node's own parser fed recorded-style pushes, no printer connection (Counterpart #702).

## [1.2.74] – 2026-11-12

### Added

- Seven more cookbook examples for everyday requests a design worker had nothing close to (scan-to-make #734): `desk_clamp_hook` (a rounded S-frame headphone hook that clamps an 18 to 30 mm desk with a printed thumbscrew), `desk_edge_cable_holder` (a five-slot stick-on cable rail with sprung arms), `drawer_divider` (slotted strips that cross in half-laps, sized from the drawer), `organizer_tray` (a tapered bin with round corners and a scooped floor), `plant_pot` (a revolved pot with a ribbed saucer), `shelf_bracket` (a 6 x 8 in bracket with a curved brace) and `broom_grip` (a one-screw spring clip for a handle). Each builds valid through `cad_run` in the confined runtime on Linux, and its renders were looked at and judged against the bought product it cites; none has been printed. The cookbook now holds nineteen.
- Every cookbook example has a "Use for:" line naming the requests it suits. `cad_examples` returns it as `use_for` in the list and in each record, and `cad_design` lists the cookbook by it (about 2.5 KB for the nineteen), so a worker chooses by purpose.
- `cad_run` returns `next`, beside the render paths: read the perspective view before the next change, and say what it shows is wrong against what is being made.
- `cad_run` returns `printed`: whatever the script wrote with `print()`, up to 4000 characters (`build.log` keeps the rest). A design can report a number it computed, such as a spring's strain, without making a run fail to read it. It is the script's own words, not a measurement by the engine. `broom_grip` and `desk_edge_cable_holder` print their arm strain this way.

### Changed

- `cad_design` starts a new design from the product, in order: name two or three products a person would buy and say which the design follows; choose from the cookbook by purpose and read the example whose use is nearest; only then choose the mechanism. The concept, with the product it is modelled on, goes in the script's opening docstring, as in the cookbook, so the choice can be seen. In a test with Sonnet 5.5 the worker chose a clamp and a screw first and never listed the cookbook, and built a bracket with the mechanism bolted on.
- `cad_design` requires a look after every run: read the perspective view before the next `cad_run` or any other change, and before the final run list what the views show is wrong against the named product.
- `cad_check_fit` waits for the engine's execution slot up to its `timeout_ms`, as `cad_run` does, and returns `queue_wait_ms`. It refused with `cad-operation-busy` whenever another CAD operation was running, so a worker that sent four checks at once lost three. A wait that outlasts the timeout ends with `cad-queue-timeout`; `cad-operation-busy` is no longer returned.

### Fixed

- `cad_run` no longer reports a printed screw in its nut as touching. The exact B-rep distance could call a shaft in its threaded hole "inside" the other solid and return 0 where the tessellations were apart and the solids shared no volume (`desk_clamp_hook` clamped at a 31 mm opening, 0.28 mm clear). In that case the surfaces are measured instead. Real contact and real overlap still read 0.

- Preserve the direct route's enabled bed-leveling fallback when Studio resolves to an automatic mode the packet cannot transmit; keep explicit on/off choices and expose resolved versus transmitted values. Cover H2D defaults and overrides with network-blocked payload tests.

- Align direct P1S calibration booleans with the shared Studio option resolver, preserve explicit choices, and report requested/resolved/transmitted options and unsupported overrides without guessing SDK wire fields. Payload regressions use fake transports with network blocked; this parity work does not establish a cure for scan-to-make #605 or physical print success.

## [1.2.73] – 2026-11-12

### Added

- Request client vision assessment at the first layer and ten-layer checkpoints, return saved JPEGs as standard MCP images with selected sliced footprint evidence, and persist hash-bound observations through `counterpart_print_assess`. A clear empty footprint reports `suspect_no_extrusion` without requiring a baseline; dark/occluded/unknown evidence stays unknown. Surface the stored warning separately from firmware FINISH and through structured progress problems. Retain no-extrusion warnings across unknown checkpoints and restarts until a later clear visible-footprint present observation at a higher layer supersedes them; keep the warning first among progress problems. Give the phone a layer-specific message and a distinct finished-but-empty message; request each crossed ten-layer milestone even after an unknown first-layer assessment. Bind current evidence to hashed execution IDs and observed ended-to-active boundaries so same-filename reprints cannot inherit it; archived evidence stays readable. Retain at most 32 bounded JPEGs and 64 KiB of observations per job; retrieve at most four images at once. Real empty-first-layer and lowered-bed fixtures replay the maintainer-confirmed observation at the client-worker boundary; no embedded image model, real printer controls or installed-client warning loop is claimed. Refs DMontgomery40/scan-to-make#630.

- Keep bounded persistent per-job flight records through `counterpart_print_record`: inspected dispatch hashes and mappings, allowlisted report changes, selected-plate expected layer geometry (including full-circle and partial XY arcs), and bounded first-layer/periodic camera frames. Firmware FINISH remains separate from physical evidence. Calibrated client frame measurements can report consistent height or suspected no-growth; absent, stale, occluded or uncalibrated evidence stays unknown. Recording adds no status polling, model calls or automatic printer controls. Only actual Bambu report callbacks refresh camera-evidence eligibility; reading cached display status does not. Validated with offline replay, schema/stdio and mocked transport tests only; real hardware and physical-success acceptance remain unverified. Refs DMontgomery40/scan-to-make#628 and DMontgomery40/scan-to-make#630.

### Fixed

- Escape XML attribute values in 3MF metadata, including Studio CLI object compatibility lists with quoted names. Normalize malformed single-line metadata before cache/publication of the slice, preserve geometry and G-code, and reject unexpected malformed metadata. Cover every XML part of produced archives and quoted/ampersand names; validate with offline fixtures and Studio loading only, without printer contact. Refs DMontgomery40/scan-to-make#737.

## [1.2.72] – 2026-11-12

### Added

- `cad_examples`: the code engine's cookbook, twelve worked build123d designs from a cable clip to a trigger capo, each modelled on a bought product with its concept, the published sizes it used and its script. It lists them, or returns one by name. `cad_design` names each in one line (about 2 KB for the twelve), so a design worker reads the script that works like its request instead of every script riding in the prompt. Every example builds valid through `cad_run` on Linux (Ubuntu 26.04); none has been printed.
- `cad_run` returns a perspective view (`renders.perspective`): three-quarter, from the front right and above, depth-buffered, smooth-shaded across facets that meet within 40 degrees, outlined at steps and creases. The contact sheet shows it large beside the six orthographic views (2668 x 1602). It adds about 0.3 to 1 s to a run and holds the inspection process to about 0.6 GB at its peak.
- `design_guidance`: the on-demand guidance (`fdm_fit`, `fdm_flexures`, `fdm_assembly`, `fdm_multicolor`, `fdm_after_slice`, `fdm_capability`) as a read-only tool, for a design worker that is given tools but not prompts or resources.
- `cad_run` checks that a solid result's STEP holds at least one solid body (`checks.step_solids`). A sketch rounded by growing and shrinking it with `offset()` built a solid whose STEP came back as bare shells with `valid: true` and `solid_count: 0`.

### Changed

- `cad_design` puts form first: write the concept (the bought product, its mechanism, the load path, the print orientation) before geometry; build the product's shape with loft, sweep, revolve and fillet rather than a profile pushed up; extrude a flat profile only for a real plate or lever or an in-plane mechanism, and say that reason. It names the cookbook's patterns, records what the cookbook taught about the engine (several bodies as `Compound([a, b])` with a real gap, chamfer where a fillet fails, no grow-and-shrink rounding), and says to judge the form from the perspective view first.
- `fdm_design` asks for the concept in writing before any geometry and gives the product's form the same standing as its function: curves where hands and objects touch, no reduction to a flat profile or a box with holes, a flat in-plane layout only for the element that needs it. It tells a worker without attached prompts to read `fdm_fit` and `fdm_flexures` with `design_guidance` when they apply.

### Fixed

- An update that changes only the code engine's own files no longer leaves it "not set up" until someone runs setup again (scan-to-make #609). When the installed runtime still matches `requirements.lock` exactly with the same interpreter, `cad_status`, `cad_setup` without `install`, and the first `cad_run` or `cad_check_fit` re-run setup's confined build, STL and STEP round trip by themselves (it imports the runtime's libraries inside the confinement; the separate unconfined import check is setup's alone), with nothing installed or downloaded. Then they report ready with `reverified`. Markers from earlier versions qualify by the exact package match; newer markers also record the lock's hash and the interpreter, and a change to either still needs `cad_setup` with `install: true`. A failed re-check is reported once rather than retried on every status read. A call that finds any other CAD operation holding the engine (often the same re-check from another process) waits up to 25 s and tries again, then reports not ready with "ask again shortly" rather than a failure. Tested with a stubbed runtime and confinement, and on a real pinned runtime verified by the previous engine.
- `cad_setup` on Linux with bubblewrap 0.11 (Ubuntu 26.04) failed with "CAD confinement did not reject write": bubblewrap makes the folders above each bind on its own root tmpfs, which was writable inside the sandbox (never on the host). The sandbox's root is now remounted read-only, and the forbidden-write proof accepts a read-only-filesystem refusal.

## [1.2.71] – 2026-11-11

### Added

- `cad_run` measures the bodies of a solid result: the closest approach between every pair of solids in the exported STEP (screened on tessellations with Manifold's `min_gap`, then measured exactly on the B-rep for every pair the screen cannot clear, its window widened by the tessellation's chord sag so curved faces are not cleared by the screen; at most 32 exact measurements, the rest reported as screened), touching or overlapping pairs, pairs under a print-in-place clearance (a literal `P["print_in_place_clearance_mm"]`, else 0.3 mm from Prusa's "at least 0.3 mm" for movable parts; `P["print_in_place"] = False` holds bodies shown assembled to touching only), solids below the print plate (Z = 0 of the exported frame) or above it with no solid directly under their first layer that reaches it (a lid resting over a box is supported; a neighbour beside one is not), and, when `build()` returns `Compound(children=[...])` with a label on each body, any labelled body that is not exactly one solid, so a piece cut off one body cannot hide behind two bodies fused into one in `solid_count`. The result adds `bodies`, `problems`, `checked` and `not_checked`; `valid` keeps its meaning (the exported geometry is sound) and the result now says what that does not establish: fit, strength, motion and printing, and, for unlabelled multi-solid results, which solids are meant to be separate. Problems list up to eight of each kind and count the rest; a pair that cannot be measured is reported without discarding the others. Regression fixtures rebuild the print-in-place failures of the 2026-11-11 design council in build123d (fused and too-close links, a severed frame with its pawl fused to the wheel at a correct solid count, discs starting 1.6 mm up), each of which passed as `valid: true` before, plus curved pairs under the clearance (two R50 balls at 0.28 mm, pins at 0.25 mm, a pin in a hole at 0.15 mm), solids floating above or reaching below the plate, and the exact-measurement cap. Passing designs add 0.01 to 0.4 s to inspection. Checked with `tests/cad-bodies.test.mjs` against the pinned CAD runtime; no printer contacted.
- `scan_touchup()` in mesh-mode `build()`: cleans a textured capture (loose pieces, spikes, holes), refines it without shrinking, lists its colour regions with a labelled picture, flattens chosen regions, seats beads, lays cords along a region's curve, cuts a flat seat and adds the normal map's measured relief; opt-in `texture_relief()` raises a textile's stitch pattern from the colour texture, filtering each UV island on its own so atlas neighbours cannot raise ridges. The normal map's relief is integrated per UV island, so it never crosses the atlas gap to a neighbouring island, and uses one median texel size, so it assumes the capture's even texel density. Tested on a synthetic textured sphere; one real capture checked by eye against photos. No printer was involved.

## [1.2.70] – 2026-11-11

### Changed

- `fdm_design` starts a design from the product before any mechanism: establish what every working bought or published version of the thing has (a car phone holder turns and tilts to face the driver; a mount's base is sized by the moment of what it holds; an adhesive mount uses a full pad of the tape's grade, not a strip, on a surface the tape suits), keep all of it, and say what a design that leaves out a feature they all have lost and why that is acceptable for this person. "Consider a compliant mechanism first" is now scoped, in `fdm_design` and `fdm_flexures`, to the element that grips, clips, springs or latches: it is never a reason to make the whole product one piece or to drop a joint, adjustment or base the bought versions have. Connections (tape, screws, a snap) are judged against products that demonstrably work: a check that fails a bought product that holds for years is wrong, and is corrected before it is applied to the design. Prompt text only; checked with the design-guidance tests; no printer contacted.

## [1.2.69] – 2026-11-11

### Changed

- `fdm_design` says when and how a design agent researches before designing or asking: whenever the request names something that exists outside the person's hands (a product, a vehicle and year, a case, a standard part, a mounting place) or a decision turns on a fact about the world; six short steps (list the deciding facts, search each by exact name and generation, read the page not the snippet, rephrase before writing "not found", keep each value with its source, design around what stays unknown) sized to take a few minutes with any model that has web tools; and never to ask the person for what a search answers. Prompt text only; checked with the design-guidance tests; no printer contacted.

## [1.2.68] – 2026-11-11

### Fixed

- The fit guidance (`fdm_fit`, `guidance://fdm/fit-by-function`) derives a pocket's corners by offsetting the object's outline by the clearance. It used to say "at least the object's own radius", and a rounder pocket corner cuts into the object's corner even when the flats clear. Prompt text only; checked with the design-guidance tests; no printer contacted.

## [1.2.67] – 2026-11-11

### Added

- Serves two new design prompts and strengthens the everyday guidance. `fdm_fit` (also the resource `guidance://fdm/fit-by-function`) tells a design agent to choose each fit by what the interface has to do, never one clearance for every interface, keeping the object's size and uncertainty, the print correction, and the fit apart, with cited starting clearances and mechanisms that absorb uncertainty. `fdm_flexures` covers parts that flex, grip, snap, clip, spring, or hold something: compliant architectures, strain chosen by duty (once, daily, held bent), material and layer direction as planning bands, bite at the forced opening, heat and creep, and ease of use as a check equal to the hold (where the fingers go, the force to open, one-handed loading). `fdm_design` now carries the same judgement in short form for every task, including looking up published dimensions before asking, treating an unedited prefilled size as no measurement, designing to a cased product's size rather than the bare product's, fitting an object in its stiffest and largest state, treating printed screws at hand sizes as an ordinary choice with threads kept out of the main load path, and stating "prints without supports", "holds", or "fits" only with the engine check or slice number. `fdm_assembly`, `fdm_after_slice` and `cad_design` gain the matching fastener, review and parameter rules. The server's `instructions` say when to add each prompt. Supersedes the fit-by-function resource drafts by serving the fit text as a prompt as well, so prompt-only design workers read it. Validated with the design-guidance and CAD protocol tests against mocked transports; no printer contacted and no physical fit or print claimed. Prompt text only; no tool, slicing, or print behavior changes.

## [1.2.66] – 2026-11-10

### Fixed

- Allow a full-size Bambu A1 to start a checked job after a stopped job reports `FAILED`, `print_type: idle`, zero print error, empty HMS and a named prior job. Port Rowan McMahon’s [A1 recovery contribution](https://github.com/DMontgomery40/bambu-printer-mcp/pull/133); retain fresh identity/nozzle checks and rejection of incomplete reports, active jobs and other models. Validated with mocked status regressions; A1 firmware evidence comes from the contributor, with no new physical test.
- Update Axios to 1.21.1 and basic-ftp to 6.2.6, including their upstream redirect-header and directory-download fixes. Keep bambu-node pinned.

## [1.2.65] – 2026-11-10

### Fixed

- Bambu Studio no longer hangs until `SLICER_TIMEOUT_MS` on a Mac where it once crashed. OrcaSlicer and FULU's OrcaSlicer-bambulab launch the same way and get the same change. The CLI opens a hidden window to draw plate thumbnails, which starts AppKit. When the person's crash history (`~/Library/Application Support/CrashReporter/BambuStudio_<hardware UUID>.plist`) dates a crash inside the app's last window restoration, AppKit raises its modal "reopen windows?" alert. The slicer then waits at 0% CPU, and every slice waited with it; stopping it never answered the alert. On macOS each Bambu-compatible slice now runs with a fresh, empty `CFFIXED_USER_HOME` of its own under `TEMP_DIR`, removed afterwards, so AppKit finds no crash history. The CLI reads its profiles from its own bundle or from the files this server passes, and sets no data folder without `--datadir` (Bambu Studio 02.08.02.61 `src/BambuStudio.cpp`), so slices are unchanged. With Bambu Studio 02.08.02.61 on macOS 27.2, `plate_1.gcode` was byte-identical between current main launched in a fresh private home and this build, for the same model (57m 47s, 40.78 g). Real-home launches were not compared (they can raise the alert). That the private home changes nothing else rests on the source above and on what was observed: AppKit created only `Library/Application Support/CrashReporter` in it, while preferences (cfprefsd ignores `CFFIXED_USER_HOME`), `HOME`, `TMPDIR` and the saved window state stay the person's own. A home seeded with that crash history hung current main at 0% CPU in `NSAlert runModal` and sliced on this build in 1.6 s. OrcaSlicer's results were not compared: the installed OrcaSlicer 2.4.0-dev crashed on every slice, before and after. Linux and Windows launches are unchanged.
- `npm test` runs the suite through `scripts/test-with-temp-guard.mjs` again, as 1.2.61 introduced it, so a suite that leaves temporary directories behind fails. A merge of the version files in 1.2.62 put back the old `test` script, so 1.2.62 to 1.2.64 shipped without the guard in the test script. The published code was unaffected: the package doesn't run its test script, and the guard was never part of the package. Test infrastructure only; checked by running `npm test` through the guard.

### Added

- On macOS, a Bambu-compatible slicer that uses no CPU and writes nothing for `SLICER_STALL_SECONDS` (default 20; 0 turns it off) is stopped and reported with the stable `structuredContent.code` `slicer-waiting-on-dialog`, instead of after `SLICER_TIMEOUT_MS`. The message says to open the slicer once, answer what it shows and slice again; nothing is sent to the printer. It carries no `slicer_report`, because it is no verdict on the model.

## [1.2.64] – 2026-11-10

### Added

- Report CAD installation estimates/measured bytes and coded refusals; queue runs within their own deadlines, retain protected final-result validation records, reuse content-hash input bundles, and reveal preview openings with depth/feature edges. Clarify scan-reference scope and measured-interface precedence. Validated through confined headless fixtures; no physical fit/print or app update.

- Add optional confined code-CAD parity with bambu-printer-mcp: cad_status/setup/run/check_fit, cad_design and cad/1, pinned CAD/mesh libraries, protected scan inputs and explicit millimetre/Z-up preparation, independent checks and six renders. CAD_ENABLED=0 hides the family; setup installs only on request and requires internal ownership-enabled macOS storage without re-signing. Validated with stubbed printer transports and headless CAD; no physical print or installed Counterpart update.

## [1.2.63] – 2026-11-10

### Added

- `counterpart_setup_fields` says for each printer kind whether `camera_snapshot` reads its camera with only the settings the fields write (`cameraSnapshot`), as bambu-printer-mcp does. It is `false` for every kind here. For Bambu, `camera_snapshot` on this server reads only a `PRINTER_CAMERA_SNAPSHOT_URL`, which no setup field writes; bambu-printer-mcp reads the printer's own camera. For the other kinds a webcam is an add-on found through the printer's own settings once the server runs (`counterpart_printer_info` reports it), not from these fields. A client such as Counterpart can then ask for a camera picture in its setup check only where the MCP says it can, instead of deciding by the printer type's name. Every kind declares it; a client reads it missing as an older server. Checked with the setup-fields tests; no printer contacted.

## [1.2.62] – 2026-11-10

### Fixed

- Report `printOutcome` in `print_3mf`, `upload_gcode` and `process_and_print_stl` errors (`counterpart/1`): `not-sent` before any print command, `unknown` after a possible dispatch, or `rejected` when the printer refuses it. Fresh MQTT report timeouts no longer make clients guess whether printing started. Request-local tracking covers direct MQTT, FULU and all non-Bambu upload/start boundaries without matching error wording. Verified with mocked transports; no physical print started.

## [1.2.61] – 2026-11-10

### Fixed

- Track checked print snapshots from allocation so server shutdown also removes in-flight copies whose operation has not returned. Verified with an exiting child process and mocked native shutdown; no printer contacted.

- Remove test fixture directories at file teardown even after failures or early returns, and run the full Node test suite in a private temporary directory that fails on leftovers. Regression checks cover clean, leaking and failing suites; printer transports are mocked and no printer is contacted.
- Remove the server-owned temporary output directory on exit while retaining caller-specified `TEMP_DIR` contents, matching the Bambu fork. Checked through local stdio and HTTP server shutdown tests.
- On Node 18, an HTTP (`streamable-http`) server with a connected client now finishes its SIGTERM/SIGINT shutdown. Node 18's `close()` waits for clients' keep-alive connections (Node 19 and later close idle ones itself), so the server never exited, and a supervisor's later SIGKILL skipped the exit cleanup and left its temporary folder behind. Shutdown now closes the remaining connections. Found by the suite's leftover check in Node 18 CI (five leaked server folders and two timed-out shutdown tests), and checked locally with Node 18.20.8 and 22.

## [1.2.60] – 2026-11-08

### Fixed

- Drain FULU events after a polling sleep crosses the delivery deadline so a queued printer reply is read before disconnecting. Validated with mocked hosts under CPU load; no physical printer was used.

## [1.2.59] – 2026-11-08

### Fixed

- Bambu inspection accepts OrcaSlicer 2.5 dual-nozzle singleton `nozzle_volume_type` only when the selected plate declares both physical extruders and matching variants. Conflicting aliases and incomplete selections still reject, and independent hardware/material temperature limits remain enforced. Verified with synthetic X2D, H2C and H2D archives; no printer contacted.
- `print_3mf` delivers queued upload progress, including the final 100%, before returning its result. Notification failures log to stderr and do not fail the print. Verified through the public MCP handler with mocked dispatch and delayed/failing notifications; no printer contacted.

## [1.2.58] – 2026-11-07

### Fixed

- A large Bambu `print_3mf` upload no longer fails with "Timeout (data socket)" when a P1S's SD card pauses mid-file. The upload now waits up to 120 s for the printer to take more data. FTP commands keep their 15 s limit, so a printer that has really stopped is still reported. With bambu-printer-mcp on Nov 6, an 18.4 MB plate stopped at 13,287,424 bytes for more than 15 s; this server used the same 15 s limit. Checked with a local FTP server that pauses for twice the command timeout partway through a 12 MB file; no printer contacted by this server's tests.

### Added

- Bambu `print_3mf` reports its LAN upload as MCP progress (counterpart/1) when the call has a progress token: `progress` is bytes sent, `total` the file's bytes, and `_meta["counterpart/stage"]` is `"upload"`, at most once per whole percent, as bambu-printer-mcp does. Checked with unit tests and a local FTP server.

## [1.2.57] – 2026-11-06

### Changed

- When the upload of a `print_3mf` job fails, the error carries `code: "printer-upload-failed"` (counterpart/1), as bambu-printer-mcp 1.1.74 does: the file didn't reach the printer and no print command was sent, so a client knows the print did not start. Counterpart had reported such a failure as "could not confirm a print start". This server's upload already streams the file from disk, so it doesn't have bambu-printer-mcp 1.1.73's single-write upload timeout. Checked with the dispatch tests; no printer contacted.

## [1.2.56] – 2026-11-06

### Added

- `fusion_mcp_status` reports `activeDesign` when Fusion is connected: whether a design is open, read from the Fusion360MCP add-in itself. It calls the add-in's read-only `get_design_type`, which reads the active document's Design product the way every design command does (`_design()`, `addon/server/command_handler.py:310-332` and `:3555-3563` at the pinned `86a3016a5a5b`). Success means a design is open. The add-in's own error kind `NO_ACTIVE_DESIGN` (`addon/server/hints.py:17-19`, rendered as `**get_design_type** ERROR (NO_ACTIVE_DESIGN)` by `src/fusion360_mcp/server.py:122`) means none is: Fusion is on its Home tab, and the pinned add-in refuses every design command, `fusion_mcp_new_design` included, until one is open (faust issue #12). Any other answer leaves `activeDesign` out (unknown). Clients such as Counterpart read this field instead of matching Fusion's error wording. Checked with the bridge's fake Fusion MCP: an open design, no design, another error, and the add-in not answering. Not run against a live Fusion.

## [1.2.55] – 2026-11-06

### Added

- `counterpart_setup_fields` marks OctoPrint's address field `input: "url"`: it takes a host name or address, or an http or https URL with a path (OctoPrint behind HTTPS or a reverse proxy at a sub-path, which `PRINTER_HOST` accepts since 1.2.51). A client accepts a URL there and writes it as typed; other kinds' host fields take a host name or address only. Checked with the setup-fields tests; no printer contacted.

## [1.2.54] – 2026-11-06

### Fixed

- `list_3mf_plates` no longer leaves out a painted filament when a part's mesh is too large to read. A mesh over 64 MiB, or past 256 MiB read in total, used to be taken as unpainted, so a filament painted on it could go unlisted. Such a plate now lists every filament the project declares and says `filaments_complete: false`, so a client offers a spare row rather than miss one that prints. Every other plate says `filaments_complete: true`. A sliced plate is unaffected, even when it shares the unread mesh with an unsliced plate, because Studio's own `plate_N.json` names its filaments. Checked with unit tests for the one-file and the total limit.

## [1.2.53] – 2026-11-06

### Fixed

- `list_3mf_plates` gives each plate its `filaments`: the project filaments that plate prints with, and only those, with each one's colour, material, filament id and the first part using it (counterpart/1). Clients asked people to choose spools for every filament any plate used: on the Kass 3D scan rig's Screws plate, which prints only filament 3, Counterpart also asked for filaments 1 and 2 from other plates. A sliced plate uses Studio's own `plate_N.json` `filament_ids`. An unsliced plate is worked out as Bambu Studio's CLI does (`PartPlate::get_extruders_under_cli`, `PartPlate.cpp:1298-1420`; `ModelVolume::get_extruders`, `Model.cpp:3357-3412`): each part's filament, its painted facets, including meshes a component keeps in the root model (a component without `p:path`, `bbs_3mf.cpp:4131-4148`) (decoded as `TriangleSelector::deserialize` reads them, `TriangleSelector.cpp:2111-2139`), feature filaments, support and raft filaments, layer ranges and the plate's tool changes. A mixed filament counts as the filaments it mixes (`PartPlate.cpp:1437-1449`). Feature filaments and support follow what the slice applies rather than Studio's plate list where the two differ: a part that names no extruder prints with the project's wall, sparse and solid infill filaments, a part's or object's feature filament counts whether or not `separate_filaments_for_features` is set (`PrintObject.cpp:3105-3150`; libslic3r never reads that key), and support and raft resolve one setting at a time, the object's own else the project's (`PrintObject.cpp:3052-3063`), with support filament 0 following the object (`Print.cpp:490-501`). Negative parts, support blockers and enforcers, copies that aren't printable (checked per copy, as each build item carries its own flag: `bbs_3mf.cpp:4183-4185`, `PartPlate.cpp:1311-1322`) and other plates don't count; a mesh too large to read is taken as unpainted rather than failing the listing. Checked against two projects written by Bambu Studio 02.08.02.61's CLI on a Mac (two plates, three filaments; sliced and unsliced give the same answer as Studio's own slice) and the scan rig's metadata.
- `print_3mf` sends a tray only for the filaments the plate prints and -1 for every other project filament, on the LAN and plug-in routes, as Bambu Studio does (`SelectMachineDialog::get_ams_mapping_result`, `SelectMachine.cpp:1463-1500`). A caller's project-level `ams_mapping` with trays for unused filaments was sent as it was. Checked with unit tests; no printer contacted.

## [1.2.52] – 2026-11-06

These port bambu-printer-mcp 1.1.72's fixes from a read of Bambu Studio 02.08.02.61's source. The real Bambu Studio slices named below ran through bambu-printer-mcp's code, which is the same as this release's for these paths; this repo's tests use those Studio-written files.

### Fixed

- `pause_at_layers` keeps a project's own colour changes and pauses. Bambu Studio saves them in `Metadata/custom_gcode_per_layer.xml` (02.08.02.61 `bbs_3mf.cpp:184`), not `custom_gcode_per_print_z.xml`, so they were never read. `--load-custom-gcodes` replaces the project's whole map (`BambuStudio.cpp:4005-4008`), so a requested pause on a designer's file dropped its colour changes and pauses. They are now merged in. Without a pause request nothing is passed: the CLI keeps the project's own entries itself. A pause on a project with more than one plate needs `slice_plate`, because the CLI carries custom G-code for one plate only. Checked on a Mac with Bambu Studio 02.08.02.61: a project saved with a colour change at 0.6 mm and a pause at 1.0 mm, sliced with a pause before layer 8, kept all three. Slicing only; nothing was printed.
- Print safety no longer refuses every Engineering Plate job as "contradictory bed type metadata". Studio writes `eng_plate` in `plate_N.json` and `Engineering Plate` in the project settings (`PrintConfig.hpp:437-456`, `PrintConfig.cpp:437-445`). Every Studio name and token for each of its five plates now reads as one plate. Checked with a real Bambu Studio 02.08.02.61 Engineering Plate slice, which the previous code refused.
- An AMS-HT after the first is addressed as its own unit. Tray 129 is `{ams_id: 129, slot_id: 0}`, as Bambu Studio maps it (`DevFilaSystem.cpp:367-368`, `SelectMachine.cpp:1489-1497`), instead of slot 1 of unit 128, which doesn't exist. The fresh-state check finds that unit's tray the same way. Checked with unit tests; no printer contacted.
- When a slice fails without a usable result.json, the exit code is explained for every code Bambu Studio defines (`libslic3r/Utils.hpp:21-75`, 50 codes; 20 before), for example -66 (filaments can't be assigned to the nozzles) and -68 (a filament the nozzle can't print). A test checks the table against Utils.hpp.

### Changed

- `bed_type` accepts `supertack_plate`, which slices as Studio's own `Supertack Plate` bed type. Checked on a Mac with Bambu Studio 02.08.02.61: the slice's `plate_1.json` says `supertack_plate`, the project says `Supertack Plate`, and the start G-code heats the bed to the filament's SuperTack temperature (45 °C for PLA). Slicing only; nothing was printed. OrcaSlicer takes the same name but wasn't sliced with it.
- `slice_stl`'s `skip_objects` takes identify_ids, which the CLI matches against each object copy (`BambuStudio.cpp:6530-6545`), not positions. `list_3mf_plates` gives each plate's `instances`: every object copy with its `identify_id` from `model_settings.config`.

## [1.2.51] – 2026-11-06

### Added

- OctoPrint: `octoprint_request_api_key` gets an API key through OctoPrint's Application Keys approval (the person clicks Allow in OctoPrint), keeping the request open between calls because OctoPrint drops one that isn't polled every 5 seconds. `counterpart_setup_fields` offers it on OctoPrint's key as `obtain`, so a client can show an "Approve in OctoPrint" button instead of asking for a pasted key.
- OctoPrint: `connect_printer` connects OctoPrint to its printer with OctoPrint's saved port and baud rate, and with `power_on` first switches the printer on through PSU Control. `counterpart_print_progress` reports `octoprint.disconnected` (and a switched-off printer) instead of a bare offline, and a refused print says the same.
- OctoPrint: `PRINTER_HOST` may be a URL, for an OctoPrint behind HTTPS or a reverse proxy at a sub-path. The camera's relative and loopback URLs resolve against it as OctoPrint's page does in a browser (`/webcam/…` from the web server's root, `webcam/…` under OctoPrint's sub-path).
- `npm run test:octoprint-live`: an opt-in check against a real OctoPrint whose only printer is the Virtual Printer (it refuses any other).

### Fixed

- PrusaSlicer configs with binary G-code on (Prusa's MK4, MK4S, MINI, XL and CORE One profiles once it is enabled) wrote binary bytes into the `.gcode` file, which inspection then refused. `slice_stl` adds `--no-binary-gcode` for such a config, and a slice that still comes out binary stops with an explanation.
- OctoPrint file names with spaces or other reserved characters are encoded when a file is read or started.
- OctoPrint's file list is cut to each file's name, path, type, size, date, estimated print time and last print, with folders' children (#4: a 324-file library was 500 KB).
- OctoPrint's cancel, start and temperature calls answer 204 with no body; their results now say what was done instead of being empty.

Checked against OctoPrint 1.11.8 and the 2.1 development build (`octoprint/octoprint:canary`) in Docker with OctoPrint's Virtual Printer, directly and behind an nginx sub-path proxy, through this server over stdio. The approval was given the way a browser gives it (sign-in, approval page, decision with OctoPrint's CSRF token). PSU Control is checked against a fake OctoPrint only, and PrusaSlicer's binary output with PrusaSlicer 2.8.1's CLI on Linux. No physical printer was used.

## [1.2.50] – 2026-11-06

### Added

- `counterpart_setup_fields` marks the kind this server runs when a `.env` sets no `PRINTER_TYPE` with `default: true` (OctoPrint, the same fallback the server uses), so a client recognises such a `.env` without a printer table of its own. Checked with the setup-fields tests; no printer contacted.

## [1.2.49] – 2026-11-06

### Added

- `list_3mf_plates` lists a designer's 3MF plates as Bambu Studio shows them before slicing: plate_count, and for each plate its index, name, objects, whether it is already sliced and, optionally, its own preview from the file. A plain 3MF with no plate metadata, even one with a large mesh, is one plate. Clients show a kit's plates from here instead of reading `Metadata/model_settings.config` themselves (Counterpart PRD §8.0 item 9). This ports bambu-printer-mcp 1.1.69. Checked with unit tests, and on real Bambu Studio projects with 6, 12 and 2 plates.

### Removed

- `slice_stl`'s `split_to_plates` and `capabilities.slicing.plates` (1.2.47). A designer's 3MF already carries its plates, and nothing used the split.

### Fixed

- A slice whose result.json says success but writes no printable file reports `slicer_report.failed: true`.

## [1.2.48] – 2026-11-06

### Fixed

- `fdm_slicing` no longer says a print's own request carries the support settings. `print_3mf`'s own slicing of a file that isn't sliced yet takes no support settings and uses the process profile's. The prompt now says a print gets the supports it was sliced with: print the sliced file itself, or slice the print with `slice_stl` and the same `enable_support` and `support_type`. Checked with the prompt tests.

## [1.2.47] – 2026-11-06

### Added

- `slice_stl` `split_to_plates`: a model bigger than the bed is split across plates. On the Bambu-compatible route, an STL or OBJ that doesn't fit the printer's bed is split into its separate parts, each kept whole. Parts laid out within 20 mm of each other stay together as the designer grouped them, and a part inside another stays with it, where they fit. They are arranged on as many plates as needed, inside the machine preset's printable area, clear of its excluded areas and under its printable height. The result is a deterministic multi-plate project 3MF, `bed_split.plates` (`index`, `name`, `objects`) and a plain message, and plate 1 (or `slice_plate`) of that project is sliced. A part larger than the bed is an error that names the part and its size against the bed's. `counterpart_printer_info` reports `capabilities.slicing.plates`. This ports bambu-printer-mcp 1.1.67. Checked with unit tests and the stand-in slicer; the same module split a real 850 × 521 mm kit STL into 4 plates, each of which Bambu Studio 02.09 on macOS sliced (through bambu-printer-mcp).

### Changed

- A slicer's refusal reaches a person as a plain sentence. `slicer_report.message` and the start of a failed slice's text say what is wrong, for example Bambu Studio's and OrcaSlicer's empty-plate, off-plate and too-tall refusals, PrusaSlicer's "outside of the print volume" and CuraEngine's "no non-empty layers", matched on their own strings. The slicer's words stay in the new `slicer_report.slicer_message` for logs. A refusal without a result.json, including from PrusaSlicer and Cura, carries a `slicer_report` too. A successful slice's warnings are unchanged in `message`.

## [1.2.46] – 2026-11-05

### Added

- `fusion_mcp_setup` returns `message` when it isn't ready: what is missing (Fusion itself, the add-in at the pin, the port login item, or this server's Fusion settings, or a `.env` to write them to) and what to do, in plain words a client shows as they are. Counterpart's Mac app read the `no-env-file` outcome to word that itself. Checked with the setup tests.

## [1.2.45] – 2026-11-05

### Added

- `blender_mcp_setup` checks the MCP for Blender add-on that the configured bridge needs, when it is the `mcp-for-blender` (or `blender-mcp`) package run with `uvx`: the add-on file Blender loads (for the running Blender's version), its protocol and the one the package expects, whether Blender is listening and the running add-on's own `get_addon_status`. It changes nothing. With `update: true` it stages the add-on with the package's own `install-addon` at the inspected version, refuses an installed file that isn't a regular local MCP for Blender add-on or a staged one with another protocol, keeps the old file as a backup next to it and renames the new one into place. It never starts, stops or edits Blender. A handshake that can't be read is reported as `live_error` with the rest of the check. Overlapping updates run one after the other, and a cancelled request stops its installer and changes nothing more (in `fusion_mcp_setup` too). Its subprocesses (uvx and the package) get only the login environment and uv's and Blender's settings, never printer access codes or other server secrets. When the add-on can't be checked or updated here it says what to do in `message`. `uvx.exe` counts as uvx on Windows. The running Blender's version folder is found in Blender's macOS, Windows and Linux (`~/.config/blender`) layouts. Another bridge reports `supported: false`. Both tools declare remote scope `read` for a check and `raw` for `update` or `install`, so no paired device gains the change. Counterpart did this itself; it now comes from the MCP that runs the bridge, as in bambu-printer-mcp. Checked with a stand-in `uvx` and temporary add-on folders; the same code in bambu-printer-mcp checked the real package (2.2.7) and Blender 5.0 add-on on a Mac, without replacing it.
- `fusion_mcp_setup` checks, and with `install: true` installs on macOS, what the Fusion bridge needs: the Fusion360MCP add-in at the pinned commit (every file checked against its SHA-256; a symlink, an extra file or a changed byte installs nothing) set to run on startup, a login item that gives Fusion `FUSION_MCP_PORT` (installed only when launchd has it loaded), and this server's missing `FUSION_MCP_*` settings, added to its own `.env` after a copy of it. A `FUSION_MCP_*` setting the process has or the `.env` gives a value is never rewritten (an empty one, as `.env.example` leaves `FUSION_MCP_COMMAND`, is filled in), so a configured command or chosen arguments stay, and an add-in already at the pin is left in place. Without a `.env` it still installs the add-in and the login item and reports `env: "no-env-file"`, with `ready` false until the settings are added. It reports whether Fusion is installed and never starts or quits it. Counterpart's Mac app did this itself. Checked with a synthetic pinned archive and a recording `launchctl`; the same code in bambu-printer-mcp reported a real Mac's setup ready and installed from the pinned GitHub archive into a temporary home folder.

### Changed

- The Fusion bridge's default server (`FUSION_MCP_PINNED_COMMIT`) and the add-in `fusion_mcp_setup` installs are pinned to one commit, `86a3016a5a5b` of DMontgomery40/fusion360-mcp-server: faust-machines' server and add-in with the document binding `fusion_mcp_new_design`'s `bind_document` needs, while that change is reviewed upstream. Before, the default arguments named faust-machines `19b9f1e95192`, while Counterpart installed the fork. This server's bridge doesn't use document binding; the fork has all 92 of faust's tool names at `19b9f1e95192` and adds `new_document` and `close_document` (compared from both commits' `tools.py`; schemas weren't compared). A server configured with only `FUSION_MCP_COMMAND` now runs the fork; one with its own `FUSION_MCP_ARGS` is unchanged.

## [1.2.44] – 2026-11-05

### Fixed

- `get_slice_settings` lists `nozzle_diameter` among the slice arguments it takes for `own_process`, so a schema-driven client checks layer heights against the same nozzle as the slice. It already read the argument; clients that send only listed arguments left it out, and a valid 0.42 mm layer for a 0.6 mm nozzle was refused. Checked with a stand-in slicer.
## [1.2.43] – 2026-11-05

### Fixed

- The FULU container test expected the real path on both sides of the config mount, so `npm test` failed on macOS, where `/var` is a link to `/private/var`. The server mounts the real folder at the path the host is given, and the test now expects that. Test only; found when bambu-printer-mcp's macOS CI ran the same test.

## [1.2.42] – 2026-11-05

### Added

- Every tool declares in `_meta["counterpart/remote"]` how a client that offers this server to other devices (Counterpart's remote endpoint) may expose it: `scope`, the least device scope that may call it (read, design, control, print, raw); `raisedBy`, a boolean argument that needs more (`fusion_mcp_status` `launch`, `blender_mcp_status` `connect`); and `arguments`, the names this server's configuration chooses (`config`, or `config-top` for the top-level printer `type`: the printer it targets, its credentials, hardware and programs) and the local files it reads (`path`) or writes (`output`). A tool that forwards an open object (an RPC payload, another server's tool arguments) declares every configuration name. A new tool or argument is classed here, with no Counterpart release. A script compared every listed tool's declaration with Counterpart's hand classification (main `1b66d937`) and found no difference in scope or argument kind, so no paired device gains or loses a tool; the tests check every listed tool has one and hold the name floors. Checked by listing the tools over stdio; no printer.
- Every slice this server runs (Bambu Studio and OrcaSlicer CLIs, PrusaSlicer, Slic3r, Cura) keeps each finished slice, and slicing the same model the same way again restores it instead of running the slicer: Print Again, or printing a model a client just estimated, no longer waits for the slicer. A slice is identified by exactly what the slicer was given: its executable (path, size and modification time, so a slicer update slices again), this server's version, and its full argument list with every input file (model, profiles, filaments, generated overrides) replaced by its content hash, so editing any of them slices again. A run whose arguments name any other folder is never kept, nor is a failed slice; every check after the slicer still runs on a restored slice. The newest 16 are kept in `~/.cache/<package>/slices`; `SLICE_CACHE=off` turns it off, `SLICE_CACHE_DIR` and `SLICE_CACHE_ENTRIES` move and size it. Counterpart kept its own copy of this keyed on the server's `.env`; it can now rely on the server. Presets the slicer finds by itself rather than through its arguments count only through its executable (a slicer update slices again). Checked with a stand-in slicer across a server restart; no real slicer.
- `inspect_print_file` returns `sliced`: the selected plate's `estimate` (`seconds`, `grams`, from the slicer's own slice_info.config) and `settings` (`layer_height_mm`, `sparse_infill_percent`, `wall_loops`, `layer_count`, from the 3MF's project settings and plate G-code, or a G-code file's own comments), and the file's `plate_count`. Slicing tools return `slicer_report` beside `slicer_result`: `failed`, `message` (the slicer's error and every plate warning, verbatim) and `plate_count`, on success and on a failed slice. Clients such as Counterpart read these instead of parsing slicer files themselves. Checked with synthetic 3MF and G-code files and recorded Bambu Studio result.json files.

## [1.2.41] – 2026-11-05

### Changed

- `get_slice_settings`' `own_process` answers for the slice a client would make. With `source_path`, the call also takes that slice's `slicer_profile`, `template_name` (its template), `template_3mf_path`, `layer_height`, `wall_loops`, `sparse_infill_density`, `enable_support`, `support_type`, `quality` and `strength`, as `slice_stl` takes them, with `slicer_type` and `bambu_model` as before. `own_process` is true only when that slice prints the process the 3MF carries, unchanged: a named profile or template replaces it, and an explicit value or a quality or strength other than standard changes it. Clients then pass their own configuration through instead of deciding which settings replace a designer's process. Checked with a stand-in slicer.

## [1.2.40] – 2026-11-05

### Fixed

- A relative `BAMBU_NETWORK_CONFIG_DIR`, per-call config folder or `BAMBU_NETWORK_CERT_DIR` is made absolute before it is mounted into FULU's container or sent to the host. The host runs from `/plugins` in the container, so a relative path pointed it at a folder that wasn't mounted. A certificate folder outside the config folder is created before the mount, so Docker doesn't create it as root. Checked with a stand-in `docker` running the fake FULU host.

## [1.2.39] – 2026-11-05

### Fixed

- `fdm_slicing` no longer tells a client that PrusaSlicer, Slic3r or Cura generate no supports. They take no support settings from `slice_stl` here, but a profile with supports enabled still generates them, so the text says supports follow the configured profile and to slice a checkpoint before modeling any. Checked with the prompt tests.
- Stopping the FULU bridge can no longer hang. With `BAMBU_NETWORK_BRIDGE_IMAGE`, the container is stopped (`docker stop --time 2`) and removed before the server waits for the docker client. The wait for the bridge's shell is bounded, so a descendant that keeps its pipes open no longer blocks shutdown or a restart. Checked with a stand-in `docker` and with a shell whose background child holds the pipes: 30 s before the fix (until that child exited), 4 s after.

## [1.2.38] – 2026-11-05

### Fixed

- Every extraction of a 3MF's process settings for slicing gets its own temporary directory, removed when the tool call that made it ends. 1.2.33 named them by content, so two slices of the same project at once still wrote one file, and a write could truncate the file the other slice was reading; nothing removed them either. The path `get_slice_settings` returns stays, named by content and written whole before it is renamed into place. Checked with concurrent extraction tests and a stand-in slicer.

### Changed

- `get_slice_settings` on a 3MF with no slicer settings returns `raw_key_count` 0 (and no `extracted_settings_path`) instead of an error, so a client can tell a file with no settings to keep from one that couldn't be read. A file that isn't a readable 3MF, or whose settings file is there but can't be parsed, is still an error. A PrusaSlicer project's `Metadata/Slic3r_PE.config` is now read like bambu-printer-mcp reads it, so its settings are reported instead of refused. Counterpart refuses an edit of a designer's 3MF when it can't read the designer's settings, and needs this to allow edits of a 3MF that has none.

## [1.2.37] – 2026-11-05

### Added

- `counterpart_discover_printers` finds printers on the local network: Bambu Lab printers from their own SSDP announcements (serial, `bambu_model` value, name, firmware), and OctoPrint, Klipper (Moonraker) and PrusaLink hosts from their Bonjour adverts. It never connects to a printer; a Bambu port another app holds is `network: "unavailable"`, not "none found". Checked with captured SSDP packets and `dns-sd`/`avahi-browse` lines; not run against live printers.
- `counterpart_setup_fields` lists every `PRINTER_TYPE` this server drives with the `.env` settings it reads for each (address, port, API key or password, and for Bambu the serial, model and access code), the Bambu model choices and the model each serial prefix names. Clients such as Counterpart offer printer setup from it instead of copying this server's tables. It also reports the slicer this server would run (`slicer`: type, path, whether it is there, and the Bambu profiles folder) with the `SLICER_TYPE`, `SLICER_PATH` and `BAMBU_PROFILES_ROOT` fields, required only when what they default to is missing, so a client can say "Bambu Studio isn't installed" or ask where it is instead of the person editing paths by hand.
- `counterpart_propose_filaments` proposes which loaded spool prints each of a model's colours before slicing, with an explicit verdict and note per part: a colour that isn't loaded says so instead of quietly printing another colour, and a colour that is loaded but not chosen (on the other feed, in another material, or on a spool another colour already prints from) says which. It checks a person's chosen spools against what is loaded now and maps painted slots; a sliced file's painted materials count when it chooses the feed. Each spool carries the filament profile `slice_stl` takes. An already-sliced file binds each filament to a nozzle, which the proposal can't read yet: on a dual-nozzle printer with both external spools, a mapping onto them is reported as `external-nozzle-unverified` instead of offered. Checked with mocked Bambu reports and fixture profile trees; not printed.

### Changed

- `get_printer_filaments` slots carry `label` ("A2", "AMS HT A", "External", "Right external", "Spool") and `filamentId`, and a Bambu slot's `name` is the spool as a person names it ("Sunflower Yellow PLA Basic", from Bambu Studio's `filaments_color_codes.json`) instead of the raw "PLA Basic PLA #FEC600". An AMS-HT slot's `id` is its unit id (`"128"`), the tray value `print_3mf` takes, instead of `ams_id × 4 + tray` (`"512"`).

## [1.2.36] – 2026-11-05

### Added

- `fdm_slicing`, a design prompt next to `fdm_design`: how this server's configured slicer orients a model and generates supports, and how to check a choice with a checkpoint `slice_stl` (read `slicer_result`; set `orient`, and always set `enable_support`, since leaving it out applies the preset's own setting). The text follows `SLICER_TYPE` and the same rules as `capabilities.slicing`: the Bambu-compatible CLI route orients and takes supports; generic OrcaSlicer takes supports but doesn't orient; PrusaSlicer, Cura and Slic3r take neither here. Counterpart wrote Bambu Studio's behaviour into its own design prompt; it now comes from the MCP that knows its slicer. Checked with the server's prompt tests.
- `BAMBU_NETWORK_BRIDGE_IMAGE` runs FULU's Linux host in a Docker image, as in bambu-printer-mcp, with `BAMBU_NETWORK_BRIDGE_DOCKER`, `BAMBU_NETWORK_BRIDGE_DOCKER_HOST` and an optional Colima profile that is started, never restarted, when Docker doesn't answer. It comes after an explicit bridge command and before a discovered FULU install. A Colima profile without `BAMBU_NETWORK_BRIDGE_DOCKER_HOST` uses that profile's own socket. Concurrent calls on a cold bridge start one container. The container runs with `--init` and a name of its own, and is removed when the bridge stops, so stopping the server no longer leaves FULU's host running. Checked with a stand-in `docker` and `colima`, and on a Mac against the real FULU host image in its own container: the agent started and wrote its logs and certificates to this server's folder, and no container was left afterwards. No print was sent through it.

### Fixed

- FULU through this server no longer aborts on its config folder. The hand-written launcher it was pointed at mounted bambu-printer-mcp's agent folder, not this server's `~/.config/mcp-3d-printer-server/bambu-network`, so the host couldn't open its `log_dir` (FULU #54). With `BAMBU_NETWORK_BRIDGE_IMAGE` the server mounts its own config folder and writes each print's checked snapshot inside it (Colima shares the home folder, not `/tmp` or `/var/folders`). A config folder reached through a symlink is mounted at the path the host is given. Snapshots a killed server left behind are removed after a day. Checked with a stand-in `docker` and `colima` running the fake FULU host, and against the real host image on a Mac (agent setup only; nothing printed).

## [1.2.35] – 2026-11-05

### Added

- `get_slice_settings` on a 3MF returns `own_process`: true when `slice_stl`, given the same `slicer_type` and `bambu_model` (both now accepted here) and no `slicer_profile` or template, slices that file with its own process (a designer's Bambu Studio or Orca project). It is the same test `slice_stl` uses, so a client can show that a designer's file prints with the designer's settings, and leave quality and strength at standard, without reading the 3MF itself. Counterpart's print sheet carried the last print's quality and strength over to a copy of a designer's 3MF, where they changed its layer height, walls or infill. Checked with a stand-in slicer.

### Fixed

- 1.2.34's notes omitted one change it shipped: the preview leaves out filament-change flushing only between a material-switch `M620 S…` and its `M621 S…`, so setup forms such as the H2C start template's `M620 O1` don't hide the part.

## [1.2.34] – 2026-11-05

### Added

- `inspect_print_file` takes `include_preview`: it then also returns `preview`, two PNG pictures drawn from the exact file's G-code, with that file's `artifact_sha256`. Every extruding line on the selected plate is drawn in its filament's colour at its extrusion width, including arcs (I/J or R, full circles too), without the start-up purge and prime lines or Bambu's filament-change flushing (M620 to M621). Features are read from Bambu Studio/Orca `; FEATURE:` and PrusaSlicer/Cura `;TYPE:` comments; G-code naming none is drawn whole. The first view is the top as it sits on the bed; the second is the bed side, turned over toward you so text on that face reads as it will. It never uses the plate thumbnails a sliced file carries: Bambu Studio's CLI copies a project's old plate PNGs into the sliced file unchanged, so they can show a part that isn't the one printing. Off by default, because the pictures are tens of KB of base64; it is meant for apps that show the person what will print, such as Counterpart's print sheet. On a designer's caliper card sliced on Nov 4, the preview shows the ruler ticks and vernier scale missing from the G-code, which is the defect that print had. Checked with synthetic G-code and with real Bambu Studio 2.8.2 sliced files.

## [1.2.33] – 2026-11-05

### Fixed

- A template's or project's process settings extract to a file named by their content, so two projects sliced at once can't overwrite each other's settings and slice with the wrong layer height, walls or infill. Checked with a concurrent extraction test.
- A 3MF that carries its own process settings (a designer's Bambu Studio or Orca project) now slices with them on the Bambu-compatible CLI route: `slice_stl` takes its layer height, walls, infill and the rest of its process unless the call names `slicer_profile`, `template_name` or `template_3mf_path`, and `print_3mf`'s auto-slice does the same unless the call names `slicer_profile`. A configured default profile or template used to replace them. The machine still comes from `bambu_model` and the nozzle, so a project made for another printer can't bring its machine settings along. A 3MF with no process of its own, such as one from `counterpart_make_3mf`, still slices with the preset. Found when a designer's fold-and-snap caliper card (0.16 mm layers, 100% infill) was printed at the preset's values and no longer folded. Checked with a stand-in slicer. On Bambu Studio 2.8.2, that designer's file sliced through this same route (its own file as `template_3mf_path`) kept 0.16 mm, 100% infill, 2 walls and 6 top and 4 bottom layers, where the default route gave the preset's 0.2 mm and 15%.
- `strength` `strong` and `max` only raise walls and infill: a process that already has more walls or denser infill keeps them. Strong used to write 4 walls and 25% infill as given, which lowered that caliper card's 100% infill. On PrusaSlicer and Slic3r the floor is read against the loaded config's own `perimeters` and `fill_density`. An explicit `wall_loops` or `sparse_infill_density` is still written as given. Checked with a stand-in slicer only.

## [1.2.32] – 2026-11-04

### Added

- `counterpart_printer_info` reports `capabilities.slicing`: whether `slice_stl` can apply supports, copies (`repetitions`) and auto-orient with the slicer this server uses for that printer. The Bambu-compatible CLI route takes all three, generic OrcaSlicer takes supports, and PrusaSlicer, Slic3r and Cura take none. For a Bambu printer on OrcaSlicer, that assumes the call passes the printer's `bambu_model`. Clients such as Counterpart offer those choices from this instead of knowing which slicers accept what. Same field as bambu-printer-mcp 1.1.58. Checked with mocked transports only.

### Changed

- `slice_stl` with `repetitions` above 1 on a slicer that can't make copies (anything but the Bambu-compatible CLI route) now says so and slices nothing; it used to slice one copy without a word. Checked with stand-in slicers only.

## [1.2.31] – 2026-11-04

### Added

- A printer refusal on `print_3mf` carries a stable `code` in its structured error: `printer-command-rejected` when the printer refuses the print command itself (Bambu HMS 0500-0500-0001-0007, MQTT command verification; the file is on the printer, nothing is printing), and `printer-not-ready` when the printer isn't in a state that can start a print. The message and suggestion are unchanged. Clients such as Counterpart can act on the code instead of matching the wording, which changes with printers and firmware. Checked with mocked MQTT only. Same change as bambu-printer-mcp 1.1.57.

## [1.2.30] – 2026-11-04

### Added

- `slice_stl` and `slice_with_template` take `quality` (`draft`, `standard`, `fine`) and `strength` (`standard`, `strong`, `max`). The server turns them into the slicer's own settings: Draft and Fine set the layer height for the nozzle in use (0.28 and 0.12 mm on a 0.4 mm nozzle, scaled with it), Strong and Max set walls and infill (4 walls at 25%, 6 at 40%), and Standard leaves the resolved preset alone. An explicit `layer_height`, `wall_loops` or `sparse_infill_density` still wins. Clients such as Counterpart can now send the person's choice instead of carrying slicer numbers. Checked with stand-in slicers only. For PrusaSlicer, Slic3r and generic OrcaSlicer the layer height scales with `nozzle_diameter` (or `NOZZLE_DIAMETER`), which must match the profile's nozzle; Cura takes only Standard. Same change as bambu-printer-mcp 1.1.56.

## [1.2.29] – 2026-11-04

### Changed

- With no method given, a FULU print over Bambu Cloud goes the way Bambu Studio sends it to a cloud-bound printer it can reach on the LAN (`PrintJob.cpp`): `start_local_print_with_record`, which uploads to the printer over the LAN and records the task in the account, in the account's cloud session. When that fails before the print command (the plug-in's `-2010` to `-2140` preparation results, other than a missing or oversized file), the same checked job goes once through `start_print`, with the printer checked again first. Any other failure may have reached the printer and is not sent again. A printer that reports no storage goes straight to `start_print`, as in Studio. Same change as bambu-printer-mcp 1.1.55. On a P1S with firmware 01.10.00.00, `start_print` alone returns `-3120`, HTTP 403 "internal blocking", every time. Errors name `-2120`, `-2130` and `-3120`. Checked with the stand-in host and intercepted transports only; not yet on a printer.

## [1.2.28] – 2026-11-04

### Added

- `slice_stl` takes `enable_support`, `support_type` (`normal(auto)`, `tree(auto)`, `normal(manual)`, `tree(manual)`) and `support_threshold_angle`, written over the selected process profile like `layer_height` and `wall_loops`. Bambu Studio and OrcaSlicer only; PrusaSlicer and Cura refuse them. Tested with the fake Bambu Studio CLI install; bambu-printer-mcp 1.1.54 checks the same keys against the installed Bambu Studio 02.08.02.61. No printer was involved.

## [1.2.27] – 2026-11-04

### Added

- Every tool now carries the four MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) from one table, `src/tool-annotations.ts`, so clients can tell reads from actions without parsing descriptions. Before, 7 of 45 tools had partial annotations. Destructive means the tool may end or replace something that exists: `cancel_print`, `upload_gcode` (same file name), `camera_snapshot` with `save_path`, `get_slice_settings` (a same-named 3MF replaces the extracted settings file), `save_template`, `counterpart_print_route` with a route, and the pass-through calls `fulu_bambu_network_rpc`, `blender_mcp_call` and `fusion_mcp_call`. Starting a print and heating are marked additive, matching the no-confirmation decision. Annotations are hints for clients; every safety check still applies. A test lists the tools over stdio and fails for any tool without all four.

### Fixed

- Resume a Bambu job that the printer paused itself. A P1S paused by Pause or by a `pause_at_layers` stop reports `print_error` 0300_8013 ("paused by the user" / "paused by the pause command in the file"), and Resume refused it as a print error, so a paused job could only be resumed at the printer. The notice is excused only for Resume, only while the printer reports PAUSE; any other print error still refuses, and starting a job still needs no error. Ported from bambu-printer-mcp.
- FULU's BambuNetwork agent now receives the client headers FULU's own GUI sends before `net.start` (Bambu Studio 02.05.02.51 on Linux, with a per-install device id kept in the config folder). Bambu's cloud issues the printer-control certificate and creates print tasks for this client; without the headers the agent was an unknown client. `BAMBU_NETWORK_CLIENT_NAME` and `BAMBU_NETWORK_CLIENT_VERSION` override the name and version. Ported from bambu-printer-mcp.
- Evidence: mocked Bambu MQTT/FTPS boundaries and the fake FULU host only; no printer was contacted.

## [1.2.26] – 2026-11-04

### Changed

- Start prints and positive heating without a server-side confirmation prompt, on every printer type. The client's own print action is the approval and the printer runs its own checks, so clients without MCP elicitation support now print and heat normally. `PRINT_REQUIRE_CONFIRMATION` and `BAMBU_REQUIRE_CONFIRMATION` are removed. File inspection, hardware and material ceilings, declared materials, fresh printer state (read, rechecked before upload and again before dispatch) and Bambu identity checks are unchanged. Matches bambu-printer-mcp.
- `resume_print` asks a person only when the printer cannot hand the file back for re-reading (PrusaLink, Repetier, Creality), where the job is matched by name only. OctoPrint, Klipper and Duet (DSF) re-read the file, compare its SHA-256 and resume without a prompt. `PRINT_CONFIRMATION_TIMEOUT_MS` now bounds that prompt and the Bambu printer-model prompt.
- Stop treating a finished job as a bed-clearance case: a printer that reports a finished or cancelled job (Moonraker complete or cancelled, PrusaLink FINISHED or STOPPED, Creality finished, Bambu FINISH) starts the next print like an idle one. Matches bambu-printer-mcp's bed-check removal ([bambu-printer-mcp #90](https://github.com/DMontgomery40/bambu-printer-mcp/pull/90)).
- Evidence: mocked Bambu MQTT/FTPS boundaries and loopback HTTP printer APIs only; no real printer was used.

### Fixed

- Include the authenticated control reply module in the npm package. The route imported it but the explicit package allowlist omitted it, so a packed install exited before MCP initialization. The packed-install smoke test covers startup and discovery through all three entrypoints.

- Keep authenticated FULU Pause, Resume and Stop request IDs as strings in Studio's 20000–29999 window, with a shared counter across LAN, cloud and retries that wraps inside the window. A cloud-bound P1S 01.10 rejects larger IDs with 0502400A even when their signatures are valid. Preserve reply correlation and the delivery hold; remove guidance claiming controls require Studio/Handy or Developer Mode. Automated regressions cover both transports and wraparound; hardware validation is limited to the maintainer's P1S.

- An `ams_mapping` object (and the 3MF's own mapping) is ordered by project filament index, as bambu-printer-mcp orders it. Before, its tray values were sorted, so `{"0": 3, "1": 0}` sent tray 0 for filament 0.
- Bambu printers slice with Bambu Studio when `SLICER_TYPE` is not set, as bambu-printer-mcp does. The previous default, FULU OrcaSlicer-bambulab, crashes on every command-line slice in its only release (v1.0.0, macOS DMG and Linux builds; fixes in FULU #56 and #57 are not released), so `slice_stl`, estimates and auto-slicing failed for every Bambu user without a slicer setting. FULU's Orca stays fully supported with `SLICER_TYPE=orcaslicer-bambulab`.
- A relative `TEMP_DIR` (such as `./temp`) is resolved against the server's working directory, as bambu-printer-mcp 1.1.44 does. Bambu Studio fails every 3MF export to a relative output folder ("Project export to temp/…/…_sliced.3mf failed").

- Accept Bambu Studio 2.9 layer-temperature changes (`M104 M S<temperature>` with an optional `T` selector) in the Bambu file inspector. Preserve hardware/material ceilings, tool validation, and rejection of numeric markers, other heaters and extra parameters. Reproduced using isolated Studio 02.09.01.70 output; no physical print was run. This ports the fix prepared in [bambu-printer-mcp #97](https://github.com/DMontgomery40/bambu-printer-mcp/pull/97).

- Update `basic-ftp` to 6.2.5, including its 6.2.4 fix for directory listings containing inherited-property fact names. Offline listing reproduction fails with 6.2.3 and preserves the file name and size with 6.2.5; no printer was contacted.

- Resolve H2C first-layer temperature tables by the selected filament index and extruder variant instead of treating every variant row as a filament. Preserve unique bindings, header agreement and independent base/offset ceilings. Ports the correction reported by [Steve Pritchard (sjpritchard)](https://github.com/DMontgomery40/bambu-printer-mcp/issues/81); an unchanged Studio 2.9 H2C slice passes offline inspection after reproducing the failure.

- `print_3mf` with a `plate_index` prints, inspects and checks pauses on that plate on every route: FULU's BambuNetwork route used to inspect and dispatch plate 1, and a pre-sliced file's requested pauses were checked against plate 1. Tested with the fake FULU host; no printer was contacted.

### Added

- `slice_stl`, `slice_with_template` and `print_3mf` accept `pause_at_layers`, matching bambu-printer-mcp. Bambu Studio and Bambu-compatible OrcaSlicer CLIs place the printer's own pause before each requested 1-based layer (2 or greater), using a first slice to find exact heights. Existing project pauses and custom G-code are preserved. Output must contain every requested pause; already sliced files missing one are refused before dispatch. Other slicers refuse the option rather than ignoring it. Evidence: fake slicer/MCP tests only; no physical print or real slicer was run in this port.

- Bambu AMS inventory and tray choice, ported from bambu-printer-mcp:
  - `get_printer_filaments` reads the AMS from the printer's MQTT report for `PRINTER_TYPE=bambu` instead of refusing. The result carries bambu-printer-mcp's fields unchanged (`trays` with absolute `slot`, `loaded`, `tray_type`, `tray_color`, `tray_info_idx` and the resolved Bambu Studio/Orca filament profile; `summary`; `recommended`; `load_filaments_all`), plus counterpart/1 `slots` for every loaded AMS tray and the external spool (`254`, and `254`/`255` on dual-nozzle printers) with `source: "printer"`. Optional `bambu_model` and `nozzle_diameter` pick model-specific profiles. `counterpart_printer_info` reports `filaments: "ams"` for Bambu.
  - `print_3mf` accepts `ams_slots`: one tray per used filament in plate order, expanded to the project-level `ams_mapping` from the plate's `filament_ids` and the G-code header, as bambu-printer-mcp does. `ams_mapping` also accepts the project-level array. Tray values are checked (0–15, 128–254, and 255 on dual-nozzle printers), `ams_slots` must name exactly one tray per used filament, and the fresh-state check still compares each mapped tray's material with the file. `use_ams: false` maps every used filament to the external spool of its nozzle on the wire. Counterpart's printer handoff sends exactly these arguments.
  - Evidence: mocked MQTT reports and FTPS/MQTT dispatch only; no real printer was used.
- Bambu `pause_print` and `resume_print`, and `counterpart_printer_info` reports `pause` and `resume` for Bambu, ported from bambu-printer-mcp:
  - Pause and stop (`cancel_print`) are never gated. Stop also retires the job's resume record.
  - Resume keeps bambu-printer-mcp's checked-job safety: only the job this server inspected and started, while a fresh report shows it paused under its unique name, with the fresh-state check repeated. Its bytes are re-read over FTPS (the uploaded 3MF, else the `cache/<name>_plate_<n>.gcode` a P1S extracts from it) and their SHA-256 compared; a changed file retires the record. A file this server uploaded that cannot be re-read refuses the resume. Only a file Bambu's plug-in placed (FULU's BambuNetwork route) that cannot be re-read asks a person through MCP elicitation.
  - Every MQTT report retires a record whose job ended or was replaced, even when nobody polls.
  - Checked 3MF prints are started with their unique remote name as `subtask_name`, as bambu-printer-mcp does, so the printer reports back which job is paused.
  - Evidence: in-process FTPS/MQTT fakes only; no real printer was paused or resumed.
- Bambu connection routes, including FULU's authenticated BambuNetwork route, ported from bambu-printer-mcp, so a P1S on authorization firmware without Developer Mode prints and is controlled over the local network:
  - One route decision (`resolveConnection`) for `print_3mf`, `cancel_print`, `pause_print` and `resume_print`: `connection_mode` (`lan_mqtt_ftps`, the default, or `bambu_network`) and `connection_type` (`lan` or `cloud`; `cloud` when unset, as in bambu-printer-mcp), defaulting to `BAMBU_DEFAULT_CONNECTION_MODE` and `BAMBU_DEFAULT_CONNECTION_TYPE`. A job is controlled over the connection that printed it. bambu-printer-mcp's `bambu_native` (X2D) and `bambu_connect` modes are refused with a clear error; nothing is sent over another connection.
  - `print_3mf` with `bambu_network` runs the same gates as the LAN path (inspection of the exact snapshot bytes, the AMS mapping, fresh LAN MQTT state before the bridge starts and again immediately before the print frame), then opens the plug-in's own session: `net.start_local_print` for `lan`, `net.start_print` for `cloud`. It sends Bambu Studio's `ams_mapping`, `ams_mapping2` and `ams_mapping_info`, the Send dialog's calibration options as Bambu Studio resolves them, and the unique checked name as the task name. A synchronous -4030 is retried once after the certificate exchange; other non-zero results report the plug-in's code and messages. The job is recorded for a checked resume.
  - Stop, Pause and Resume over `bambu_network` go through the plug-in's authenticated session, held open until the printer answers; a refusal reports the printer's `err_code`, a -4/-4030 send is retried after reinstalling the certificate (three tries), and every event and send is written to `control-trace.log` in the bridge's config folder without the access code.
  - New `counterpart_print_route` tool, same contract as bambu-printer-mcp's: reads the route (`lan` or `cloud`, with the resolved mode and type) and changes it in the running server and in the `.env` file in its working directory when one exists (`savedTo`).
  - The bridge host is `BAMBU_NETWORK_BRIDGE_COMMAND` (bambu-printer-mcp's name), else `FULU_BAMBU_BRIDGE_COMMAND`, else the host `check_fulu_orca_setup` discovers next to FULU's OrcaSlicer-bambulab. Its config folder defaults to `~/.config/mcp-3d-printer-server/bambu-network` (`BAMBU_NETWORK_CONFIG_DIR`). `fulu_bambu_network_rpc` still refuses raw print methods.
  - Evidence: a fake FULU host process that reproduces the real v1.0.0 host and plug-in behaviour bambu-printer-mcp recorded on a P1S, plus patched printer state; no real FULU host, plug-in, printer or Bambu Cloud was used by this server.

- Serves design guidance for agents that design or edit models to print as MCP prompts: `fdm_design`, `fdm_multicolor`, `fdm_assembly` and `fdm_after_slice`, plus the resource `guidance://fdm/capability-guidance` for bridges and overhangs. The server's `instructions` point every client to them. The text is David Montgomery's FDM design prompt pack of 3 November 2026, unchanged; bambu-printer-mcp serves the same guidance. Tested over a real stdio MCP connection; whether an agent follows it is a model behavior, not tested here.

### Documentation

- README, `docs/FULU.md`, `docs/SETUP.md` and `.env.example` describe Bambu AMS inventory and tray choice, Bambu pause, resume and stop, the connection routes (`BAMBU_DEFAULT_CONNECTION_MODE`, `BAMBU_DEFAULT_CONNECTION_TYPE`, `counterpart_print_route`) and printing and controlling through FULU's BambuNetwork route, including its evidence limits here (a fake FULU host only).

## [1.2.25] – 2026-11-02

### Fixed

- `lay_flat` rests a model on a face that is its real bottom. Before, it turned the face-normal group with the largest area to face down and moved the lowest point to Z=0, without checking that those faces were the lowest. The stove gap filler from Scan to Make (six T strips) printed upside down: its cap undersides' 23,838 mm² face down but sit 12 mm above the fin tips, so it stood on its fins.
  - A pose qualifies only when some face, turned down, lies on the rotated model's lowest plane, within 0.5% of its height and at most 0.2 mm. The candidate poses are the 64 largest face groups and the model's six axes, so a domed part can flip exactly.
  - Among qualifying poses, `lay_flat` picks the one with the least part and support volume per mm² of bed contact. Support is the overhang more than 45° from vertical, times its height above the bed. Ties go to the larger contact, then to the face that already points down.
  - When no pose qualifies, the model is unchanged. The text result is still the STL path, and the new `structuredContent` `{path, laid_flat, message}` says why.
  - The gap filler now comes out cap-down, fin tips 14.4 mm up. This is checked from the output vertices only. The same rule in bambu-printer-mcp was also checked by slicing with Bambu Studio 02.08.02.61 for a P1S, which gave no warning; that slice was not repeated here.
- `slice_stl` returns Bambu Studio's own checks on the Bambu-compatible CLI route, and OrcaSlicer's where it writes the same `result.json`. When the CLI writes `result.json` (Bambu Studio 02.08.02.61 writes it on macOS on success too), `structuredContent.slicer_result` carries it parsed and unchanged: `error_string`, `return_code` and each `sliced_plates[].warning_message`. Before, the run's output directory was deleted with `result.json` in it, and warnings such as "It seems object … has floating cantilever. Please re-orient the object or enable support generation." were lost.
  - The text result stays the sliced file's path.
  - A failed slice is an error result whose text starts with Studio's `error_string` (unless it reports success), then each plate's `warning_message`, then the exit code, slicer output and suggestion, with no `Error: ` prefix. Its `structuredContent` carries `slicer_result` beside the existing `slicer` details.
  - A `result.json` reporting a nonzero `return_code` fails the slice even when the CLI exits 0.
  - The G-code slicers (PrusaSlicer, Cura, Slic3r, generic OrcaSlicer without a Bambu preset) write no `result.json` and return `structuredContent` `{path}` only.
  - Tested with real `result.json` files from Bambu Studio 02.08.02.61 slicing the Scan to Make stove gap filler for a P1S on macOS, replayed by a fake CLI. The optional installed-Studio test also checks `slicer_result` on macOS; CI skips it. OrcaSlicer's `result.json` follows the same libslic3r format but was not run here.

## [1.2.24] – 2026-11-02

### Fixed

- `fusion_mcp_status` reports the Fusion360MCP add-in as reachable. The pinned add-in answers a ping on its fast path with `{"ok":true,"status":"pong"}`, and the bridge accepted only `{"pong":true}`, so it reported `connected: false` with a running add-in. Verified against a live Fusion with the add-in at `19b9f1e95192` through bambu-printer-mcp's identical bridge, and with socket fixtures here.

## [1.2.23] – 2026-11-02

### Removed

- Remove bed-clearance checks. A finished, complete, cancelled or stopped job prints like an idle printer. There is no "remove the previous part and debris" confirmation or forced human prompt, and no "the build plate is clear" line in print confirmations. The printer detects an occupied bed itself during bed leveling. Print confirmations keep their spool and file checks, and `PRINT_REQUIRE_CONFIRMATION=0` now skips every print prompt. Verified with the full suite (570 tests) using mocked printers; no physical print was run.

## [1.2.22] – 2026-11-02

### Fixed

- `camera_snapshot` tries both 127.0.0.1 and ::1 for a `localhost` snapshot URL. Node 18 resolves `localhost` to ::1 first with no IPv4 fallback, so a webcam that listens on IPv4 only was missed. Verified with the OctoPrint Classic Webcam test on Node 18.20.8 and the full suite on Node 22.

## [1.2.21] – 2026-11-02

### Added

- Add the `counterpart/1` tools that bambu-printer-mcp also implements, so one client can watch and control either server: `counterpart_printer_info` (server, printer identity and detected capabilities), `counterpart_print_progress` (one state, job, progress, time, layer, temperature and problem shape per firmware), `camera_snapshot` (bambu-printer-mcp's arguments and result plus `capturedAt`), `get_printer_filaments` (one external slot, with Spoolman through Moonraker), `pause_print` and `resume_print`. Each declares an `outputSchema` and returns `structuredContent` plus the same JSON as text; their errors carry text only, because MCP clients validate structured content against the schema even on errors.
- Pause is never gated. Resume reheats and moves the printer, so it is gated like a print start. It resumes only the job this server instance inspected and started, after a fresh report that the same job is paused, and after a person confirms through MCP elicitation (unless the server sets `PRINT_REQUIRE_CONFIRMATION=0`). OctoPrint, Klipper and Duet re-download the file and compare its SHA-256 with the inspected bytes before asking; PrusaLink, Repetier and Creality have no download route here, so the job is matched by name only. The printer is read again after the confirmation. Cancelling the job, or a report that it ended, retires it, so a later job that reuses the name is never resumed. A stop or heater-off request cancels a pending resume. A job started elsewhere, or before a restart, is refused. OctoPrint drops a resume sent while it is still pausing, so transitional states are reported as `job.stage` and resume waits for a settled pause.
- `upload_gcode` and `start_print` results name the remote job in `jobName` (for `start_print`, the checked copy that actually starts), matching `job.name` in `counterpart_print_progress`.
- `slice_stl` and `slice_with_template` accept `layer_height`, `wall_loops` and `sparse_infill_density`, written over the selected profile: Orca and Bambu Studio process keys on the Bambu-compatible and generic OrcaSlicer paths, and `--layer-height`, `--perimeters` and `--fill-density` for PrusaSlicer and Slic3r. Cura refuses them. Profile files are never modified.
- `get_printer_filaments` slots carry `profile`, the installed slicer filament profile for the slot's material, as an absolute path `slice_stl` takes as `load_filaments`: from Spoolman's material when Spoolman reports one, otherwise the configured `FILAMENT_PROFILE`; omitted when nothing resolves. OrcaSlicer bundled, system and user presets, and PrusaSlicer/Slic3r `filament/*.ini` presets, are matched exactly on `filament_type`, preferring a profile whose `compatible_printers` lists the printer in `SLICER_PROFILE`. bambu-printer-mcp's resolver did not fit: it looks up Bambu profiles by AMS `tray_info_idx`, which other printers do not report.
- **Behaviour change:** PrusaSlicer and Slic3r now load a filament preset. `filament_profile`, `load_filaments` or `FILAMENT_PROFILE` must be one `.ini` preset and is passed as a second `--load` after `slicer_profile`; before, it was silently ignored. A `.json` or a list is refused with instructions. Generic slicers (PrusaSlicer, Slic3r, generic OrcaSlicer) now honour `load_filaments` as well as its alias `filament_profile`; before, only the Bambu CLI path read `load_filaments`. For generic OrcaSlicer, a filament chosen for the call replaces the `|filament.json` default in `SLICER_PROFILE` instead of becoming a second slot, and a filament preset that `inherits` installed presets is passed to `--load-filaments` with its chain merged in (the CLI does not resolve `inherits`, so a bundled preset would slice without its own temperatures). A preset whose parent is not installed is passed unchanged.
- `PRINTER_CAMERA_SNAPSHOT_URL` overrides the camera source for any printer, and `REPETIER_SLUG` selects the Repetier-Server printer for the new tools.

- Add an optional Autodesk Fusion bridge (`src/fusion-mcp-bridge.ts`) to faust-machines/fusion360-mcp-server pinned at `19b9f1e95192`, configured with `FUSION_MCP_COMMAND`, `FUSION_MCP_ARGS` (defaulting to the pinned server in socket mode), `FUSION_MCP_TIMEOUT_MS` and `FUSION_MCP_HOST`. `fusion_mcp_status` reports configuration, the Fusion process, whether the add-in answers its ping within a 2 s hard deadline (Blender's addon is not mistaken for it), and the server's tools; `launch: true` opens Fusion on macOS with `--env FUSION_MCP_PORT=<port>` and waits up to 90 s. The add-in port defaults to 9877 (PRD §8.9) because Blender's MCP addon holds the faust default, 9876; the bridge passes it to the Fusion server too. `fusion_mcp_call` forwards any discovered tool with its full content and errors and never retries. `fusion_mcp_new_design` opens a parametric design through `execute_code`. `fusion_mcp_export` writes `<name>.stl`, `<name>.f3d` and `<name>.parameters.json`, verifies the STL and its units against the Fusion body, and never overwrites. Unlike the Blender bridge, the client stays connected for the life of the server. Only `FUSION_*` settings reach the Fusion process. Closing stdin now shuts the server down, so a host that disconnects without a signal does not leave it, or the Fusion child, running.

### Evidence

- The pinned Fusion server started through the bridge with `uvx` and listed its 93 tools; Fusion itself was not installed, so no design was built or exported live. The bridge's tests use a stdio peer that reproduces that commit's recorded `--mode mock` output. At that commit no tool works while Fusion shows its home screen without an open document (faust-machines issue #12), so `fusion_mcp_new_design` explains how to open one.
- OctoPrint 1.11.2 and 1.8.7 (virtual printer) and Klipper with Moonraker 1.5.0 on simulavr, with Spoolman 0.27.1: info, progress, camera snapshot, filaments, a checked upload-and-print through MCP with the confirmation answered, pause, resume (re-read bytes and its own confirmation), cancel, and a refused resume after the cancel. `jobName` equalled the reported `job.name` on all three. These are simulators, not printers.
- PrusaLink, Duet (standalone `rr_*` and DSF), Repetier-Server and Creality follow their API documentation and are covered by recorded-shape mapping tests and loopback HTTP mocks only. Repetier's `done`, `printTime`, `printedTimeComp` and `@pause` are not in its API manual. Creality's Moonraker ports (7125, then 4408) come from community K1 setups. Duet uses `rr_model` flags `d99v` instead of `d99f`, because `f` omits `job.file`.
- The Bambu mapping is tested offline and matches bambu-printer-mcp's encodings. This server has no Bambu camera, pause or resume path.

## 1.2.20 — 2026-10-30

### Fixed

- Keep already-horizontal faces eligible when `lay_flat` chooses the largest flat face. Thin plates now rest on their broad face at Z=0 instead of standing on an edge, including after repeated calls. When up- and down-facing areas tie exactly, as for a plate with a raised block or lettering, keep the face that already points down so a seated part is not flipped. Validate with generated STL geometry in horizontal, upside-down, edge-on, and tilted orientations and with a raised block in either face order; no printer or live Blender scene is used.

### Tests

- Verify malformed HTTP JSON returns a structured 400 response while the active MCP session remains usable. Exercise loopback HTTP only; no real printer or live Blender scene is used.

## 1.2.19 — 2026-10-30

### Fixed

- Restore Node.js 18 support removed in 1.2.18. The MCP SDK's streamable HTTP transport calls the global `crypto`, which Node.js 18 lacks and `@hono/node-server` 2.x no longer installs; the server now provides it from `node:crypto` when missing. The package again declares Node.js 18 or newer and CI tests 18 through 24. Fresh npm installs on Node.js 18 resolve `@hono/node-server` 1.19.17, as they did for 1.2.18 apart from an engine warning. That version is inside GHSA-rmxm-3fg6-px4f's range, which affects only `serveStatic`; this server does not use it. Node.js 20 or newer installs the patched 2.1.5, which the repository lock keeps, so Node.js 18 CI and clones run it outside its declared Node.js 20 range. A regression starts the HTTP and SSE entrypoints without the global; the full suite and packed-install test pass on Node.js 18.20.8 and 24. Offline tests only; no printer is contacted.

## 1.2.18 — 2026-10-30

### Changed

- Require Node.js 20 or newer. Node.js 18 reached end-of-life in April 2025, and the patched `@hono/node-server` relies on the global Web Crypto API that Node.js 18 does not expose by default, so streamable HTTP fails there. CI now tests Node.js 20, 22 and 24.

### Dependencies

- Refresh the installation lock to `@hono/node-server` 2.1.5 for GHSA-rmxm-3fg6-px4f using `npm audit fix` without forcing dependency ranges. The MCP SDK already accepts this version. The updated dependency declares Node 20 or newer; no patched 1.x release is available. This lock controls reproducible installs, not existing consumers’ locks. Validation uses offline tests and mocked transports; no printer is contacted.

## 1.2.17 — 2026-10-27

### Fixed

- Accept the official OrcaSlicer `M620.17 T<nozzle> S<target> L-1` preheat for an unused nozzle on X2D, H2D and H2D Pro. Keep the target bounded by the hardware limit and every declared material, restrict the physical nozzle to 0 or 1, and do not invent a filament/AMS position. Ported from bambu-printer-mcp 1.1.38 following [ZombieLurker's H2D report](https://github.com/DMontgomery40/bambu-printer-mcp/issues/73). Reproduced and validated here with offline file-inspection regressions; no physical print was run.

### Dependencies

- Update the MCP SDK to 1.32.2 and Axios to 1.21.0 within their supported major versions. Verify MCP startup and HTTP header/body handling alongside the adapter and package tests. Thank you to the [MCP TypeScript SDK contributors](https://github.com/modelcontextprotocol/typescript-sdk) and [Axios contributors](https://github.com/axios/axios/releases/tag/v1.21.0).

## 1.2.16 — 2026-10-26

### Documentation
- Show the documentation site's social card directly below the README title and link it to the site.

## 1.2.15 — 2026-10-26

### Documentation
- Link the upstream reports for FULU's Linux host: the missing `printer.cer` ([FULU #52](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/52)), the segfault on printer-connection calls before a certificate folder is set ([FULU #53](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/53)), the abort on a missing `create_agent` log folder ([FULU #54](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/54)), and the abort when its input closes after an agent exists ([FULU #55](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/55)). This server refuses the methods behind #52 and #53. `fulu_bambu_network_rpc` can reach #54 with a missing `log_dir`, and #55 after `net.create_agent` once every request is answered; that abort is the one 1.2.14's validation saw.
- Link the proposed fixes for FULU's CLI crash, [FULU #56](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/pull/56) and [FULU #57](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/pull/57). With both, a patched macOS arm64 build answers `--help` and slices a P1S cube; FULU v1.0.0 crashes on both.
- Credit OrcaSlicer's fix for the 2.4.2 `PartPlate::check_outside` CLI crash: [OrcaSlicer #14415](https://github.com/OrcaSlicer/OrcaSlicer/pull/14415) by packerlschupfer, released in 2.5.0-alpha. The STL transform workaround stays while 2.4.2 is the latest stable release; FULU's CLI has the same crash until it takes that fix.

### Tests
- Write the STL manipulator smoke test's outputs to a scratch folder that it removes. Every `npm test` run used to leave six output folders in the repository's `test/` directory.

## 1.2.14 — 2026-10-25

Ported from [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) 1.1.34. Its evidence came from real P1S runs and an x86-64 Linux FULU container; this repository's validation is noted in each entry.

### Fixed

- Let H2D printers with stock nozzles print. Every print stopped with `Printer nozzle 0 information is unreliable, abnormal or unknown` because the HS01 nozzles report `stat: 1` permanently. Bambu Studio reads bit 0 of `stat` as "information unreliable" and bits 1-2 as abnormal or unknown. Nozzles that report no identity chip (`sn: "N/A"`) now pass bit 0, and their configured diameter and type are still compared with the job. The Bambu print prompt names them so a person confirms they match the installed hotends, and checks log them once per printer on stderr, so a headless setup still records them. Abnormal or unknown nozzles still block, and a chipped nozzle with unreliable information asks for a refresh on the printer. Reported by [MorganFreeeman](https://github.com/MorganFreeeman) in [bambu-printer-mcp #67](https://github.com/DMontgomery40/bambu-printer-mcp/issues/67) with idle and mid-print H2D firmware 01.04.00.00 reports. Validated here with that report in mocked-status regressions; no H2D hardware was available.
- Say "declined or cancelled" when a person or the MCP client declines a hardware confirmation, instead of advising a client with elicitation support; clients without elicitation still get that advice. Ordinary print and heating prompts name the opt-out that applies to the printer: `PRINT_REQUIRE_CONFIRMATION=0`, or also `BAMBU_REQUIRE_CONFIRMATION=0` for Bambu printers. Bed-clearance confirmations say a person must accept them. Also from [bambu-printer-mcp #67](https://github.com/DMontgomery40/bambu-printer-mcp/issues/67); validated with mocked Bambu and generic adapters.
- Stop `get_printer_status` on Bambu printers from reporting `UNKNOWN` when the printer's first MQTT push is a sparse hello (model and modules). The read returned as soon as any data had arrived; it now waits, within its existing 1.5 s bound, until the full status has merged. bambu-printer-mcp saw this twice on a P1S; validated here with a delayed-push regression.
- Stop `slice_stl` option combinations from crashing OrcaSlicer's CLI. OrcaSlicer 2.4.2 segfaults in `PartPlate::check_outside`, which needs the GUI, when `scale` or `rotate_x`/`rotate_y` moves an object below the bed while arranging, the default for STL input. For STL input with OrcaSlicer or FULU, the server applies scale and rotations to a copy of the mesh in Orca's own order (scale, then X, then Y, then Z) and omits those flags; for 3MF input with `arrange: true` it refuses that combination with an explanation. `repetitions` on an STL now uses Orca's `--clone-objects`, which cannot be combined with `clone_objects`. The `repetitions`, `arrange` and `clone_objects` descriptions now state the CLI's real limits. Bambu Studio keeps every flag. bambu-printer-mcp verified the crash and fix against OrcaSlicer 2.4.2 on Linux, including the 10 × 20 × 30 mm rotation-order check; this repository's regressions use a fake CLI that records the mesh it receives.
- Report how a Bambu-compatible slicer failed: Bambu Studio and OrcaSlicer failures now name the CLI's own reason, from the `result.json` it writes on Linux or from its exit code, next to the existing exit code or signal and output tails. Validated with a fake CLI.
- Make FULU BambuNetwork bridge probes work with FULU's v1.0.0 Linux host. The host exits when its input closes, dropping requests it has not answered, so every probe and RPC call returned no responses; the server now keeps the input open until each request is answered. On Linux it passes `PJARCZAK_BAMBU_NETWORK_SO` and `PJARCZAK_BAMBU_SOURCE_SO` inside `PJARCZAK_BAMBU_PLUGIN_DIR` unless set, because the host opens them from its working directory ([FULU #51](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/51)). The default Linux bridge command pipes the host through `cat`, because the host exits 101 on the socket stdout Node.js provides ([FULU #50](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/50)); probes and RPC results explain exit code 101, and the FULU guide documents a wrapper for custom commands. A handshake from a host that could not load the networking plug-in is no longer reported as ready, and `file open failed` names the missing setting. A host that stops answering times out with its stderr, how many requests went unanswered and any hints, and Linux setup checks report the library paths that reach the host, including ones you set. macOS bundle notes and wrapper commands appear only for macOS, and the wrapper command only when the wrapper exists. Linux host bugs were reported with diagnosis and upstream issues by [Aaron Roberts (aaroberts)](https://github.com/aaroberts) in [bambu-printer-mcp #68](https://github.com/DMontgomery40/bambu-printer-mcp/issues/68). Validated with a fake host that exits on end of input, and in the maintainer's x86-64 Linux container (QEMU emulation) against FULU's real v1.0.0 host and networking plug-in 02.05.02.58: probes were ready through the default command and the wrapper, a directly launched host returned exit 101 with its explanation, and a missing plug-in folder returned the `file open failed` explanation. `net.create_agent` through `fulu_bambu_network_rpc` created an agent; the host then aborted while exiting, after answering. No printer was contacted. bambu-printer-mcp's bridge LAN printing, certificate, `-4030` and job-name changes do not apply: this server refuses raw bridge print and printer-connection methods and prints over its direct MQTT/FTPS path.

### Documentation

- Add the FULU guide's Linux host setup and an "Upstream bugs and workarounds" table naming FULU #50 and #51, the FULU runtime's missing `printer.cer`, the FULU v1.0.0 CLI crash, the OrcaSlicer 2.4.2 `check_outside` crash (related to the closed [OrcaSlicer #13328](https://github.com/OrcaSlicer/OrcaSlicer/issues/13328)), and the Bambu plug-in's `-4030` design, with what this server does about each.

### Dependencies

- Move the direct `zod` dependency to 4.6.7 for [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), memory exhaustion when validating oversized constrained collections; every zod 3 release is affected. The MCP SDK and zod-to-json-schema both accept zod 4, and this server does not import zod itself. Update body-parser to 2.4.0 ([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828)), fast-uri to 3.1.9, follow-redirects to 1.16.2, hono to 4.13.14 and ip-address to 10.7.5 for their new advisories. `npm audit` now reports no vulnerabilities. The documentation site's VitePress development server still pulls vite 6.4.3 and esbuild with advisories that have no VitePress 1.x fix; they affect only `vitepress dev`, not the published static site.

## 1.2.13 — 2026-10-20

### Dependencies

- Refresh the reproducible installation/test lock from MQTT.js 5.10.4 to 5.16.1, including its fix for reconnecting when the previous stream is already destroyed. Keep bambu-node pinned at 3.22.21 and preserve the server's checked MQTT wire format and rejection guard. Thank you to [Henk Kraal (hkraal)](https://github.com/hkraal) and the [MQTT.js maintainers](https://github.com/mqttjs/MQTT.js/releases/tag/v5.16.1).
- Update the documentation build's source-map-js to 1.2.2 for [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q), which addresses indexed source-map offsets blocking the event loop. Thank you to [7rulnik](https://github.com/7rulnik/source-map-js/pull/79). Refresh compatible Node 18 typings and MQTT's required transitive packages.

The root lock controls `npm ci`, including CI and reproducible local installs; npm does not ship that lock to consumers. Existing parent projects can retain older transitive MQTT versions and must refresh their own locks. This is not a new published MQTT minimum or a claim that every advisory is resolved. Remaining nodemon/chokidar/braces and VitePress/Vite/esbuild development-server advisories have no compatible automatic fix; no major upgrade or downgrade is forced. Printer safety behavior is unchanged and no physical printer operation is performed.

## 1.2.12 — 2026-10-13

### Fixed

- Correct fresh H2C (`31B`) and H2D Pro (`239`) returned-serial identity without trusting configured identity or suppressing conflicts. Accept a cloud print-job identifier in `model_id` only when another recognized observed model or returned serial identifies the printer; unknown actual model fields still reject. Port reports from Adam (@adamkaplan, [fork #47](https://github.com/DMontgomery40/bambu-printer-mcp/issues/47)) and JaviOFC ([fork #36](https://github.com/DMontgomery40/bambu-printer-mcp/issues/36)).
- Accept Bambu Studio 02.08 P2S per-variant nozzle tables alongside the selected plate header, and the exact P2S `M145 P0/P1` airduct forms. Preserve selected extruder/variant conflicts and independent thermal checks. Port Izzy Mansurov's (@sapoepsilon) code and regressions from [fork #33](https://github.com/DMontgomery40/bambu-printer-mcp/pull/33), including the subsequent selection-validation corrections.
- Accept the official H2C startup forms only inside its single bounded executable startup block, with independent base/derived nozzle and bed checks and declared filament positions. Keep configuration `layer_change_gcode` keys from ending startup; actual layer markers and extrusion still close it. Reject unchecked `G383 U` targets outside the allowance. Thanks to Adam for [fork #48](https://github.com/DMontgomery40/bambu-printer-mcp/issues/48) and the exact vendor template evidence.
- Accept the official X2D bare material-switch `B` flag and exact `M620.22 I<declared filament> P1` runout-purge form while rejecting unsupported variants and preserving heater ceilings. Thanks to Travis Cashman (@travismcashan) for [fork #44](https://github.com/DMontgomery40/bambu-printer-mcp/issues/44). These are file-inspection changes; no native X2D helper is added to this server.

### Dependencies

- Update basic-ftp to 6.2.3 for [GHSA-r4jh-29pc-gfqr](https://github.com/patrickjuchli/basic-ftp/security/advisories/GHSA-r4jh-29pc-gfqr): rejected control-character passwords/resume paths no longer cause an uncaught exception or leave the client unusable, and rejected PASS errors omit the password. Keep bambu-node pinned and preserve the parent's direct MQTT wire-shape and rejection guard.

Validation uses mocked transports, the pinned official H2C template, unsafe-file mutations, and clean package installations. No physical printer operation is performed or claimed.

## 1.2.11 — 2026-10-06

This release also includes the safety, slicing, Blender, and documentation
changes prepared as 1.2.10 below. Version 1.2.10 was not published to npm.

### Fixed

- Send Moonraker's configured `API_KEY` as `X-Api-Key` on every request,
  including multipart uploads and remote-file inspection downloads. Thanks to
  Jack Manning (@EastArctica) for [#30](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/30)
  and Klipper 0.13.0 authentication evidence. Loopback tests cover authenticated
  and trusted-client configurations; no maintainer physical print was run.
- Correct fresh Bambu A1/A1 mini serial identity (`039` / `030`) and accept the
  official A1/A1 mini `M109 H` wait parameter without weakening independently
  checked S/R temperature targets. Port the fork's fixes reported by @Steavie
  ([#39](https://github.com/DMontgomery40/bambu-printer-mcp/issues/39)) and implemented
  by @nitpreet22 ([#41](https://github.com/DMontgomery40/bambu-printer-mcp/pull/41)).
  Covered by mocked identity and file-inspection regressions.
- Keep model parsing, slicing, and STL diagnostics on stderr so they cannot
  corrupt stdio MCP messages, following @travismcashan's report in the fork's
  [#44](https://github.com/DMontgomery40/bambu-printer-mcp/issues/44). Subprocess
  regressions check the compiled parser and slicer.
- Make Bambu file metadata lookup read-only through the shared FTPS client;
  remove the obsolete `bambu-js` dependency that created directories during reads.

### Dependencies and interoperability

- Update the MCP SDK to 1.32.1, basic-ftp to 6.2.2, JSZip to 3.10.2, dotenv
  within version 16, and proxy-addr to its patched release. The production npm
  audit reports no vulnerabilities; unresolved nodemon watcher advisories are
  development-only and remain deferred rather than forcing an unsafe downgrade.
- Verify discovery, invocation, and STL export with upstream mcp-for-blender
  2.1.9 and the former blender-mcp 2.0.0 package in isolated Blender 5.0.1.
  The exported fixture has 12 triangles and measures 40 × 20 × 10 mm. This
  verifies application interoperability, not a user's live scene or a print.

### Discovery

- Add the official MCP Registry ownership field and server metadata for the
  npm package. The listing documents printer backend configuration and marks
  API keys and Bambu LAN access codes as secrets.

## 1.2.10 — repository changes, not published to npm

### Safety

- Port the bambu-printer-mcp print safety gate to every Bambu print and heat
  route (print_3mf, start_print, upload_gcode with print, process_and_print_stl,
  set_printer_temperature). Each route inspects a private snapshot of the exact
  selected plate or G-code (every S/R heater target and tool change), enforces
  per-model hardware and declared-material ceilings, and checks a fresh MQTT
  report of the printer's model, serial, nozzle, state, errors and loaded
  filament before, after the human confirmation and again before dispatch.
- Ask a human through MCP elicitation before every print start and positive
  heating command. PRINT_REQUIRE_CONFIRMATION=0 (all printers) or
  BAMBU_REQUIRE_CONFIRMATION=0 (Bambu only) opts out for headless clients; a
  printer reporting a finished job still asks. Clients without elicitation are
  refused with instructions.
- Validate temperatures as finite, non-negative numbers before connecting.
  Heater-off (0) and cancel are never gated and cancel pending checked prints.
- Start remote files only after downloading and inspecting them, then start a
  uniquely named checked copy (Bambu, OctoPrint, Moonraker, Duet). Repetier,
  Prusa and Creality refuse remote starts because no verified download route
  exists; upload the local G-code with print=true instead.
- Gate OctoPrint, Klipper/Moonraker, Duet, Repetier, Prusa and Creality with
  shared thermal checks: independent nozzle/bed/chamber ceilings (defaults
  300/120/60 °C, server-only PRINTER_MAX_NOZZLE_TEMP, PRINTER_MAX_BED_TEMP,
  PRINTER_MAX_CHAMBER_TEMP), material ceilings, a declared material for
  positive nozzle heating (G-code filament_type or the new material argument),
  and adapter state checks that refuse printing, paused, errored, offline or
  unreadable printers. Klipper macro parameters that name a heater are checked;
  macro bodies on the printer cannot be inspected.
- Stop again when a cancel arrives while an OctoPrint or Repetier
  upload-and-print is still uploading, so the cancellation wins.
- Pass `nozzle_type` and `bed_type` through `process_and_print_stl` slicing.
- Refuse RepRapFirmware `M144` bed standby/activation, which heats to stored
  temperatures the job does not show.
- Refuse RepRapFirmware `M568 A1/A2` tool activation unless the job itself set
  that tool's standby/active target first; activation-only commands would heat
  to an uninspected printer-side value.
- Fix process_and_print_stl, which only logged a temperature mismatch and kept
  printing and whose check missed R targets. Expected extruder_temp/bed_temp
  must now equal the sliced job's highest S/R target or nothing is uploaded.
- Stop print_3mf from uploading the original project when auto-slicing fails
  or the selected plate has no G-code.
- Behavior changes: print_3mf compares bed_type (default BED_TYPE, else
  textured_plate) with the sliced plate's bed metadata, so a file sliced for
  another plate or without bed metadata is refused until bed_type matches.
  Moonraker complete/cancelled, PrusaLink FINISHED/STOPPED and Bambu FINISH
  count as a finished job, so the first print after a previous job always asks
  a human to confirm the bed is clear, even with confirmation opted out.
  Generic print uploads need a plain filename so the started file is exactly
  the uploaded one.
- Refuse raw FULU bridge print methods, printer messages and unknown methods in
  fulu_bambu_network_rpc; allow_mutating_method now covers only agent/session
  setup methods.
- Publish Bambu safety commands with string sequence ids and keep bambu-node's
  internal parser errors (H2-series serials, PAUSE to IDLE after a cancel) from
  terminating the server, without patching bambu-node.
- Fix OctoPrint nozzle targets (tool0 instead of extruder) and use the DSF
  raw-text /machine/code and PUT /machine/file routes for Duet.
- Give people 10 minutes to answer confirmation prompts
  (PRINT_CONFIRMATION_TIMEOUT_MS) instead of the MCP SDK's 60-second default,
  and report an unanswered prompt as a timeout. Previously a slow answer was
  reported as missing elicitation support, which pointed users at disabling
  the prompt.
- Report what a Bambu printer did after a print command instead of assuming
  success: watch fresh reports (BAMBU_DISPATCH_CHECK_MS, default 15 s) and
  return `dispatch: "started"` or `"unconfirmed"`, or fail with an explanation
  when firmware 01.08.05+ refuses the command (HMS 0500-0500-0001-0007, needs
  LAN Only Mode and Developer Mode). Found on a real P1S, where the old code
  reported "sent successfully" while nothing printed.
- List Bambu files over FTPS directly (ported from bambu-printer-mcp): the
  previous bambu-js listing returned empty folders on every failure,
  including on a healthy P1S with 286 files.
- Explain credential rejections (Bambu MQTT "Not authorized", FTPS 530,
  HTTP 401/403) as a changed access code or API key instead of advising a
  retry, and mark safety refusals as not retryable.
- Evidence: unit tests and MCP-level tests with mocked MQTT/FTPS boundaries and
  loopback HTTP printer APIs cover every gate. One real P1S run (firmware
  01.08.05 or later, LAN Only Mode off) exercised the Bambu path: fresh MQTT
  status and AMS reads, the nozzle-type gate correctly refusing a job sliced
  for a stainless nozzle on a hardened-steel printer, human confirmation, and
  the checked FTPS upload. The firmware then refused the start command (HMS
  0500-0500-0001-0007), so nothing printed; that finding produced the dispatch
  check above, whose logic is unit-tested but not yet seen against the
  firmware. No printer was heated. The other backends are verified against
  mocked APIs only.

### Slicing

- Resolve BambuStudio, OrcaSlicer, and FULU OrcaSlicer-bambulab CLI profiles
  before slicing. The exact model/nozzle machine preset must exist in the
  selected installation, `inherits` and `include` chains are flattened, and
  the model's `cli_config.json` entry is validated. A raw inherited preset
  such as P1S 0.4 is no longer passed to BambuStudio, which rejected it with
  exit 239 ("process not compatible with printer").
- Stop before running the slicer on missing presets, wrong nozzle sizes,
  missing parents or includes, cycles, malformed profiles, missing process
  or filament files, and machine/process lists in `slicer_profile`.
- Report slicer failures with the exit code or signal, timeout state, and
  stdout/stderr tails, plus slicer-specific suggestions instead of printer
  connectivity advice.
- Give every STL edit and slice its own output folder, so concurrent requests
  for same-named inputs cannot replace each other's result before it is used
  or printed, and write prepared slicer profiles atomically.
- Extend bases under the model (Z-up) instead of along Y; `extend_stl_base`
  and `process_and_print_stl` previously added the base to the model's side.
- Require a nonempty `Metadata/plate_<n>.gcode` in Bambu-compatible output.
  A checksum-only archive, missing output, or stale file from an earlier run
  is an error.
- Add `nozzle_type` (and `BAMBU_NOZZLE_TYPE`) so jobs can be sliced for the
  installed nozzle. Bambu machine presets assume the stock nozzle (stainless
  steel on P1S/P1P/A1), and the print gate compares the job with the
  printer's report, so a P1S with a hardened-steel nozzle could never print a
  CLI-sliced job.
- Keep OrcaSlicer's absolute-extrusion normalization when the machine preset
  owns the layer-change G-code, so isolating machine settings cannot pair
  absolute E with the machine's `G92 E0` resets.
- Drop machine settings carried by process or filament files, including
  template 3MF project settings exported for another printer, so they
  cannot replace the selected preset's start G-code.
- Add `bed_type`, `load_filaments`, `load_filament_ids`, `filament_colours`,
  template selection, and the Bambu CLI placement and transform options to
  `slice_stl`. Slicing accepts `p2s`, `h2s`, and `h2c` when the installed
  slicer includes those presets. Generic OrcaSlicer keeps its
  `machine;process|filament` path unless the call passes `bambu_model`.
- Add `slice_with_template`, `list_templates`, `save_template`, and
  `get_slice_settings` for a local template registry (`BAMBU_TEMPLATE_DIR`).
- Add `BAMBU_PROFILES_ROOT`, `BAMBU_SLICER_PROFILE_DIRS`,
  `BAMBU_TEMPLATE_DIR`, and `BAMBU_TEMPLATE_3MF_PATH` configuration.

### Blender MCP

- Add `blender_mcp_export_stl`, which exports named objects from the live
  Blender scene to a new, verified STL. It writes world-space evaluated
  geometry without changing the scene, selection, or mode, checks the export
  receipt and triangle count, never overwrites files, reports bounding-box
  dimensions measured from the written file, supports `scale`, and warns when
  geometry looks like it was modelled in metres. Blender MCP's own
  `export_scene` writes GLB/FBX only, so edits made through
  `execute_blender_code` previously had no verified path to a printable STL.
- Report measured bounding boxes for every verified STL, including
  `blender_mcp_edit_model` results.
- `blender_mcp_status` lists tool names and summaries by default (about 8 KB
  instead of 60 KB against mcp-for-blender 2.1.1) and returns full input
  schemas through `tool_names` or `include_schemas`.
- Surface the Blender addon's own exception message when an export fails, and
  point configuration errors at the renamed `mcp-for-blender` package and the
  addon's GUI-only requirement.
- Add `scripts/blender-live-check.mjs`, an opt-in check against a real,
  isolated factory-settings Blender. Verified with Blender 5.0.1 and
  mcp-for-blender 2.1.1, together with an end-to-end phone-case refit
  (import, measure, refit, fit check, export, and a real BambuStudio P1S
  slice). No physical print was made.

### Documentation

- Restructure the README around a copy-and-paste "Set up with your agent"
  request and "What to ask your agent" examples, move manual configuration to
  docs/SETUP.md, and add docs/SLICING.md, docs/FULU.md, docs/BLENDER.md, and
  CONTRIBUTORS.md.
- Publish a generated documentation site to GitHub Pages
  (https://dmontgomery40.github.io/mcp-3D-printer-server/).
- Make AGENTS.md the tracked source of truth for release, review, community
  triage, safety, and Blender rules.

## 1.2.9

- Address Bambu FTPS upload failures reported in #22 by using TLS 1.2 control
  and data channels with explicit host identity and verified session reuse,
  including the Node 22/24 wrapped-socket session regression. Physical X1C firmware
  confirmation remains outstanding; no printer commands were sent in testing.
- Port standard Blender MCP discovery, tool forwarding, and verified STL edit
  support from the Bambu fork. Preserve this server's legacy shell/stdin bridge.
- Validate binary STL edits in bounded memory and cap ASCII inputs at 4 MiB.
- Apply edit deadlines and cancellation to STL validation as well as MCP calls.
- Require the Bambu model on raw print starts and upload-with-print, matching
  the fork's safety checks. Keep uploads without printing available.
- Isolate server and inline-upload scratch paths to prevent filename traversal
  and collisions from overwriting or deleting unrelated files.
- Refresh vulnerable dependencies, pin the supported bambu-node API version,
  declare the TypeScript build dependency, build before npm packing, and report
  the actual package version during MCP initialization.
- Keep generated dist files out of Git and validate clean builds, protocols,
  package installation, and Docker builds in CI.
