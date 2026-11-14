import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import * as api from '../dist/index.js';

test('script API rejects invalid engine, ambiguous inputs and invalid files before launch',async t=>{
 assert.equal(typeof api.runScript,'function');
 const dir=await mkdtemp(path.join(os.tmpdir(),'phonectl-script-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'input.mjs');await writeFile(file,'console.log("hello")');
 await writeFile(path.join(dir,'empty'),'');await writeFile(path.join(dir,'invalid-utf8'),Buffer.from([0xff,0xfe]));await writeFile(path.join(dir,'too-large'),'x'.repeat(262145));
 execFileSync('mkfifo',[path.join(dir,'fifo')]);
 await symlink(path.join(dir,'missing'),path.join(dir,'broken'));
 for(const name of ['empty','invalid-utf8','too-large','fifo','broken'])await assert.rejects(api.runScript({file:path.join(dir,name)}),e=>['INVALID_ARGUMENT','SCRIPT_INPUT_ERROR','SCRIPT_TOO_LARGE'].includes(e.code));
 for(const input of [{},{file,script:'x'},{script:''},{script:'   '},{script:'x',engine:'v8'},{script:'x',engine:null},{script:'\ud800'},{file:dir},{file:dir+'/missing'},{script:'x'.repeat(262145)},{script:'x',timeoutMs:0}]){
  await assert.rejects(api.runScript(input),e=>['INVALID_ARGUMENT','SCRIPT_INPUT_ERROR','SCRIPT_TOO_LARGE'].includes(e.code));
 }
});

// File/Intent is the OS boundary: no AutoX or Termux Node substitution in these offline tests.
async function environment(t){const directory=await mkdtemp(path.join(os.tmpdir(),'phonectl-script-'));t.after(()=>rm(directory,{recursive:true,force:true}));return directory;}
async function publish(launcher,change={}){
 const dir=path.dirname(launcher);const config=JSON.parse(await readFile(path.join(dir,'request.json'),'utf8'));await rm(config.sourcePath,{force:true});const expected=JSON.parse(await readFile(path.join(dir,'metadata.json'),'utf8'));
 const result={...expected,state:'completed',actualEngine:expected.engine,engineId:87,cleanup:'complete',...change};
 for(const file of ['request.json','launcher.js','source.js','source.mjs'])await rm(path.join(dir,file),{force:true});
 await writeFile(path.join(dir,'receipt.json'),JSON.stringify(result));return result;
}
test('explicit engine, not filename, preserves original single source bytes and returns native receipt',async t=>{
 const directory=await environment(t);
 const sources={rhino:`"ui";\nvar text = "中文🙂 '"; // native Rhino, not ESM\n`,node:`import fs from "node:fs";\nawait Promise.resolve();\nconsole.log("中文🙂");\n`};
 for(const engine of ['rhino','node'])for(const mode of ['file','inline']){
  const file=path.join(directory,engine==='node'?'misleading.js':'misleading.mjs');await writeFile(file,sources[engine]);
  let calls=0;
  const result=await api.runScript({engine,...(mode==='file'?{file}:{script:sources[engine]}),timeoutMs:2000},{directory,launch:async launcher=>{
   calls++;const dir=path.dirname(launcher);const name=engine==='node'?'source.mjs':'source.js';
   const config=JSON.parse(await readFile(path.join(dir,'request.json'),'utf8'));
   assert.equal(path.basename(config.sourcePath),engine==='node'?'source-'+config.expected.requestId+'.mjs':'source.js');
   assert.equal(await readFile(config.sourcePath,'utf8'),sources[engine]);
   if(engine==='node')assert.equal(path.dirname(config.sourcePath),path.join(directory,'scripts'),'Node must not chdir into a per-task deleted directory');
   const bootstrap=await readFile(launcher,'utf8');assert.equal(bootstrap.includes(sources[engine]),false,'source must not be embedded in launcher');
   await publish(launcher);
  }});
  assert.equal(calls,1);assert.equal(result.state,'completed');assert.equal(result.engine,engine);assert.equal(result.actualEngine,engine);assert.equal(result.engineId,87);assert.equal(result.inputMode,mode);assert.match(result.sourceHash,/^[a-f0-9]{64}$/);assert.equal('script' in result,false);
  await assert.rejects(readFile(path.join(directory,'script-'+result.requestId,'metadata.json')),e=>e.code==='ENOENT');
 }
});

test('timeout is unknown, never deletes active source or resubmits, late status consumes terminal receipt',async t=>{
 const directory=await environment(t);let launcher,calls=0;
 const result=await api.runScript({script:'while (false) {}',timeoutMs:30},{directory,launch:async p=>{calls++;launcher=p;}});
 assert.equal(result.state,'unknown');assert.equal(result.timedOut,true);assert.equal(calls,1);
 assert.equal(await readFile(path.join(path.dirname(launcher),'source.js'),'utf8'),'while (false) {}');
 assert.equal((await api.scriptStatus(result.requestId,{directory})).state,'unknown');
 await publish(launcher);
 const late=await api.scriptStatus(result.requestId,{directory});assert.equal(late.state,'completed');assert.equal(calls,1);
 await assert.rejects(api.scriptStatus(result.requestId,{directory}),e=>e.code==='SCRIPT_NOT_FOUND');
});

test('detach is only submitted; ambiguous launch failure has no fallback or early source removal',async t=>{
 const directory=await environment(t);
 for(const error of [false,true]){
  let launcher,calls=0;
  const r=await api.runScript({engine:'node',script:'import "node:fs";',wait:false},{directory,launch:async p=>{launcher=p;calls++;if(error)throw new Error('unknown Intent');}});
  assert.equal(r.state,error?'unknown':'submitted');assert.equal(r.engineId,null);assert.equal(calls,1);
  const config=JSON.parse(await readFile(path.join(path.dirname(launcher),'request.json'),'utf8'));
  assert.equal(await readFile(config.sourcePath,'utf8'),'import "node:fs";');
 }
});

test('reject wrong task, engine, hash, oversize and forged completion without engine; keep source on uncertainty',async t=>{
 const directory=await environment(t);
 for(const change of [{requestId:'other'},{actualEngine:'node'},{engine:'node'},{sourceHash:'bad'},{engineId:null},{state:'bogus'},{state:'failed',error:{code:'SCRIPT_EXCEPTION',message:'x'.repeat(9000)}}]){
  let dir;
  await assert.rejects(api.runScript({script:'console.log("safe")',timeoutMs:500},{directory,launch:async p=>{
   dir=path.dirname(p);const expected=JSON.parse(await readFile(path.join(dir,'metadata.json'),'utf8'));
   await writeFile(path.join(dir,'receipt.json'),JSON.stringify({...expected,state:'completed',actualEngine:'rhino',engineId:87,cleanup:'complete',...change}));
  }}),e=>e.code==='SCRIPT_RESULT_MISMATCH');
  assert.equal(await readFile(path.join(dir,'source.js'),'utf8'),'console.log("safe")');
 }
});

test('started receipt with real engine identity still times out until destruction and cleanup',async t=>{
 const directory=await environment(t);let launcher;
 const r=await api.runScript({engine:'node',script:'import "node:fs";',timeoutMs:40},{directory,launch:async p=>{
  launcher=p;const dir=path.dirname(p);const expected=JSON.parse(await readFile(path.join(dir,'metadata.json'),'utf8'));
  await writeFile(path.join(dir,'receipt.json'),JSON.stringify({...expected,state:'started',actualEngine:'node',engineId:93,cleanup:'pending'}));
 }});
 assert.equal(r.state,'unknown');assert.equal(r.lastKnownState,'started');assert.equal(r.actualEngine,'node');assert.equal(r.engineId,93);assert.equal(r.timedOut,true);
 await publish(launcher,{engineId:93});assert.equal(r.state,'unknown','late write cannot retroactively mutate returned timeout');
 assert.equal((await api.scriptStatus(r.requestId,{directory})).state,'completed');
});

test('retained status strips unexpected public metadata and rejects malformed task metadata',async t=>{
 const directory=await environment(t);let dir;
 const r=await api.runScript({script:'console.log("safe")',wait:false},{directory,launch:async p=>{dir=path.dirname(p);}});
 const metadata=path.join(dir,'metadata.json');const expected=JSON.parse(await readFile(metadata,'utf8'));expected.script='do not reflect';await writeFile(metadata,JSON.stringify(expected));
 const status=await api.scriptStatus(r.requestId,{directory});assert.equal('script' in status,false);
 expected.sourceHash='invalid';await writeFile(metadata,JSON.stringify(expected));await assert.rejects(api.scriptStatus(r.requestId,{directory}),e=>e.code==='SCRIPT_RESULT_MISMATCH');
});

test('native script error differs from backend failure and has no fabricated exit status',async t=>{
 const directory=await environment(t);
 for(const code of ['SCRIPT_EXCEPTION','SCRIPT_LAUNCH_FAILED']){
  const r=await api.runScript({script:'throw new Error("test")'},{directory,launch:async p=>{await publish(p,{state:'failed',error:{code,message:'fixed diagnostic'}});}});
  assert.equal(r.state,'failed');assert.equal(r.error.code,code);assert.equal('exitCode' in r,false);
 }
});
