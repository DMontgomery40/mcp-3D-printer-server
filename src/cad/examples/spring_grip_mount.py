"""Spring grip with a split ball socket and a compact adhesive foot
Use for: holding a cased phone upright on a narrow flat panel, with an optional rear wallet, side controls and a charging lead
Pattern: A fixed cradle and a sliding jaw on two steel pins. A sleeved spring closes it. The pad and ball print together.
Modelled on: RAM Quick-Grip (https://rammount.com/products/ram-hol-pd3u), turned sideways with two rests.
Published sizes used: Lee LCM060C13M, 6 OD, 35 free, 9.91 solid, 3.35 lb/in (https://www.leespring.co.uk/sites/default/files/2020-01/Compression_Springs_Lee_Spring_UK_Eng.pdf#page=51). Bench candidate only.
Concept: Measure over the case and loaded wallet. Print the companion spring_grip_gauge design first. Roll TPU keys into the short jaws, check for 5 mm between witness bars, try the pins and test the full 108 × 38 mm footprint for flat contact. Print PC with both bowls up and supports under the rests and under the Foot ball neck; verify Z-layer shear strength in the vertical ball stem before trusting cabin jolts. Bond two 3 x 50 pins into the slide only. Use an M3 x 35 with a washer, a 4 OD × 3.2 ID steel stop tube cut to installed length minus travel, and the spring, and two M4 x 30 bolts to pinch the ball.
What makes this good: The rests carry weight, the lined lips capture just the rim and the rear beam clears the wallet. Test with a dummy before trusting grip or adhesion. Sizing the pad does not verify peel resistance, durability in a hot cabin or occupant safety. Remove the load for storage.
"""
from functools import cache
from build123d import *

