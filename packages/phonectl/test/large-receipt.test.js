import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';
import {execute,screenState} from '../dist/index.js';
import {decodeRishReceipt} from '../dist/rish-receipt.js';
import {createHash} from 'node:crypto';

test('real rish executable boundary uses ordered PTY for large Chinese dual-stream receipt and preserves nonzero status',async t=>{
 if(process.platform!=='android'){t.skip('Android PTY transport boundary');return;}
 const dir=await mkdtemp(path.join(os.tmpdir(),'phone-large-receipt-'));t.after(()=>rm(dir,{recursive:true,force:true}));const rish=path.join(dir,'rish');
 await writeFile(rish,`#!${process.execPath}
const {createHash}=require('node:crypto');const marker=/phonectl-[0-9a-f-]+/.exec(process.argv[3])[0];
const a=Buffer.from('中文🙂'.repeat(14000)),b=Buffer.from('stderr诊断'.repeat(1000));const hash=x=>createHash('sha256').update(x).digest('hex');
const encoded=a.toString('base64');const payload=process.stdout.isTTY?encoded:encoded.slice(4)+'AAAA';
const wire=marker+':verified:v2\\n'+marker+':result:7\\n'+payload+'\\n'+marker+':stderr\\n'+b.toString('base64')+'\\n'+marker+':end\\n'+marker+':integrity:'+a.length+':'+b.length+':'+hash(a)+':'+hash(b)+'\\n';
(async()=>{for(let i=0;i<wire.length;i+=997)await new Promise(r=>process.stdout.write(wire.slice(i,i+997),r));})().catch(()=>process.exitCode=1);
`,{mode:0o700});
 const result=await execute({as:'shell',backend:'rish',rishPath:rish,argv:['fixed-nonprivate-output'],maxOutputBytes:262144,timeoutMs:5000});assert.equal(result.exitCode,7);assert.equal(result.stdout,'中文🙂'.repeat(14000));assert.equal(result.stderr,'stderr诊断'.repeat(1000));assert.equal(result.completion,'exited');
 await assert.rejects(execute({as:'shell',backend:'rish',rishPath:rish,argv:['fixed-output-limit'],maxOutputBytes:100,timeoutMs:3000}),e=>e.code==='OUTPUT_LIMIT');
});

test('large frame decoder reports bounded length/hash/base64/encoding metrics without data',()=>{
 const marker='phonectl-11111111-1111-4111-8111-111111111111',a=Buffer.from('中文🙂'.repeat(4000)),b=Buffer.alloc(0);const h=x=>createHash('sha256').update(x).digest('hex');
 const wire=`${marker}:verified:v2\n${marker}:result:0\n${a.toString('base64')}\n${marker}:stderr\n\n${marker}:end\n${marker}:integrity:${a.length}:0:${h(a)}:${h(b)}\n`;
 assert.equal(decodeRishReceipt(wire,marker,262144).stdout,a.toString());
 assert.throws(()=>decodeRishReceipt(wire.replace(h(a),'0'.repeat(64)),marker,262144),e=>{assert.equal(e.code,'RESULT_CORRUPT');assert.equal(e.details.check,'hash');assert.deepEqual(e.details.expectedBytes,[40000,0]);assert.deepEqual(e.details.actualBytes,[40000,0]);assert.deepEqual(e.details.hashMatches,[false,true]);assert.equal(e.details.incomplete,false);assert.equal(e.details.transportLimitReached,false);assert.equal(e.details.requestId,marker);assert.ok(!JSON.stringify(e.details).includes('中文'));return true;});
 assert.throws(()=>decodeRishReceipt(wire.slice(0,100),marker,262144),e=>e.details.incomplete===true);
 const short=wire.replace(a.toString('base64'),a.subarray(0,a.length-10).toString('base64'));assert.throws(()=>decodeRishReceipt(short,marker,262144),e=>e.code==='RESULT_CORRUPT'&&e.details.check==='length'&&e.details.lengthMatches[0]===false);
 const bad64=wire.replace(a.toString('base64'),a.toString('base64').slice(1));assert.throws(()=>decodeRishReceipt(bad64,marker,262144),e=>e.details.check==='base64'&&e.details.retryable===false);
});
