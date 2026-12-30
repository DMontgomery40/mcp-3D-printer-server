# Counterpart and the standalone code-CAD engine

**[Counterpart](https://counterpart.dtmont.com/)** ([github.com/DMontgomery40/scan-to-make](https://github.com/DMontgomery40/scan-to-make), GPL-3.0) is an open-source app that sits on top of `bambu-printer-mcp` and `mcp-3D-printer-server`. Walk around an object with an iPhone or iPad Pro LiDAR scanner, take a photo with a ruler, describe a part in plain words, or paste a MakerWorld, Printables, or Thingiverse link. Counterpart cleans up or designs the part on your own computer, shows top and bed-side renders of the exact sliced file before you print, and monitors the job through whichever printer MCP you run.

Everything that knows about printers, slicers, filaments, firmware, and CAD lives in the MCP servers — not in the app. You can use the entire code-CAD engine, prompt pack, and physics verifier from Claude, Codex, or any other MCP client without ever installing Counterpart.

- **Website & setup:** [counterpart.dtmont.com](https://counterpart.dtmont.com/) ([Help & Privacy](https://counterpart.dtmont.com/help))
- **iPhone & iPad public beta (TestFlight):** [testflight.apple.com/join/S4tExVzp](https://testflight.apple.com/join/S4tExVzp)
- **Mac, Android & Linux releases:** [github.com/DMontgomery40/scan-to-make/releases](https://github.com/DMontgomery40/scan-to-make/releases)

<p align="center">
  <img src="./images/counterpart/counterpart-strip.webp" class="cp-strip" alt="Counterpart on iPhone and Mac. Left: a scanned DAD desk sign rebuilt as a two-colour copy, ready to print, on iPhone. Centre: the Mac print sheet for a Bambu Lab P1S, showing the sliced plate from the top and from the bed side before it prints. Right: an iPhone Lock Screen Live Activity following a print at layer 106 of 212." />
</p>

<p align="center"><sub>Real captures, unretouched: a scanned sign rebuilt as a two-colour copy on iPhone · the Mac print sheet, drawn from the sliced file it sends · a print's Live Activity on the iPhone Lock Screen.</sub></p>

## How Counterpart connects: one thin front end, two fast-moving MCPs

Printer firmware, slicers, filament systems, and CAD tools change weekly. Mobile app stores do not take four-times-daily updates. So Counterpart is split across a strict boundary:

- **The app and local companion (`scan-to-make`)** handle capture, project history, model previews, Live Activities, and pairing. They carry no printer protocol code, no slicer presets, no printer-model tables, and no matching on printer error strings. A TypeScript AST test (`mcp-contract.test.mjs`) and the repo's merge gate enforce that boundary mechanically.
- **The printer MCP servers (`bambu-printer-mcp` and `mcp-3D-printer-server`, GPL-2.0)** own every printer backend, slicing safety check, filament matcher, design prompt, and headless CAD tool.

The companion runs on your Mac or Linux computer, spawns `bambu-printer-mcp` (for Bambu Lab printers) or `mcp-3D-printer-server` (for OctoPrint, Klipper/Moonraker, PrusaLink/Prusa Connect, Duet, Repetier-Server, Creality, and Bambu) over local stdio, keeps one long-lived session per printer, and serves paired phones over pinned-certificate HTTPS. No phone talks directly to a printer or an MCP server.

Both MCPs expose the same `counterpart/1` and `cad/1` contracts:

- For a discovered printer, use `url` when present on a service with a URL address field. It includes the service’s advertised path. Discovery never returns TXT credentials. In `counterpart_setup_fields`, the host field’s optional `urlDefaults` tells clients how to compare offline profiles. A plain host uses `scheme` and the configured port or `port`. A URL keeps its own port, including an explicit 80 or 443. When it has none, apply a separate port unless listed in `ignorePortsForUrl`. Compare the resulting URL with the hostname lowercased, standard scheme ports and trailing slashes removed, preserving path case. A separate path is a separate printer with its own key.
- To size a scan, use `get_stl_info`, `rotate_stl` with `angle_x`, `angle_y` and `angle_z` in degrees, then `scale_stl` with the factors for the rotated axes. Check the tool inputs before editing and verify the output dimensions. The rotation uses XYZ Euler angles about the centre of the bounding box.
- Printer and job contract: `counterpart_printer_info`, `counterpart_print_progress`, `counterpart_discover_printers`, `counterpart_setup_fields`, `counterpart_propose_filaments`, `counterpart_design_context`, `counterpart_make_3mf`, `counterpart_part_meshes`, `counterpart_print_record`, `counterpart_print_assess`, `counterpart_diagnostics`, and `counterpart_self_check` (plus `counterpart_print_route` on Bambu for LAN/Cloud route selection).
- Headless CAD and guidance contract: `cad_status`, `cad_setup`, `cad_run`, `cad_examples`, `cad_check_fit`, `cad_view`, `design_guidance`, and the `cad_design` and `fdm_*` prompts.

### Load design guidance

Call `counterpart_printer_info` with `configured_only: true`. Its `designPrompts` field supplies the names for `prompts/get`. Read `design` and `slicing` for a design pass. Read `cad` for a code design when available. The first `cad_run` sets the engine up by itself. Use `cad_status` to check whether it is ready or was taken out (`removed`).

Each item in `onDemand` has a `name` and a `when` condition. Pass those instructions to the worker with the tool named in `onDemandTool` (currently `design_guidance`). The topics are tool arguments. Some have no separate prompt. For a clip fitted over an existing part, the worker reads both the fit and flexure topics. The tool accepts one name per call. This works without a live printer.

### Filaments on an unsliced 3MF plate

For each part, the service resolves the wall, sparse infill and solid infill assignments separately. If all three use other colours, the base colour alone does not add a spool to the picker. For a single-volume Studio object, Studio reads its base colour from the object. A `set_part` colour edit updates that assignment as well as the part. Separate feature colours stay in place. In a CAD script, `part.filament` reports the base assignment. Calling `add_part` keeps that assignment on the original part even when the imported file contains an unused part colour.

The pre-slice list is an estimate. Painting, supports and layer ranges can affect what prints. For a sliced plate the service uses the slicer's recorded filament IDs.

### Check the loaded spools

Use `trays` for choices. If `counterpart_propose_filaments` includes `unavailable`, show those rows separately with the supplied `reason`. A row always identifies the `slot`, `label` and `feed`. Its `name`, `colour`, `material` and `filamentId` appear when known. Check the reply again after changing a spool.

A missing local filament profile prevents slicing with that spool. A compatible pre-sliced plate can use the same spool without a local profile. On a Bambu printer, the fresh AMS sensor report takes precedence over the colour and material left behind in an empty slot.

### Choose one spool for an unsliced model

Call `counterpart_propose_filaments` with `{"filaments": [], "single": {"preferredMaterial": "PLA"}}`. The server checks the loaded spools and their slicing profiles. It prefers a matching material when available, then the current spool within that group, then the first usable spool. Use `material` for a required material. A spool can be loaded without being selected.

The reply includes the available `trays`, a `single.proposedSlot`, the `selectedSlot`, a reason and a note. A printer with a fixed feed can report a material without a slot or colour. It offers no selectable trays. When no material is reported, a preference needs a matching profile. The response explains that the loaded spool is unverified. A required material must be verified. A reported material with no matching profile stops the job. Stop on `single.needsChoice` or any `problems`. Use the returned `selection`, `profile` and `colour` for the job.

For a fixed feed with no material sensor, an empty `single` request can return `single.useSlicerDefault: true`. A fixed feed has no selectable tray, so omit `feed`, `slot` and `chosen`. Show the note and keep the slicer's normal preset. There is no verified material, slot or profile to supply. A required material still needs a matching report. When Spoolman reports a spool, compare `single.spoolId` again before sending the print. Two spools can have the same colour and material. If an active spool cannot be read, check the connection and retry.

To pick a different tray, send its complete identity in `chosen`, for example `[{"index":1,"slot":2,"colour":"#77EDD7","material":"PETG","filamentId":"GFG01"}]`. Return that same identity before sending the job. A changed or missing spool leaves the mapping empty. A bare `single.slot` asks for a new choice, so it cannot recheck an old one. For models with their own filament assignments, keep using the multi-colour request without `single`.

### Supported platforms

| Platform | Implementation | Notes |
|---|---|---|
| **iPhone & iPad** | Native Swift / SwiftUI (`CounterpartKit`, iOS/iPadOS 27+, RealityKit, ActivityKit Live Activities, WidgetKit) | LiDAR walk-around Object Capture requires an iPhone Pro or iPad Pro with LiDAR. Non-LiDAR devices can describe, photograph, review, and print. |
| **Mac** | Native Swift / SwiftUI menu-bar app + bundled Node companion (`SMAppService`) | Apple silicon, macOS 27+, Developer ID signed and notarized, Sparkle 2 updates. |
| **Android** | Native Kotlin + Jetpack Compose (Android 8 / API 26+) | Walk-around photo capture; pairs with a Mac or Linux companion. |
| **Linux** | Tauri 2 + React/TypeScript + Three.js (Ubuntu 26.04 x86_64 `.deb` and `.AppImage`) | Runs its own bundled companion and bundled Python runtime. |
| **Windows** | Not supported yet | Neither the desktop app nor CAD process confinement is implemented on Windows. |

## Privacy and network model: zero tracking, plain accounting

Across Counterpart (Swift, Kotlin, Linux/Tauri, Node companion, relay, and `counterpart.dtmont.com`) and both MCP servers (including these VitePress docs, which use local search), there are **no analytics SDKs, no telemetry, no crash reporters, no ad networks, no tracking cookies, and no vendor cloud required to scan, design, slice, or print**.

"No tracking" should not mean hiding what actually touches the network. Here is every outbound network connection in the codebase, its default state, and what leaves your machine:

| Traffic | Default | What actually happens |
|---|---|---|
| **Local LAN (or your own Tailscale)** | On | Phone ↔ companion uses pinned-cert HTTPS; companion ↔ MCP uses local stdio; MCP ↔ printer uses LAN protocols (MQTT 8883, FTPS 990, TCP 6000, RTSP 322, HTTP). |
| **Your private Apple iCloud (CloudKit)** | On on Apple devices signed into iCloud | Uses `iCloud.com.scantomake.counterpart`'s `privateCloudDatabase` for automatic Mac discovery and off-LAN summaries/events (swept after 7 days). Stored in your own iCloud account; the developers cannot read it. |
| **Live Activity APNs relay** (`counterpart.dtmont.com/relay/v1/live-activity`) | On in signed Mac release builds; off in dev builds; toggleable in Mac Settings → Advanced | Exists only because Apple requires a team APNs key to sign Live Activity pushes. Sends `{token, kind, attributes, contentState, staleDate, priority, alert?}` (title up to 80 chars, printer name, progress, push token). The Cloudflare Worker stores no push tokens, payloads, or user data — only SHA-256 token hashes, keyed IP hashes, daily rate-limit counters, and 30-day dead-token deny entries; logs emit only `kind`, `outcome`, and APNs status/reason. |
| **Mac update check (Sparkle 2)** | On automatically in signed release builds (download stays manual) | Checks `counterpart.dtmont.com/appcast.xml` for newer signed Mac builds; never downloads or installs without your action. |
| **MCP auto-update (`npm`)** | On by default in companion; toggleable off in Settings | Queries npm after 2 minutes and then roughly every 6 hours (+ up to 30 min jitter) to update Counterpart-managed MCP copies while idle. Never modifies user git checkouts or global installs. |
| **AI design provider** | Opt-in; **Off** supported | Prompts and renders go only to the provider you configure: Claude Code CLI (run isolated with `--strict-mcp-config`, auto-memory/CLAUDE.md/hooks disabled; design workers can use web lookup for published product dimensions), Codex CLI, Anthropic API, OpenAI API, an OpenAI-compatible local server (such as Ollama on `127.0.0.1`), or Off. |
| **User-pasted model links & starter preview** | On user action / starter browse | Pasting a MakerWorld, Printables, or Thingiverse URL fetches that page/files. One starter card (`scan-platform`) loads a static preview PNG; the caliper starter uses a bundled local PNG. |
| **Design engine's first install** | On the first `cad_run`, or `cad_setup` with `install: true` | Nothing downloads when you install the MCP. The first design uses `uv` to fetch managed Python 3.12 (from GitHub) and pinned binary wheels (from PyPI), about 300 MB, once; it takes about 500 MB on macOS and 850 MB on Linux. When the computer has no `uv`, a pinned release is fetched from GitHub and its SHA-256 checked first. `cad_setup` with `remove: true` takes the engine out, and `CAD_ENABLED=0` prevents it altogether. At runtime, `cad_run` executes offline inside an OS sandbox with networking denied. |
| **Printer cloud routes** | Off by default | Only used if you explicitly configure Bambu Cloud (via the optional FULU BambuNetwork bridge) or Prusa Connect. |
| **Diagnostics export** | Manual local ZIP only — **never uploads** | `Export Diagnostics…` / `Share Diagnostics…` writes a local ZIP through a fail-closed redactor shared by the companion and both MCPs. Configured, environment, and tool-argument secrets are stripped in raw, URL-encoded, JSON-escaped, and all three byte-offset base64 forms; PEM blocks, JWTs, bearer tokens, API keys, emails, and home paths are scrubbed; suspect lines are withheld completely (`[line withheld: may contain a secret]`). Printer serials and local IPs are kept for debugging, so inspect the ZIP before sharing it. From 1.1.111 / 1.2.86, the redactor also covers HTML named entities, double-encoded tokens, N-element tuples, hyphenated name fields, timestamp-prefixed multipart headers, and wrapped multi-line bearer tokens. |

### Printer identity, precision and safety

Counterpart uses the printer serial number when available to associate measurements with the machine that produced the specimen. This supports precision, accuracy, material integrity and safety. Two printers of the same model can produce different clearances, stiffness and layer adhesion. A calibration from the wrong machine can make a part seem stronger or tighter than it is.

If no serial is available, Counterpart uses the configured printer identity. Check it after a machine swap, especially when reusing a network address. Match the physical spool, nozzle, process, orientation, conditioning and load history before relying on a reading. Repeat measurements show precision. Checking a known reference helps assess accuracy. Validate critical parts under their actual service conditions.

A hosted AI provider may receive printer identifiers, including serial numbers, in tool results, diagnostic text or project context. **If your organization restricts retention of printer serial numbers, use a provider and project approved for Zero Data Retention (ZDR).** Confirm coverage for the model, endpoint, tools and logging path you use. A subscription alone does not establish ZDR. A provider still processes requests under ZDR. If it must never receive a serial, use a fully local model with local tools and no cloud fallback, or remove identifiers before transmission.

Check [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data/) and [Anthropic commercial retention terms](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data) for eligibility and exceptions. See [NIST on measurement traceability](https://www.nist.gov/metrology/metrological-traceability) for calibration and uncertainty.

## Standalone headless code-CAD — and a shoutout to build123d

Both MCPs design, repair, check and show models with their own engine, and need no design application. Driving a desktop GUI CAD app from an agent hits structural walls: a window has to launch, dialogs block, edits lose parametric intent on raw meshes, and a single bad pass can burn 15 minutes and produce no file.

In October 2026 we chose **[build123d](https://github.com/gumyr/build123d)** as the foundation for a standalone, headless, zero-GUI code-CAD engine shipped directly inside both MCPs. Credit where it is due: **build123d** (0.13.0, Apache-2.0) and the **OCP / OpenCascade** B-rep kernel (`cadquery-ocp-novtk` 8.0.1.1.0, LGPL-2.1 with OCCT exception) do the real geometric heavy lifting here, alongside **[trimesh](https://github.com/mikedh/trimesh)** (5.2.0, MIT), **[Manifold / manifold3d](https://github.com/elalish/manifold)** (3.5.4, Apache-2.0), **[Shapely](https://github.com/shapely/shapely)** (2.1.2, BSD-3-Clause / GEOS LGPL-2.1), NumPy, SciPy, scikit-image, Pillow, Rtree, and **[uv](https://github.com/astral-sh/uv)** for reproducible managed Python 3.12 environments. Neither `bpy`, `Open3D`, nor `pymeshlab` is required.

Why build123d fits an agent-driven 3D printing loop so well:

- **True B-rep parametric output without a GUI.** Every `cad_run` exports both an STL for slicing and an exact OpenCascade **STEP** file, plus the readable Python source and a JSON file of named `P = {...}` parameters. Editing a cavity height or wall thickness means re-running `cad_run` with `script_path` and only the changed key in `parameters` — the engine substitutes `P` at the AST level *before* derived expressions execute.
- **Multi-colour, multi-plate 3MF projects (`project_3mf()`).** Scripts can assemble multi-part, multi-filament objects or edit a designer's existing `.3mf` (`add_part`, `replace_part`, `set_part`) while copying every untouched file — print settings, painting, plates, previews, and `Metadata/project_settings.config` — byte for byte. See [Multi-colour 3MF projects](./CAD.md#multi-colour-3mf-projects).
- **Scan measurement and mesh touch-up in the same sandbox.** The same confined runtime hosts `load_scan()` (strict unit conversion and declared up-axis rotation with no guessed rescaling), `measure_scan()` (turntable removal, 10-height cross-section profile, and 10 mm-tick silhouette renders), and `scan_touchup()` (L\*a\*b\* colour-region clustering, per-UV-island screened Poisson normal-map integration, opt-in stitch-scale `texture_relief()`, and `flatten` / `bead` / `cord` / `seat` primitives — about 21 s end-to-end on a 5,426 → 173,568 triangle crochet capture). See [Captured scan touch-up](./CAD.md#captured-scan-touch-up).
- **Fail-closed OS confinement and separate trusted inspection.** User/agent scripts never run unconfined and never get to self-certify their own geometry:
  - **macOS:** Seatbelt (`sandbox-exec`) blocks network, Apple events, Mach lookup, process inspection, signals, hard links, fork, all home/personal reads, and writes outside the job folder. External/USB/`noowners` volumes are refused up front (a fresh internal APFS install completes full setup in ~57 s, including ~28 s first import and ~15 s confined smoke test).
  - **Linux:** `bubblewrap` (`bwrap --unshare-all --cap-drop ALL --remount-ro / --remount-ro /tmp`) isolates user, mount, PID, and network namespaces. If `bwrap` or user namespaces are unavailable, setup and runs fail closed rather than retrying unconfined.
  - **Two-process verification:** `build()` runs inside the sandbox and writes geometry; a separate trusted inspection process checks watertightness, manifoldness, STEP solidity, body clearances, and `PURPOSE` physics, writes the confinement-protected `cad-result.json` receipt, and renders six orthographic views, a 28° perspective smooth-shaded 3/4 view, a 2668×1602 contact sheet, and the user-eye `use.png` view. Model `stdout` is returned as diagnostic text, never as a validation receipt. See [Readiness and isolation](./CAD.md#readiness-and-isolation) and [Library licences](./CAD.md#library-licences).

## Prompts and cookbook engineering

Good CAD tooling still produces bad parts if an agent writes a 300-line blind script and never looks at what it built. Both MCPs ship a structured prompt and cookbook system alongside the engine:

- **FDM Prompt Pack (`fdm_design`, `fdm_slicing`, `fdm_fit`, `fdm_flexures`, `fdm_multicolor`, `fdm_assembly`, `fdm_after_slice`, `guidance://fdm/*`, and the `design_guidance` tool):** Written to replace superstition with actual printer/material/nozzle tradeoffs. Instead of blanket rules like "never exceed 45° overhang", prompts ask for the loaded printer, nozzle, and filament; separate true dimension, measurement uncertainty, printer error, and functional clearance (`fdm_fit`); give material- and layer-plane-aware strain bands for compliant mechanisms (`fdm_flexures`); and cap post-slice churn (`fdm_after_slice`: cosmetic slicer warnings get one targeted fix and one re-slice, then stop).
- **Product-first cookbook (`cad_examples` + `cad_design`):** The `cad_design` prompt lists each of the 23 cookbook patterns (`cable_clip`, `wall_hook`, `drawer_divider`, `organizer_tray`, `plant_pot`, `knurled_knob`, `phone_stand`, `swept_hook`, `loft_handle`, `shelf_bracket`, `broom_grip`, `desk_edge_cable_holder`, `threaded_jar`, `desk_clamp_hook`, `bag_clip`, `hinged_box`, `bistable_clicker`, `chainmail`, `trigger_capo`, `spring_grip_mount`, `spring_grip_gauge`, `axial_bar`, `magnetic_catch`) in one `use_for` line. Fetch full scripts on demand. Before picking a mechanism, the worker names 2–3 real bought products it follows and checks the closest example by purpose. Examples based on a bought product cite its published dimensions, and all of them build `valid` in `cad_run`.
- **Build early, look every pass:** Workers produce a rough complete shape in the first few turns, then add one body, mechanism, or detail per `cad_run` and inspect `renders.perspective` before making the next edit.
- **Check runs vs final runs and honest drafts:** Any diagnostic, scan-measure, or `cad_check_fit` reference run passes `role: "check"`, which skips `PURPOSE`, can never be marked `final: true`, and is never shown as the user's model. A design run is recorded `final: true` in `cad-result.json` **only when `ready` is true** (both geometry checks and `PURPOSE` pass); otherwise the engine records `final: false`, `final_requested: true`, `final_refused` with concrete fix steps, and plain-English `draft_reasons` so clients can keep a clearly labelled draft without pretending it passed.

## Physics and geometry verification: why it exists and what it computes

### The failure that forced it

On November 11, 2026, an experimental design pass generated a 2016 Subaru Forester phone holder. It passed its own designer-written gate (`arm strain`) and came back geometrically watertight — yet sat square to the dashboard instead of facing the driver and hung off a 30 mm strip of tape with no load check, no held phone, and a fixed-face adhesive assumption. A three-model review panel scored it 2/10.

In the same week, a print-in-place audit caught chainmail links fused together at 48 interfaces, a ratchet pawl grazing its wheel while a severed frame hid behind an unchanged total solid count, and discs starting 1.6 mm in mid-air — all previously returning `valid: true`.

That led to two independent layers of verification inside the trusted inspection process (`src/cad/geometry.py` and `src/cad/purpose.py`), neither of which trusts the model script's own claims.

### 1. Multi-body geometry and clearance checks (`geometry.py` & `cad_check_fit`)

- **Mesh and B-rep validity:** Checks `trimesh` watertightness, consistent winding, positive volume, `manifold3d` `NoError`, OCCT `step_valid`, `step_solids` (catching shell-only STEPs), and STL/STEP bounding-box agreement (within 0.2 mm).
- **Per-pair solid clearance.** The inspector screens nearby pairs on tessellations, then uses OpenCascade for up to 32 exact calls within a time budget. It lists unresolved pairs separately. Check the 0.3 mm default against the actual process. Set `print_in_place_clearance_mm` in `P` for a different gap. Set the boolean `print_in_place` to `False` for a separately assembled pose to check only contact and overlap.
- **Build-plate contact and labelled-body integrity.** The inspector compares the lowest point with the plate at `Z = 0` (±0.05 mm). For elevated solids it traces nearby projected material down to the bed. The reported footprint coverage can be partial and still leave unsupported lines. Verify real support in the slice. Each declared body needs a unique label and a single solid.
- **Single-pose fit (`cad_check_fit`).** The inspector checks shell orientation and nesting, recentres both meshes together, and uses float64 Boolean interference and triangle surface distances. Any positive interference fails even at zero clearance. Only rigid transforms are supported. The result leaves insertion paths, manufacturing tolerances and deformation to separate checks.

### 2. The `PURPOSE` and `use()` physics verifier (`purpose.py`)

A solid design declares `PURPOSE = {...}` as static data (one literal declaration with optional numeric `$param` references) and defines a `use()` function returning the part in its used orientation (`Z` up, gravity `-Z`) together with labelled `held:<name>` and `world:<name>` bodies. Product-class rules are also inferred automatically from the text in `for`, `modelled_on`, and body names: any holder/mount/stand/cradle/bracket must declare what it holds and what it mounts to; anything in a vehicle gets a **1.5 g** jolt floor; any held phone, tablet, or screen must face the user's eye (`user`) within **25°**.

From `<name>.use.step` alone, the trusted inspector checks:

- **Shape identity (`use()` vs `build()`):** Confirms the part placed in `use()` is actually the same geometry `build()` prints. From **1.1.111 / 1.2.86**, per-solid rigid alignment with exact bipartite matching verifies each solid individually — allowing multi-solid designs (such as a pair of wall brackets) to move into their installed spacing while rejecting mirrored chiral parts (`det = -1`) and duplicate-pair swaps.
- **Held objects.** Named payloads must have plausible mass for their modelled size (0.03 to 8 g/cm³) and contact within 0.5 mm. The inspector checks intrusion using overlap volume and sampled local depth. Sampling may miss narrow penetrations. Distinct payloads and hardware cannot freely occupy the same space.
- **Mounting surfaces.** The contact calculation estimates bonded or bearing area from faces within 0.2 mm of a world surface, refining triangles near edges. Tape and resting supports require a slab extending over at least three times the contact footprint area with at least 3 mm of depth. Parallel normals alone cannot establish coplanarity. A stepped patch or a singular bending section cannot pass the planar stress calculation.
- **Load cases.** Mass and centre of gravity depend on the modelled volumes, chosen density and declared payloads and hardware. Gravity is 9.81 m/s². Vehicle jolts have a 1.5 g floor. Each held body receives a press case of at least 1.5 N. Review how actual construction and service differ.
- **Tape.** Centroid, area and second moments come from the contact triangles. The inspector reports edge tension and a shear bound including torsion. It screens sustained area at 57 cm²/kg of equivalent adhesive load and short-term stresses at 85 kPa, using both figures from the [3M VHB 5930 application guidance, page 4](https://multimedia.3m.com/mws/media/2366476O/3m-vhb-tape-5930.pdf#page=4). Turning an off-centre load into an equivalent adhesive load is this engine's own cautious rule. 3M gives no such formula. A timed shear coupon result cannot establish sustained tensile or peel capacity. Actual bonds, surface preparation and service temperature remain unverified. With mixed mounting methods the tape must also carry the entire load in the screen.
- **Resting stability.** Nonpositive compression or a centre of pressure on or beyond the footprint boundary fails equilibrium. A positive margin may still require friction. `static_mu` and `friction_source` supply pair-specific evidence. Without it the default 0.4 is an assumption and any required grip remains unverified. Friction demand under combined shear and twist is a necessary lower bound.
- **Scope.** Screw, clamp and hook reactions do not certify interface strength. A motion check covers only the specified paths and tolerances. Review unresolved intervals, load assumptions and `not_checked` advisories even on a ready design. See [Purpose and the design as used](./CAD.md#purpose-and-the-design-as-used).

## Real-world prints vs software verification

We keep a strict line between parts that actually ran on hardware and checks that are verified only in software and tests.

### Documented physical prints and hardware lessons (Bambu Lab P1S & X1C)

Every real failure below directly changed the MCPs or Counterpart:

- **Monitor-arm mic mount (`7f157a66`):** RØDE VideoMic GO II onto a 36 mm round monitor arm from a photo with a ruler; three design passes; printed on a Bambu Lab P1S and confirmed working.
- **Two-colour guitar pick (`a2bfa85a`):** Black pick with yellow inlaid text printed from iPhone to P1S using per-part AMS colour mapping; confirmed on device.
- **AirPods Max desk hanger (`5158831c`):** Early upright prints failed at layers 0 and 17 due to a floating cantilever; re-orienting onto its side printed cleanly and worked. A later under-desk-screw reprint hit a clogged/broken P1S nozzle around 30 mm height and printed air through layer 400/400 — directly motivating per-job flight records (`counterpart_print_record`) and camera-based early-layer checks (`counterpart_print_assess`).
- **Folding vernier caliper card with logo (`1f1c5515`):** **Failed on the printer** when an earlier workflow rebuilt from a merged STL, losing the designer's print settings and painted vernier ticks and dropping infill from 100% to 25% so the card wouldn't fold. That real failure led directly to the 3MF print-settings preservation gate and `project_3mf()`'s byte-identical archive editing.
- **Kass 3D scan platform (Screws plate):** Printed on P1S (201 layers, documented with chamber camera frames on `counterpart.dtmont.com`).
- **Published bag clip:** Printed through the app on P1S; physically worked poorly ("not a very usable clip"), feeding ergonomics and operating-force guidance back into `fdm_flexures`.
- **2016 Forester phone mount (`53a48b5e`):** A ~4 h 21 min PETG print of the redesigned mount started on P1S before the printer's nozzle broke/clogged; no physical fit confirmation is recorded.
- **Coupon plates & LiDAR scans:** Three single-printer PLA/PETG flexure/friction coupon plates (including a 13-coupon plate) ran on P1S; physical iPhone LiDAR scans (including a Leatherman Wave+ and a 68-photo desk sign) drove turntable stripping, `measure_scan()`, and green-screen keying.
- **Printer control verification:** Direct LAN printing, pause/resume/stop via FULU, and X1C firmware 01.12 `bambu_native` printing were verified on real hardware.

### Verified in software and automated tests — **not** physically printed or bench-tested

- **All 19 `cad_examples` cookbook scripts:** Built and validated headlessly through `cad_run` on Linux (`tests/cad-examples.test.mjs`), not physically printed.
- **Mounting and tape checks.** The fixtures in `tests/cad-purpose.test.mjs` and `tests/cad-bodies.test.mjs` exercise geometry, equilibrium and reference load calculations. They provide no physical drop, vibration or peel measurements.
- **Prototype code-CAD bottle holder and articulated unicorn:** Reported in [docs/CAD.md](./CAD.md) as software-verified prototypes only (with documented pose/scan-collision caveats), not physically printed.
- **`project_3mf()` multi-plate edit tests:** Verified by archive inspection and `list_3mf_plates` on Linux, not opened in Bambu Studio's GUI, sliced, or printed.
- **Android, Linux, and non-Bambu printer backends (`mcp-3D-printer-server`):** Covered by unit, emulator, virtual-printer, and community reports rather than maintainer physical-print sign-off.

## Where to go next

- [Design engine reference](./CAD.md) — first use, taking it out, confinement details, `cad_view`, `cad_run` contract, `project_3mf()`, `cad_check_fit`, `scan_touchup()`, and licences.
- [Installation and configuration](./SETUP.md) — connect this MCP server directly to Claude, Codex, or another MCP client.
- [FULU setup](./FULU.md) and [Slicing guide](./SLICING.md) — open-source slicing with FULU OrcaSlicer-bambulab and direct LAN printing.
- [Counterpart](https://counterpart.dtmont.com/) — try the open-source iPhone, iPad, Mac, Android, or Linux app on top of this server.