P = {
    "mass_g":290., "tape_mm":1.1, "joint_nm":.9, "jolt_g":3., "press_n":10.,
    "case_w":75.5, "case_h":154., "rim_t":11.5,
    "wallet_w":65., "through_wallet":18., "wallet_h":92., "wallet_bottom":7.,
    "wallet_gap":1.3, "back_gap":2.2,   # wallet_w=0 omits the wallet
    "clear_low":50., "clear_high":80., # button-free band above case bottom
    "screen_side":4.465, "screen_end":4.605, "camera_h":42., "camera_w":41., "camera_d":3.5,
    "plug_w":12.45, "plug_gap":.775, "liner":1.4, "rim_gap":.25, "lip":3.3,
    "guide_d":3.1, "pin_socket_d":3.2, "spring_od":6., "spring_id":4.8, "spring_rate":.587,
    "spring_free":35., "spring_solid":9.91, "installed":21.5, "travel":8.,
    "stop_mass_g":.48, # 13.5 mm of steel tube at 7.85 g/cm³. Update with the cut length.
    "pad_w":108., "pad_h":38., "pad_r":4., "pad_x":18., "pad_z":-6.,
    "flat_h":40., "standoff":20.2, "yaw":28., "pitch":11.,
}
# variant mount
gauge=False
PURPOSE = {
    "for":"An adjustable phone mount for a flat vehicle panel",
    "modelled_on":"RAM Quick-Grip",
    "holds":[{"body":"phone","mass_g":{"$param":"mass_g"}}],
    "hardware":[{"body":"upper_pin","mass_g":2.8},
             {"body":"lower_pin","mass_g":2.8},{"body":"axle","mass_g":2.94},
             {"body":"spring","mass_g":.6},{"body":"stop","mass_g":{"$param":"stop_mass_g"}},
             {"body":"bolt1","mass_g":5.89},{"body":"bolt2","mass_g":5.89}],
    "mounts":[{"body":"panel","by":"tape","tape_mm":{"$param":"tape_mm"}}],
    "joints":[{"name":"swivel","between":["Foot","Bridge","Cap"],"at":[0,0,0],"holds_nm":{"$param":"joint_nm"}}],
    "user":[-520,-700,300], "faces":{"body":"phone","within_deg":15},
    "material":"PC","jolt_g":{"$param":"jolt_g"},"press_n":{"$param":"press_n"},
    "motions":[
        {
            "name": "insert",
            "frame": [["z",{"$param":"yaw","scale":-1}],["x",{"$param":"pitch","scale":-1}]],
            "movers": {"phone":["held:phone"],"jaw":["Shuttle","Right","hardware:upper_pin","hardware:lower_pin"]},
            # Keep 5% of the jaw stroke in reserve and centre the phone between the open jaws.
            "path": [{"phone":[{"$param":"travel","scale":0.475},-22,1],"jaw":[{"$param":"travel","scale":0.95},0,0]},
                    {"phone":[{"$param":"travel","scale":0.475},0,1],"jaw":[{"$param":"travel","scale":0.95},0,0]},
                    {"phone":[0,0,1],"jaw":[{"$param":"travel","scale":0.95},0,0]},
                    {"phone":[0,0,0],"jaw":[{"$param":"travel","scale":0.95},0,0]},
                    {"phone":[0,0,0],"jaw":[0,0,0]}],
            "pairs": [{"between":["held:phone","Left"],"clear_mm":0},
                     {"between":["held:phone","Bridge"],"clear_mm":0},
                     {"between":["held:phone","Right"],"clear_mm":0,"stop":"end"},
                     {"between":["hardware:upper_pin","Bridge"],"clear_mm":0.04},
                     {"between":["hardware:lower_pin","Bridge"],"clear_mm":0.04},
                     {"between":["Shuttle","hardware:axle"],"clear_mm":0},
                     {"between":["Shuttle","hardware:stop"],"clear_mm":0.1},
                     {"between":["hardware:spring","hardware:stop"],"clear_mm":0.1},
                     {"between":["hardware:spring","hardware:axle"],"clear_mm":0}],
            "springs": [{"body":"hardware:spring","between":["Shuttle","hardware:axle"],"free_mm":{"$param":"spring_free"},"rate_n_mm":{"$param":"spring_rate"},"solid_mm":{"$param":"spring_solid"},"least_n":7,"most_n":18,"margin_mm":0.5}]
        },
        {
            "name": "open",
            "frame": [["z",{"$param":"yaw","scale":-1}],["x",{"$param":"pitch","scale":-1}]],
            "movers": {"jaw":["Shuttle","Right","hardware:upper_pin","hardware:lower_pin"]},
            "path": [{"jaw":[0,0,0]},
                    {"jaw":[{"$param":"travel"},0,0]}],
            "pairs": [{"between":["held:phone","Right"],"clear_mm":0},
                     {"between":["hardware:upper_pin","Bridge"],"clear_mm":0.04},
                     {"between":["hardware:lower_pin","Bridge"],"clear_mm":0.04},
                     {"between":["Shuttle","hardware:axle"],"clear_mm":0},
                     {"between":["Shuttle","hardware:stop"],"stop":"end"},
                     {"between":["hardware:spring","hardware:stop"],"clear_mm":0.1}],
            "engagement": [{"pin":"hardware:upper_pin","in":"Bridge","least_mm":20},
                          {"pin":"hardware:lower_pin","in":"Bridge","least_mm":20}],
            "springs": [{"body":"hardware:spring","between":["Shuttle","hardware:axle"],"free_mm":{"$param":"spring_free"},"rate_n_mm":{"$param":"spring_rate"},"solid_mm":{"$param":"spring_solid"},"least_n":7,"most_n":18,"margin_mm":0.5}]
        },
        {
            "name": "aim",
            "frame": [["z",{"$param":"yaw","scale":-1}]],
            "movers": {"head":{"bodies":["Bridge","Cap","Shuttle","Left","Right","held:phone","hardware:upper_pin","hardware:lower_pin","hardware:axle","hardware:stop","hardware:spring","hardware:bolt1","hardware:bolt2"],"axes":[[0,0,1],[1,0,0]],"about":[0,0,0]}},
            "path": [{"head":[0,0,0,0,0]},
                    {"head":[0,0,0,4,3]},
                    {"head":[0,0,0,-6,3]}],
            "pairs": [{"between":["Foot","Bridge"],"clear_mm":0},
                     {"between":["Foot","Cap"],"clear_mm":0}]
        }
    ]
}
# variant gauge
gauge=True
PURPOSE = {
    "for":"Check case fit, pin clearance and a flat adhesive footprint by hand",
    "modelled_on":"Split go/no-go gauge and drill coupon", "material":"PC"
}
# variant end

