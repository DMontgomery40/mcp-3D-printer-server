# Printer & Slicer Safety Invariants (`mcp-3D-printer-server`)

Detailed per-model firmware, G-code, slicer, and transport safety rules enforced in `src/safety/` and `tests/`. Read and update alongside `src/safety/` when changing printer or slicer behavior.

## Identity, serials & nozzles

- Fresh returned serial prefix `039` identifies the full-size A1; `030` identifies A1 mini. Configured serial/model values never replace fresh observed identity or suppress conflicts.
- Fresh returned H2C serial prefix `31B` and H2D Pro prefix `239` must agree with recognized observed declarations. A cloud job identifier in `model_id` is not a model declaration; unknown actual model fields and recognized conflicts still reject.
- H2S and H2D chipless nozzles (`sn: "N/A"`, exact `stat: 5`) may pass configured nozzle checks only with fresh observed H2S or H2D identity; other models, abnormal states, and chipped states stay blocked.

## G-code, Studio & Orca inspection

- Bambu file inspection preserves separate project extruder tables and selected plate values. H2C vendor startup exceptions require one bounded executable-start/machine-start-end block before layer markers or coordinated extrusion, with independent heater/material ceilings; configuration `layer_change_gcode` keys are not layer markers. Resolve first-layer temperature variant tables by the selected plate's `filament_self_index` and `filament_extruder_variant`, require unique matching rows and temperature agreement, and check both base and offset temperatures.
- X2D, H2D, and H2D Pro accept OrcaSlicer's `M620.17 T<nozzle> S<target> L-1` unused-nozzle preheat and Bambu Studio's startup `M620.17 T<nozzle> S<target> L0` fallback before deposition when `plate_N.json` `filament_ids` excludes filament 0, only for physical nozzle 0 or 1. Check the target against the hardware limit and every declared material without adding a filament position; other models, unknown parameters, and undeclared filament positions still reject.
- Accept Studio 2.9's bare `M` layer-temperature marker only in Bambu `M104 M S<target>` with an optional validated `T` selector. Preserve independent hardware/material ceilings; numeric markers, other heater commands, and extra parameters remain rejected.
- Accept Studio's bare `W`/`C` markers on dual-nozzle models and Studio 2.9.2's single-nozzle prime-tower reheat `W` marker only in exact `M104 T<heater> S<target> N0 W|C` forms, preserving independent thermal/material checks and `T` nozzle checks while keeping single-nozzle `C` and malformed forms rejected.
- Startup `M620.10 A0`/`A1` flush binding applies once before deposition or any real filament selection on X2D, H2D, H2D Pro, H2C, H2S, and P2S, requiring an identical `A0`/`A1` startup pair (`S1`, positive `F`, declared `H`, no `L`) followed only by matching `M620.11 I<id>` and balanced `M628 S1`/`M629` setup before `M620 S<id>A`. Both `T` and `P` remain checked against hardware and initial-filament ceilings; other models, intervening commands, repeated blocks, and missing selections fall back to checking every declared material.
- Accept the official A1/A1 mini `M109 H` wait parameter only for those models and from 0 to 300. Independently check `S`/`R` heater targets; missing targets, malformed waits, other heater commands, and other models still reject.
- Never swallow inspection or auto-slice failures and fall back to printing the original unsliced file. Stop with the actionable error before upload or dispatch.
- Resolve Bambu-compatible slicer profiles recursively (`inherits` and `include`) and require the exact model/nozzle machine preset from the selected installation before CLI slicing. Missing references, cycles, or malformed profiles stop preparation.

## Upload routes & readiness

- H2 direct project uploads use the FTPS root, FTP URL, and complete project-length positional/structured AMS mappings; external trays remain bound to inspected physical nozzles. A1 and A1 mini direct `print_3mf` uploads land at SD root with `file:///sdcard/<name>` and `project_file`. Root listing names `/<name>` retain that meaning for metadata/start on H2, A1, and A1 mini; bare lookup/start names retain `cache/`. Preserve other backends and legacy routes. Internal model tests do not expand the public model allowlist.
- P1S, full-size A1, and A1 mini may recover from a named prior `FAILED` job only with fresh `print_type: idle`, explicit zero print error, and an empty `hms` array. Keep identity/nozzle checks and reject the same report on other models. Do not send an error-reset command.
- A named fresh X2D/H2C/H2D `FAILED` report with `print_error: 0` and `fail_reason` `0300400C`, or a named fresh P2S `FAILED` report with `fail_reason` `0300400C` and `print_error` `0300400C` (or `0`), may qualify as terminal, with HMS/model/nozzle/material checks intact. Bind terminal job fields through upload and dispatch on direct and FULU routes. Send no error-reset command.
- Print starts and positive heating proceed without a confirmation prompt or bed-clearance check: the client's print action is the approval and the printer runs its own checks. Only checks software cannot make (such as resuming a job whose file the printer cannot hand back) ask a person. Heater-off, pause, and cancel/stop are never gated.
