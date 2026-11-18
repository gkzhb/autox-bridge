import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execute,uiHierarchy} from '../dist/index.js';
const screen='Physical size: 1080x2408\nmShowingLockscreen=false\nmAwake=true\n';
const result=stdout=>({backend:'rish',identity:{uid:2000,verified:true},exitCode:0,signal:null,stdout,stderr:'',timedOut:false,completion:'exited'});

test('real command boundary UI runtime is not constrained by output hard file limit; XML remains bounded and Chinese intact',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'phone-ui-limit-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const id=path.join(dir,'id'),rish=path.join(dir,'rish'),tool=path.join(dir,'uiautomator');
 await writeFile(id,'#!/system/bin/sh\nprintf 2000\n',{mode:0o700});
 // A runtime analogue for the observed ART condition: finite RLIMIT_FSIZE causes
 // failure before XML is emitted. Exercise generated real execute() shell code.
 await writeFile(tool,`#!/system/bin/sh
case "$(ulimit -f)" in unlimited) ;; *) printf 'File size limit exceeded \\n' >&2; exit 153;; esac
printf '<?xml version="1.0"?><hierarchy><node text="中文🙂"/></hierarchy>' >"$2"
`,{mode:0o700});
 await writeFile(rish,`#!${process.execPath}
const {spawnSync}=require('node:child_process');
const command=process.argv[3].replaceAll('/data/local/tmp',${JSON.stringify(dir)}).replaceAll('/system/bin/uiautomator',${JSON.stringify(tool)});
const r=spawnSync('/system/bin/sh',['-c',command],{env:{...process.env,PATH:${JSON.stringify(dir)}+':'+process.env.PATH},encoding:'buffer'});
process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=0;
`,{mode:0o700});
 const runtime={execute:opts=>opts.argv.join(' ').includes('uiautomator')?execute({...opts,rishPath:rish}):Promise.resolve(result(screen))};
 const ui=await uiHierarchy({timeoutMs:3000},runtime);assert.match(ui.xml,/中文🙂/);assert.equal(ui.bytes,Buffer.byteLength(ui.xml));
 const capped=await execute({as:'shell',backend:'rish',rishPath:rish,argv:['/system/bin/sh','-c','/system/bin/head -c 100000 /dev/zero'],maxOutputBytes:128,timeoutMs:3000}).catch(e=>e);assert.equal(capped.code,'OUTPUT_LIMIT');
});

test('hierarchy failures carry short safe diagnostic preview, distinguish missing/unsupported/permission, redact UI text',async()=>{
 for(const [stderr,exitCode,expected]of [
  ['File size limit exceeded \n',153,'CONTROL_FAILED'],
  ['UI XML exceeds output limit',120,'OUTPUT_LIMIT'],
  ['/system/bin/uiautomator: not found',127,'UI_TOOL_UNAVAILABLE'],
  ['Unknown option --private',1,'UI_UNSUPPORTED'],
  ['java.lang.SecurityException: Permission denied',1,'UI_PERMISSION_DENIED'],
  ['\u001b[31m<node text="PRIVATE CHAT"/> token=secret\n'+'x'.repeat(1024),1,'CONTROL_FAILED'],
 ]){
  const runtime={execute:async opts=>opts.argv.join(' ').includes('uiautomator')?{...result(''),exitCode,stderr}:result(screen)};
  await assert.rejects(uiHierarchy({timeoutMs:500},runtime),e=>{
   assert.equal(e.code,expected);assert.equal(e.details.stage,'hierarchy');assert.equal(e.details.retryable,false);assert.ok(e.details.nextStep);assert.ok(e.details.stderrPreview.length<=256);assert.ok(!JSON.stringify(e.details).includes('PRIVATE CHAT'));assert.ok(!JSON.stringify(e.details).includes('secret'));assert.ok(!/[\x00-\x1f\x7f]/.test(e.details.stderrPreview));
   if(stderr.startsWith('File'))assert.match(e.details.stderrPreview,/File size limit exceeded/);
   if(stderr.length>512)assert.equal(e.details.stderrPreviewTruncated,true);return true;
  });
 }
});

test('UI deadline/locked/unknown guards stay closed; invalid XML never appears in errors',async()=>{
 for(const state of [screen.replace('Lockscreen=false','Lockscreen=true'),screen.replace('mShowingLockscreen=false','unsupported')]){let calls=0;await assert.rejects(uiHierarchy({timeoutMs:100},{execute:async()=>{calls++;return result(state);}}),e=>e.code==='SCREEN_UNAVAILABLE');assert.equal(calls,1);}
 await assert.rejects(uiHierarchy({timeoutMs:20},{execute:async()=>{await new Promise(r=>setTimeout(r,50));return result(screen);}}),e=>e.code==='CONTROL_TIMEOUT');
 await assert.rejects(uiHierarchy({timeoutMs:100},{execute:async opts=>result(opts.argv.join(' ').includes('uiautomator')?'PRIVATE CHAT':screen)}),e=>e.code==='UI_UNAVAILABLE'&&!JSON.stringify(e.details).includes('PRIVATE CHAT'));
});