# Case back y=0, bottom z=0. x right, y toward panel. All sizes in mm.
W,T,A=P["case_w"]/2,P["rim_t"],P["case_h"]
V=P["wallet_w"]/2
depth=P["through_wallet"]-T if V else 0
B=max(6,depth+P["back_gap"])
land=max(W-4.5,V+P["wallet_gap"])
C=P["plug_w"]/2+P["plug_gap"]
Z=(P["clear_low"]+P["clear_high"])/2
L,H=(Z-4.5,Z+4.5) if gauge else (Z-11,Z+11)
G=B+4.25
# Axle stack from the outer face: recess, head, washer, spring, moving seat.
head=W+P["liner"]+4.2-1.35-3
seat=head-.5-P["installed"]
S=seat-3
F=S-2.2
X,Y,R,D=S-.5,B+19.1,8.5,P["standoff"]
travel=P["travel"]
stop=P["installed"]-travel
turn=Rot(0,0,-P["yaw"])*Rot(-P["pitch"],0,0)
if V<0 or V and (depth<=0 or P["wallet_bottom"]<5 or P["wallet_bottom"]+P["wallet_h"]>A-P["camera_h"]-5):
    raise ValueError("Check wallet position between rests and camera")
if W-land<3 or B-depth<1 or P["wallet_gap"]<1:
    raise ValueError("Too little rim beside or behind wallet")
if not 16<=P["clear_low"]<=Z-13 or not Z+13<=P["clear_high"]<=A-16:
    raise ValueError("Need 26 mm free of buttons on both straight sides")
if C+3>F or C+6>W-16 or P["plug_gap"]<=0:
    raise ValueError("Cable slot leaves too little support")
if .95*travel<2*P["lip"]+1 or travel>10 or stop<P["spring_solid"]+1 or P["spring_free"]<=P["installed"]+2.2:
    raise ValueError("Check spring preload, opening and stop before coil bind")
if not 4.2<=P["spring_id"]<P["spring_od"]<=6.2 or P["spring_rate"]<=0:
    raise ValueError("Check spring fit over sleeve and inside slide")
if not 2<=P["lip"]<P["screen_side"] or P["rim_gap"]<=0 or T<8:
    raise ValueError("Check rim, front lip and screen clearance")
if not 3<P["guide_d"]<=3.4 or not 3<P["pin_socket_d"]<=3.4 or S-39<=-land:
    raise ValueError("Check pin fit and guide length")
if P["pad_h"]>P["flat_h"]:
    raise ValueError("Pad overhangs flat strip")

def block(x,u,y,v,z,w):
    return Pos((x+u)/2,(y+v)/2,(z+w)/2)*Box(u-x,v-y,w-z)

def through(x,u,y,z,r):
    return Pos((x+u)/2,y,z)*Rot(0,90,0)*Cylinder(r,u-x)

def slab(pts,z,h):
    return extrude(Pos(0,0,z)*Polygon(*pts,align=None),h,dir=(0,0,1))

def edge_round(s,x,y,r):
    edges=[e for e in s.edges().filter_by(Axis.Z) if abs(e.center().X-x)<.02 and abs(e.center().Y-y)<.02]
    return fillet(edges,r)

def key(slop):
    # Press the TPU in sideways. The slot is stopped at both ends against vertical migration.
    x=W+P["liner"]
    y=-T/2
    a,b,d=1.45+slop,2.25+slop,1.5+slop
    limit=1.25 if slop else 1.5
    s=slab([(x-.45,y-a),(x,y-a),(x+d,y-b),(x+d,y+b),(x,y+a),(x-.45,y+a)],L+limit,H-L-2*limit)
    if not slop:
        # Print the TPU key on a 45 degree lead-in.
        s-=Plane.XZ*extrude(Polygon((x,L+limit),(x+3,L+limit+3),(x+3,L-1),(x,L-1),align=None),24,both=True)
    return s

def jaw(right):
    a,b=W+P["liner"],land
    fg=-T-P["rim_gap"]-P["liner"]
    i,o=W-P["lip"],a+4.2
    u,v=(B+8.7,B+8.7) if right else (B+1.1,B+5.3)
    s=slab([(b,P["liner"]),(a,P["liner"]),(a,fg),(i,fg),(i,fg-3),(o,fg-3),(o,u),(b,v)],L,H-L)
    for x,y,r in [(o,u,3),(o,fg-3,3.6),(i,fg-3,1.25),(b,P["liner"],.8)]:
        s=edge_round(s,x,y,r)
    return s-key(.13)

