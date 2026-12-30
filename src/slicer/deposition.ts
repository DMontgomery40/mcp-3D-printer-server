/** Read-only reconstruction of planned polymer volume. No G-code is emitted.
 * All linear distances in mm, angles in radians, tools zero-based. */
type Stroke = (id:number,tool:number,x:number,y:number,x1:number,y1:number,
               zTop:number,h:number,v:number,feature:string)=>void;

const part=/^(?:(?:outer|inner|overhang) wall|bottom surface|top surface|gap infill|(?:internal |sparse |solid |internal solid )?infill|(?:internal )?bridge|floating vertical shell|(?:external |overhang )?perimeter|(?:internal|solid|top solid|bridge) infill|gap fill|thin wall)$/i;
const other=/^(?:prime tower|wipe tower|skirt(?:\/brim)?|brim|support.*|custom|ironing|travel|none|purge tower|flush|wipe|raft|prime line|extrude end)$/i;
const fail=(detail:string):never=>{throw new Error(detail);};

/** Only movements carrying positive feed on recognized printed features count.
 * A missed feature must not quietly turn a partially decoded body into a beam. */
export function readDeposition(program:string,diameters:number[],visit:Stroke) {
  if(program.includes("\0"))fail("Binary toolpath. Use a commented text G-code export.");
  let x=NaN,y=NaN,e=0,z=NaN,h=NaN,tool=diameters.length===1?0:-1,id=-1,feature="",printing=false;
  let relative=false,relE=false,flow=1,ironing=false,changingFilament=false,plane=17,unit=1,volumetric=false,absoluteCenter=false;
  let moves=0,arcs=0,work=0,untagged=0;
  // Prusa labels use a model and an instance number. Give each pair a
  // distinct selector, including repeated copies of the same model.
  const labels=new Map<string,number>();
  const metadata=new Map<number,{model:number;copy:number}>();
  let studioLabels=false;
  let cura=false;
  const unknown=new Set<string>();
  const words=/([XYZEFIJRPD])([+-]?(?:\d+(?:\.\d*)?|\.\d+))/g;
  for(let at=0;at<program.length;){
    let end=program.indexOf("\n",at);
    if(end===-1)end=program.length;
    const line=program.slice(at,end).trim();
    at=end+1;
    if(!line)continue;
    if(line.startsWith(";")){
      if(line.length>1024)continue;
      const colon=line.indexOf(":");
      const arg=colon>=0?line.slice(colon+1).trim():"";
      if(/^;\s*(?:FEATURE|TYPE):/.test(line)){
        feature=arg;
        if(/^(?:WALL-(?:INNER|OUTER)|SKIN|FILL)$/.test(arg))cura=true;
        printing=part.test(feature);
        if(!printing && feature && !other.test(feature) && Number.isFinite(z) && unknown.size<8)unknown.add(feature.slice(0,64));
      }else if(/^;\s*(?:Z_HEIGHT|Z):/.test(line)){z=Number(arg);}
      else if(/^;\s*(?:LAYER_HEIGHT|HEIGHT):/.test(line)){h=Number(arg);}
      else if(/^;\s*(?:OBJECT_ID|start printing object, unique label id):/.test(line)){
        if(labels.size)fail("Mixed object label formats.");
        studioLabels=true;
        id=Number(arg);if(!Number.isSafeInteger(id)||id<0||id>2147483647)fail("Invalid object label.");
      }else if(/^;\s*printing object\b/i.test(line)){
        const match=/\bid:\s*(\d+)\s+copy\s+(\d+)\s*$/i.exec(line);
        if(match) {
          if(studioLabels)fail("Mixed object label formats.");
          const model=Number(match[1]),copy=Number(match[2]);
          if(!Number.isSafeInteger(model)||!Number.isSafeInteger(copy))fail("Invalid model copy.");
          const name=model+"/"+copy;
          if(!labels.has(name)){
            if(labels.size>=512)fail("Too many labeled model instances.");
            labels.set(name,labels.size);
          }
          id=labels.get(name)!;
          metadata.set(id,{model,copy});
        } else id=-1;
        printing=false;feature="";
      }else if(/^;\s*(?:stop printing object|LAYER_CHANGE|CHANGE_LAYER\b|EXECUTABLE_BLOCK_END)/.test(line)){
        if(/stop printing object|EXECUTABLE_BLOCK_END/.test(line))id=-1;
        printing=false;
        feature=/LAYER_CHANGE|CHANGE_LAYER/.test(line)?"":"Custom";
      }
      continue;
    }
    const statement=line.split(";",1)[0].trim();
    if(!statement)continue;
    if(/^T\d+\b/.test(statement)){
      const index=parseInt(statement.slice(1),10);
      // Virtual calibration commands preserve the selected feed. An unload
      // invalidates it for a multi-feed toolpath until the next selection.
      if([1000,1001,1100].includes(index))continue;
      tool=[254,255,65279,65535].includes(index)?(diameters.length===1?0:-1):index;
      continue;
    }
    if(/^M620\b.*\bS\d/.test(statement)){changingFilament=true;continue;}
    if(/^M621\b.*\bS\d/.test(statement)){changingFilament=false;continue;}
    if(/^M1031 S[01]\b/.test(statement)){ironing=statement.startsWith("M1031 S1");continue;}
    if(/^M221\b/.test(statement)) {
      const v=/\bS(-?\d+(?:\.\d+)?)/.exec(statement);
      if(v)flow=Number(v[1])/100;
      continue;
    }
    if(/^M200\b/.test(statement)){
      const d=/\bD(\d+(?:\.\d+)?)/.exec(statement);
      if(d)volumetric=Number(d[1])!==0;
      continue;
    }
    if(/^M8[23]\b/.test(statement)){relE=statement.startsWith("M83");continue;}
    if(statement[0]!=="G")continue;
    const command=/^G(\d+(?:\.\d+)?)(?=\s|[A-Z]|$)/.exec(statement);
    if(!command)continue;
    const g=Number(command[1]);
    if(g===90||g===91){relative=g===91;continue;}
    if(g===90.1||g===91.1){absoluteCenter=g===90.1;continue;}
    if(g===17||g===18||g===19){plane=g;continue;}
    if(g===20||g===21){unit=g===20?25.4:1;continue;}
    if(g!==0&&g!==1&&g!==2&&g!==3&&g!==92)continue;
    if(statement.length>2048)fail("Cannot reconstruct a long motion command.");
    const fields:Record<string,number>={};
    words.lastIndex=0;
    let found:RegExpExecArray|null;
    while((found=words.exec(statement)))fields[found[1]]=Number(found[2]);
    if(g===92){x=fields.X??x;y=fields.Y??y;e=fields.E??e;continue;}
    const ax=x,ay=y,priorE=e;
    if(fields.X!==undefined)x=(relative?x:0)+fields.X;
    if(fields.Y!==undefined)y=(relative?y:0)+fields.Y;
    if(fields.E===undefined)continue;
    e=(relE?e:0)+fields.E;
    const feed=relE?fields.E:e-priorE;
    if(ironing||changingFilament||feed<=0||(ax===x&&ay===y&&g<2))continue;
    if(!printing){
      if(!feature&&Number.isFinite(z)&&Number.isFinite(h))untagged++;
      continue;
    }
    if(unit!==1||volumetric||!Number.isFinite(flow)||flow<=0||flow>3)
      fail("Requires millimetre filament feed with a known flow multiplier.");
    if(![ax,ay,x,y,z,h,feed].every(Number.isFinite)||h<=0||h>5||z<0.04||z>10000||Math.max(Math.abs(ax),Math.abs(ay),Math.abs(x),Math.abs(y))>10000)
      fail("Missing or inconsistent toolpath position or layer height.");
    const diameter=diameters[tool];
    if(!diameter||diameter<.5||diameter>4||!Number.isFinite(diameter))
      fail("No declared filament diameter for tool "+tool+".");
    const volume=feed*flow*Math.PI*diameter**2/4;
    if(!(volume>0 && volume<1e6))fail("Invalid extrusion volume.");
    moves++;
    if(g<2){
      if(++work>3000000)fail("Motion budget exceeded.");
      visit(id,tool,ax,ay,x,y,z,h,volume,feature);
      continue;
    }
    if(plane!==17 || fields.R!==undefined || (fields.P??1)!==1 ||
      (fields.I===undefined&&fields.J===undefined))fail("Unsupported extruding arc. Use single-turn XY arcs with I/J centers.");
    const cx=(absoluteCenter?0:ax)+(fields.I??0),cy=(absoluteCenter?0:ay)+(fields.J??0);
    const radius=Math.hypot(ax-cx,ay-cy),start=Math.atan2(ay-cy,ax-cx);
    if(!(radius>0)||Math.abs(Math.hypot(x-cx,y-cy)-radius)>.05)fail("Inconsistent arc radius.");
    let angle=Math.atan2(y-cy,x-cx)-start;
    if(g===2&&angle>=0)angle-=2*Math.PI;
    if(g===3&&angle<=0)angle+=2*Math.PI;
    const count=Math.ceil(Math.abs(angle)*Math.max(12,radius/.35));
    if(!Number.isSafeInteger(count)||count<1||(work+=count)>3000000)fail("Arc resolution budget exceeded.");
    arcs++;
    let px=ax,py=ay;
    for(let j=1;j<=count;j++){
      const a=start+angle*j/count,xx=j===count?x:cx+radius*Math.cos(a),yy=j===count?y:cy+radius*Math.sin(a);
      visit(id,tool,px,py,xx,yy,z,h,volume/count,feature);
      px=xx;py=yy;
    }
  }
  if(cura)fail("Cura wall tags are unsupported. Use a Studio or PrusaSlicer export with object and layer comments.");
  if(!moves)fail("No tagged model roads. Keep feature and layer comments when slicing.");
  return {moves,arcs,unknown_features:[...unknown],untagged_moves:untagged,instance_labels:Object.fromEntries(metadata)};
}

