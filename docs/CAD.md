# Code-CAD design engine

This is the server's own engine for designing, repairing, checking and looking at models. It uses build123d 0.13.0 (OpenCascade), with pinned trimesh, Manifold3D and Pillow for meshes and rendering, and needs no design application. It is in by default and sets itself up on first use. The same environment supports captured-mesh scripts. A separate prototype completed three cleanup workers in roughly 350–380 seconds with closed/manifold, byte-reproducible output scripts; its organic comparison used different rules, so this is not a universal quality/speed claim. This release supplies the libraries and coordinate preparation, not cleanup policy or algorithms.

A local prototype made a holder cavity at 65.800 × 28.800 mm, performed an exact +1 mm height edit in 137 seconds, and produced a valid articulated-unicorn mesh and STEP in 657 seconds after two historical Blender attempts timed out at 901 seconds with no model. The unicorn had actual endpoint errors and joint collisions in a claimed pose; the holders met calipers but collided with the inflated raw scan. Initial holder worker passes took 238–893 seconds, including the cold native-import stall; code-CAD is not uniformly fast. The sample is small, the environments differed, and no physical print or fit was verified. These results are no promise that every design works.

## First use

There is nothing to set up. The first `cad_run` downloads the engine's private Python and packages, proves them with a confined build, and then runs your design; the time this takes is added to that call's own deadline. On a clean Linux computer the first finished design took 21 seconds, install included; on a Mac without `uv`, 35 seconds. A first `cad_run` that waits for another call's install stops at its own timeout (`cad-queue-timeout`) and can be sent again. `cad_setup` with `{"install":true}` does the same install ahead of time, or repairs it.

Installing this MCP downloads nothing and starts no Python by itself. `cad_status`, `cad_setup` without arguments, `cad_check_fit` and `cad_view` never install anything: the last two answer that the engine is not set up yet.

## Take it out

`cad_setup` with **`{"remove":true}`** deletes the private Python environment, its interpreter and its working files, and leaves your saved designs alone. The engine then stays out: `cad_status` returns `removed: true`, `cad_run` refuses instead of installing again, and an update of this server does not bring it back. `cad_setup` with `{"install":true}` puts it back.

Set **`CAD_ENABLED=0`** in the MCP's environment and restart it to hide the engine too. No `cad_*` tools, `cad_design` prompt or `capabilities.cad` are registered. This does not disable printing or mesh tools, and does not remove files.

The engine lives in one folder:

- macOS: `~/Library/Application Support/mcp-3d-printer-server/cad`.
- Linux: `${XDG_DATA_HOME:-~/.local/share}/mcp-3d-printer-server/cad`.
- A custom **`CAD_DATA_DIR`** replaces that location.

This folder contains the private Python environment, managed interpreter and setup/fit working files. Saved designs are under the `output_dir` chosen for `cad_run`. Keep input snapshots with a saved input-dependent design.

It takes about **500 MB** on macOS and **850 MB** on Linux. Setup deletes the downloaded archives, and files the engine never reads, when it finishes. Set `CAD_DATA_DIR` to a different private folder **before** setup if needed. On macOS it must be on an internal disk with file ownership enabled; USB/external and network volumes are refused. Temporary installer files stay under that data folder, not the system temporary directory. Setup uses the `uv` on the MCP's PATH; when there is none, it downloads uv 0.14.0 from its GitHub release, checks its SHA-256 before unpacking it, and deletes it afterwards. Setup downloads a managed Python 3.12 and only binary wheels from the complete pins shipped in `src/cad/requirements.lock`; it never uses the system/site Python environment or passes printer/provider credentials to subprocesses.

## Readiness and isolation

`cad_status` returns `{configured, ready, python, build123d, platform, error?, reverified?}` from local files and a verification marker. Readiness means the installed runtime last passed the setup checks for these bundled helpers/pins, not that arbitrary generated CAD is correct. Moving the runtime to a different filesystem, or a runtime that no longer matches `requirements.lock` exactly (or a different interpreter), is installed again by the next `cad_run` or `cad_setup` with `install: true`. macOS can renumber a mounted volume (its `st_dev`) without moving anything. On macOS a marker that records a complete runtime identity matching the lock is then rechecked instead: setup's internal-storage and file-ownership checks run on the current volume, followed by the confined round trip below, before readiness is reported. When only this MCP's own engine files changed (an update), or after such a renumbering, `cad_status`, `cad_setup` without `install`, and the first `cad_run` or `cad_check_fit` re-run setup's confined build, STL and STEP round trip by themselves, which imports the runtime's libraries inside the confinement, with nothing installed or downloaded (about 15 to 20 seconds). The marker records the lock's hash and the interpreter; a change to either needs `cad_setup` with `install: true`. After the re-check these calls report ready, with `reverified` saying so; a call that finds another CAD operation holding the engine waits up to 25 s for it and tries again. A failed re-check is reported and not retried until the engine changes again or setup runs.