def grip():
    x,w=W,W+P["liner"]
    f=-T-P["rim_gap"]
    i,b=W-P["lip"],land
    s=slab([(b,0),(x,0),(x,f),(i,f),(i,f-P["liner"]),(w,f-P["liner"]),(w,P["liner"]),(b,P["liner"])],L+.2,H-L-.4)
    for u,v,r in [(x,0,1.4),(x,f,1.4),(i,f,.7),(b,0,.7)]:
        s=edge_round(s,u,v,r)
    return s+key(0)

def rounded(s,r):
    return fillet(s.edges().filter_by(Axis.Z),r)

def shell(top):
    a,b=(1,11) if top else (-11,-1)
    s=rounded(block(-18,18,-9.8,7.3,a,b),4.5)-Sphere(R)-Cylinder(3.3,32)
    s-=turn.inverse()*Rot(-90,0,0)*Cylinder(6.05,28,align=(Align.CENTER,Align.CENTER,Align.MIN))
    for x in (-13,13):
        s-=Pos(x,0)*Cylinder(2.2,40)
    return Pos(X,Y,Z)*s

def leg(x):
    s=block(x-3,x+3,B,B+8.4,-4,L)+block(x-3,x+3,.7-T,B+8.4,-4,0)
    for y,z,r in [(B,0,5),(B+8.4,-4,3.5)]:
        s=fillet([e for e in s.edges().filter_by(Axis.X) if abs(e.center().Y-y)<.1 and abs(e.center().Z-z)<.1],r)
    s=fillet([e for e in s.edges().filter_by(Axis.Z) if e.center().Y<0],2.5)
    return fillet([e for e in s.edges() if e.center().Z<L-.1 and abs(e.center().X-x)>2.9],.8)

def drill(s,x,u,d,r):
    for z in [Z-7,Z+7]:
        s-=through(x,u,G,z,d/2)
    return s-through(x,u,G,Z,r)

def fixed():
    x=1.25-W
    s=mirror(jaw(False),Plane.YZ)+slab([(x,B),(F,B),(F,B+8.6),(S-39,B+8.6),(-land,B+5.3),(x,B+3.4)],L,H-L)
    s+=block(X-17.5,F,B+7.3,B+10.3,Z+1,H)
    s+=shell(True)
    for i in [-1,1]:
        s+=leg(i*(C+3))
    s=drill(s,S-37,F+1,P["guide_d"],1.7)
    return s-block(head-33,head-30.2,B-1,G+3.3,Z-2.9,Z+2.9)

def shuttle():
    s=jaw(True)+block(S,W,B,B+8.7,L,H)
    tab=rounded(block(W+.6,W+4.3,-T-8.5,-T-2.6,L,H),1.65)
    tab=chamfer(tab.edges().group_by(Axis.Z)[0],.8)
    s+=fillet(tab.edges().group_by(Axis.Z)[-1],1.25)
    return drill(s,S-1,S+16,P["pin_socket_d"],1.75)-through(seat,W+10,G,Z,P["spring_od"]/2+.45)

def tile(h):
    return extrude(RectangleRounded(P["pad_w"],P["pad_h"],P["pad_r"]),h)

def pad():
    s=Pos(P["pad_x"],P["pad_z"])*tile(3.5)
    s=fillet(s.faces().sort_by(Axis.Z)[-1].edges(),1.8)
    s+=Pos(0,0,D/2)*Cylinder(4.7,D)
    s=fillet([e for e in s.edges() if abs(e.center().Z-3.5)<.01 and e.geom_type==GeomType.CIRCLE and abs(e.radius-4.7)<.01],5)
    s+=Pos(0,0,D)*Sphere(R)
    s-=block(-15,15,-15,15,D+R-.28,D+R+2)
    return Rot(90,0,0)*Pos(0,0,-D)*s

@cache
def fixture():
    if gauge:
        bar=block(2.5,W-1,B,B+3.3,L,H)
        pin=drill(block(-8,8,B,B+8.6,Z-11,Z+11),-9,9,P["guide_d"],1.7)
        a={"Fixed sample":mirror(jaw(False)+bar,Plane.YZ),"Moving sample":jaw(True)+bar,
           "Pin gauge":Pos(0,30)*pin,"Footprint":Pos(0,0,Z-40)*Rot(90,0,0)*tile(1.8)}
    else:
        a={"Bridge":fixed(),"Shuttle":shuttle(),"Cap":shell(False),"Foot":pad()}
    liner=grip()
    return {**a,"Left":mirror(liner,Plane.YZ),"Right":liner}

