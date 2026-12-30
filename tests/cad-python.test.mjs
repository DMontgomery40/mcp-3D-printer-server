import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const worker = fileURLToPath(new URL("../src/cad/worker.py", import.meta.url));
const python = process.platform === "win32" ? "python" : "python3";
const optionalPython = {
  skip:
    process.platform === "win32" ||
    spawnSync(python, ["--version"], { timeout: 10000 }).status !== 0
      ? "requires an existing POSIX Python for stdlib helper tests"
      : false,
};
function run(body) {
  const r = spawnSync(
    python,
    [
      "-I",
      "-c",
      `import runpy,ast,json,resource\nm=runpy.run_path(${JSON.stringify(worker)})\n${body}`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
test(
  "parameter overrides apply before derived expressions, with unknown names rejected",
  optionalPython,
  () => {
    const value = run(
      `tree,node,p=m['parameters']("P={'width':10.0}\\nP['twice']=P['width']*2",{'width':11})\nnode.value=ast.Name(id='params',ctx=ast.Load());ast.fix_missing_locations(tree)\nn={'params':p};exec(compile(tree,'test','exec'),n);assert n['P']['twice']==22\ntry: m['parameters']("P={'width':10}",{'typo':1})\nexcept ValueError: pass\nelse: raise AssertionError('unknown override was accepted')\nprint('ok')`,
    );
    assert.match(value, /ok/);
  },
);
test(
  "CAD resource caps never try to raise an inherited hard limit",
  optionalPython,
  () => {
    run(
      `caps=[]\nresource.getrlimit=lambda kind:(100,100)\nresource.setrlimit=lambda kind,pair:caps.append(pair)\nm['limits']()\nassert all(soft<=100 and hard<=100 for soft,hard in caps),caps`,
    );
  },
);

test(
  "Darwin does not apply unsupported RLIMIT_DATA memory limits",
  optionalPython,
  () => {
    run(
      `m['limits'].__globals__['sys'].platform='darwin'\nresource.getrlimit=lambda kind:(100,100)\ndef set_limit(kind,pair):\n if kind==resource.RLIMIT_DATA: raise ValueError('unsupported finite DATA limit')\nresource.setrlimit=set_limit\nm['limits']()`,
    );
  },
);

test("CAD declarations keep the values that will be used to inspect the part",optionalPython,()=>{
  run(`
for source in ["P={'width':10,'width':2}", "X=P={'width':10}", "P={'stock':{'E':1,'E':2}}",
               "P={'print_in_place_clearance_mm':-4}", "P={'print_in_place':'false'}"]:
 try: m['parameters'](source,{})
 except ValueError: pass
 else: raise AssertionError('ambiguous parameter: '+source)
params={'width':10,'dimensions':[1,3]}
purpose={'holds':[{'body':'tool','mass_g':200}]}
import copy
for key, value in [('P',{'width':10,'dimensions':[3,1]}), ('P',{'width':False,'dimensions':[1,3]}),
                   ('P',dict(params,print_in_place=False)), ('PURPOSE',{'holds':[]})]:
 namespace={'P':copy.deepcopy(params),'PURPOSE':copy.deepcopy(purpose)}
 namespace[key]=value
 try: m['check_declarations'](namespace,params,purpose)
 except ValueError as e: assert key in str(e)
 else: raise AssertionError(key)
m['check_declarations']({'P':dict(params,twice=20),'PURPOSE':purpose},params,purpose)
`);
});
