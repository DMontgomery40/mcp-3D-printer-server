import {trackedMkdtempSync} from './support/temp.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "./support/stdio.mjs";
import { DESIGN_PROMPTS, FDM_SLICING_PROMPT, slicingGuidance, FDM_AFTER_SLICE, FDM_ASSEMBLY, FDM_CAPABILITY_GUIDANCE, FDM_CAPABILITY_URI, FDM_FIT_GUIDANCE, FDM_FIT_URI, FDM_FLEXURES, FDM_CORE, FDM_MULTICOLOR } from "../dist/design-guidance.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function server(t, env = {}) {
  const directory = trackedMkdtempSync(path.join(os.tmpdir(), "design-guidance-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist/index.js")],
    cwd: directory,
    env: { ...process.env, MCP_TRANSPORT: "stdio", BAMBU_MODEL: "p1s", PRINTER_HOST: "127.0.0.1", BAMBU_SERIAL: "01PTESTSERIAL", BAMBU_TOKEN: "printer-secret-never-returned", ...env },
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "design-guidance-tests-generic", version: "1" });
  t.after(async () => { await client.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await client.connect(transport);
  return client;
}

test("the FDM design guidance is served as MCP prompts, a resource and the server's instructions", async t => {
  const client = await server(t);
  assert.ok(client.getServerCapabilities()?.prompts, "the server declares prompts");

  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map(prompt => prompt.name), ["cad_design", "fdm_design", "fdm_fit", "fdm_flexures", "fdm_multicolor", "fdm_assembly", "fdm_after_slice", "fdm_slicing"]);
  for (const [name, text] of [["fdm_design", FDM_CORE], ["fdm_fit", FDM_FIT_GUIDANCE], ["fdm_flexures", FDM_FLEXURES], ["fdm_multicolor", FDM_MULTICOLOR], ["fdm_assembly", FDM_ASSEMBLY], ["fdm_after_slice", FDM_AFTER_SLICE]]) {
    const result = await client.getPrompt({ name });
    assert.equal(result.messages.length, 1, name);
    assert.deepEqual(result.messages[0], { role: "user", content: { type: "text", text } }, name);
  }
  await assert.rejects(client.getPrompt({ name: "fdm_unknown" }), /Unknown prompt/);

  const { resources } = await client.listResources();
  assert.ok(resources.some(resource => resource.uri === FDM_CAPABILITY_URI));
  const read = await client.readResource({ uri: FDM_CAPABILITY_URI });
  assert.deepEqual(read.contents, [{ uri: FDM_CAPABILITY_URI, mimeType: "text/markdown", text: FDM_CAPABILITY_GUIDANCE }]);
  assert.ok(resources.some(resource => resource.uri === FDM_FIT_URI));
  const fit = await client.readResource({ uri: FDM_FIT_URI });
  assert.deepEqual(fit.contents, [{ uri: FDM_FIT_URI, mimeType: "text/markdown", text: FDM_FIT_GUIDANCE }]);

  // Any client, not only Counterpart, learns where the guidance is.
  const instructions = client.getInstructions() ?? "";
  for (const prompt of [...DESIGN_PROMPTS, FDM_SLICING_PROMPT]) assert.ok(instructions.includes(prompt.name), prompt.name);
  assert.ok(instructions.includes(FDM_CAPABILITY_URI));
  assert.ok(instructions.includes(FDM_FIT_URI));
  assert.ok(instructions.includes("whenever a part meets a real object or another part"), "when to add the fit prompt");
  assert.ok(instructions.includes("whenever a part must flex, grip, snap, clip, spring"), "when to add the flexures prompt");
  assert.ok(instructions.includes("sufficiently specific measured capability"), "the pack's own condition for the capability reference");
  assert.ok(instructions.includes("before presenting the manufacturing recommendation"), "the review comes before the recommendation");
});