def phone():
    s=Pos(0,0,A/2)*Rot(90,0,0)*extrude(RectangleRounded(2*W,A,16),T)
    for i in [0,-1]:
        s=fillet(s.edges().group_by(Axis.Y)[i],1.7)
    if V:
        h=P["wallet_h"]
        s+=Pos(0,0,P["wallet_bottom"]+h/2)*Rot(-90,0,0)*extrude(RectangleRounded(2*V,h,5),depth)
    w,h=P["camera_w"],P["camera_h"]
    return s+Pos(W-w/2-2.25,0,A-h/2-5)*Rot(-90,0,0)*extrude(RectangleRounded(w,h,9),P["camera_d"])

def screen():
    face=RectangleRounded(2*(W-P["screen_side"]),A-2*P["screen_end"],14)
    return Pos(0,-T,A/2)*Rot(90,0,0)*extrude(face,.05)

def hardware():
    def rod(x,u,r):
        return through(x,u,G,Z,r)
    nut=Pos(head-32.7,G,Z)*Rot(0,90,0)*extrude(RegularPolygon(2.75,6,major_radius=False,rotation=30),2.4)
    end=head-.5
    yield "axle",rod(head-35,head,1.5)+rod(head,head+3,2.75)+rod(end,head,3)+nut
    yield "stop",rod(end-stop,end,2)-rod(seat-1,head,1.6)
    yield "spring",rod(seat,end,P["spring_od"]/2)-rod(seat-1,head,P["spring_id"]/2)
    for i in [-1,1]:
        yield "upper_pin" if i>0 else "lower_pin",through(S-34,S+16,G,Z+i*7,1.5)
        bolt=Pos(0,0,-3.2)*Cylinder(2,30)+Pos(0,0,13.8)*Cylinder(3.5,4)
        for j in [-1,1]:
            bolt+=Pos(0,0,j*11.4)*Cylinder(4.25,.8)
        bolt+=Pos(0,0,-16.8)*extrude(RegularPolygon(3.5,6,major_radius=False),5)
        yield "bolt1" if i<0 else "bolt2",Pos(X+i*13,Y,Z)*bolt

def use():
    a=fixture().copy()
    if not gauge:
        foot=a.pop("Foot")
        a.update({"hardware:"+n:s for n,s in hardware()})
        a["held:phone"]=phone()
        a["screen:phone"]=screen()
        a={n:turn*Pos(-X,-Y,-Z)*s for n,s in a.items()}
        if max(s.bounding_box().max.Y for s in a.values())>D-.5:
            raise ValueError("Reduce aim or increase standoff to clear panel")
        a["Foot"]=foot
        a["world:panel"]=Pos(P["pad_x"],D+P["tape_mm"]+5,P["pad_z"])*Box(360,10,P["flat_h"])
    for n,s in a.items():
        s.label=n
    return Compound(children=list(a.values()))

def build():
    a=fixture().copy()
    if gauge:
        names=["PC fit checks","TPU sample liners"]
        a["Footprint"]=Rot(-90,0,0)*a["Footprint"]
    else:
        names=["PC carriage and swivel","TPU case liners"]
        a["Bridge"]=Rot(180,0,0)*a["Bridge"]
        a["Foot"]=Rot(-90,0,0)*a["Foot"]
        forces=[P["spring_rate"]*(P["spring_free"]-h) for h in (P["installed"],stop)]
        print(f"Stop tube {stop:g} mm. Nominal spring force {forces[0]:.2f} N docked, {forces[1]:.2f} N at stop. "
              f"{stop-P['spring_solid']:.2f} mm above solid. Check actual working stroke, preload and tolerances.")
    project=project_3mf(plate_names=names,materials=["PC","TPU"])
    y=next_y=0
    for k,(n,s) in enumerate(a.items()):
        box=s.bounding_box()
        if k%2==0:
            y=next_y
        next_y=max(next_y,y+box.size.Y+6)
        x=3-box.min.X if k%2 else -3-box.max.X
        plate=2 if k>=4 else 1
        s=Pos(x,y-box.min.Y,-box.min.Z)*s
        project.add_part(s,name=n,object=n,plate=plate,filament=plate,color="#253337" if plate==1 else "#EE7338")
    return project