`cad_setup {install:true}` serializes against other CAD operations, checks supported storage, installs or synchronizes the private environment, verifies imports, then performs a confined build and STL/STEP round trip and denial probes. Native files are never re-signed. On macOS, setup checks that the data volume is internal and has file ownership enabled before downloading anything. The observed stalls occurred on an external USB APFS volume mounted `noowners,nosuid`; a fresh internal-disk environment completed setup in 56.88 seconds with the full CAD/cleanup pins (first import 28.08 seconds, confined smoke 15.07 seconds; an earlier smaller environment took 39.30 seconds), without signature or provenance changes. This storage comparison does not prove every external drive is affected, but only the internal configuration has acceptance evidence. Import and smoke deadlines remain bounded; a failure leaves readiness false and reports its cause.

- **macOS:** Seatbelt (`sandbox-exec`) denies network, Apple events, Mach service lookup, other-process inspection/environment reads, signals, hard links and process forking. Personal home, volume and temporary data (including macOS Data-volume aliases) are unreadable except the private environment, bundled helpers, this job and explicit input snapshots. Public OS runtime files remain readable. Only the job folder is writable; source, parameters, request and input snapshots are protected read-only. macOS temporary-directory APIs return `/var/folders/...` and `/tmp/...` paths while Seatbelt checks the `/private/var` and `/private/tmp` spellings, so each rule is written under both spellings (and the Data-volume alias). Read-only protection holds under every spelling, and the enclosing temporary directory is never granted.
- **Linux:** `bubblewrap` (`bwrap`) creates fresh user, mount, PID and network namespaces with an empty filesystem, read-only system/runtime mounts, only the job writable, and protected checkpoints/input mounts. Install bubblewrap with your distribution's package manager. If user namespaces or bubblewrap are missing/blocked, setup/run fails closed, and says so before it downloads anything; it never retries unconfined. Network namespace isolation prevents reaching the host/network; it is not a general seccomp syscall filter.
- Other platforms fail closed. No Windows confinement is implemented.

Subprocesses have wall deadlines, bounded diagnostics, inherited-hard-limit-aware CPU/file/descriptor caps (plus an address-space cap on Linux; macOS does not support the finite data-memory limit used on other hosts), and cancellation kills their dispatched process group. CAD code is not allowed to spawn other applications on macOS; Linux descendants stay in the PID namespace. An engine-valid model is not a print-safety approval: printer operations retain their existing gates.

## Output and input paths

By default CAD outputs and selected inputs must be under this MCP instance's `TEMP_DIR`, the root already used for generated STL files. Additional roots are trusted configuration **`CAD_OUTPUT_DIRS`**, separated by `:` on macOS/Linux. Calls cannot add roots or executables. Paths are canonicalized; a symlink that leaves the roots is refused. The caller supplies an existing output directory, and each run creates a private unique child folder there. Repeating a call never overwrites an earlier output. The automatically created default `TEMP_DIR` uses the system temporary area; this server leaves it on exit, and the system may reclaim it. For checkpoints and renders that must survive an MCP restart, configure a persistent `TEMP_DIR` or `CAD_OUTPUT_DIRS` and choose an `output_dir` there. A configured `TEMP_DIR` is retained. This follows the existing STL storage policy; the environment and saved designs have separate lifetimes.

Inputs are an explicit array of `{name, path}` entries with up to 16 local regular files, at most 64 MiB each / 256 MiB total. The MCP snapshots them into the job's read-only `inputs/` folder. Scripts use `INPUTS["alias"]`; original user files and unrelated home files are not exposed. A path allowed by this MCP may still be refused by a remote client's narrower path policy.

## Script and edit contract

```python
from build123d import Box
P = {"width": 65.8, "depth": 28.8, "height": 70.0}

def build():
    return Box(P["width"], P["depth"], P["height"])
```

Declare one top-level literal `P = {...}` dictionary of named JSON-compatible values. Use a unique string key for each parameter. The engine applies overrides before derived expressions run and calls `build()`. It rejects unknown overrides, non-finite values and incompatible types. You can add derived entries. Keep the declared values, including nested ones, unchanged when the script, `build()` and `use()` finish. Numeric references in `PURPOSE` read those same values.

```json
{"script":"...source above...","output_dir":"/allowed/designs","name":"bracket"}
```

