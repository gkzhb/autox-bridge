import test from 'node:test';
import assert from 'node:assert/strict';
import { screenState, uiHierarchy, inputAction, PhoneError } from '../dist/index.js';
const state = 'Physical size: 1080x2400\nmShowingLockscreen=false\nmAwake=true\nmCurrentFocus=Window{app/.Activity}\n';
const result = stdout => ({ backend:'rish',identity:{uid:2000,verified:true},exitCode:0,signal:null,stdout,stderr:'',timedOut:false,completion:'exited' });
function runtime(output=state) { const calls=[];return {calls,execute:async opts=>{calls.push(opts);return result(opts.argv[0]==='/system/bin/input'?'':opts.argv.at(-1).includes('uiautomator')?'<?xml version="1.0"?><hierarchy><node text="untrusted"/></hierarchy>':output);}}; }

test('control observation parses bounded state and XML; input is literal, verified and requires awake unlocked', async()=>{
 const r=runtime();const screen=await screenState({},r);assert.equal(screen.locked,false);assert.equal(screen.awake,true);assert.equal(screen.foreground,'Window{app/.Activity}');assert.deepEqual(screen.size,{width:1080,height:2400});
 const ui=await uiHierarchy({},r);assert.match(ui.xml,/<hierarchy/);assert.match(r.calls.at(-1).argv.at(-1),/mktemp -d \/data\/local\/tmp\/phonectl-ui-/);assert.match(r.calls.at(-1).argv.at(-1),/trap/);
 for(const [action,argv]of [
  [{action:'tap',x:12,y:34},['tap','12','34']],
  [{action:'swipe',x1:0,y1:1,x2:2,y2:3,durationMs:500},['swipe','0','1','2','3','500']],
  [{action:'text',text:'a b;$(notShell)'},['text','a%sb;$(notShell)']],
  [{action:'key',key:'back'},['keyevent','4']],
 ]){const out=await inputAction(action,{},r);assert.equal(out.verifiedEffect,false);assert.equal(out.state,'command_exited');assert.deepEqual(r.calls.at(-1).argv,['/system/bin/input',...argv]);assert.equal(r.calls.at(-1).backend,'rish');}
 for(const output of [state.replace('Lockscreen=false','Lockscreen=true'),state.replace('mShowingLockscreen=false','unsupported'),state.replace('mAwake=true','mAwake=false'),state+'isStatusBarKeyguard=true']){
  const blocked=runtime(output);await assert.rejects(inputAction({action:'tap',x:1,y:1},{},blocked),e=>e.code==='SCREEN_UNAVAILABLE');assert.equal(blocked.calls.length,1);
 }
});
test('control rejects invalid/unsafe input before backend and never retries uncertain failure',async()=>{
 for(const action of [{action:'tap',x:-1,y:1},{action:'swipe',x1:0,y1:0,x2:1,y2:1,durationMs:5001},{action:'text',text:'中文'},{action:'text',text:'50%'},{action:'key',key:'power'},{action:'key',key:'__proto__'},{action:'bad'}]){const r=runtime();await assert.rejects(inputAction(action,{},r),e=>e.code==='INVALID_ARGUMENT');assert.equal(r.calls.length,0);}
 await assert.rejects(screenState({timeoutMs:0},runtime()),e=>e.code==='INVALID_ARGUMENT');
 for(const change of [{identity:{uid:1,verified:false}},{timedOut:true,completion:'unconfirmed'},{exitCode:1},{stdout:'x'.repeat(16385)}]){
  let calls=0;await assert.rejects(screenState({},{execute:async()=>{calls++;return {...result(state),...change};}}),PhoneError);assert.equal(calls,1);
 }
 const unsupported=runtime();unsupported.execute=async opts=>result(opts.argv.at(-1).includes('uiautomator')?'incomplete':state);await assert.rejects(uiHierarchy({},unsupported),e=>e.code==='UI_UNAVAILABLE');
});
