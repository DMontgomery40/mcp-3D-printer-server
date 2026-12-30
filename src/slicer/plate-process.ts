/** Locate an intact slicer settings block on this plate. Studio normally
 * writes it near the beginning, Orca and Prusa can write it at the end.
 * Do not join partial blocks across an unread middle. */
export function plateProcess(program:Buffer|string){
  const window=5*1024*1024;
  const chunk=(from:number,to?:number)=>typeof program==="string"?program.slice(from,to):program.subarray(from,to).toString("latin1");
  const pieces=program.length<=2*window?[chunk(0)]:[chunk(0,window),chunk(-window)];
  for(const [index,source] of pieces.entries()){
    // A bounded read can start/end inside an arbitrary comment. Require
    // both markers on full lines wholly within this window. A second
    // start abandons an incomplete block.
    const markers=/^; (CONFIG_BLOCK_START|CONFIG_BLOCK_END|prusaslicer_config = begin|prusaslicer_config = end)[ \t]*\r?$/gm;
    let start:number|undefined,prusa=false;
    for(const m of source.matchAll(markers)){
      if((index>0 && m.index===0)||(index<pieces.length-1 && m.index+m[0].length===source.length))continue;
      if(m[1]==="CONFIG_BLOCK_START"||m[1].endsWith("begin")){
        start=m.index;prusa=m[1].endsWith("begin");continue;
      }
      if(start!==undefined && prusa===m[1].endsWith("end") && m.index-start<=4*1024*1024)
        return {prusa,block:source.slice(start,m.index)};
      start=undefined;
    }
  }
  return {prusa:false,block:""};
}

/** Select only named process values. Never expose the whole configuration
 * (which may also contain start scripts and filenames) as design context. */
export function processValues(block:string,keys:readonly string[]){
  const config:Record<string,string>={};
  if(!block)return config;
  const wanted=new Set(keys);
  for(const line of block.split(/\r?\n/)){
    const m=/^; ([a-z0-9_]+) = ([a-zA-Z0-9 ().,;_%+\/-]{1,240})$/.exec(line);
    if(m && wanted.has(m[1]))config[m[1]]=m[2].trim();
  }
  return config;
}

