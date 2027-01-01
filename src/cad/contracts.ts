import { materialsInput } from "./materials.js";
import { CAD_REFUSAL_CODES } from "./refusal.js";
import { cadExampleLines } from "./examples.js";
/** cad/1 is the design engine owned by the printer MCP: in by default, left out with CAD_ENABLED=0. Readiness comes from cad_status, not the capability. */
export function cadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "false", "off"].includes(
    env.CAD_ENABLED?.trim().toLowerCase() ?? "",
  );
}
export const CAD_CAPABILITY = {
  contract: "cad/1",
  status: "cad_status",
  setup: "cad_setup",
  run: "cad_run",
  checkFit: "cad_check_fit",
  view: "cad_view",
  examples: "cad_examples",
  materials: "cad_materials",
  prompt: "cad_design",
} as const;
const storage = {
  type: "object",
  properties: {
    expected_download_bytes: { type: "integer" },
    expected_installed_bytes: { type: "integer" },
    installed_bytes: { type: ["integer", "null"] },
    measurement: { type: "string", const: "allocated-last-setup" },
    measured_at: { type: "string" },
  },
  required: [
    "expected_download_bytes",
    "expected_installed_bytes",
    "installed_bytes",
    "measurement",
  ],
};
const status = {
  storage,
  configured: { type: "boolean" },
  ready: { type: "boolean" },
  python: { type: ["string", "null"] },
  build123d: { type: "string" },
  platform: { type: "string" },
  error: { type: "string" },
  removed: { type: "boolean" },
  reverified: { type: "string" },
};
const failure = {
  type: "object",
  properties: {
    status: { type: "string", const: "error" },
    code: { type: "string", enum: [...CAD_REFUSAL_CODES] },
    message: { type: "string" },
    tool: { type: "string" },
    retryable: { type: "boolean" },
    suggestion: { type: "string" },
    storage,
  },
  required: ["status", "code", "message", "tool", "retryable", "suggestion"],
};
const output = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object" as const,
  anyOf: [{ type: "object", properties, required }, failure],
});
const timeout = {
  type: "integer",
  minimum: 100,
  maximum: 900000,
  description:
    "Explicit total deadline (queue wait, preparation, execution and inspection) in ms (100..900000). When omitted, execution gets a full default 180000 ms budget after acquiring the exclusive engine slot so queue wait does not consume execution time; cancellation kills the dispatched process group.",
};
export const CAD_TOOLS = [
  {
    name: "cad_status",
    description:
      "Read the design engine's readiness and pinned version. Never installs or downloads anything: the first cad_run does that. removed means the person took the engine out. After an engine update or a macOS disk number change, an unchanged runtime can be verified again automatically. The check validates storage and repeats the confined build and STL and STEP round trip. A changed runtime still needs cad_setup with install: true.",
    inputSchema: {
      type: "object" as const,
      properties: {},
      additionalProperties: false,
    },
    outputSchema: output(status, [
      "configured",
      "ready",
      "python",
      "build123d",
      "platform",
      "storage",
    ]),
  },
  {
    name: "cad_setup",
    description:
      "Check the design engine's confined build123d runtime. The first cad_run installs it by itself; install: true does it now, or repairs it: pinned Python and packages in this MCP's data directory, proved with a confined build plus STL/STEP round trip. It brings its own uv when the computer has none. remove: true takes the engine out and frees its disk space without touching saved designs; it then stays out until install: true. On macOS, the data directory must be on an internal disk with file ownership enabled; external/network volumes are refused before installation. Native signatures are never modified. Never starts Blender, Fusion or a printer.",
    inputSchema: {
      type: "object" as const,
      properties: {
        install: {
          type: "boolean",
          default: false,
          description:
            "Install and verify the pinned runtime now; false only checks it.",
        },
        remove: {
          type: "boolean",
          default: false,
          description:
            "Take the engine out of this computer. Only when the person asks for it.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: output(
      {
        ...status,
        supported: { type: "boolean" },
        installed: { type: "boolean" },
        message: { type: "string" },
      },
      ["supported", "configured", "ready", "storage"],
    ),
  },
  {
    name: "cad_run",
    description:
      "Build parametric CAD headlessly in OS confinement. Read cad_design first: declare literal P = {...} and build() returning a build123d Shape. Supply one of script, script_path or a shipped example name from cad_examples. parameters overrides saved named values in one call before derived dimensions. Calls wait for the environment’s exclusive execution slot up to their own deadline and report queue_wait_ms. Each call creates a private immutable subfolder under allowed output_dir, never overwriting previous artifacts. The saved .py and .parameters.json are the recovery checkpoint even after cancellation. Returns independently measured geometry, STL/STEP, six orthographic renders, a perspective view and a contact sheet (with next: read the perspective view before the next change), the closest approach between every pair of solids (bodies), problems, what was checked and not checked, printed: whatever the script wrote with print(), capped at 4000 characters, so a design can report a number it computed, and, in solid mode, purpose and ready: the script's PURPOSE compiled into requirements and evaluated on its use() assembly (held objects, mounts, loads computed from the geometry, facing the user). valid means only that the exported geometry is sound; final: true is recorded only when the design is ready (final_refused says why not).",
    inputSchema: {
      type: "object" as const,
      properties: {
        inputs: {
          type: "array",
          maxItems: 16,
          items: {
            type: "object",
            properties: { name: { type: "string" }, path: { type: "string" } },
            required: ["name", "path"],
            additionalProperties: false,
          },
          description:
            "Explicit named files [{name, path}]. Content-addressed immutable input bundles are reused; snapshot_bytes_added/reused report storage. Only the selected declared bundle is exposed to build() as INPUTS[name]; nested path is declared for remote path policy.",
        },
        mode: {
          type: "string",
          enum: ["solid", "mesh"],
          default: "solid",
          description:
            "solid returns build123d B-rep with STL/STEP; mesh returns trimesh.Trimesh with STL and an explicit unavailable STEP.",
        },
        example: {
          type: "string",
          description: "Name from cad_examples, e.g. spring_grip_mount or spring_grip_gauge. Saves a normal editable script and the effective parameters.",
        },
        script: {
          type: "string",
          maxLength: 262144,
          description:
            "Python source declaring literal named P parameters and build() returning a Shape.",
        },
        script_path: {
          type: "string",
          description:
            "Allowed saved .py checkpoint to rebuild or edit instead of resending script.",
        },
        parameters: {
          type: "object",
          additionalProperties: true,
          description:
            "Overrides for names already declared in P; saved values are retained.",
        },
        output_dir: {
          type: "string",
          description:
            "Existing allowed directory; a unique immutable run subfolder is created beneath it.",
        },
        name: {
          type: "string",
          maxLength: 64,
          description:
            "Plain file stem for STL, STEP, Python and parameter artifacts.",
        },
        role: {
          type: "string",
          enum: ["design", "check"],
          default: "design",
          description:
            'What this run is: "design" (the default) for the design itself, or "check" for a fit check part, a reference export or any other run that must never become the model. A check run is never selected as final, evaluates no PURPOSE, and its receipt says role: "check".',
        },
        final: {
          type: "boolean",
          default: false,
          description:
            "Mark the selected result. The protected cad-result.json records this flag and all returned validation; select completed final records after restart and still inspect valid/checks.",
        },
        timeout_ms: timeout,
      },
      required: ["output_dir", "name"],
      additionalProperties: false,
    },
    outputSchema: output(
      {
        status: { type: "string", const: "completed" },
        final: { type: "boolean" },
        completed_at: { type: "string" },
        lineage_id: { type: "string" },
        parameters_sha256: { type: "string", description: "SHA-256 of the saved effective parameters file for this revision." },
        example: { type: "string", description: "Shipped example name, when used as the source of this run." },
        result_manifest: { type: "string" },
        queue_wait_ms: { type: "integer" },
        snapshot_bytes_added: { type: "integer" },
        snapshot_bytes_reused: { type: "integer" },
        stl_sha256: { type: "string" },
        three_mf_sha256: { type: "string" },
        part_stl_sha256: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "SHA-256 of each verified printable part STL packed into the 3MF project.",
        },
        design_checks: {
          type: "object",
          description: "Checks for this design revision and its assembly, with assumptions and limitations. A measured result does not certify physical performance.",
          properties: {
            id: { type:"string", pattern:"^[0-9a-f]{64}$" }, scope: { type:"string", enum:["assembly", "part"] },
            conditions: { type:"array", maxItems:16, items:{ type:"string", minLength:1, maxLength:512 } },
            findings: { type:"array", minItems:1, maxItems:48, items:{ type:"object", properties:{
              name:{type:"string", minLength:1, maxLength:120}, status:{type:"string", enum:["checked","issue","unresolved"]}, detail:{type:"string", minLength:1, maxLength:512},
            }, required:["name","status","detail"] } },
            limitations: { type:"array", maxItems:16, items:{ type:"string", minLength:1, maxLength:512 } },
          }, required: ["id","scope","conditions","findings","limitations"],
        },
        input_hashes: {
          type: "object",
          additionalProperties: { type: "string" },
        },
        valid: { type: "boolean" },
        units: { const: "mm", type: "string" },
        script: { type: "string" },
        parameters: { type: "string" },
        stl: { type: "string" },
        use_stl: {type:"string", description:"Display mesh of the verified printed pieces in their working pose, without the scan or fixtures. For scan seats use this frame when present. Never slice it."},
        use_stl_sha256: {type:"string", pattern:"^[a-f0-9]{64}$"},
        use_groups:{type:"array",items:{type:"object"}}, use_subjects:{type:"array",items:{type:"object"},description:"Approximate extents of the modelled held bodies, not a scan mask."},
        use_unavailable: {type:"string"},use_colour_unavailable:{type:"string"},
        step: { type: ["string", "null"] },
        step_sha256: {type:"string", pattern:"^[a-f0-9]{64}$", description:"Digest of the STEP used for independent inspection."},
        step_comparison_error: {type:"string"},
        three_mf_withheld: {type:"boolean", description:"Printable part verification or insert-guide validation failed."},
        stl_preview_only: {type:"boolean"},
        stl_note: {type:"string"},
        step_unavailable: { type: "string" },
        inputs: { type: "object", additionalProperties: { type: "string" } },
        input_manifest: { type: "string" },
        bounds_mm: {
          type: "array",
          items: { type: "array", items: { type: "number" } },
        },
        size_mm: { type: "array", items: { type: "number" } },
        volume_mm3: { type: ["number", "null"] },
        step_volume_mm3: { type: ["number", "null"] },
        solid_count: { type: "integer" },
        mesh_components: { type: "integer" },
        mesh_solids: { type: ["integer", "null"] },
        internal_cavities: { type: ["integer", "null"] },
        mesh_regions_reason: { type: ["string", "null"] },
        checks: {
          type: "object",
          additionalProperties: { type: ["boolean", "null"] },
        },
        bodies: {
          type: "object",
          description:
            "Solid mode. Near pairs are screened on tessellations with exact checks subject to budget. Inspect fused, too_close, unconfirmed and pairs_not_measured. Default print-in-place clearance is 0.3 mm. When P.print_in_place is false only contact or overlap is a pair violation. Includes labelled-body integrity, plate position and partial projected support. Check actual extrusion paths separately.",
        },
        manufacturability: {
          type: "object",
          description:
            "Geometric screen for broad unsupported roofs, cantilevers and open-mouth bridges. Inspect checked, complete, scope and issues. No extrusion paths, cooling or actual supports are verified.",
        },
        problems: {
          type: "array",
          items: { type: "string" },
          description:
            "Defects found by the checks that valid does not cover (fused or too-close bodies, a severed body, a solid below the plate or starting in mid-air, pairs not measured). Each kind lists up to eight, then a count of the rest. Empty when none were found, which is not a pass on anything listed in not_checked.",
        },
        checked: { type: "array", items: { type: "string" } },
        not_checked: { type: "array", items: { type: "string" } },
        renders: { type: "object", additionalProperties: { type: "string" } },
        showcase: {
          type: "object",
          description: "Studio hero render, exploded 'Inside' breakdown (for multi-part assemblies), measured part inventory, hardware BOM, and optional SHOWCASE tagline/how_it_works.",
        },
        next: { type: "string", description: "What to do before the next change: look at the perspective render." },
        printed: {
          type: "string",
          description:
            "The script's own print() output from this run, capped at 4000 characters (build.log keeps the rest). The script's words, not a measurement by the engine.",
        },
        ready: {
          type: "boolean",
          description:
            "Design selection status for a declared PURPOSE. A ready design passes the compiled requirements under their stated assumptions. Inspect problems, design_checks and not_checked separately. Absent for mesh mode, check runs and legacy projects without a PURPOSE.",
        },
        purpose: {
          type: "object",
          description:
            "Solid mode: what PURPOSE says the part is for (for, modelled_on), the product classes its words put it in, each requirement compiled from it with status pass, fail, not_checked or not_modelled and what it says (held objects sit on the part, each mount touches its world surface, the exposed face of a held screen turns to the user's eye, tape stress and resting stability under the computed loads), the loads at the mounts (gravity, jolts, a hand's press), and blocked: what keeps it from ready.",
        },
        final_requested: { type: "boolean" },
        role: {
          type: "string",
          enum: ["design", "check"],
          description: 'The run\'s role as cad_run was given it: "design", or "check" for a check part or reference export that is never the model. Every receipt carries it.',
        },
        draft_reasons: {
          type: "array",
          items: { type: "string" },
          description:
            "On every valid run that is not final: why not, in plain sentences (the designer did not mark it final; it is not ready, then what blocks it; or it is a check part, not the design). A client that keeps such a run as a draft shows these.",
        },
        final_refused: {
          type: "array",
          items: { type: "string" },
          description: "Why final: true was not recorded, each as the step that fixes it (for example: model the dash as world:dash in use() so the tape mount can be checked). next quotes the first ones; the run is not the model until a run with final: true is ready.",
        },
        three_mf: {
          type: "string",
          description: "When build() returned project_3mf(): the written 3MF project, ready for slice_stl.",
        },
        three_mf_project: {
          type: "object",
          description:
            "When build() returned project_3mf(): base (the edited input alias, or null for a new project), changes, and the written file read back as list_3mf_plates reads it (plates with build_items, parts and filaments; project_filaments).",
        },
        seconds: { type: "number" },
      },
      [
        "valid",
        "status",
        "final",
        "completed_at",
        "lineage_id",
        "result_manifest",
        "queue_wait_ms",
        "snapshot_bytes_added",
        "snapshot_bytes_reused",
        "script",
        "parameters",
        "stl",
        "step",
        "bounds_mm",
        "solid_count",
        "checks",
        "renders",
      ],
    ),
  },
  {
    name: "cad_examples",
    description:
      "The code engine's cookbook: worked build123d designs from simple to complex, each modelled on the best bought version of the thing, with its concept, published sizes and script. Without arguments, lists them by purpose (name, title, use_for: the requests it suits, the pattern it shows, the product it is modelled on): choose by use_for before choosing a mechanism. With name, returns that example's record and full script to adapt. Read-only; starts no process.",
    inputSchema: {
      type: "object" as const,
      properties: {
        name: {
          type: "string",
          description: "An example's name from the list; omit to list them.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: output(
      {
        examples: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              title: { type: "string" },
              use_for: { type: "string" },
              pattern: { type: "string" },
              modelled_on: { type: "string" },
            },
            required: ["name", "title", "use_for", "pattern"],
          },
        },
        usage: { type: "string" },
        name: { type: "string" },
        title: { type: "string" },
        use_for: { type: "string" },
        pattern: { type: "string" },
        modelled_on: { type: "string" },
        published_sizes: { type: "string" },
        concept: { type: "string" },
        what_makes_this_good: { type: "string" },
        script: { type: "string" },
      },
      [],
    ),
  },
  {
    name: "cad_materials",
    description:
      "Read printed material evidence and compute conditional mechanics in mm, N, MPa. Use palette for Studio optical blends from stock. Start with inventory for the available spools. Use lookup for exact grade or ID, beam for short-term bending, flexure for a compliant joint with one or several grades, interface for printed pairs, coupling for a magnetic seam, service for creep, fatigue, dimensional error, warp, weather and fixture trials, coupon and transfer for measured controls, fit for uncertainty, friction for measured pairs, or curve for one measured branch. Independent of live printer and CAD setup. No service certification.",
    inputSchema: materialsInput,
    outputSchema: output({ schema: { type: "string", const: "cad-materials/1" }, status: {type: "string"} }, ["schema","status"]),
  },
  {
    name: "cad_check_fit",
    description:
      "Check two allowed watertight manifold STL meshes in millimetres. Applies only the explicit rigid transform to reference: XYZ rotation in degrees about the origin, then translation. Never silently scales a scan. Reports Boolean interference volume and minimum surface gap (zero on contact/intersection), plus a clearance verdict; intentional support contact also has zero gap. Like cad_run, a call waits for the environment's exclusive execution slot up to its timeout_ms and reports queue_wait_ms, so several checks may be sent at once. Fails rather than guessing for open meshes or excessive triangle workload.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model: {
          type: "string",
          description: "Allowed watertight manifold model STL in millimetres.",
        },
        reference: {
          type: "string",
          description:
            "Allowed reference/scan STL in millimetres; never rescaled implicitly.",
        },
        transform: {
          type: "object",
          description:
            "Rigid transform applied only to reference: XYZ rotation about origin, then translation.",
          properties: {
            translation_mm: {
              type: "array",
              items: { type: "number" },
              minItems: 3,
              maxItems: 3,
            },
            rotation_deg: {
              type: "array",
              items: { type: "number" },
              minItems: 3,
              maxItems: 3,
            },
          },
          additionalProperties: false,
        },
        clearance_mm: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description:
            "Required global minimum surface gap; intentional support contact has zero gap.",
        },
        timeout_ms: timeout,
      },
      required: ["model", "reference"],
      additionalProperties: false,
    },
    outputSchema: output(
      {
        units: { type: "string", const: "mm" },
        queue_wait_ms: { type: "integer" },
        interference_volume_mm3: { type: "number" },
        minimum_gap_mm: { type: "number" },
        clearance_mm: { type: "number" },
        clear: { type: "boolean" },
        transform: { type: "object" },
        method: { type: "string" },
        reference_rescaled: { type: "boolean", const: false },
      },
      [
        "interference_volume_mm3",
        "minimum_gap_mm",
        "clear",
        "transform",
        "reference_rescaled",
      ],
    ),
  },
  {
    name: "cad_view",
    description:
      "Look at a model file: returns a picture (and its measurements) of any STL, OBJ, PLY, GLB, 3MF or STEP, including a scan, from any side. Use it instead of opening a design application or writing a renderer. views picks up to 6 sides, by name or as azimuth/elevation. focus frames a detail. section cuts the model open and shows the cut faces in red. compare lays a second model over the first and adds a picture of the first coloured by its distance to the second, with the distances in mm; neither is moved or scaled, so give both the same frame. Units are the file's own, read as mm. cad_run already returns pictures of what it builds: use this for closer looks, insides, scans, files from elsewhere and before/after checks. Reads files only.",
    inputSchema: {
      type: "object" as const,
      properties: {
        model: { type: "string", description: "Allowed model file: .stl, .obj, .ply, .glb, .3mf, .step or .stp." },
        component_poses: {type:"array",maxItems:32,description:"Legacy STL only. [] lists connected pieces. Otherwise provide one rigid transform per listed piece, in order, with an output_dir for a view-only assembly. XYZ fixed-axis degrees about the origin, then mm.",
          items:{type:"object",additionalProperties:false,required:["rotationDeg","translationMm"],properties:{
            rotationDeg:{type:"array",items:{type:"number"},minItems:3,maxItems:3},
            translationMm:{type:"array",items:{type:"number"},minItems:3,maxItems:3}}}},
        capture_frame: {type:"object",additionalProperties:false,required:["meters_per_unit","up_axis"],
          properties:{meters_per_unit:{type:"number",exclusiveMinimum:0,maximum:1000},up_axis:{type:"string",enum:["y","z"]}},
          description:"OBJ from a capture. Also report a measured round support as capture_support in Z-up mm in the original scan frame, or null. Display only, no mesh edits."},
        assembly_preview: {type:"boolean", description:"Display only. Recover the installed printed bodies in a saved use STEP. Supply that STEP as model, its original STL or 3MF as compare and a fresh output_dir. No script is run."},
        compare: { type: "string", description: "A second allowed model file in the same coordinates, such as the scan a part was made for." },
        views: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          description:
            "Sides to picture, together on one sheet. Default: perspective, or the side that faces the cut.",
          items: {
            anyOf: [
              { type: "string", enum: ["perspective", "front", "back", "left", "right", "top", "bottom"] },
              {
                type: "object",
                properties: {
                  azimuth: { type: "number", description: "Degrees around Z from the front (-Y) towards +X." },
                  elevation: { type: "number", minimum: -90, maximum: 90, description: "Degrees above the horizon." },
                },
                required: ["azimuth", "elevation"],
                additionalProperties: false,
              },
            ],
          },
        },
        focus: {
          type: "object",
          description: "Frame only this ball of the model. What stands in front still hides it: pick a side with a clear line, or add a section.",
          properties: {
            center_mm: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
            radius_mm: { type: "number", exclusiveMinimum: 0 },
          },
          required: ["center_mm", "radius_mm"],
          additionalProperties: false,
        },
        section: {
          type: "object",
          description: "Cut the model with an axis plane and look inside.",
          properties: {
            axis: { type: "string", enum: ["x", "y", "z"] },
            at_mm: { type: "number", description: "Where to cut; the middle by default." },
            keep: { type: "string", enum: ["below", "above"], description: "Which side stays. The default view faces the cut." },
          },
          required: ["axis"],
          additionalProperties: false,
        },
        color: { type: "string", description: 'A #RRGGBB colour, or "own" to require the file\'s own colours (used by default when it has them; textures are not read).' },
        style: { type: "string", enum: ["technical", "studio"], description: 'Rendering style: "technical" (default CAD edges and scale bar) or "studio" (3-point studio lighting, satin plastic specular, ambient occlusion, soft ground shadow, and per-part filament colours).' },
        backdrop: { type: "string", enum: ["dark", "light", "warm"], description: 'Studio backdrop tone when style is "studio" or exploded is true.' },
        exploded: { type: "boolean", description: "Render an exploded 'Inside' assembly diagram separating parts with leader lines and part labels." },
        output_dir: { type: "string", description: "Also save the sheet as a PNG in a new folder in this allowed directory." },
        timeout_ms: timeout,
      },
      required: ["model"],
      additionalProperties: false,
    },
    outputSchema: output(
      {
        units: { type: "string", const: "mm" },
        model: { type: "object" },
        compare: { type: "object" },
        use_stl: {type:"string"}, use_stl_sha256:{type:"string",pattern:"^[a-f0-9]{64}$"},
        use_groups:{type:"array",items:{type:"object"}}, use_subjects:{type:"array",items:{type:"object"},description:"Approximate extents of the modelled held bodies, not a scan mask."},
        use_unavailable: {type:"string"},use_colour_unavailable:{type:"string"},
        section: { type: "object" },
        part_count: { type: "integer" },
        pictures: { type: "array", items: { type: "string" } },
        image: { type: "string" },
        queue_wait_ms: { type: "integer" },
      },
      ["units", "model", "pictures"],
    ),
  },
];
// One source for the complete reference and the chapters served to a design worker.
export const CAD_SECTIONS = {
  start: `Use code-CAD for dimensioned functional designs and parameter edits. Build in millimetres with build123d 0.13.0; the MCP owns the Python environment, execution, export, validation and rendering. The engine installs itself on the first cad_run; if cad_status says removed, the person took it out: ask before putting it back. No design application, network or printer access is available to your script. To look closer, inside, at a scan or at any other model file, use cad_view.
Build early, in pieces. The first cad_run is a rough but complete model within your first few turns: each main body at about its size and place, in simple shapes. Then add one body, mechanism or detail per run, read what the run returns, and go on. Never write a whole multi-part script in your head, and never plan the full design in one long thought before the first run: build, look, then add. A wrong first guess costs one quick run; a long plan that was never built costs many minutes and is still unchecked. Every check below still applies; each runs as soon as the geometry it checks exists, not before the first build. Call cad_run once at a time: the engine runs one call at a time, so parallel calls only queue.
A new design starts from the product, and each step before the first run is a sentence, not a study. First, name two or three products a person would buy for this request (search only when you are not sure what is sold) and say which one the design follows. Second, choose from the cookbook by purpose: the list below says what each example is for (cad_examples with no name returns it with each one's pattern and product). Read the one example whose use is nearest the request, with cad_examples and its name, and adapt its form and pattern, never its sizes. Third, and only then, choose the mechanism (a clamp, screw, spring, hinge or snap) and read a second example for it if you need one. A mechanism chosen before the product gives a bracket with the mechanism bolted on.`,
  purpose: `State the purpose as data in the first build, as a short first version, and complete it as the design grows: a literal PURPOSE = {...} beside P (cad_run reads it from the source and resolves numeric references such as {"$param":"mass_g"} from P, with optional "scale"). "for": what it is for in the person's words (who uses it, where, doing what); "modelled_on": the bought product; "holds": [{"body": name, "mass_g": grams}] for what it carries; "mounts": [{"body": name, "by": "tape", "rests", "screw", "clamp", "hook" or "other"}] for each surface that takes the load; "user": [x, y, z], the eye of the person who uses it, in mm in the use() frame, when it shows them something; optional "jolt_g", "press_n" (a finger press, 1.5 N by default on what it holds), "reach_mm", "material" and "faces": {"body": name, "within_deg": 25}. Its words add requirements whatever you list: a holder, hook, stand, dock, mount, rack, bracket, cradle or organizer must name what it holds and what it mounts to. If only the reference product is a holder and your design carries no separate payload, specify "holds": []. Anything in a vehicle takes jolts of at least 1.5 g in every direction; a phone, tablet or screen it holds must face the user's eye within 25 degrees. Add use() beside build() once the main bodies exist, by the second or third run: return Compound(children=[...]) of the part as it is used, Z up and gravity along -Z, with each held object at its real size and pose labelled "held:<body>" and each surface it meets as a solid slab where it really is (a dash face at its real angle, a desk's underside, a wall) labelled "world:<body>", all touching the part where they really touch. Use unique labels and declare every payload mass. cad_run uses that assembly to compute mount forces and moments under gravity, jolts and hand presses. It checks a held screen's direction and draws renders.use from the user's eye when given. For tape use the 3M 5930 reference area for sustained weight and a separate dynamic stress screen. Peel, creep and real adhesion remain unverified. A proximity gap does not establish contact. Place feet and tape faces at the actual bearing plane. Declare tape_mm if a tape gap is drawn. For resting contacts separate tipping and lift from slip. A tipping edge is the limit of the current pose. Check any rocking or settling separately. A part that rests on something must stay up as a light everyday slice (two walls, 15% infill). If it only stands when printed heavier, ready stays false: widen the base or add ballast. If tip_or_lift_threshold_g is present, compare the sliced mass with it. Verify the centre of mass separately. Uniformly scaling printed mass does not simulate an infill percentage. Compare the required static coefficient to a matched first-slip measurement (static_mu, friction_source). Set require_static for a no-slip requirement. The default 0.4 is illustrative. Off-centre twist can leave only a lower bound. final: true is recorded only when ready is true; until then the result lists final_refused. A run that is not the design itself (a part exported only for cad_check_fit, a reference, a diagnostic) is a check: pass role: "check" to every cad_run that is not the design itself, so it is never mistaken for the model (it is never final and evaluates no PURPOSE). Every valid run that is not final carries draft_reasons, saying why. When a requirement fails, change the design the way the bought products solve it (a joint that aims it, a broader pad, a wider or heavier base), never the purpose.
When a payload must stay captive, add "capture":{"directions":"axes","travel_mm":2,"allowance_mm":0.35} inside its holds entry. Replace the example numbers with the permitted free motion and combined relative geometric error in mm (include lateral play, manufacturing and measurement uncertainty). "axes" tests six signed assembly axes. Use a list of xyz vectors for specific required directions. A rigid stop must intercept each before that travel. Only model assembled load-bearing printed bodies as the print. A stop check assumes those bodies stay connected. Check assembly, flex, off-axis rotation, disengagement and strength separately. For intentional friction retention calculate preload, opposing reactions, static first slip and dwell in cad_materials.contact or use a measured pull test. A loose wall alone contributes zero preload. Open rests need only their actual service directions.
Assembly data in PURPOSE can include "hardware" bodies with masses (add "fit": "thread", "heat_set" or "press" to a piece drawn into plastic on purpose), "joints" with holding torques and "motions" with moving groups, paths, clearance pairs, stops, guide engagement and spring seats. The spring_grip_mount example shows these fields. Spring force assumes a constant rate over the stated stroke. Check rated working travel and tolerances separately. A zero margin_mm still requires positive clearance above solid height. Treat a null force at coil bind as unknown. List a separate obstacle for a clearance check. Inspect sampled_only, unresolved intervals, tolerances and the full intended path. A sampled clearance leaves between-pose collisions unresolved. Static loads apply to the assembled pose. Check other critical positions separately. The axial_bar example shows "structural" for displacement of one printed solid under specified forces, supports, elastic properties, temperature and a displacement limit. Its sample constants are illustrative. Use weight_of once per payload, on an upward horizontal seat in direct flat contact with it. The full weight acts through its centre of mass over the shared footprint. Optional point_mm must lie on that vertical line of action. Give explicit force_n reactions for shared, suspended, inclined or partial contact. Use structural.duty="instantaneous" (default) only for immediate elastic displacement. Sustained, cyclic and impact requests are outside this model. A displacement estimate cannot establish breaking strength. The result's design_checks ties measured findings, assumptions and limitations to this export.`,
  examples: `The cookbook, by what each example is for:
${cadExampleLines()}`,
  form: `Form first: build the product's shape, not a profile pushed up. Write the concept in a few lines as the first build's opening docstring, the way every cookbook example does: what it is, then "Modelled on:" the bought product you named, its mechanism, the load path, the print orientation and why; correct it as the design firms up. A script whose header names no product was designed from the mechanism. build123d has loft (through sections of different shape), sweep (a section along a path or a Helix), revolve, fillet, chamfer, offset and shell as well as extrude; use the one the product's surface calls for: lofted where a hand closes round it, revolved where it turns, swept where it runs like a bent rod or a thread, filleted where two surfaces meet under load. Extrude a flat profile only for something that really is a plate or a lever, or for a print-in-place mechanism or spring that must lie in the layers, and say that reason in the result. Choose the print orientation after the form: split a part, turn it or accept a modest support before flattening its design.
Cookbook examples illustrate geometry. Recalculate for the actual part, stock, orientation and load. Separate overlapping solids can each export with valid geometry. Use the bodies checks and inspect each labelled part. Confirm solid count, dimensions, mesh closure and STEP volume after booleans and fillets. Try rounding simpler features earlier if an operation fails. Preserve mating surfaces and dimensions when fixing an export. Show moving parts in service and keep the printable layout distinct.`,
  parameters: `Declare exactly one top-level P = {...} dictionary of JSON-compatible literal named parameters. Use unique keys. Put every functional dimension in P and derive geometry from it. Add derived keys freely, but leave each declared value unchanged when the script, build() and use() return. Declare print_in_place and print_in_place_clearance_mm directly in the literal if used. Define build() to return a build123d Shape or Compound of disjoint solid parts. When a design has separate bodies (print-in-place parts, a captive wheel, links of a fabric), return Compound(children=[...]) with a distinct label on each body: cad_run then checks that each labelled body is exactly one solid, so a piece cut off one body cannot hide behind two bodies fused into one. Near pairs are screened on tessellations against P["print_in_place_clearance_mm"] (0 to 10 mm, default 0.3 mm). Choose a defensible value for the process and fit. The exact check has a time and pair budget. Treat unconfirmed or unmeasured pairs as unresolved. If the bodies are shown assembled rather than printed in place (a shaft in its hole at a fit clearance), declare "print_in_place": False in P (boolean True or False): only touching or overlap is then a problem. Export in print orientation with the plate at Z = 0: investigate solids below or above it. rests_on identifies a nearby body. projection_fraction is the fraction of the first 0.2 mm footprint above material within 0.5 mm, combined across nearby bodies. This does not establish printable support. Do not put construction or exports in a __main__ block: cad_run calls build() and exports the result. Imports, functions and derived P entries are fine. Parameters are applied to the literal defaults before derived expressions execute. For solid designs without inputs, the script and parameters file alone reconstruct it. For input-dependent designs, declare inputs as an array of {name, path} files: cad_run snapshots only those allowed files, exposes INPUTS[alias] to your script, and saves an inputs manifest. Retain the snapshots too for recovery; subsequent script_path edits reuse them unless inputs is explicitly supplied. No other personal files are readable. For a mesh-only experiment use mode: "mesh" and return a trimesh.Trimesh from build(); it exports and checks STL plus the same renders, with step: null and an explicit reason. It does not manufacture a fake parametric STEP or promise scan-cleanup capability.
Call cad_run with output_dir, a plain name and one source (script, script_path, or example from cad_examples). For a parametric design, example takes the exact name and parameters changes the named dimensions. spring_grip_mount and spring_grip_gauge share dimensions. Each is an independent design with its own purpose, parts and editable source. It saves <name>.py and <name>.parameters.json before running, then exports <name>.stl and <name>.step in a fresh subfolder. For an edit, one cad_run with script_path pointing to the earlier .py, parameters containing just the changed dimension, output_dir and name regenerates it without resending the script. Existing parameter values are retained; unknown names and type changes are refused. A killed run can be retried from its checkpoint in a new workspace; mutations are never replayed automatically.`,
  scan: `Captured mesh preparation: load_scan(name, source_units="m" or "mm", up_axis="x"|"-x"|"y"|"-y"|"z"|"-z", ground=True) is provided to build(). Name must be a declared input. Declare source units and the object's usage-up axis explicitly: the helper converts metres to millimetres, applies a rigid up-axis rotation and translates the lowest Z to zero; it never guesses scale or adjusts the scan to fit a design. For a known uniform capture scale error only, supply reference_mm=(uncorrected_scan_span_mm, measured_span_mm) across the same physical landmarks. It calibrates uniformly through the original scan origin before grounding. Check other measured spans agree. Use ground=False for seat coordinates, keep the rigid check pose separate, and apply a calibration exactly once. Do not correct local distortion, clearance or shrinkage this way. Geometry/texture references must be declared inputs too; snapshots preserve distinct original filenames. Exports must be millimetres, Z up, in the orientation the object is used.
Measure a scan once, before designing from it: one check run (role: "check", mode: "mesh") whose build() is r = measure_scan(load_scan("scan", source_units="m", up_axis="y")); return r["mesh"]. It keeps the scan's main piece, removes the turntable or support it stands on (fitted even when tilted) and any floating pieces, and prints scan_measure: size_mm in the object's own frame (long side on x, across on y, height on z), profile (its length and depth at ten heights), what it removed, and scan-measure.png in the run folder (silhouettes seen from -y, +x and above, ticks every 10 mm); the returned mesh is the object alone in the scan's x and y, standing at z = 0. Read both and design from those numbers instead of writing measuring scripts of your own. When support_removed is set, check it against the photos: if the cut piece is the object's own base rather than a turntable, design from its uncut_size_mm. When possible_support is set, the plate under the object was kept: if the photos show a turntable, design from its size_above_mm. They carry the scan's accuracy: calipers or published sizes win where they exist.
Fit reference workflow: return load_scan("scan", source_units="m", up_axis="y") from build() in mode: "mesh" to export an unchanged, prepared reference STL for cad_check_fit. Declare every linked OBJ/MTL/texture asset. If you crop, simplify, fill, or otherwise alter this reference, report exactly what you excluded/changed and that the fit check proves only that reduced reference in the stated pose. A fit check against a scan is information; it must never resize or override an interface specified by measured dimensions. Keep those measured interfaces and report the discrepancy.`,
  edits: `Result selection and edits: set final: true only on the result you select. cad-result.json in each immediate run folder is protected from script writes and retains final, completed_at, lineage_id (source hash), full checks and artifact paths; clients can discover the latest completed final record after restart without rebuilding. Final is a selection marker, not a replacement for valid/checks. Queued calls may expire with cad-queue-timeout before dispatch; do not automatically replay. Unchanged declared files reuse a read-only content-addressed bundle under output_dir/.cad-inputs, preserving filenames and restricting reads to that bundle. Keep this shared cache with the saved runs.`,
  mesh: `Mesh cleanup workflow: return a trimesh.Trimesh in mode: "mesh". Load the prepared mesh, fit needed geometry with NumPy/SciPy, rebuild regular sections/features with build123d or manifold3d CrossSection/extrusion/revolve, and combine meshes with manifold3d booleans. scikit-image supplies marching cubes for voxel/SDF work; Shapely supplies planar operations; Pillow supplies image/texture reads. Keep numeric choices in P and regenerate from declared inputs. Validate closure, winding, shell nesting, surface crossings, dimensions and all six views using cad_run. Resolve any failed or incomplete check. Coplanar folds and degenerate contact can escape the crossing screen. What to regularise, infer, preserve or label comes from the caller's cleanup rules, not this engine prompt.`,
  colour: `Multi-colour 3MF projects: build() places parts for printing. In use() place the same parts in their working assembly. The optional use_stl in the result is that assembly for viewing. build() may return project_3mf() instead of a shape. A new project: p = project_3mf(); p.add_part(shape, name="Lid", filament=2, color="#1A1A1A", object="Box", plate=1) for each part (parts that share object= are one object, printed as one piece; plates from 1; color, given for every part or none, declares each filament's colour in the 3MF), in solid mode with build123d shapes (the checks fuse each object's parts) or mode: "mesh" with trimesh parts. A new project can also pass plate_names=["Frame", "Grips"] and materials=["PC", "TPU"] to project_3mf(), one name per plate and one material per filament in index order. Editing a designer's 3MF: declare it as an input and p = project_3mf("kit") in mode: "mesh"; p.objects lists its objects (name, id, plate; p.object(id or unique name)) and their parts (name, id, filament, painted, mesh: a trimesh in the object's frame); p.add_part(shape, name=..., filament=..., object="Body") adds a part in that object's frame, p.replace_part(part, mesh) swaps a part's mesh (its painting goes with the old mesh) and p.set_part(part, name=..., filament=...) renames or recolours one; everything else in the file (print settings, painting, plates, other parts) is kept. cad_run writes <name>.3mf beside the STL and returns three_mf and three_mf_project (each plate's parts and filaments, read back from the file); slice it with slice_stl, never by rebuilding it from the STL. A design gets several colours only when the printer can feed them (fdm_multicolor: one colour by default on a printer without an AMS, and the summary says why). A design in several colours gets them from the same run as the model: build() returns project_3mf() with one add_part per colour body, so one cad_run builds the shape once and writes the STL and the 3MF together. Never re-run the whole script once per colour to export each colour's STL: that repeats the full build for every colour.`,
  touchup: `Captured scan touch-up: t = scan_touchup(load_scan("scan", source_units="m", up_axis="y", ground=False), colour="colour", normal="normal", edge_mm=0.4) takes a textured capture (declare its OBJ, MTL and colour and normal map PNGs as inputs; pass the map aliases). It removes loose pieces and spikes, closes holes and refines to edge_mm without shrinking the body. t.regions() prints the colour regions (id, colour, area, size, flatness; 0 is the body) to build.log and saves regions.png in the run folder: read both, then name regions by id in the same scan and edge_mm. t.flatten(ids, shape="plane" or "curved"), t.bead(id, diameter_mm, proud_mm), t.cord(id, diameter_mm, proud_mm) (a cord follows its region's own curve) and t.seat(height_mm) record steps; return t.mesh(relief_gain=1.0), which adds the normal map's measured relief, applies the steps with manifold3d and prints its changes. Keep relief_gain at 1: a larger gain amplifies the map's noise, not stitches. When the caller's rules call for a textile's relief the scan missed (fabric, knit, crochet the photos show raised), t.texture_relief(height_mm, regions=None) raises its stitch pattern from the colour texture on the textile only (never flattened, beaded or corded regions); about 0.6 to 1.0 mm peak to peak prints visibly. It is off unless called: never for hard objects, printed graphics or labels.`,
  checks: `The result includes paths, millimetre bounds/size, mesh and STEP volumes, samples of both exported surfaces, solid count, watertight/manifold/winding/STEP checks, bodies (closest approach between solids, contact with the print plate at Z = 0, labelled bodies that are not one solid), problems, checked and not_checked, six orthographic renders (front, back, left, right, top, bottom), a perspective view from the front right and above, and a contact sheet with the perspective view large beside the six. Fix every entry in problems before selecting a result; an empty problems list proves nothing listed in not_checked. After every cad_run, Read its perspective view (renders.perspective, as the result's next says) before the next cad_run or any other change: a run you have not looked at tells you nothing about the form. Judge the form from the perspective view first: would a person recognise the product and want it? Then inspect all six; revise visible defects. Before the final run, list what the views show is wrong against the bought product you named (for a scan, the object in its photos), and fix each one or report it. To see an intermediate value, print() it in the script: the result returns it as printed. This is script output. Never pass it off as an independent check of force, strain, material, clearance or safety. Verify the model assumptions and use the relevant engine check. A valid mesh or nominal parameter does not prove the requested dimension: measure the actual exported interfaces. Use cad_check_fit on a model and reference STL with an explicit rigid transform; report raw-scan interference and minimum gap. Calipers are authoritative but disagreement with a scan is unresolved measurement evidence, not permission to silently rescale it. Check assembly/insertion paths and actual articulated poses, not sums of local joint limits or reference points alone. Read problems, not_checked and design_checks even on a ready run. Report failed, conditional and unresolved items separately. valid concerns geometry. ready permits model selection. Check manufacturability.checked and .complete. Coverage is limited to broad undersides, with cutoffs given in scope. Narrow ledges and unsupported lines may be missed even on a complete screen. Printing, clearance under load, supports and motion need separate evidence.`,
  fit: `Fit, flexure and thread parameters: put each interface's nominal size, its source (measured, published, or assumed), the print correction, and the design fit in P as separate named values, so a fit report revises one number without resending the script. Model every dimension you claim: a parameter the geometry never uses (a wallet or case width that no cut or wall reads) is a defect; use it or remove it. Shape flexures so their bending lies in the layer plane of the exported print orientation, with the stroke, preload, and hard-stop gap as P values; build the stopped pose as well as the rest pose when checking. Model printed threads as explicit coarse geometry with the same pitch on both sides and clearance as a radial P offset; never scale a screw to clear its hole.`,
  finish: `Consider finish, orientation, optical path, heat, dimensional control, support removal and service loads together. For an outcome that changes the process, consult cad_materials.process before modelling. Choose supported goals from its schema, design around the returned constraints and pass its process_intent unchanged as processIntent in the Counterpart answer or process_intent to slice_stl. Use only goals relevant to the job and preserve on revision unless superseded. For sparse PETG with no specified core, prefer noncrossing-infill over grid to avoid nozzle pickup. Select gyroid-infill for a requested curved core. Keep any calibrated or explicit pattern unless changing it intentionally. In PrusaSlicer a requested ironing angle changes infill orientation too. Resolve any conflict with a structural raster before slicing. State what changes, why, and important tradeoffs in the summary. A generic 'make it good' does not ask for a costly finishing pass. Never assign a material or a trial by color alone.`,
  connections: `Plan connections before drawing walls. Check installed pull, slip, twist, peel and release separately. Offset arrays can peak during withdrawal. Give release_mm and the actual effort target. Sampled effort omits guide friction and companion catches. Test reversal, unequal strength and the full assembly path. A magnetic seam can split a shell, align interchangeable modules, preload a kinematic seat, close a lid or create a detent. Decide the locating features, shear path, preload and removal access. Compare a keyed snap, hinge, through-pin or integral flexure. Respect field-sensitive and no-hardware uses. Never rely on an accessible small magnet for a child's part.
For each connection between separate printed parts that carries tension or shear add PURPOSE.connections=[{"name":"catch","between":["base","lid"],"by":"magnet","pairs":[["a","b"],["c","d"]],"poles":"NS","retention":"bond","release_mm":6}]. Use the two printed object names in fixed then moving order. Other methods include snap, screw, hinge, key, thread or adhesive and omit the magnet fields. Model actual geometry. A declared torque does not hold a hanging member.
For a magnetic connection or an explicit positive jolt_g, show what reacts the load in PURPOSE.mounts and use(). Each hardware group must contact the print or a support. Count each disc once per seam, including across entries. For magnets each name in pairs is a separate PURPOSE.hardware body with mass_g. Put each parallel axial disc in its true seat in use() as hardware:a etc (diameters, thicknesses, grades and signed face depths may vary per site), never print hardware. Measure seating and establish polarity in assembled coordinates. poles is the fixed mating face per pair, partners opposite. Use magnet and coupling before choosing size. Include opening_n, tangent_n, factor, mu, release_max_n, grade or br_t, service_c and rated_c as known. tangent_n describes additional shear magnitude only. Check its application point and torque separately. A friction lower bound can rule out grip but cannot prove it. If actual magnet grade is unknown, omit grade (or set grade_basis:"sensitivity") so the full NdFeB envelope is preserved—never hardcode N35 as a confirmed proxy, and only ask the user for grade if it changes the design. Optional install_note, floor_retention_mm and thickness_tolerance_mm carry flush-seating budgets and pause instructions without making manual inputs mandatory; optional postprocess_note on any connection documents sacrificial breakaway bridges or post-print steps. For straight withdrawal give release_mm and check the travel. For a multi-step release describe the access and sequence in postprocess_note. Check the 180° reversed placement for unintended attraction and key the seam if needed. Align enclosed pocket roofs in print placement for one insertion stop when practical. Use bond, cap, capture, press_fit or enclose. For different methods on opposite sides give retention as a map from each hardware label to its method. For cap or capture model the retaining face. A lid may use the same magnet facing two stacked modules if its poles agree. Every magnetic design (including bonded and other fit-after methods) must return project_3mf() from build() with matching object labels so the printable 3MF carries the magnet guide and polarity instructions; fit-after methods use no layer pause, while enclose also requires pockets parallel to the bed. Verify the inserted hardware plan at slice. See cad_examples magnetic_catch for an executable two-piece layout. Never count a pause as containment. Include hardware mass, assembly order, release direction, peel about the actual bearing footprint and resistance to sliding. For quiet assemblies account for loose-disc travel, use a positive anti-rattle feature or compatible fixed capture and evaluate actual mating-surface contact. Model release_mm and give the release sequence in postprocess_note for paired catches. Check reversed assembly for attraction and use keying or an asymmetric pole layout if needed. A companion latch must be reachable when assembled, flex over its lead-in, spring back over a real undercut and clear the mate during withdrawal. Check the swept and seated states independently. Chamfer the hook underside or arrange two-sided bridging across short spans.
For co-printed joints make distinct complementary material regions of one object with shared coordinates. Put flexible ligaments between stiff anchors and carry shear and peel with captive through-keys or stopped dovetails. Leave the moving span clear. Model hard stops and service motion separately from as-printed placement. For broad, stationary anchors between touching registered volumes, consider the demonstrated slicer method via cad_materials.process and process_intent goals ["beam-interlocking"]. Inspect the alternating deposited interface. Keep moving faces clear and do not claim a rated joint from a setting. Use interface data for the same print order, process and stress direction. Check performance with no bond first. For positive capture declare PURPOSE.interlocks=[{"name":"anchor","anchored":"shell","flex":"key","directions":"axes","distance_mm":5,"max_free_play_mm":0.5}]. Use "axes" for all six signed axial withdrawals. Specify a subset like [[0,0,1]] for an intentional slide and report the untested directions. For an assembly name use() bodies in assembly coordinates. For a co-print set printed_object to the 3MF object name and use its part names and print-model axes, even without use(). Name and check each retained element. Each disconnected solid in a named part must pass independently. Review purpose.interlocks for any retained part left unverified. Check both ends, transverse escape and working travel across thickness tolerances. A rigid obstruction cannot certify tear, squeeze-through or rotating escape. For compliant travel run cad_materials.flexure on the actual working length and thickness, series segments, grade with axis or measured curve, driving angle, torque or load and stops.`,
  question: `Use cad_materials.decision only for real choices left open by the request where the answer changes how the part works, looks, is constructed or how long it takes. Resolve obvious or previously answered details yourself. State the tradeoff in the question in ordinary language, offer two to five concrete alternatives and leave room for a written answer. For a Counterpart project use delivery project and return the ask unchanged with needs_closeup. Otherwise use interactive and respect decline or cancellation.`,
  materials: `For functional loads, fit and material selection call cad_materials. State units, loading case, meaningful uncertainty and the source of each controlling input. Keep unknown, outside_model and outside_measured_curve explicit. Drop numeric predictions outside the model. Distinguish instantaneous stiffness, force demand, reversible travel, fatigue and bond capacity. A scenario range is neither a measured tolerance nor a probability. For fit, check stock for a matching gauge setup. Use stock.gauge to invert or predict an outside width or straight opening within its measured axis and span. Respect instrument bounds as well as repeat scatter. Use beam.sustained_days for a sustained-load scenario and service for in-situ temperature, creep, cyclic loads, exposure, warping, shrinkage and comparative fixture tests. For elastomer stretch use tension with initial net area and strain in percent or matching working-travel data. Keep TPU for AMS distinct from soft TPU. Use measured force branches for a large motion, never extrapolate a tensile slope or infer a spring from hardness. Start with inventory containing this pass's loaded list (printer.loaded) and sparesOnHand. Consider every supplied engineering grade, including custom ones. Never expand a design choice to stock the user does not have unless asked. A missing inventory is unknown. An ID or a base preset can be a recipe for a different material. Use lookup with the exact brand and grade, compare axes, conditions and editions, and report missing evidence. Give the best supported estimate by default. If exact evidence is missing, call estimate with the actual grade and family, show the range and state the mismatch. A comparator is evidence only, never a suggested spool. Keep yield, ultimate, stress at 5%, stress at break and notch types separate. comparison_only shows different conditions, never confirmed in-use properties. Read estimate's peer_check field for actual errors when substituting grades. Use beam only for its stated section and duty, with travel_limit_mm if known. A decision that flips within the evidence merits an optional targeted test. When cavities, sparse infill or multiple materials affect stiffness, slice_stl.section_probe={} reports actual deposition bounds. Select the final bed window_mm [xmin,ymin,xmax,ymax] of a straight loaded span, axis x/y, fixture, force_n and tool moduli to compare planned bending normal to the bed. Check continuity separately. Engineering tests in lab are optional. Use a saved observation ahead of an estimate only for matching conditions, printer, spool and property. Treat softeningTemp and nozzleTemp as recipe hints only. Use expansion for in-service thermal movement within reported temperature and direction limits. Use fit with measured dimension errors, friction with measured pair data and curve for measured time or load response. For an opposed fixture use contact with signed dimensions, jaw stiffness, first-slip data, hold time and worst demand. No contact means zero friction capacity. Use sliding only for comparable moving pairs, never static grip. Geometry alone never proves preload, interface strength or service life. Name each grade explicitly in PURPOSE.material or project_3mf(materials=...). For a measured part density include PURPOSE.material_densities as a list of {name, g_cm3, source} using the exact material name, effective printed density and measurement conditions. Give a resting mount static_mu and friction_source together for a measured lower bound for its contact pair. These affect resting slip only. Internal settling uses a separate approximation.`,
  insertion: `
Once the bodies it involves exist, check insertion and articulated poses with cad_check_fit against each object state that matters (the bare product, the product in its case, and the case with its attachment as its own reference envelope), including the widest section on the way in. Report interference and minimum gap per state. In your summary, attach each "fits", "holds", and "prints without supports" claim to the check or slice number that shows it; a valid flag alone shows none of them. Apply fdm_design and fdm_slicing too. When a part meets a real object apply fdm_fit, and when it flexes, grips, snaps or springs apply fdm_flexures: if they were not attached, read them with the design_guidance tool before choosing that fit or spring. Never invoke a printer as part of constructing CAD.`,
} as const;

export const CAD_DESIGN_PROMPT = {
  name: "cad_design",
  title: "Parametric code-CAD design",
  description:
    "MCP-owned rules for headless build123d designs and one-call parameter revisions.",
  text: Object.values(CAD_SECTIONS).join("\n"),
};
