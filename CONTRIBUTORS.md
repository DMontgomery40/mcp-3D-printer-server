# Contributors

Thank you to everyone who builds, tests, reports problems, and shares real printer evidence. This project supports seven printer systems, and no one person owns all of that hardware, so your reports are how it improves.

## Merged contributions

| Contributor | Contribution |
| --- | --- |
| [Ryan (milkyskies)](https://github.com/milkyskies) | Reports in [Bambu #184](https://github.com/DMontgomery40/bambu-printer-mcp/issues/184) that a PETG-and-PLA X2D job was refused for the stock start G-code's `M620.10 T270` flush lines and contributes the initial startup-binding fix in [Bambu #185](https://github.com/DMontgomery40/bambu-printer-mcp/pull/185). Ported here with bounded one-shot `A0`/`A1` pair and setup-command checks across X2D, H2D, H2D Pro, H2C, H2S and P2S; validation is offline and no physical print is claimed. |
| [Imanuel Richter (ImanuelRichter)](https://github.com/ImanuelRichter) | Fixes stock Snapmaker U1 G-code thermal inspection through Klipper in [#127](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/127), supplies configuration evidence and regressions, and clarifies physical toolhead indices. Original commit authorship is preserved; no maintainer physical U1 print is claimed. |
| [miserani](https://github.com/miserani) | Reports Blender Lab's JSON stdout receipt incompatibility in [Bambu #177](https://github.com/DMontgomery40/bambu-printer-mcp/issues/177). The correction is ported here for both editing and scene export, with receipt/error and output-preservation regressions. |
| [d0ukan](https://github.com/d0ukan) | Fixes slice-cache invalidation for semicolons in model filenames in [Bambu #175](https://github.com/DMontgomery40/bambu-printer-mcp/pull/175), ported here with original authorship and profile-list regressions. |
| [Razorback16](https://github.com/razorback16) | Supplies the Studio heater-marker fix, H2C root-file and canceled-job evidence in [Bambu #171](https://github.com/DMontgomery40/bambu-printer-mcp/pull/171). Ports preserve thermal/state checks and verify H2 packets with mocked transports; no maintainer physical H2 print is claimed. |
| [Jan Jaap (@jappyjan)](https://github.com/jappyjan) | Supplies the stock H2S firmware/status evidence, chipless-nozzle fix and regression in [Bambu #172](https://github.com/DMontgomery40/bambu-printer-mcp/pull/172), ported here with original authorship. Internal safety tests do not expand the public print model allowlist. |
| [David Montgomery (DMontgomery40)](https://github.com/DMontgomery40) | Reports Fusion’s stalled command path despite successful status reads in [Bambu #167](https://github.com/DMontgomery40/bambu-printer-mcp/issues/167), leading to bounded no-op readiness checks in both servers. Fixture and source validation; no live Fusion test is claimed. |
| [Adam (@adamkaplan)](https://github.com/adamkaplan) | Supplies H2C serial/status evidence in [fork #47](https://github.com/DMontgomery40/bambu-printer-mcp/issues/47) and exact Bambu Studio 02.08 startup/template reproductions in [fork #48](https://github.com/DMontgomery40/bambu-printer-mcp/issues/48), ported here with fresh identity and bounded file-inspection regressions. No maintainer physical H2C print is claimed. |
| [Izzy Mansurov (sapoepsilon)](https://github.com/sapoepsilon) | Implements P2S extruder-variant and airduct inspection in [fork #33](https://github.com/DMontgomery40/bambu-printer-mcp/pull/33). Original code authorship is retained in the port, alongside unsafe-file and selected-header regressions; hardware printing is not claimed. |
| [JaviOFC](https://github.com/JaviOFC) | Provides X2D firmware/status evidence in [fork #36](https://github.com/DMontgomery40/bambu-printer-mcp/issues/36) demonstrating that a cloud job identifier in model_id is not a printer declaration. The observed-identity correction and conflict regressions are ported here. |
| [Jack Manning (EastArctica)](https://github.com/EastArctica) | Sends `X-Api-Key` on every Klipper/Moonraker request, including uploads and remote-file downloads, in [#30](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/30). Supplies Klipper 0.13.0 evidence of authenticated status succeeding after the previous 401 response. |
| [nitpreet22](https://github.com/nitpreet22) | Adds A1/A1 mini `M109 H` wait compatibility and safety regressions in the Bambu fork's [#41](https://github.com/DMontgomery40/bambu-printer-mcp/pull/41), ported here with original code authorship. Shares Windows A1 slicing and file-inspection evidence; this is not physical-print verification. |
| [Javier Cortejoso (jcortejoso)](https://github.com/jcortejoso) | Reads the FULU bridge command from server configuration by default, with an explicit opt-in for per-call bridge commands, in [#20](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/20). [#21](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/21) extends the same gate to every per-call executable selector. |
| [Ewan Monro (heyitsmeez)](https://github.com/heyitsmeez) | Reports in [#17](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/17) that a top-level `anyOf` in the `upload_gcode` input schema made the Anthropic API reject every tool, and fixes it in [#18](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/18). |
| [David Gageot (dgageot)](https://github.com/dgageot) | Fixes the Docker build and hardens the image (non-root user, pinned base image, production dependencies only, build caching) in [#3](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/3). |
| [Frank Fiegel (punkpeye)](https://github.com/punkpeye) | Adds the [Glama MCP directory](https://glama.ai/mcp/servers/7f6v2enbgk) listing badge in [#1](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/1). |
| [Lawrence Sinclair (lwsinclair)](https://github.com/lwsinclair) | Adds the MseeP.ai security listing badge in [#5](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/5). |

## Bug reports and printer evidence

| Contributor | Contribution |
| --- | --- |
| [Andrew Pond (apond308)](https://github.com/apond308) | Reports Bambu Studio CLI empty-layer failures when slicing with `scale` without `ensure_on_bed` in [Bambu #189](https://github.com/DMontgomery40/bambu-printer-mcp/issues/189) and ASCII STL bloat across `saveSTL` and `extend_stl_base` in [Bambu #190](https://github.com/DMontgomery40/bambu-printer-mcp/issues/190). Both fixes are ported here with CLI-argument and binary-STL regressions; no physical print is claimed. |
| [asafweis](https://github.com/asafweis) | Reports in [fork #187](https://github.com/DMontgomery40/bambu-printer-mcp/issues/187) that stock H2D HS01 nozzles without an identity chip report `stat: 5` with `sn: "N/A"` on firmware 01.03.00.00 and supplies the exact nozzle payload and diagnosis. Ported here scoped to exact `stat: 5` on freshly observed H2S and H2D; validation is offline and no maintainer physical print is claimed. |
| [ZombieLurker](https://github.com/ZombieLurker) | Supplies the exact OrcaSlicer 2.4.2 H2D startup commands and unused-nozzle diagnosis in [fork #73](https://github.com/DMontgomery40/bambu-printer-mcp/issues/73). The X2D/H2D/H2D Pro preheat correction is ported here with independent offline safety regressions; no physical printing is claimed. |
| [MorganFreeeman](https://github.com/MorganFreeeman) | Reports in the Bambu fork's [#67](https://github.com/DMontgomery40/bambu-printer-mcp/issues/67) that every H2D print stopped on stock nozzles, with idle and mid-print H2D firmware 01.04.00.00 reports, and that a declined confirmation pointed to the wrong cause. The nozzle-information and confirmation-wording fixes are ported here with that report as a mocked-status regression; no H2D print is claimed. |
| [Aaron Roberts (aaroberts)](https://github.com/aaroberts) | Diagnoses FULU's Linux host failures under Node.js in the Bambu fork's [#68](https://github.com/DMontgomery40/bambu-printer-mcp/issues/68), with the upstream issues ([FULU #50](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/50), [FULU #51](https://github.com/FULU-Foundation/OrcaSlicer-bambulab/issues/51)) and a working configuration. The Linux library paths, exit-101 explanation and `cat` wrapper are ported here and checked against FULU's real Linux host without contacting a printer. |
| [Steavie](https://github.com/Steavie) | Reports reversed A1/A1 mini serial identity in the Bambu fork's [#39](https://github.com/DMontgomery40/bambu-printer-mcp/issues/39). This repository now uses the corrected prefixes for fresh safety identity, with mocked MQTT regressions. |
| [Travis Cashman (travismcashan)](https://github.com/travismcashan) | Reports MCP stdout pollution from model parsing and slicing in the Bambu fork's [#44](https://github.com/DMontgomery40/bambu-printer-mcp/issues/44). The stderr correction and subprocess regressions are also applied here. Their exact stock material-switch and runout-purge evidence informs the X2D file-inspection port; maintainer validation remains offline and mocked. |
| [Lickitysplitted](https://github.com/Lickitysplitted) | Diagnoses Bambu FTPS "Premature close" upload failures on an X1C as missing TLS session reuse in [#22](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/22). Release 1.2.9 addresses it; confirmation on that X1C firmware is still outstanding. |
| [CrowSoda](https://github.com/CrowSoda) | Tries slicing and printing on a Creality K1 Max through Klipper and Moonraker, and reports invalid OrcaSlicer CLI flags, missing filament-profile support, and unregistered upload and start tools in [#16](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/16). All three are fixed. |
| [dongio20](https://github.com/dongio20) | Reports the PrusaLink 0.8.1 status 404, with firmware details and the working endpoint, in [#11](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/11). Fixed in [#15](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/15). |
| [Remco Veldkamp (remcoder)](https://github.com/remcoder) | Reports that a large OctoPrint file list (324 files, about 500 KB of JSON) overflows a model's context window in [#4](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/4). The full list is still returned; this is documented as a limitation. |
| [Jose Martinez (josemartinezbli)](https://github.com/josemartinezbli) | Reports that `SLICER_PROFILE` was ambiguous for PrusaSlicer and OrcaSlicer, with slicer error output, in [#7](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/7). The slicing guide now documents profiles per slicer. |
| [Gioele Molinari (gioelemo)](https://github.com/gioelemo) | Shares a Prusa Connect configuration in [#9](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/9). The Prusa adapter now normalizes `connect.prusa3d.com` to HTTPS; cloud access has not been confirmed on hardware. |
| [BruceJin (BruceJqs)](https://github.com/BruceJqs) | Reports that a per-call `bridge_command` in `blender_mcp_edit_model` could launch an arbitrary local executable (CWE-78) in [#14](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/14). Per-call executable selectors now require the server-side `MCP_ALLOW_EXECUTABLE_ARG=1` opt-in ([#20](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/20), [#21](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/21)). |
| [0xBrandon (0x4272616E646F6E)](https://github.com/0x4272616E646F6E) | Asks for network (SSE) serving in [#6](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/6). The server now provides a streamable HTTP transport. |

## Requests and proposals not yet merged

| Contributor | Contribution |
| --- | --- |
| [Raza Sharif (razashariff)](https://github.com/razashariff) | Proposes cryptographic signing, replay protection, and agent identity checks before print commands in [#13](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/13). Signing is not implemented; printed files are inspected and printer state is checked before every print start and positive heating command. The human confirmation added in 1.2.10 was removed for print starts and heating after 1.2.25. |
| [DarkCraven (sweidinger)](https://github.com/sweidinger) | Requests Klipper print-job status (progress, file, times) beyond Moonraker's `/printer/info` in [#12](https://github.com/DMontgomery40/mcp-3D-printer-server/issues/12). Not yet implemented. |
| [Hex (hexatriene)](https://github.com/hexatriene) | Proposes migrating Bambu support to `bambu-js` v3 for H2D support and FTP operations in [#10](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/10). Closed without merging; the server keeps `bambu-node` for MQTT and uses `basic-ftp` directly for uploads. |
| [Jean-Laurent de Morlhon (jeanlaurent)](https://github.com/jeanlaurent) | Proposes Docker support in [#2](https://github.com/DMontgomery40/mcp-3D-printer-server/pull/2). Closed without merging; the repository's Docker setup was later fixed in #3. |

## Project maintainer

- [David Montgomery (DMontgomery40)](https://github.com/DMontgomery40): project maintainer and Bambu Lab hardware testing.

See the [full contribution history](https://github.com/DMontgomery40/mcp-3D-printer-server/graphs/contributors) for commit authorship. Credit here includes bug reports, printer evidence, and reviewed proposals as well as merged code.

## Dependency maintenance

Thanks to [Patrick Juchli](https://github.com/patrickjuchli) and the basic-ftp maintainers for [6.2.3](https://github.com/patrickjuchli/basic-ftp/releases/tag/v6.2.3), which fixes rejected-command crashes, client recovery, and password exposure in PASS errors. The compatible FTPS security update is validated in this release.

Thanks to [Henk Kraal (hkraal)](https://github.com/hkraal) and the [MQTT.js maintainers](https://github.com/mqttjs/MQTT.js/releases/tag/v5.16.1) for correcting reconnect behavior when the previous stream is destroyed, and to [7rulnik](https://github.com/7rulnik/source-map-js/pull/79) for the indexed source-map offset security fix in source-map-js 1.2.2. Their fixes are incorporated into the installation/test and documentation locks; published consumers still manage their own transitive locks. Thanks also to the [DefinitelyTyped contributors](https://github.com/DefinitelyTyped/DefinitelyTyped) for maintained Node 18 and stream typings.

## Open-source community and interoperability

Special thanks to the [FULU Foundation](https://www.fulu.org/), [Louis Rossmann](https://www.youtube.com/@rossmanngroup), and the [OrcaSlicer-bambulab contributors](https://github.com/FULU-Foundation/OrcaSlicer-bambulab) for their work supporting user control and interoperable tools. This is community recognition, separate from code authorship in this repository. The Bambu-only fork, [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp), credits its own contributors in its [CONTRIBUTORS.md](https://github.com/DMontgomery40/bambu-printer-mcp/blob/main/CONTRIBUTORS.md).

## Dependency maintenance

Thank you to the [MCP TypeScript SDK contributors](https://github.com/modelcontextprotocol/typescript-sdk/graphs/contributors) and [Axios contributors](https://github.com/axios/axios/graphs/contributors) for the compatible 1.32.2 and 1.21.0 releases validated in this project.

Thanks again to [Patrick Juchli](https://github.com/patrickjuchli) and the basic-ftp maintainers for the [6.2.4 listing correction](https://github.com/patrickjuchli/basic-ftp/releases/tag/v6.2.4) included in the released 6.2.5 dependency update, covered by offline regression and package validation.

Thanks to [Steve Pritchard (sjpritchard)](https://github.com/sjpritchard) for the official H2C first-layer temperature-table report in [bambu-printer-mcp #81](https://github.com/DMontgomery40/bambu-printer-mcp/issues/81). Its safety-preserving correction is ported here and checked with isolated Studio output.

### November 10 maintenance

- [Rowan McMahon](https://github.com/rowanmcmahon): A1 stopped-job firmware evidence, recovery code and regressions in [bambu-printer-mcp#133](https://github.com/DMontgomery40/bambu-printer-mcp/pull/133), adapted here without broadening recovery to other models.
- [Axios contributors](https://github.com/axios/axios/graphs/contributors) and [Patrick Juchli and basic-ftp contributors](https://github.com/patrickjuchli/basic-ftp/graphs/contributors): the compatible Axios 1.21.1 and basic-ftp 6.2.6 maintenance releases.
### December 4–6 maintenance

- [snorkleboy13](https://github.com/snorkleboy13): H2D firmware 01.03.00.00 stopped-job evidence (`fail_reason: 50348044` / `0300400C`) and Bambu Studio 02.09.01.70 startup `M620.17 L0` unused-filament report in [bambu-printer-mcp#200](https://github.com/DMontgomery40/bambu-printer-mcp/issues/200), ported here with offline regressions.
- [Mykola (kolyan94)](https://github.com/kolyan94): A1 mini stopped-job hardware report and local verification in [bambu-printer-mcp#195](https://github.com/DMontgomery40/bambu-printer-mcp/issues/195), ported here without broadening recovery to models lacking evidence.
- [Andrew Pond (apond308)](https://github.com/apond308): P1S 0.6 mm AMS filament-profile reproduction and `filament_id` + `compatible_printers` resolution diagnosis in [bambu-printer-mcp#198](https://github.com/DMontgomery40/bambu-printer-mcp/issues/198), ported here for Bambu filament inventory resolution. Validation uses offline fixture regressions and installed Bambu Studio profile checks; no physical print is claimed.
