import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {execute,screenState,uiHierarchy,inputAction} from '../dist/index.js';
import {decodeRishReceipt} from '../dist/rish-receipt.js';
import {createHash} from 'node:crypto';
const result=stdout=>({backend:'rish',identity:{uid:2000,verified:true},exitCode:0,signal:null,stdout,stderr:'',timedOut:false,completion:'exited'});
const fields='Physical size: 1080x2408\nshowing=true\nmAwake=false\nmCurrentFocus=Window{redacted}\n';

test('real execute boundary emits a single verified receipt, preserves Chinese and separates command streams',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'phone-wire-'));t.after(()=>rm(dir,{recursive:true,force:true}));const rish=path.join(dir,'rish');const id=path.join(dir,'id');
 await writeFile(id,'#!/system/bin/sh\nprintf 2000\n',{mode:0o700});
 // Actual command execution seam: emulates the byte-routing defect by breaking any
 // invocation that emits a live multi-writer receipt. A file-backed single cat survives.
 await writeFile(rish,`#!${process.execPath}
const {spawnSync}=require('node:child_process');
const command=process.argv[3];
if(!command.includes('"$d/frame"')){process.stdout.write('damaged receipt');process.exit(0);}
const changed=command.replaceAll('/data/local/tmp',${JSON.stringify(dir)});
const r=spawnSync('/system/bin/sh',['-c',changed],{env:{...process.env,PATH:${JSON.stringify(dir)}+':'+process.env.PATH},encoding:'buffer'});
process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=0;
`,{mode:0o700});
 const r=await execute({as:'shell',backend:'rish',rishPath:rish,argv:['/system/bin/sh','-c','printf "中文🙂"; printf "诊断" >&2; exit 7'],timeoutMs:3000});assert.equal(r.stdout,'中文🙂');assert.equal(r.stderr,'诊断');assert.equal(r.exitCode,7);assert.equal(r.identity.verified,true);
});

test('receipt decoder rejects truncation/corruption/invalid UTF8 and verifies byte counts and hashes',()=>{
 const marker='phonectl-11111111-1111-4111-8111-111111111111';const out=Buffer.from('中文🙂'),err=Buffer.from('诊断');const hash=b=>createHash('sha256').update(b).digest('hex');
 const frame=(a=out.toString('base64'),b=err.toString('base64'),integrity=true)=>`${marker}:verified:v2\n${marker}:result:7\n${a}\n${marker}:stderr\n${b}\n${marker}:end\n${integrity?`${marker}:integrity:${out.length}:${err.length}:${hash(out)}:${hash(err)}\n`:''}`;
 const good=decodeRishReceipt(frame(),marker,100);assert.equal(good.stdout,'中文🙂');assert.equal(good.stderr,'诊断');assert.equal(good.exitCode,7);
 for(const wire of [frame().slice(0,80),frame(out.toString('base64').slice(1)),frame().replace(hash(out),'0'.repeat(64)),frame(out.toString('base64'),err.toString('base64'),false)])assert.throws(()=>decodeRishReceipt(wire,marker,100),e=>['RESULT_CORRUPT','RESULT_UNCONFIRMED'].includes(e.code)&&e.details.identity.verified);
 const legacy=`${marker}:verified\n${marker}:result:0\n/w==\n${marker}:stderr\n\n${marker}:end\n`;assert.throws(()=>decodeRishReceipt(legacy,marker,100),e=>e.code==='RESULT_CORRUPT'&&e.details.stage==='decode');
 assert.throws(()=>decodeRishReceipt(frame(),marker,1),e=>e.code==='OUTPUT_LIMIT');
});

test('screen handles actual Android12 window fields; missing optional fields are not command failures',async()=>{
 const r=await screenState({timeoutMs:500},{execute:async()=>result(fields)});assert.equal(r.locked,true);assert.equal(r.awake,false);assert.deepEqual(r.size,{width:1080,height:2408});assert.ok(r.diagnostics);assert.equal(r.diagnostics.stage,'complete');
 const unknown=await screenState({timeoutMs:500},{execute:async()=>result('Physical size: 1080x2408\n')});assert.equal(unknown.locked,'unknown');assert.equal(unknown.diagnostics.stage,'parse');assert.ok(unknown.diagnostics.nextStep);
});

test('one monotonic control deadline covers preflight + command + receipt, failures redact output',async()=>{
 let calls=0;const start=performance.now();
 await assert.rejects(uiHierarchy({timeoutMs:60},{execute:async()=>{calls++;await new Promise(r=>setTimeout(r,45));return result('Physical size: 100x200\nmShowingLockscreen=false\nmAwake=true\n');}}),e=>e.code==='CONTROL_TIMEOUT'&&e.details.stage&&e.details.elapsedMs<250);assert.ok(performance.now()-start<250);assert.ok(calls<=2);
 let inputCalls=0;await assert.rejects(inputAction({action:'tap',x:1,y:1},{timeoutMs:20},{execute:async()=>{inputCalls++;await new Promise(r=>setTimeout(r,50));return result(fields);}}),e=>e.code==='CONTROL_TIMEOUT');assert.equal(inputCalls,1);
 await assert.rejects(screenState({timeoutMs:100},{execute:async()=>({...result('SECRET UI BODY'),exitCode:1})}),e=>Boolean(e.code==='CONTROL_FAILED'&&!JSON.stringify(e.details).includes('SECRET')&&e.details.stage&&e.details.nextStep));
});
