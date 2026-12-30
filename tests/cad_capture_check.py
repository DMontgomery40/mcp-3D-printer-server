"""Straight escape of a pin, a rectangular block and an angled captive product."""
import json, sys, tempfile
from pathlib import Path
from build123d import Box, Pos, Rot, Cylinder, Compound, export_step

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'cad'))
from purpose import _body, compile_purpose, evaluate, _effective_purpose
from retention import inspect, validate

all_dirs = dict(directions='axes', travel_mm=2, allowance_mm=.35)
product = Box(20, 18, 10)
tube = Box(25,23,12) - Box(20.4,18.4,17)
tray = tube + Pos(0,0,-6.25)*Box(25,23,2)
ring = Pos(0,0,6.25)*(Box(25,23,2)-Box(17,15,3))
cover = tray + ring
z = [[0,0,1]]
def measure(thing,part,**args):
    q = inspect(_body('payload',thing),[_body('keeper',part)],dict(all_dirs,**args))
    return ''.join('Y' if a['witness'] else '-' for a in q['directions'])

cases = {
    'tube':measure(product,tube), 'tray':measure(product,tray),
    'keeper':measure(product,cover), 'too short':measure(product,cover,travel_mm=.45,allowance_mm=.3),
    'small return':measure(product,tray+(Pos(0,0,6.25)*(Box(25,23,2)-Box(19.9,17.9,3))),directions=z),
    'pin free':measure(Cylinder(5,12),Cylinder(9,14)-Cylinder(5.15,16)),
    'pin stop':measure(Cylinder(5,12),Cylinder(9,15)-Cylinder(5.15,12.2)-Cylinder(4,16)),
    'side preload is not a stop':measure(product,Box(25,23,13)-Box(19.9,17.9,17),directions=z),
    'oblique':measure(Rot(0,45,0)*product,Rot(0,45,0)*tray,directions=[[1,0,1],[-1,0,-1]]),
    'unreachable':measure(product,Pos(0,0,20)*ring,directions=z),
}
for fields in [dict(directions=[]),dict(directions=[[0,0,0]]),dict(travel_mm=float('nan')),dict(allowance_mm=2),
               dict(directions=[[0,0,True]]),dict(directions=z*27),dict(allowance_mm=-.1),dict(typo=5)]:
    try:
        validate(dict(all_dirs,**fields))
    except ValueError:
        continue
    raise AssertionError(fields)
declared = dict(all_dirs,travel_mm={'$param':'play'})
p,_=_effective_purpose({'for':'instrument enclosure','modelled_on':'equipment transit box',
    'holds':[dict(body='meter',mass_g=3,capture=declared)]},{'play':2})
with tempfile.TemporaryDirectory() as d:
    for name,thing in [('closed',cover), ('open',tray)]:
        product.label='held:meter'
        thing.label='part'
        step=Path(d)/(name+'.use.step')
        export_step(Compound(children=[product,thing]),step)
        entries,_,notes=evaluate(step,compile_purpose(p))
        cases[name]=next(r for r in entries if r['requirement']=='capture meter')['status']
        assert any('translations' in n for n in notes)
print(json.dumps(cases))