test("the guidance keeps the prompt pack's opening and judgement, with no numeric bans added", () => {
  assert.match(FDM_CORE, /^Design the finished object the user wants, with the manufacturing plan as part of the design\./);
  assert.match(FDM_CORE, /A 45-degree threshold is not a universal support requirement/);
  // When and how to research is in the everyday prompt, so every worker with web tools gets it, whatever its model.
  assert.match(FDM_CORE, /Find out before you design, and before you ask\./);
  assert.match(FDM_CORE, /This takes a few minutes, not an hour, and it works the same with any model that has web tools/);
  assert.match(FDM_CORE, /A search-result snippet is not a source\./);
  assert.match(FDM_CORE, /rephrase before concluding anything/);
  assert.match(FDM_CORE, /Never ask for something a search answers: a photo of their car's dashboard/);
  assert.match(FDM_CORE, /Without web tools, say so in the result/);
  assert.match(FDM_CORE, /confirmed without changing a prefilled number is not a measurement/);
  assert.match(FDM_CORE, /the bare product's size is not the size to design to/);
  assert.match(FDM_CORE, /There is no single fit number\./);
  assert.match(FDM_CORE, /in its stiffest, largest state/);
  assert.match(FDM_CORE, /consider a compliant mechanism first/);
  // Nov 11: a car phone holder came out as one compliant piece with no swivel, on a strip of tape. The product comes first.
  assert.match(FDM_CORE, /Before choosing a mechanism, establish what every working bought or published version of the thing has, and keep all of it\./);
  assert.match(FDM_CORE, /For example, a car phone holder turns and tilts to face the driver;/);
  assert.match(FDM_CORE, /sized by the moment of what it holds, not just its weight/);
  assert.match(FDM_CORE, /a full pad of the tape's grade, not a strip, on a surface the tape suits/);
  assert.match(FDM_CORE, /Start from the complete product a capable designer would describe at once, then make it printable\./);
  assert.match(FDM_CORE, /A design that leaves out a feature they all have says what it lost and why that is acceptable for this person\./);
  assert.match(FDM_CORE, /consider a compliant mechanism first: [^\n]*That choice is for the element that grips, clips or springs, not for the product: it is never a reason to make the whole thing one piece or to drop a joint, adjustment or base the bought versions have\./, "the scope sits with the compliant-first sentence");
  assert.match(FDM_CORE, /If a check says a bought product that holds for years would fail, the check is wrong: correct it, then apply it to your design\./);
  assert.match(FDM_CORE, /Keep the bending in the layer plane/);
  assert.match(FDM_CORE, /A printed screw, nut, or threaded hole is an ordinary choice/);
  assert.match(FDM_CORE, /Keep threads out of the main load path/);
  assert.match(FDM_CORE, /only when the engine's own checks or the slice show it, and give the number that shows it/);
  assert.match(FDM_ASSEMBLY, /never by scaling the screw/);
  assert.match(FDM_ASSEMBLY, /When the context supplies this printer's own thread fit observation/);
  assert.match(FDM_AFTER_SLICE, /Return a concise decision: keep, revise, or validate one specific uncertainty\./);
  assert.match(FDM_AFTER_SLICE, /A claim without its number comes out or is labelled a prediction/);
  assert.match(FDM_CAPABILITY_GUIDANCE, /`step = h \* tan\(alpha\)`/, "backticks survive the template literal");
  assert.match(FDM_CAPABILITY_GUIDANCE, /All sources inspected 3 November 2026\.$/);
});

// Nov 10: 0.5 mm a side was right for a drop-in bottle holder and would ruin a mic clamp that must grip a pole.
test("the fit guidance chooses each fit by function, keeps size, print correction and fit apart, and cites its numbers", () => {
  assert.match(FDM_FIT_GUIDANCE, /There is no single fit number\./);
  assert.match(FDM_FIT_GUIDANCE, /\*\*The object's true size\*\*.*\n2\. \*\*The print correction\*\*.*\n3\. \*\*The design fit\*\*, which comes only from what the interface has to do/);
  for (const fn of ["Rests in, or drops in and lifts out", "Slides", "Locates without rattle", "Grips so it does not slip or turn", "Clamps closed with a screw", "Snaps over", "Presses in to stay"])
    assert.ok(FDM_FIT_GUIDANCE.includes(`| ${fn} |`), fn);
  for (const mechanism of ["**Crush ribs.**", "**A split with a pinch screw.**", "**A flexure.**", "**A snap.**"]) assert.ok(FDM_FIT_GUIDANCE.includes(mechanism), mechanism);
  assert.match(FDM_FIT_GUIDANCE, /do not answer with a better number/);
  assert.match(FDM_FIT_GUIDANCE, /starting points tied to a function, a feature size and a 0\.4 mm nozzle/);
  assert.match(FDM_FIT_GUIDANCE, /The person's result \("did it fit\?"\) corrects them/);
  assert.match(FDM_FIT_GUIDANCE, /creeps under a constant load/);
  assert.match(FDM_FIT_GUIDANCE, /must work in its stiffest, largest state/);
  assert.match(FDM_FIT_GUIDANCE, /This printer's own readings come first/);
  assert.match(FDM_FIT_GUIDANCE, /In the result, give each interface its function/);
  assert.match(FDM_FIT_GUIDANCE, /app priors?, not (values from )?a (cited|sourced)/, "the uncited bands are labelled as priors");
  // Every citation marker used in the text has a source entry, and every source is used.
  const cited = new Set(FDM_FIT_GUIDANCE.split("## Sources")[0].match(/\[F\d+\]/g));
  const listed = new Set(FDM_FIT_GUIDANCE.split("## Sources")[1].match(/^\[F\d+\]/gm));
  assert.deepEqual([...cited].sort(), [...listed].sort());
  assert.match(FDM_FIT_GUIDANCE, /All sources inspected 10 November 2026\.$/);
});

test("the flexures guidance chooses strain by duty, keeps bending in-plane, and prefers observed values", () => {
  assert.match(FDM_FLEXURES, /one bending piece replaces rigid jaws, a hinge and a clamp bolt/);
  assert.match(FDM_FLEXURES, /as the element that grips or latches, never in place of a joint, adjustment or base the bought versions have\./);
  assert.match(FDM_FLEXURES, /A long leaf, band or arch spreads strain over its length/);
  assert.match(FDM_FLEXURES, /hard stop just past the working stroke/);
  assert.match(FDM_FLEXURES, /Judge bite at the opening the object actually forces/);
  assert.match(FDM_FLEXURES, /Keep the bending in the layer plane\./);
  assert.match(FDM_FLEXURES, /Choose strain by duty first, then material/);
  assert.match(FDM_FLEXURES, /held bent for months at room temperature/);
  assert.match(FDM_FLEXURES, /survived 3\.3% once and ten times/);
  assert.match(FDM_FLEXURES, /are not printed fracture limits/);
  assert.match(FDM_FLEXURES, /When the context supplies this printer's own observed values/);
  assert.match(FDM_FLEXURES, /sun-parked dashboard has been documented around 70 C/);
  assert.match(FDM_FLEXURES, /A force without its opening, or a strain without its duty, is not yet a claim/);
});

test("fdm_slicing says how the configured slicer orients, makes supports and checks a slice", async t => {
  const bambu = await server(t, { PRINTER_TYPE: "bambu", SLICER_TYPE: "bambustudio" });
  const text = (await bambu.getPrompt({ name: "fdm_slicing" })).messages[0].content.text;
  assert.equal(text, slicingGuidance("bambustudio", { supports: true, orient: true }));
  assert.match(text, /Its slicer is Bambu Studio\./);
  assert.match(text, /Bambu Studio's own auto-orient .* keeps overhang area low; it does not check cantilevers/);
  assert.match(text, /set enable_support on every slice_stl call/);
  assert.match(text, /left out, the process preset's own setting applies/);
  // print_3mf's auto-slice takes no support settings: the supports a checkpoint checked reach a print only by slicing it the same way.
  assert.match(text, /print the sliced file itself, or slice the print with slice_stl and the same enable_support and support_type/);
  assert.doesNotMatch(text, /only the print's own request/);
  assert.match(text, /slicer_result/);

  const prusa = await server(t, { PRINTER_TYPE: "octoprint", SLICER_TYPE: "prusaslicer" });
  const other = (await prusa.getPrompt({ name: "fdm_slicing" })).messages[0].content.text;
  assert.match(other, /PrusaSlicer doesn't auto-orient here/);
  assert.match(other, /PrusaSlicer takes no support settings from slice_stl here: whether it generates supports is its configured profile's own setting/);
  assert.doesNotMatch(other, /generates none|Model any support/, "a support-enabled profile still generates supports");
  assert.doesNotMatch(other, /Bambu Studio|enable_support true/, "no other slicer's behaviour");

  // Generic OrcaSlicer takes the support keys but doesn't orient (capabilities.slicing says the same).
  const orca = await server(t, { PRINTER_TYPE: "octoprint", SLICER_TYPE: "orcaslicer" });
  const orcaText = (await orca.getPrompt({ name: "fdm_slicing" })).messages[0].content.text;
  assert.match(orcaText, /OrcaSlicer doesn't auto-orient here/);
  assert.match(orcaText, /set enable_support on every slice_stl call/);
});
// scan-to-make #859: a pass spent 18 minutes rebuilding and re-slicing to chase one floating-regions warning, and
// another 42 minutes planning before its first geometry.
test("the guidance builds early and stops chasing a cosmetic slicer warning after one aimed fix", () => {
  for (const text of [FDM_CORE, FDM_AFTER_SLICE]) assert.match(text, /A cosmetic (slicer )?warning \(floating regions, small islands\) gets one targeted fix and one re-slice, then stops: report what remains, or slice with supports on/);
  assert.match(FDM_AFTER_SLICE, /never loop rebuild and re-slice to chase it/);
  for (const [slicer, supports] of [["bambustudio", true], ["prusaslicer", false]]) {
    const text = slicingGuidance(slicer, { supports, orient: supports });
    assert.match(text, /- Warnings: A cosmetic warning \(floating regions, small islands\) gets one targeted fix and one re-slice, then stops/);
    assert.match(text, /floating_regions: each one's z, depth and box/);
    assert.match(text, /A region that is a separate body in mid-air, or on a feature that carries load or makes a fit, is not cosmetic/);
  }
  assert.match(FDM_CORE, /the first geometry is how you check a plan, not the reward for finishing one/);
  assert.match(FDM_CORE, /Write the concept down in a few lines, with the first build rather than as a plan before it/);
  assert.doesNotMatch(FDM_CORE, /before any geometry/);
  assert.match(FDM_MULTICOLOR, /its colour parts come from the same cad_run as the model/);
});
// Beta 8's DAD replay (Nov 17): a copy in its photos' two colours went to a P1S with no AMS, 85 manual changes.
test("the multicolour guidance makes a copy in one colour on a printer that can't feed its colours, and says why", () => {
  assert.match(FDM_MULTICOLOR, /First check that the printer can feed the colours itself\. get_printer_filaments lists its AMS trays/);
  assert.match(FDM_MULTICOLOR, /make the design in one colour by default, even a copy of an object the photos show in several/);
  assert.match(FDM_MULTICOLOR, /"Your printer has no AMS, so it's one colour; ask for two colours if you'll change filament by hand\."/);
  assert.match(FDM_MULTICOLOR, /slice with manual_filament_changes: true and say how many times it stops/);
  assert.match(slicingGuidance("bambustudio", { supports: true, orient: true }), /- Colours: a slice in more colours than the printer can feed[^\n]*needs-more-filaments/);
});

test("the configured design pass lists resolvable prompts and when to call design_guidance", async t => {
  for (const enabled of [true, false]) {
    const client = await server(t, {CAD_ENABLED: enabled ? "1" : "0", PRINTER_TYPE:"bambu"});
    const {tools} = await client.listTools();
    const info = tools.find(tool => tool.name === "counterpart_printer_info");
    assert.ok(info.outputSchema.properties.designPrompts);
    const reply = await client.callTool({name:info.name, arguments:{configured_only:true}});
    assert.notEqual(reply.isError, true, reply.content?.[0]?.text);
    const {designPrompts} = reply.structuredContent;
    assert.equal(designPrompts.design, "fdm_design");
    assert.equal(designPrompts.slicing, "fdm_slicing");
    assert.equal(designPrompts.cad, enabled ? "cad_design" : undefined);
    for (const name of [designPrompts.design, designPrompts.slicing, designPrompts.cad].filter(Boolean)) {
      const result = await client.getPrompt({name});
      assert.ok(result.messages[0].content.text.trim().length > 100);
    }
    assert.equal(designPrompts.onDemandTool, "design_guidance");
    const topics = tools.find(tool => tool.name === designPrompts.onDemandTool).inputSchema.properties.name.enum;
    assert.deepEqual(designPrompts.onDemand.map(topic => topic.name), topics);
    for (const name of ["fdm_fit", "fdm_flexures"]) {
      assert.ok(designPrompts.onDemand.find(item => item.name === name)?.when.trim());
      const result = await client.callTool({name:designPrompts.onDemandTool, arguments:{name}});
      assert.notEqual(result.isError, true);
      const served = (await client.getPrompt({name})).messages[0].content.text;
      assert.equal(result.structuredContent.text, served);
    }
  }
});

test("design guidance explicitly allows H3C mixed AMS-3H and external TPU285 multi-material 3MF projects", () => {
  assert.match(FDM_MULTICOLOR, /H3C.*AMS-3H.*external TPU285/i);
  assert.match(FDM_MULTICOLOR, /multi-part \.3mf|project_3mf\(\)/i);
  const slicing = slicingGuidance("bambustudio", { supports: true, orient: true });
  assert.match(slicing, /H3C.*AMS-3H.*external TPU285/i);
});

test("design guidance covers H3C AMS-3H 1.75 mm TPU routing, sparesOnHand library selection, and TDS TPU Shore physics", () => {
  // H3C AMS-3H handles 1.75 mm TPU (85A/90A/95A and TPU for AMS); only TPU285 is 2.85 mm external.
  for (const text of [FDM_MULTICOLOR, FDM_FLEXURES, slicingGuidance("bambustudio", { supports: true, orient: true })]) {
    assert.match(text, /1\.75 mm TPU.*AMS-3H/i);
    assert.match(text, /TPU285.*2\.85 mm TPU/i);
  }
  // Filament Library (sparesOnHand) guidance in FDM_CORE and FDM_MULTICOLOR.
  for (const text of [FDM_CORE, FDM_MULTICOLOR]) {
    assert.match(text, /sparesOnHand/);
    assert.match(text, /printer\.loaded/);
    assert.match(text, /spare spool to load/i);
  }
  // Published Bambu Lab TDS elastomer properties and multi-shore vs TPU-to-rigid bonding.
  assert.match(FDM_FLEXURES, /Bambu TPU 85A.*1\.18 g\/cm³.*12\.0 MPa.*>700%/);
  assert.match(FDM_FLEXURES, /Bambu TPU 90A.*1\.24 g\/cm³.*12\.5 MPa.*>650%/);
  assert.match(FDM_FLEXURES, /Bambu TPU 95A HF.*1\.22 g\/cm³.*9\.8 MPa.*27\.3 MPa.*123\.2 kJ\/m²/);
  assert.match(FDM_FLEXURES, /Bambu TPU for AMS.*Shore 68D.*1\.26 g\/cm³.*22\.4 MPa.*124\.3 kJ\/m²/);
  assert.match(FDM_FLEXURES, /thermally fuse directly across printed interfaces/i);
  assert.match(FDM_FLEXURES, /TPU to PLA\/PETG\/ABS\/ASA.*mechanical interlocks/i);
  assert.match(FDM_FLEXURES, /70 °C \/ 8 h/);
});
