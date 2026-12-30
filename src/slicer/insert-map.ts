import { encodePng, extrusionSegments, type Segment } from "../safety/print-preview.js";

type Marker={x_mm:number;y_mm:number;up:"N"|"S";diameter_mm:number};
type Opening={layer:number;opening_top_mm:number;items:Marker[]};
const glyphs={
  N:["10001","11001","11001","10101","10011","10011","10001"],
  S:["01111","10000","10000","01110","00001","00001","11110"]
};

/** An aid for locating the seats, viewed from above in machine XY. Only the
 * just-printed layer is pictured. A roof view would hide the openings. */
function draw(lines:Segment[],items:Marker[]):string|undefined{
  if(!lines.length||!items.length)return;
  let left=Infinity,right=-Infinity,bottom=Infinity,top=-Infinity;
  for(const l of lines){
    left=Math.min(left,l.x0,l.x1);
    right=Math.max(right,l.x0,l.x1);
    top=Math.max(top,l.y0,l.y1);
    bottom=Math.min(bottom,l.y0,l.y1);
  }
  const scale=560/Math.max(right-left,top-bottom);
  if(!(scale>0&&scale<1000))return;
  const pad=30;
  const w=Math.round((right-left)*scale)+2*pad+1,h=Math.round((top-bottom)*scale)+2*pad+1;
  const X=(x:number)=>Math.round(pad+(x-left)*scale), Y=(y:number)=>Math.round(pad+(top-y)*scale);
  // Do not stack conflicting labels or guess which way to read a crowded view.
  const points=items.map(p=>({x:X(p.x_mm),y:Y(p.y_mm),up:p.up}));
  let size=22;
  for(let i=0;i<points.length;i++){
    const a=points[i];
    if(!(a.x>=pad-3&&a.x<=w-pad+3&&a.y>=pad-3&&a.y<=h-pad+3))return;
    for(const b of points.slice(i+1))size=Math.min(size,Math.floor(Math.hypot(a.x-b.x,a.y-b.y)/2)-3);
  }
  if(size<13)return;
  const data=Buffer.alloc(3*w*h,246);
  const dot=(x:number,y:number,c:number)=>{
    if(x<0||y<0||x>=w||y>=h)return;
    const addr=3*(y*w+x);
    data[addr]=c>>16;data[addr+1]=c>>8;data[addr+2]=c;
  };
  function disc(x:number,y:number,r:number,c:number){
    for(let v=-r;v<=r;v++){
      const rx=Math.floor(Math.sqrt(r*r-v*v));
      for(let u=-rx;u<=rx;u++)dot(x+u,y+v,c);
    }
  }
  let work=0;
  for(const l of lines){
    const x=X(l.x0),y=Y(l.y0),dx=X(l.x1)-x,dy=Y(l.y1)-y;
    const n=Math.max(1,Math.abs(dx),Math.abs(dy));
    const r=Math.min(14,Math.max(1,Math.round(l.width*scale/2)));
    work+=n*(2*r+1)**2;
    if(work>25_000_000)return;
    for(let i=0;i<=n;i++)disc(Math.round(x+dx*i/n),Math.round(y+dy*i/n),r,0x526572);
  }
  for(const {x,y,up} of points){
    disc(x,y,size+2,0xffffff);
    disc(x,y,size,up==="N"?0xb6322b:0x1348a0);
    const unit=size>=20?4:size>=16?3:2;
    const bitmap=glyphs[up];
    for(let j=0;j<7*unit;j++)for(let i=0;i<5*unit;i++){
      if(bitmap[Math.floor(j/unit)][Math.floor(i/unit)]==="1")
        dot(x+i-Math.floor(2.5*unit),y+j-Math.floor(3.5*unit),0xffffff);
    }
  }
  return encodePng(w,h,data).toString("base64");
}

export const MAP_TOWER_RE=/skirt|wipe tower|prime tower|purge tower/i;
export const MAP_SEGMENT_LIMIT=20000;

export function drawOpeningMaps(layers:Map<number,Segment[]>,stops:Opening[]){
  const maps=new Map<number,string>();
  if(!stops.length||stops.length>16)return maps;
  let available=192*1024;
  for(const stop of stops){
    const png=draw(layers.get(Math.round(stop.opening_top_mm*1000))??[],stop.items);
    if(png&&png.length<=Math.min(available,64*1024)){
      maps.set(stop.layer,png);
      available-=png.length;
    }
  }
  return maps;
}

// Opt in only for visual clients. Keep storage and work bounded, and leave
// exact positions, dimensions and words available even if a map is omitted.
export function openingMaps(gcode:string,stops:Opening[]){
  const maps=new Map<number,string>();
  if(!stops.length||stops.length>16)return maps;
  const layers=new Map<number,Segment[]>();
  for(const stop of stops)layers.set(Math.round(stop.opening_top_mm*1000),[]);
  extrusionSegments(gcode,(s,_,feature)=>{
    if(MAP_TOWER_RE.test(feature))return;
    const layer=Math.round(s.z*1000);
    const segments=layers.get(layer);
    if(!segments)return;
    if(segments.length>=MAP_SEGMENT_LIMIT)layers.delete(layer);
    else segments.push(s);
  });
  return drawOpeningMaps(layers,stops);
}

