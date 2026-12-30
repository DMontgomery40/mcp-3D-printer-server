/** Several unrelated parts share these shapes. Coordinates are in mm. */
export function block(x,y,z,w,d,h){
  const coords=[[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]]
    .map(([a,b,c])=>[x+w*a,y+d*b,z+h*c]);
  const faces=[[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const b=Buffer.alloc(84+50*faces.length);
  b.writeUInt32LE(faces.length,80);
  faces.forEach((f,i)=>f.flatMap(v=>coords[v]).forEach((c,j)=>b.writeFloatLE(c,96+i*50+j*4)));
  return b;
}

/** Same goals, unrelated dimensions, opposite slot orders, independent objects
 * and a combined object. The print process must not depend on labels or IDs. */
export function viewingParts(swapped=false,overlap=false) {
  const a=swapped ? 2 : 1,b=3-a;
  const materials=["Bambu PETG Translucent","Bambu TPU 90A"];
  const make=(name,filament,stl)=>({name,filament,stl,color:filament===a?"#77EDD7":"#66C7FF"});
  if(swapped)return {
    manifest:{version:1,materials:materials.reverse(),objects:[
      {name:"Indicator",plate:1,parts:[make("Lens",a,0)]},
      {name:"Gasket",plate:1,parts:[make("Strip",b,1)]}
    ]},
    buffers:new Map([[0,block(0,0,0,26,13,1.6)],[1,block(overlap?0:38,0,0,16,7,4)]])
  };
  return {
    manifest:{version:1,materials,objects:[
      {name:"Graduated wall",plate:1,parts:[make("Upright",a,0),make("Sleeve",b,1)]},
      {name:"Sample",plate:1,parts:[make("Tile",a,2)]}
    ]},
    buffers:new Map([[0,block(-41,-7,0,26,2.4,9.6)],[1,block(-41,-4.6,0,26,6,1.6)],[2,block(0,0,0,24,16,2)]])
  };
}