A solid `build()` returns a valid build123d Shape or Compound. `cad_run` exports `<name>.stl` and `<name>.step`, then a **separate trusted process** checks them and renders front/back/left/right/top/bottom, a perspective view (`perspective`: three-quarter, from the front right and above, depth-buffered and smooth-shaded; it adds about half a second to a second per run) and a contact sheet with the perspective view large beside the six. Model stdout is diagnostic text, never the validation receipt: the result returns up to 4000 characters of it as `printed` (the script's own words, so a design can report a number it computed), and `build.log` keeps the rest. `next` tells the caller to read the perspective view before the next change. The result includes paths, bounds/size in millimetres, STL/STEP volume, solid/component counts, and watertight/manifold/winding/STEP checks. `valid` describes geometry checks, not compliance with a user's request. Judge the form from the perspective view, inspect the six orthographic views, and measure actual interfaces, assembly paths and articulated poses. A solid result whose STEP holds no solid body fails the `step_solids` check.

The exporter requests 0.025 mm absolute chord deflection for the main STL and 3MF parts. The inspector compares the actual STL and STEP in their exported frame. Matching dimensions alone can hide a missing hole. Equal volume can hide one drilled on the wrong side. The volume tolerance is the greater of 0.2 mm³ and 0.5% of STEP volume. In each direction, up to 8192 vertices and 8192 triangle centres must lie within 0.15 mm and 0.30 mm respectively of the other surface, using a fine tessellation of the STEP. A failed comparison blocks final selection. A pass cannot establish exact equivalence, detect every local defect or prove a close fit. The receipt includes `step_sha256` for the inspected file.

For a multi-part build, give each child of `Compound(children=[...])` a distinct label. Check `bodies` even when `valid` is true. A sound export can contain two intersecting parts. The default print-in-place clearance is 0.3 mm. Declare `print_in_place_clearance_mm` in `P` to change it (0 to 10 mm). Declare the boolean `print_in_place` as `False` for separate parts shown assembled. This leaves the contact and interference checks in place. Pairs left in `unconfirmed` or `pairs_not_measured` need further checking.

For elevated parts, `support_candidates` lists bodies with nearby material below the first 0.2 mm. The combined projected area divided by the footprint area gives `projection_fraction`. The largest contributor appears as `rests_on`. The search extends 0.5 mm below the part regardless of the clearance setting. Even full coverage can leave an air gap.

The `manufacturability` screen samples broad horizontal undersides. Check `checked`, `complete`, `scope` and `issues`. The default filter omits regions under 25 mm² and small steps under 2.5 mm projection. Thresholds are geometric heuristics. Inspect the actual first layer, thin features, bridge paths, support material and cooling in the slice.

For the next change, send just the saved script path and changed parameters:

```json
{"script_path":"/allowed/designs/cad-bracket-.../bracket.py","parameters":{"height":71.0},"output_dir":"/allowed/designs","name":"bracket-revised"}
```

The earlier parameter file is merged, preserving other choices. The source and effective parameters are saved **before execution**; on a timeout/cancellation the error gives checkpoint paths. For a solid design without inputs, those two files are enough to recover with another `cad_run`. Input-dependent designs also need their saved input snapshots and `<name>.inputs.json`; script-path edits reuse those snapshots by default, or `inputs` can explicitly replace them. There is no automatic replay of interrupted execution.

## Purpose and the design as used

A solid design states what it is for as data, beside `P`, and returns itself as used from `use()`:

```python
PURPOSE = {
    "for": "a squeezy holder for my iPhone 16 Pro on my car's dash, where the driver can see it",
    "modelled_on": "a taped dash pad with a locking ball swivel and a sprung edge grip",
    "holds": [{"body": "phone", "mass_g": 250}],
    "mounts": [{"body": "dash", "by": "tape"}],     # tape, rests, screw, clamp, hook or other
    "user": [-350, -600, 150],                       # the user's eye, mm, in the use() frame
}

def use():   # Z up, gravity -Z: the part, the held object and the surface it meets, touching where they touch
    return Compound(children=[holder, phone_box_labelled_held_phone, dash_slab_labelled_world_dash])
```

The inspector reads one literal `PURPOSE` from the source, rejecting duplicate keys and reassignment. An explicit numeric reference such as `{"$param":"mass_g"}` follows the effective parameters in fields that allow it. Its words, with `modelled_on` and the held and world body names, add requirements whatever it lists: a holder, hook, stand, dock, mount, rack, bracket, cradle or organizer must name what it holds and what it mounts to; anything in a vehicle takes jolts of at least 1.5 g along each axis; a phone, tablet or screen it holds must face `user` within 25 degrees (`faces` changes the angle). `cad_run` exports `use()` as `<name>.use.step` and, from that geometry alone:

- matches each installed STEP solid to a distinct printed solid by its mass properties and points along every edge, with a 0.03 mm surface tolerance. Each solid can move and turn independently. A reflection or a shifted mounting hole can invalidate the load model.
- checks each held body against the part and its hardware with a 0.5 mm placement tolerance. A gap above 0.01 mm leaves load transfer unresolved. It also checks for interference between bodies. Hardware that is meant to bite takes `"fit": "thread"` (a screw that cuts its own thread), `"heat_set"` (an insert melted in) or `"press"`. Without it a screw, bolt or insert is recognised by its name. A thread or a melted insert may overlap the plastic by up to 1 mm per side. A declared press fit, or any fit in a flexible material, may overlap by 0.5 mm. Undeclared hardware in hard plastic stops at 0.15 mm.
- measures the footprint of a resting or taped mount within 0.01 mm of the bearing plane. If the model leaves a gap for the tape, set `tape_mm` to that gap. A thin foot can lift the rest of the base clear of a desk. Crossing a tipping edge means the original pose loses equilibrium. The part may rock onto a secondary support.
- traces bought hardware through its contacts. For example, a sleeve can sit on a screw. Two weights that touch only each other have no path to the part.
- needs a real support in `mounts` and `use()` for magnetic connections and explicit positive `jolt_g`. Name each magnet and mass in `hardware`. Each disc can appear only once per seam. A hand-held mechanical connection without a support records the declaration and leaves capacity unverified.
- estimates forces and moments at each contact from printed volume, material density, declared hardware and held masses. It evaluates gravity, separate jolt cases and a hand press on exposed faces. These are assumed load cases. Actual infill, centre of mass and service loads can differ.
- reports peak edge tension and a shear estimate for a flat, fully bonded tape patch. It applies the [3M VHB 5930 application guidance, page 4](https://multimedia.3m.com/mws/media/2366476O/3m-vhb-tape-5930.pdf#page=4) as a screen. Sustained area uses 57 cm² per equivalent kg carried by the adhesive. Folding peel and shear into that equivalent weight is this engine's own cautious rule, not 3M's. Brief loads use a dynamic factor of 85 kPa. Neither establishes peel capacity, creep life, surface preparation or bond strength at temperature. The result carries `unverified_capacity`.
- checks lift and tipping. When the printed pieces serve as counterweight, `tip_or_lift_threshold_g` gives the lower boundary reached when reducing `modelled_printed_mass_g` while keeping each printed centre fixed and scaling the printed masses together. Payloads and hardware keep their own masses. Compare with sliced part mass, excluding supports and purge. Check the actual mass distribution separately. This calculation covers the modelled presses and all jolt directions, excludes slip and cannot be converted directly into an infill percentage. The centre of pressure must lie strictly inside the contact footprint. Sliding needs static friction for the surface pair. The default 0.4 is a screening assumption. Look for `sliding_status` and `required_static_mu` even when the footprint passes. A declared `require_static` needs evidence where grip is required. At equality the model has no positive friction margin, so a required grip check stays unresolved. A simultaneous push and twist can give only a lower bound on required friction.
- for screws, clamps and hooks, reports the loads; their strength is listed in `not_checked`. A mount declared `other` that carries a held body blocks ready (pick the nearest real kind);
- declines planar tape stress on curved, stepped or degenerate patches. For mixed mounts the tape also has to meet the screen carrying the entire load.
- holds the designer's numbers to floors: a held body needs a mass over 0 g that fits its modelled size (0.03 to 8 g/cm³), the press is at least 1.5 N when something is held, jolts are at least 1.5 g in a vehicle, and a held screen may be at most 25° off the user's eye;
- needs each tape or rest surface to be a real one: a slab reaching at least 3 times the contact's area in its plane and at least 3 mm behind it, not a block shaped to the part;
- draws `renders.use`, the design in use from the user's eye (or from the front right and above), with the world surface cut to its surroundings.

Read `valid` for the geometry and `purpose.requirements` for the use cases. A `fail` or `not_modelled` requirement blocks `ready`. An advisory `not_checked` can remain on a ready design. Read those limits before using it. A refused selection returns `final: false`, `final_requested: true` and `final_refused` in the result and in `cad-result.json`. Check runs cannot become designs. A solid design requires a purpose. Mesh runs and 3MF projects without a purpose still require valid geometry. Declaring a purpose on a 3MF project enables the use checks.

A structural `weight_of` load acts downwards through the named payload’s centre of mass in `use()`. The full load acts over the intersection of flat bearing faces on an upward horizontal seat. A hole in either face carries no pressure. A gap over 0.0001 mm, a different face or a linear pressure distribution that requires tension prevents this calculation. For partial contact, shared supports, slopes or hanging loads, specify the actual reactions with `force_n` and their lines of action. This checks the declared loading scenario. It does not solve contact redistribution. The displacement screen covers an immediate elastic load. Its 5% checks on relative displacement and cell-average deformation are numerical limits. They cannot establish local peak stress, fracture strength, creep or fatigue life. For moving parts, inspect the motion interval results. A `sampled_only` result leaves the motion between samples unresolved.

For a compression spring in `PURPOSE.motions`, compare seat spacing with the free length and solid height. The force estimate multiplies compression by the declared rate. The reported `stroke_used_percent` is the maximum compression divided by the travel from free length to solid height. A value near 100% warrants checking the supplier’s working range. At or below solid height the check fails even with `margin_mm: 0`, and the force at that endpoint is `null`. Seat geometry alone cannot establish spring rate, allowable load, buckling resistance or cycle life.

Every receipt (`cad-result.json`) also carries `role`. It is `"design"` by default; the worker passes `role: "check"` to every `cad_run` that is not the design itself (a part exported only for `cad_check_fit`, a reference, a diagnostic). A check run evaluates no `PURPOSE`, is never recorded as final (`final_refused` says so if `final: true` was asked), and must never become the person's model. Every valid run that is not final carries `draft_reasons`, plain sentences saying why: "The designer didn't mark this run final.", "It isn't ready, so the engine didn't mark it final." followed by what blocks it, or "This is a check part or reference export, not the design." A client that keeps the last valid run as a draft when no run is final (scan-to-make #790) reads `role` to skip check runs and shows `draft_reasons`. Receipts written before this have no `role`, which means design. Not computed: the part's own strength, articulated ranges (a swivel is judged in the pose `use()` returns), reach sweeps and alternative designs.

## Worked examples

`cad_examples` lists the engine's cookbook by purpose (each entry's `use_for` names the requests it suits) and returns one script by name; `cad_design` names each by that purpose in a line and has a worker name the bought product, choose an example by purpose, and only then choose a mechanism. The examples cite their sources and distinguish published dimensions from design choices. A `valid` result checks the model geometry. Review `ready`, the individual findings, their scope and all unresolved assumptions before using it. The scripts live in `src/cad/examples/`; `tests/cad-examples.test.mjs` checks each record and, with `CAD_COOKBOOK_DATA_DIR` naming an installed runtime, builds every one through `cad_run` (about two minutes; run it on its own, since it holds the engine's one execution slot). Measure the actual mating parts before adapting a pattern.

For example, `cable_clip` specifies the throat after rounding. A rigid 5 mm jacket through the default 4.7 mm throat needs 0.15 mm travel on each side if it opens symmetrically. This gives no recovery or retention force. The clicker’s ideal reference uses [Qiu, Lang and Slocum, Eq. 46](https://bdml.stanford.edu/twiki/pub/Main/PerchingPapers/bistable_beams.pdf#page=5), including axial strain. At 80 mm span, 1.26 mm thickness and 3.78 mm rise, the estimate is 1.80%. The actual frame, shuttle, stops and print process may change the strain and whether it snaps. Check both unloaded positions and the force through the stroke before claiming bistability.

On Linux, bubblewrap mounts both the sandbox root and its private `/tmp` read-only after binding the job folder. That folder remains writable. Python and the CAD libraries use a temporary directory inside it. This also works when `CAD_DATA_DIR` or `XDG_DATA_HOME` is under `/tmp`.

## Mesh experiments in the same environment

```python
import trimesh
P = {"lift_mm": 1.0}

def build():
    scan = trimesh.load(INPUTS["scan"], force="mesh")
    scan.apply_translation([0, 0, P["lift_mm"]])
    return scan
```

Call with `mode: "mesh"` and `inputs: [{"name": "scan", "path": "/allowed/scan.stl"}]`. A mesh-mode `build()` returns `trimesh.Trimesh`; the MCP exports STL, independently checks it and creates the same renders. It reports **`step: null`** with `step_unavailable`, since a mesh edit has no parametric B-rep. It does not create a misleading faceted STEP. STEP-specific checks/volume are null, and `valid` refers to the mesh checks. This input/mesh path runs cleanup scripts without embedding regularization or inference policy in the MCP.

## Look at a model

`cad_view` returns a picture and the measurements of a model file: `.stl`, `.obj`, `.ply`, `.glb`, `.3mf`, `.step` or `.stp`, scans included. It is made for agents that need to check their own work and for people who ask to see it, runs inside the same confinement, and takes about one to four seconds. It never changes the file.

```json
{"model":"/allowed/bracket.stl","views":["front",{"azimuth":35,"elevation":20}]}
{"model":"/allowed/bracket.stl","section":{"axis":"x","at_mm":12}}
{"model":"/allowed/part.stl","compare":"/allowed/scan.ply"}
```

- `views`: up to six sides on one sheet, by name (`perspective`, `front`, `back`, `left`, `right`, `top`, `bottom`) or as an azimuth and elevation in degrees. The default is `perspective`, or the side that faces the cut.
- `focus`: frames only a ball around a point (`center_mm`, `radius_mm`). What stands in front still hides it, so pick a side with a clear line or add a section.
- `section`: cuts the model with an axis plane and shows the cut faces in red. `keep` says which side stays.
- `compare`: lays a second model over the first, and adds a picture of the first coloured by its distance to the second, with the distances in millimetres. Neither model is moved or scaled, so both must use the same coordinates.
- `color`: a `#RRGGBB` colour, or `own` to require the file's own colours. A file's own colours are used by default when it has them; textures are not read.
- `output_dir`: also saves the sheet as a PNG in a new folder there.

Lengths are the file's own units, read as millimetres. `cad_run` already returns pictures of what it builds.

## Multi-colour 3MF projects

A `mode: "mesh"` build never imports build123d unless the script does, and editing an existing 3MF in mesh mode adds mesh parts without starting the solid kernel. The eight review views batch their drawing per view, keeping the same depth order, shading and edges.

`build()` can return `project_3mf()` instead of a shape when the result is a 3MF project: parts with names and filament assignments, on plates as Bambu Studio and OrcaSlicer read them. The script only describes the parts; the sandbox meshes them and writes a manifest, and the MCP itself writes `<name>.3mf` in the run folder with the same writer as `counterpart_make_3mf`, escaping names as Bambu Studio needs. The result adds `three_mf` and `three_mf_project`: `base`, the `changes` made, and the written file read back as `list_3mf_plates` reads it (each plate's `build_items`, `parts` and `filaments`, plus `project_filaments`). Slice it with `slice_stl`; never rebuild it from the STL, which loses the parts and their filaments.

A new project:

```python
from build123d import Box, Cylinder, Pos
P = {"size": 20.0, "inlay": 1.0}

def build():
    project = project_3mf(plate_names=["Coaster", "Cube"], materials=["PC", "PC", "TPU"])
    project.add_part(Pos(0, 0, 1.5) * Box(P["size"], P["size"], 3), name="Tile", filament=1, object="Coaster")
    project.add_part(Pos(0, 0, 3 + P["inlay"] / 2) * Cylinder(4, P["inlay"]), name="Dot", filament=2, object="Coaster")
    project.add_part(Pos(30, 0, 5) * Box(10, 10, 10), name="Cube", filament=3, plate=2)
    return project
```

For a new project, `plate_names` and `materials` are optional. If supplied, use one single-line name per plate (up to 200 characters) and one material per filament index (up to 64 characters), both in numeric order starting at 1. The material names describe the design. The print dialog still chooses the actual spools and profiles.

Parts that share `object=` are one object (an assembly, one part per filament, printed as one piece); a part without it is its own object. Each plate's objects keep their relative positions, centred on that plate with their lowest point on the bed, and plates are laid out as Bambu Studio lays them out for the configured printer's bed (256 mm without one). A one-plate project is written exactly as `counterpart_make_3mf` writes one. In solid mode every part is a build123d shape and the STEP holds one body per object, its parts fused, so the body checks measure objects against each other and an inlay is not reported as fused into its own tile. Objects on different plates are checked where `build()` drew them, so draw them apart. With trimesh parts use `mode: "mesh"`.

Editing a designer's 3MF (declare it as an input, run in `mode: "mesh"`):

```python
from build123d import Cylinder, Pos
P = {"badge_d": 8.0, "badge_h": 1.2}

def build():
    project = project_3mf("kit")
    body = project.object("Body")              # by name or root object id
    low, high = body.parts[0].mesh.bounds      # a trimesh, in the object's frame
    badge = Pos((low[0] + high[0]) / 2, (low[1] + high[1]) / 2, high[2] + P["badge_h"] / 2) * Cylinder(P["badge_d"] / 2, P["badge_h"])
    project.add_part(badge, name="Badge", filament=2, object="Body")
    project.set_part(project.object("Trim").parts[0], filament=1)
    return project
```

`project.objects` lists the file's objects (`id`, `name`, `plate`, `parts`) and each part (`id`, `name`, `filament`, `painted`, `mesh`). A project with negative volumes is refused for CAD inspection: their subtraction is not yet supported, so omitting them would show the wrong shape. Use a project with those cuts baked into its mesh. Modifiers and support blockers are not listed and stay as they are. `add_part` adds a part to an object in that object's frame, `replace_part(part, mesh)` replaces a part's mesh (a painted part's painting goes with its old mesh; when other objects use the same mesh, the edited object gets its own copy under a new part id and the others keep the original) and `set_part(part, name=..., filament=...)` renames or recolours one. Only the model files and `Metadata/model_settings.config` entries those edits touch change: print settings, painting, plates, other parts, previews and every other file in the archive are copied byte for byte, `Metadata/project_settings.config` included. The previews (`Metadata/plate_N.png`) are still the designer's until the file is sliced again. A sliced `.gcode.3mf` is refused as a base: edit the project file. A base whose `model_settings.config` is over 8 MiB, a model part over 64 MiB, or the files an edit rewrites over 128 MiB together is refused; a component that points at anything other than a 3MF model part is refused too. CAD inspection refuses nested or empty component assemblies instead of silently omitting them from its STL and renders. Use a project whose object components directly contain meshes. Edits need objects made of parts, as Bambu Studio and OrcaSlicer write them: a plain 3MF whose object is one mesh is listed but refused for edits. A part's filament must be one the project declares. `project.object()` takes a root object id, or a name only one object has: copies of a part are separate objects with one name, so pick each by id. The run's checks and renders see each object's parts fused into one body, as the STEP of a new solid project fuses them, so colour parts that only touch pass; a part that is not a closed solid is checked as it is and still fails.

Evidence: on Linux (Ubuntu 26.04, bubblewrap) `tests/cad-project-3mf.test.mjs` edits Bambu Studio 02.08.02.61's own two-plate, three-filament project through `cad_run` (a badge added to one part in another filament, a part replaced, a part recoloured) and makes a new two-plate project; both read back with their parts and colours through `list_3mf_plates`, and the edit leaves every untouched file byte-identical. Neither file has been opened in Bambu Studio's GUI, sliced or printed: this box has no Bambu Studio profile tree.

## Scan fit

`cad_check_fit` takes `model`, `reference`, optional `transform: {rotation_deg:[x,y,z], translation_mm:[x,y,z]}`, optional `clearance_mm` and a deadline. XYZ rotations are about the origin, followed by translation, applied only to the reference. Scaling is not supported implicitly or through the transform.

Mesh inspection and fit check shell orientation and nesting. A partial solid intersection of two shells catches crossing walls even when all sampled vertices lie outside the other solid. A triangle screen also catches a single skin folded through itself, checking for intersections through the interiors of both faces. Coplanar folds, grazing contacts and sub-tolerance defects can escape this screen. Separate cavities and bodies inside voids are allowed. A complex mesh that exhausts the work budget needs simplification. New and replacement mesh parts of a 3MF are checked individually. A failed printable-part check withholds the project.

The fit inspector recentres the two meshes together. It uses float64 for the Manifold3D interference volume and triangle distances, including vertex-to-face and edge-to-edge minima. Any positive computed interference fails `clear`, even at zero requested clearance. With no interference, `clear` also requires the global gap to meet the requested value. A bottle resting on a holder floor therefore has zero global gap even when its side clearance is correct. Measure a selected interface separately when that distinction matters. Floating-point precision cannot recover detail lost in the source meshes.

Both meshes must be positively wound, watertight and manifold. It refuses unsupported meshes or workloads above 250,000 triangles per mesh / ten million candidate triangle pairs rather than guessing. Single-pose results do not establish a continuous insertion path or articulation. Calipers and scans can disagree: report both measurements, never silently resize the reference to manufacture a fit.


## Captured scan coordinates

Inside build(), use `load_scan("scan", source_units="m", up_axis="y")` for a declared metre/Y-up capture. Units must explicitly be `m` or `mm`; up_axis is the object's usage-up direction in the source frame (`x`, `-x`, `y`, `-y`, `z`, `-z`). The helper returns a trimesh mesh in millimetres, Z up, with its lowest Z translated to 0 by default (`ground=False` preserves height). It preserves real size: the only scale is the declared unit conversion, followed by the smallest rigid rotation from the declared up axis and translation; there is no guessed scale or fit-to-calipers. Inspect the size and orientation before rebuilding. Exports are millimetres, Z up, in the orientation the object is used.

Snapshots preserve distinct original filenames so flat OBJ/MTL/texture references can resolve among declared files. Declare every referenced asset; undeclared absolute files and network resources remain blocked. Duplicate original filenames are refused instead of overwriting an input. For subdirectory references, construct the resolver from the declared INPUTS explicitly. Mesh visuals remain available during script work; STL output carries geometry only.

## Captured scan touch-up

`scan_touchup(scan, colour=..., normal=..., edge_mm=0.4)` is available inside build() beside `load_scan`. It takes load_scan's textured mesh (Object Capture's OBJ with its UVs) and the aliases of its declared colour and normal map PNGs (the app's capture converter writes `mesh_basecolor_0.png`, `mesh_normal_0.png` and `mesh_occlusion_0.png` beside `mesh.obj`):

```python
P = {"card": [3], "eyes": [18, 22], "eye_d": 5.2, "eye_proud": 1.8, "mustache": 19, "mustache_d": 2.2, "seat_mm": 3.0}

def build():
    t = scan_touchup(load_scan("scan", source_units="m", up_axis="y", ground=False), colour="colour", normal="normal")
    t.flatten(P["card"], shape="curved", name="Card")
    for region in P["eyes"]:
        t.bead(region, P["eye_d"], P["eye_proud"], name="Eye")
    t.cord(P["mustache"], P["mustache_d"], name="Mustache")
    t.seat(P["seat_mm"])
    return t.mesh(relief_gain=1.0)
```

- Construction cleans and refines: loose pieces under 2% of the largest piece's area go, needle-like spikes are pulled back to their neighbours, holes are closed, and triangles are split until the mean edge is near `edge_mm` (at most 240,000 triangles). New points follow the vertex normals' curved surface, so original vertices never move and the body is not shrunk.
- `t.regions()` clusters the colour map's L\*a\*b\* values (lightness at half weight), splits clusters into connected pieces and numbers them largest first; 0 is the body. It prints the list to `build.log` and saves `regions.png` (four views, ids written on the regions) in the run folder. Ids are deterministic for the same scan and settings: run regions once, read them, then name them.
- `flatten` fits a plane or a gentle quadric to the regions and the patches they enclose (printed ink), fading over `feather_mm` inside the rim and capped at `max_move_mm`. `bead` seats a sphere on a round region (its own size by default, 35% proud). `cord` lays a round tube, tapered at its ends, along the region's own centre line (manifold3d hulls of consecutive spheres), so a stitched line stays one curved cord.
- `t.mesh(relief_gain=1.0)` integrates the tangent-space normal map (OpenGL convention, as Object Capture writes it) with a screened Poisson solve per UV island and displaces the surface by the height it measured, away from flattened and placed regions and the seat band. Colour never makes relief. On the crochet potato capture the map held 0.02 mm rms; amplifying it produced crumpled noise rather than stitches, so the default stays at the measured height. The height is converted to millimetres with one texel size (the median over the mesh's triangles), so it assumes the capture's even, undistorted texel density; an atlas whose islands differ in texel density or stretch gets proportionally more or less relief on them.
- `t.texture_relief(height_mm, regions=None, finest_mm=0.4, longest_mm=3.0)` is opt-in, for a textile the photos show in relief that the scan missed. It band-passes the colour texture's luminance at stitch scale (each UV island filtered on its own, so neither seam padding nor a neighbouring island in the atlas bleeds in, and baked shading drops out), normalises it over the textile, and displaces lit loops out and shadowed gaps in by about `height_mm` peak to peak. It skips flattened, beaded and corded regions (fading over 1 mm) and the seat band. It is listed as assumed. Never use it on hard objects, printed graphics or labels. On the potato, 1.0 mm read as crochet next to the photos; 0.6 mm was faint.
- Speed on that capture (5,426 → 173,568 triangles, a card, two beads, a cord and a seat): about 21 s for the whole cad_run including the engine's checks and six renders.

## Library licences

The runtime includes the following direct libraries. Transitive dependencies keep their own wheel notices; this is not a claim that every bundled component has the same licence.

| Library | Pin | Project licence |
|---|---|---|
| build123d |0.13.0| Apache-2.0 |
| NumPy |2.5.4| BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 (metadata expression) |
| SciPy |1.18.1| BSD-3-Clause; bundled third-party notices also apply |
| trimesh |5.2.0| MIT |
| manifold3d |3.5.4| Apache-2.0 |
| scikit-image |0.26.0| BSD-3-Clause with bundled notices |
| Pillow |13.0.0| MIT-CMU (HPND) |
| Shapely |2.1.2| BSD-3-Clause |
| Rtree (proximity checks) |1.4.1| MIT |

The OCP wrapper is Apache-2.0; its OpenCascade kernel is LGPL-2.1 with the OCCT exception. Shapely's GEOS is LGPL-2.1. Preserve those notices and exceptions when distributing native components. Sources: [build123d](https://pypi.org/project/build123d/0.13.0/), [NumPy](https://pypi.org/project/numpy/2.5.4/), [SciPy](https://pypi.org/project/scipy/1.18.1/), [trimesh](https://pypi.org/project/trimesh/5.2.0/), [Manifold](https://github.com/elalish/manifold/blob/master/LICENSE), [scikit-image](https://pypi.org/project/scikit-image/0.26.0/), [Pillow](https://pypi.org/project/pillow/13.0.0/), [Shapely/GEOS](https://pypi.org/project/shapely/2.1.2/), [Rtree](https://pypi.org/project/rtree/1.4.1/), [OCCT](https://dev.opencascade.org/resources/licensing). Neither pymeshlab, Open3D nor bpy is installed.

## Sizes and stable failures

`storage.expected_download_bytes` and `expected_installed_bytes` are maintained budget estimates for a fresh pinned installation: currently 320 MB download and 850 MB installed on Linux, and 280 MB and 550 MB on macOS, including managed Python. After setup, `storage.installed_bytes` reports allocated filesystem bytes of the runtime and its Python, deduplicating hardlinks and not following symlinks. It excludes scan inputs, models and working files. `measured_at` records the measurement; `measurement: "allocated-last-setup"` makes clear that fast status reads the cached value, with no Python/du process or recursive walk. Null means an existing environment has not yet been measured; zero means no environment is present.

All CAD failures use the normal tool refusal envelope: `isError: true`, with `structuredContent: {status:"error", code, message, tool, retryable:false, suggestion, storage}`. The output schema explicitly accepts this failure shape. Display the provided sentence/suggestion and carry the code; never match wording. Known conditions:

| Code | Condition |
|---|---|
| `cad-uv-missing` | the computer has no uv and the pinned one could not be downloaded or did not match its hash |
| `cad-data-volume-refused` | macOS storage is external/network/ownership-disabled or cannot be verified |
| `cad-setup-busy` | setup was not dispatched because another operation is running/queued |
| `cad-operation-busy` | no longer returned: a fit check now waits for the engine like a run |
| `cad-queue-timeout` | a run's or fit check's deadline expired before dispatch |
| `cad-not-ready` | setup verification is required |
| `cad-confinement-unavailable` | unsupported execution platform |
| `cad-disabled` | the family is disabled |
| `cad-failed` | other argument/build/validation failure; the message carries detail |

## Queue, selection and input storage

One operation executes per data directory. Runs and fit checks queue using filesystem tickets (including across MCP processes), wait within their own total timeout, support cancellation, and report `queue_wait_ms`. Timeout covers queue, preparation, build and inspection; `seconds` still measures build/inspection separately. Setup refuses a busy engine. Nothing automatically replays a request. A timeout/cancel before dispatch creates no build; a dispatched run retains its source/parameter checkpoint.

Every run has `cad-result.json`, created before user code and protected by confinement. It moves atomically from pending to completed with the complete returned receipt: final flag, completed timestamp, lineage/source hash, bounds, volume, solid count, checks and render/artifact paths. Failed builds record failed/final:false. `final:true` is explicit selection, not a guarantee of requested fit or geometric validity. After restart, enumerate only immediate `cad-*` run folders and read their `cad-result.json`; select the latest completed final record for the design, inspect valid/checks, and do not rebuild to recover its validation. The lineage identifier is the saved source's SHA-256, unchanged by parameter overrides.

Input snapshots now live in output-root `.cad-inputs/<content-set-hash>/` bundles, outside the writable run folder. A bundle contains exactly the declared files and preserves their basenames for linked assets. Source and cached content are hashed; unchanged bundles are reused, including a saved script's inputs across output directories when those paths remain allowed. A private data-directory index accelerates locating existing bundles. Only the selected bundle is exposed read-only to Python; other bundles and undeclared originals remain unreadable. Changing the selected file set creates a separate bundle so undeclared assets are never exposed. Results report added/reused snapshot bytes and per-alias hashes.

Keep the shared bundles referenced by `.inputs.json` alongside retained designs; deleting one run does not delete shared inputs. Delete an input bundle only when no saved run references it. Removing the runtime leaves those output-root bundles and saved runs intact. The data directory may be explicitly shared between identical CAD builds/pins; readiness fingerprints include the actual compiled helpers, so mismatched builds require verification. Defaults remain package-owned separate directories.

## Openings and scan fit references

Six orthographic views use deterministic bounded depth shading plus boundary/crease/silhouette edges. True through-holes show the background; a window backed by another wall gains depth contrast and edges. Coplanar triangulation diagonals are not drawn. This stays a lightweight preview with approximate painter ordering, not a photoreal or self-intersection proof.

To prepare a fit reference, return `load_scan("scan", source_units="m", up_axis="y")` from build() in mesh mode, declaring all linked scan assets. cad_run exports the prepared reference STL in millimetres/Z-up without changing physical size. If you crop, simplify, fill or otherwise alter the reference, disclose exactly what changed and that the fit result covers only that reference and stated pose. A scan fit check is information; it must never resize an interface defined by measured dimensions. Preserve those measured interfaces and report a scan discrepancy.
