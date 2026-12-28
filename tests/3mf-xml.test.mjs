import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import {parseStringPromise} from 'xml2js';
import {xmlAttribute,escapedModelSettings,sanitizePartialStudio3mf} from '../dist/slicer/3mf-xml.js';
test('3MF attribute encoder preserves quoted text, entity literals and whitespace',async()=>{
 const original='"A" & <B> \'C\'\t\r\n😀';
 const value=(await parseStringPromise('<metadata value="'+xmlAttribute(original)+'"/>')).metadata.$.value;
 assert.equal(value,original);
 assert.equal(xmlAttribute('x\u0001y'),'xy');
});
test('valid model settings are byte-identical; unexpected malformed XML is rejected',async()=>{
 const valid='<config>\n<metadata key="name" value="A &amp; &quot;B&quot;"/>\n</config>';
 assert.equal(await escapedModelSettings(valid),valid);
 for(const xml of ['', '   ', '<config/><other/>','<config/>garbage','<config/>\n<other', '<other/>', '<config><object></config>','<config>\n<metadata key="name" value="unterminated\n</config>'])await assert.rejects(escapedModelSettings(xml),/malformed/);
});
// Node 18 cannot mock Date.
async function anHourLater(run){
 const Real=Date;
 globalThis.Date=class extends Real{
  constructor(...args){if(args.length)super(...args);else super(Real.now()+3_600_000)}
  static now(){return Real.now()+3_600_000}
 };
 try{return await run()}finally{globalThis.Date=Real}
}

test('sanitizePartialStudio3mf strips stale Studio headers only when project_settings.config is absent',async(t)=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'3mf-sanitize-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const fixedDate=new Date('2026-01-01T00:00:00Z');
 const make3mf=async(name,entries)=>{
  const zip=new JSZip();
  for(const [k,v] of Object.entries(entries)) zip.file(k,v,{date:fixedDate});
  const file=path.join(dir,name);
  await fs.writeFile(file,await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'}));
  return file;
 };
 const studioRoot='<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Application">BambuStudio-02.09.01.70</metadata><metadata name="BambuStudio:3mfVersion">1</metadata><metadata name="Title">Flexy</metadata><resources/><build/></model>';
 const plainRoot='<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Application">Blender</metadata><resources/><build/></model>';

 // Valid Studio 3MF with project_settings.config is left untouched.
 const complete=await make3mf('complete.3mf',{'[Content_Types].xml':'<Types/>','3D/3dmodel.model':studioRoot,'Metadata/project_settings.config':'{}'});
 assert.equal(await sanitizePartialStudio3mf(complete,path.join(dir,'out1')),complete);

 // Plain non-Studio 3MF without project_settings.config is left untouched.
 const plain=await make3mf('plain.3mf',{'[Content_Types].xml':'<Types/>','3D/3dmodel.model':plainRoot});
 assert.equal(await sanitizePartialStudio3mf(plain,path.join(dir,'out2')),plain);

 // Partial Studio 3MF missing project_settings.config is sanitized deterministically.
 const partial=await make3mf('partial.3mf',{
  '[Content_Types].xml':'<Types/>',
  '3D/3dmodel.model':studioRoot,
  'Metadata/model_settings.config':'<config><object id="2"/></config>',
  'Metadata/plate_1.json':'{"filament_ids":[]}',
  'Metadata/slice_info.config':'<config/>',
 });
 const outA=await sanitizePartialStudio3mf(partial,path.join(dir,'out3'));
 const outB=await anHourLater(()=>sanitizePartialStudio3mf(partial,path.join(dir,'out4')));
 assert.notEqual(outA,partial);
 assert.deepEqual(await fs.readFile(outA),await fs.readFile(outB),'deterministic sanitized bytes preserve slice caching');
 const sanitized=await JSZip.loadAsync(await fs.readFile(outA));
 const xml=await sanitized.file('3D/3dmodel.model').async('string');
 assert.doesNotMatch(xml,/BambuStudio/);
 assert.match(xml,/<metadata name="Title">Flexy<\/metadata>/);
 assert.ok(sanitized.file('Metadata/model_settings.config'));
 assert.equal(sanitized.file('Metadata/plate_1.json'),null);
 assert.equal(sanitized.file('Metadata/slice_info.config'),null);
});

test('sanitizePartialStudio3mf also sanitizes partial Studio 3MFs with >16 MiB inline 3D/3dmodel.model',async(t)=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'3mf-sanitize-large-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const padding=' '.repeat(17*1024*1024);
 const largeRoot='<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Application">BambuStudio-02.09.02.65</metadata><metadata name="BambuStudio:3mfVersion">1</metadata><resources>'+padding+'</resources><build/></model>';
 const zip=new JSZip();
 zip.file('[Content_Types].xml','<Types/>');
 zip.file('3D/3dmodel.model',largeRoot);
 const file=path.join(dir,'large-partial.3mf');
 await fs.writeFile(file,await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE',compressionOptions:{level:1}}));
 const out=await sanitizePartialStudio3mf(file,path.join(dir,'out'));
 assert.notEqual(out,file);
 const sanitized=await JSZip.loadAsync(await fs.readFile(out));
 const xml=await sanitized.file('3D/3dmodel.model').async('string');
 assert.doesNotMatch(xml.slice(0,2048),/BambuStudio/);
});

test('sanitizePartialStudio3mf enforces archive.ts bounds before inflating 3D/3dmodel.model',async(t)=>{
 const {inspectSafe3mfEntries}=await import('../dist/safety/archive.js');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'3mf-sanitize-bomb-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const zip=new JSZip();
 zip.file('[Content_Types].xml','<Types/>');
 zip.file('3D/3dmodel.model','<model><metadata name="Application">BambuStudio-02.09.02.65</metadata><resources>'+'A'.repeat(65536)+'</resources><build/></model>');
 const buf=Buffer.from(await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'}));
 // Tamper the central+local uncompressed size of 3D/3dmodel.model to claim 10 bytes while payload inflates to 65 KiB (zip-bomb style).
 const nameBuf=Buffer.from('3D/3dmodel.model');
 const localOff=buf.indexOf(nameBuf);
 assert.ok(localOff>30);
 const localHeader=localOff-30;
 buf.writeUInt32LE(10,localHeader+22);
 const cdOff=buf.indexOf(nameBuf,localOff+nameBuf.length);
 assert.ok(cdOff>46);
 const cdHeader=cdOff-46;
 buf.writeUInt32LE(10,cdHeader+24);
 const bombPath=path.join(dir,'bomb.3mf');
 await fs.writeFile(bombPath,buf);
 // Direct archive inspector rejects before unbounded inflation.
 const inspected=inspectSafe3mfEntries(buf);
 await assert.rejects(()=>inspected.read('3D/3dmodel.model'),/exceeds its declared size|mismatch/i);
 // sanitizePartialStudio3mf fails closed cleanly without inflating unboundedly or creating output.
 const outDir=path.join(dir,'out');
 assert.equal(await sanitizePartialStudio3mf(bombPath,outDir),bombPath);
 assert.equal(await fs.stat(outDir).catch(()=>null),null);
});
