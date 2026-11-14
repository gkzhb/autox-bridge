import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const template=await readFile(new URL('../runner/script-runner.js',import.meta.url),'utf8');
const dir='/sdcard/phonectl/script-11111111-1111-4111-8111-111111111111';
const hash='a'.repeat(64);
function simulation(mode='success',engine='rhino'){
 const sourcePath=dir+(engine==='node'?'/source.mjs':'/source.js');
 const expected={requestId:'11111111-1111-4111-8111-111111111111',engine,actualEngine:null,engineId:null,inputMode:'inline',sourceHash:hash,sourceBytes:12,state:'submitted',timedOut:false,cleanup:'pending'};
 const config={version:1,dir,sourcePath,deadline:mode==='expired'?0:Date.now()+30000,expected};
 const entries=new Map([[sourcePath,'USER SOURCE!'],[dir+'/launcher.js','bootstrap'],[dir+'/request.json','request'],[dir+'/metadata.json','metadata'],[dir+'/other-user-file','untouched']]);
 const receipt=()=>JSON.parse(entries.get(dir+'/receipt.json'));
 const removals=[];let submits=0,destroyed=false;
 class File{
  constructor(a,b){this.path=b?a+'/'+b:a;}
  createNewFile(){if(entries.has(this.path))return false;entries.set(this.path,'');return true;}
  getPath(){return this.path;}exists(){return entries.has(this.path);}
  delete(){if(this.path===sourcePath)assert.equal(destroyed||submits===0,true,'no deleting active source');removals.push(this.path);return entries.delete(this.path);}
  renameTo(to){entries.set(to.path,entries.get(this.path));entries.delete(this.path);return true;}
  length(){return 12;}
 }
 class Lock{lock(){}unlock(){}}
 class Config{setWorkingDirectory(p){assert.equal(p,dir);}}
 class ScriptFile{constructor(p){assert.equal(p,sourcePath);}toSource(){return 'native source';}}
 const ex={getId:()=>92,getEngine:()=>({getClass:()=>({getName:()=>engine==='node'?'com.aiselp.autox.engine.NodeScriptEngine':'com.stardust.autojs.engine.LoopBasedJavaScriptEngine'}),isDestroyed:()=>destroyed})};
 const service={execute:(source,listener)=>{
  submits++;assert.equal(source,'native source');assert.equal(entries.get(sourcePath),'USER SOURCE!');
  if(mode==='ambiguous')throw new Error('native outcome unknown');
  listener.onStart(ex);assert.equal(receipt().state,'started');
  if(mode==='error')listener.onException(ex,new Error('syntax or runtime failure'));
  else {listener.onSuccess(ex,null);assert.equal(receipt().state,'started','success callback precedes actual destruction');}
  // onSuccess is not source cleanup permission until engine destroy.
  assert.equal(entries.has(sourcePath),true);return ex;
 }};
 const host={
  java:{io:{File,FileInputStream:class {read(){return -1;}close(){}}},util:{concurrent:{locks:{ReentrantLock:Lock}}},security:{MessageDigest:{getInstance:()=>({update(){},digest:()=>[]})}},lang:{reflect:{Array:{newInstance:()=>[]}},Byte:{TYPE:'byte'}},math:{BigInteger:class {toString(){return mode==='changed'?'b'.repeat(64):hash;}}}},
  files:{write:(p,s)=>entries.set(p,s)},
  com:{stardust:{autojs:{ScriptEngineService:{getInstance:()=>{if(mode==='unavailable')throw new Error('missing');return service;}},execution:{ScriptExecutionListener:class{},ExecutionConfig:Config},script:{ScriptFile}}}},
  JavaAdapter:function(type,impl){return impl;},sleep:()=>{destroyed=true;},
 };
 const script=template.replace('/*PHONECTL_SCRIPT_CONFIG*/null',JSON.stringify(config));
 const run=()=>vm.runInNewContext(script,host,{timeout:1000});
 return {run,receipt,entries,submits:()=>submits,sourcePath,removals};
}
test('native runner starts both engines once, waits for destruction and cleans only owned source/request',()=>{
 for(const engine of ['rhino','node']){
  const s=simulation('success',engine);s.run();assert.equal(s.submits(),1);assert.equal(s.receipt().state,'completed');assert.equal(s.receipt().actualEngine,engine);assert.equal(s.receipt().engineId,92);assert.equal(s.receipt().cleanup,'complete');
  for(const name of ['source.js','source.mjs','request.json','launcher.js'])assert.equal(s.entries.has(dir+'/'+name),false);
  assert.equal(s.entries.get(dir+'/other-user-file'),'untouched');
  s.run();assert.equal(s.submits(),1,'duplicate Intent must not rerun after completion');
 }
});
test('native exception, unavailable backend, expired or changed request remain distinct and clean source',()=>{
 for(const [mode,code,calls] of [['error','SCRIPT_EXCEPTION',1],['unavailable','SCRIPT_LAUNCH_FAILED',0],['expired','REQUEST_EXPIRED',0],['changed','SOURCE_CHANGED',0]]){
  const s=simulation(mode);s.run();assert.equal(s.receipt().state,'failed');assert.equal(s.receipt().error.code,code);assert.equal(s.receipt().cleanup,'complete');assert.equal(s.entries.has(s.sourcePath),false);assert.equal(s.submits(),calls);
 }
});
test('native submit throwing is ambiguous, never deletes source or submits twice',()=>{
 const s=simulation('ambiguous');s.run();s.run();assert.equal(s.submits(),1);assert.equal(s.entries.has(s.sourcePath),true);
});
