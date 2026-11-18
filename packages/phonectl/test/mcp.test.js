import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startPhoneMcpHttp } from '../dist/mcp-http.js';
import { runScript, scriptStatus, screenState, uiHierarchy, inputAction, PhoneError } from '../dist/index.js';
const id='11111111-1111-4111-8111-111111111111';
const execution={backend:'rish',identity:{uid:2000,verified:true},exitCode:0,signal:null,stdout:'ok',stderr:'',timedOut:false,completion:'exited'};
const names=['status','exec','shell','script_run','script_status','autox_install','http_install','screen','ui','tap','swipe','text','key'].map(n=>'phonectl_'+n).sort();
function fake(){const calls=[];const methods={status:async()=>({readOnly:true,autox:{installed:'unknown'}}),execute:async opts=>({...execution,stdout:opts.argv.includes('huge')?'x'.repeat(20000):'ok',exitCode:opts.argv.includes('nonzero')?7:0}),runScript:async opts=>({requestId:id,engine:opts.engine,state:opts.wait?'unknown':'submitted',timedOut:opts.wait}),scriptStatus:async()=>({requestId:id,state:'completed',cleanup:'complete'}),installAutoX:async()=>({installed:true}),installHttp:async lifetimeMs=>({lifetimeMs}),screenState:async()=>({locked:false,awake:true}),uiHierarchy:async()=>({xml:'<hierarchy/>'}),inputAction:async action=>({action,state:'command_exited',verifiedEffect:false})};return {calls,services:Object.fromEntries(Object.entries(methods).map(([name,fn])=>[name,async(...args)=>{calls.push({name,args});return fn(...args);}]))};}
async function connect(t,options={},services){const server=await startPhoneMcpHttp({port:0,...options},services);t.after(()=>server.stop());const client=new Client({name:'phonectl-integration',version:'1'});t.after(()=>client.close());await client.connect(new StreamableHTTPClientTransport(new URL(server.url),{requestInit:options.mcpToken?{headers:{authorization:'Bearer '+options.mcpToken}}:undefined}));return {server,client,call:(name,args={})=>client.callTool({name:'phonectl_'+name,arguments:args})};}
const value=r=>{assert.deepEqual(JSON.parse(r.content[0].text),r.structuredContent);return r.structuredContent.result;};

test('independent official HTTP initialize/list/call maps every existing CLI/API with bounded structured results',async t=>{
 const {calls,services}=fake();const {client,call}=await connect(t,{},services);assert.equal(client.getServerVersion().name,'phonectl');const tools=(await client.listTools()).tools;assert.deepEqual(tools.map(t=>t.name).sort(),names);assert.equal(tools.find(t=>t.name==='phonectl_tap').annotations.destructiveHint,true);assert.equal(tools.find(t=>t.name==='phonectl_status').inputSchema.additionalProperties,false);
 assert.equal(value(await call('status')).readOnly,true);
 await call('exec',{argv:['id','-u']});assert.deepEqual(calls.at(-1).args[0],{as:'shell',backend:'auto',argv:['id','-u'],timeoutMs:30000,maxOutputBytes:16384});
 await call('exec',{as:'termux',argv:['literal','$(not-shell)']});assert.equal(calls.at(-1).args[0].backend,undefined);
 await call('shell',{script:'printf x',backend:'rish'});assert.deepEqual(calls.at(-1).args[0].argv,['/system/bin/sh','-c','printf x']);assert.equal(calls.at(-1).args[0].script,undefined);
 await call('shell',{script:'printf x'});assert.equal(calls.at(-1).args[0].script,'printf x');
 assert.equal((await call('exec',{argv:['nonzero']})).isError,true);assert.equal((await call('exec',{argv:['huge']})).isError,true);
 for(const engine of ['rhino','node'])for(const source of [{file:'/phone/task.js'},{script:'console.log("mock")'}]){const r=await call('script_run',{engine,...source,wait:false});assert.equal(value(r).state,'submitted');assert.equal(calls.at(-1).args[0].engine,engine);assert.deepEqual({...calls.at(-1).args[0]}, {engine,timeoutMs:30000,wait:false,...source});}
 const unknown=await call('script_run',{script:'mock'});assert.equal(unknown.isError,true);assert.equal(value(unknown).state,'unknown');
 assert.equal(value(await call('script_status',{requestId:id})).state,'completed');
 await call('autox_install');assert.equal(calls.at(-1).name,'installAutoX');await call('http_install',{lifetimeMs:10000});assert.deepEqual(calls.at(-1).args,[10000]);
 for(const [name,args]of [['screen',{}],['ui',{}],['tap',{x:1,y:2}],['swipe',{x1:0,y1:0,x2:1,y2:1}],['text',{text:'hello'}],['key',{key:'back'}]]){assert.notEqual((await call(name,args)).isError,true);}
 const before=calls.length;
 for(const [name,args]of [['status',{extra:1}],['exec',{as:'termux',backend:'auto',argv:['x']}],['exec',{argv:[]}],['script_run',{}],['script_run',{file:'/x',script:'x'}],['script_run',{script:'x',engine:'v8'}],['script_run',{file:'relative'}],['script_status',{requestId:'../'}],['tap',{x:-1,y:0}],['text',{text:'中文'}],['key',{key:'power'}],['http_install',{lifetimeMs:1}]])assert.equal((await call(name,args)).isError,true, name+JSON.stringify(args));assert.equal(calls.length,before);
 services.execute=async()=>{throw new PhoneError('SHIZUKU_UNAVAILABLE','mock missing authorization');};const err=await call('exec',{argv:['id']});assert.equal(err.isError,true);assert.equal(value(err).error.code,'SHIZUKU_UNAVAILABLE');
});

test('real native API seam over MCP retains original source and receipt semantics; no AutoX/bridge needed',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'phone-mcp-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));let submits=0;let lastDir;
 const runtime={directory,launch:async launcher=>{submits++;lastDir=path.dirname(launcher);}};
 const {services}=fake();services.runScript=opts=>runScript(opts,runtime);services.scriptStatus=requestId=>scriptStatus(requestId,{directory});
 const {call}=await connect(t,{},services);
 const file=path.join(directory,'original.js');const source='import "node:fs"; await Promise.resolve();';await fs.writeFile(file,source);
 const r=value(await call('script_run',{engine:'node',file,wait:false}));assert.equal(r.state,'submitted');assert.equal(r.engineId,null);assert.equal(submits,1);
 const config=JSON.parse(await fs.readFile(path.join(lastDir,'request.json'),'utf8'));assert.equal(await fs.readFile(config.sourcePath,'utf8'),source);
 const receipt={...config.expected,state:'started',actualEngine:'node',engineId:42,cleanup:'pending'};await fs.writeFile(path.join(lastDir,'receipt.json'),JSON.stringify(receipt));assert.equal(value(await call('script_status',{requestId:r.requestId})).state,'started');
 await fs.writeFile(path.join(lastDir,'receipt.json'),JSON.stringify({...receipt,state:'completed',cleanup:'complete'}));await fs.rm(config.sourcePath);assert.equal(value(await call('script_status',{requestId:r.requestId})).state,'completed');assert.equal(submits,1);assert.equal((await call('script_status',{requestId:r.requestId})).isError,true);
});

test('control loop over MCP uses actual API and fake shell, blocks locked screen and reports unverified effect',async t=>{
 let locked=false;const actions=[];const runtime={execute:async opts=>{actions.push(opts.argv);return {...execution,stdout:opts.argv[0]==='/system/bin/input'?'':opts.argv.at(-1).includes('uiautomator')?'<?xml version="1.0"?><hierarchy></hierarchy>':`Physical size: 100x200\nmShowingLockscreen=${locked}\nmAwake=true\nmCurrentFocus=mock/app`};}};
 const {services}=fake();services.screenState=opts=>screenState(opts,runtime);services.uiHierarchy=opts=>uiHierarchy(opts,runtime);services.inputAction=(action,opts)=>inputAction(action,opts,runtime);
 const {call}=await connect(t,{},services);assert.equal(value(await call('screen')).locked,false);assert.match(value(await call('ui')).xml,/<hierarchy/);assert.equal(value(await call('tap',{x:1,y:2})).verifiedEffect,false);locked=true;const before=actions.filter(a=>a[0]==='/system/bin/input').length;assert.equal((await call('tap',{x:1,y:2})).isError,true);assert.equal(actions.filter(a=>a[0]==='/system/bin/input').length,before);
});

test('MCP screen diagnostics distinguish transport/command/parse and share input preflight deadline',async t=>{
 const {services}=fake();let mode='missing';let calls=0;
 const runtime={execute:async()=>{calls++;if(mode==='slow')await new Promise(r=>setTimeout(r,70));if(mode==='wire')throw new PhoneError('RESULT_CORRUPT','Receipt checksum mismatch',{stage:'decode',identity:{uid:2000,verified:true}});return {...execution,stderr:mode==='nonzero'?'File size limit exceeded \n <node text="PRIVATE UI"/>':'',exitCode:mode==='nonzero'?1:0,stdout:mode==='missing'?'Physical size: 100x200\n':mode==='nonzero'?'SENSITIVE BODY':'Physical size: 100x200\nmShowingLockscreen=false\nmAwake=true\n'};}};
 services.screenState=opts=>screenState(opts,runtime);services.inputAction=(action,opts)=>inputAction(action,opts,runtime);
 const {call}=await connect(t,{},services);const missing=value(await call('screen'));assert.equal(missing.locked,'unknown');assert.equal(missing.diagnostics.stage,'parse');
 mode='nonzero';const commandError=await call('screen');assert.equal(commandError.isError,true);assert.equal(value(commandError).error.code,'CONTROL_FAILED');assert.ok(!JSON.stringify(commandError).includes('SENSITIVE BODY'));assert.ok(!JSON.stringify(commandError).includes('PRIVATE UI'));assert.match(value(commandError).error.details.stderrPreview,/File size limit exceeded/);
 mode='wire';const corrupt=value(await call('screen')).error;assert.equal(corrupt.code,'RESULT_CORRUPT');assert.equal(corrupt.details.stage,'decode');assert.equal(corrupt.details.identity.verified,true);
 mode='slow';calls=0;const timed=value(await call('tap',{x:1,y:2,timeoutMs:20})).error;assert.equal(timed.code,'CONTROL_TIMEOUT');assert.equal(calls,1);assert.ok(timed.details.nextStep);assert.ok(timed.details.elapsedMs<300);
});

function request(url,{headers={},body='{}',method='POST'}={}){return new Promise((resolve,reject)=>{const req=http.request(url,{method,headers:{'content-type':'application/json','content-length':Buffer.byteLength(body),accept:'application/json, text/event-stream',...headers}},res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,body:text}));});req.on('error',reject);req.end(body);});}
test('HTTP rejects unsafe bindings/tokens/Host/Origin/bodies, wildcard auth works and cleanup frees port',async t=>{
 for(const host of ['0.0.0.0','::','192.0.2.1'])await assert.rejects(startPhoneMcpHttp({host,port:0}),/PHONECTL_MCP_TOKEN/);
 for(const mcpToken of [' ','x y','x\n','中文'])await assert.rejects(startPhoneMcpHttp({mcpToken,port:0}),/token/);
 await assert.rejects(startPhoneMcpHttp({host:'localhost',port:0,mcpToken:'x'}),/numeric/);
 const {services}=fake();const {server,call}=await connect(t,{host:'0.0.0.0',mcpToken:'phone-test-only'},services);assert.equal(value(await call('status')).readOnly,true);
 const headers={authorization:'Bearer phone-test-only'};for(const authorization of [undefined,'Bearer wrong','Bearer bridge-token'])assert.equal((await request(server.url,{headers:authorization?{authorization}:{}})).status,401);
 for(const host of ['evil.test','localhost',`127.1:${new URL(server.url).port}`,`127.0.0.1:${Number(new URL(server.url).port)+1}`])assert.equal((await request(server.url,{headers:{...headers,host}})).status,403);
 for(const origin of ['null','https://evil.test'])assert.equal((await request(server.url,{headers:{...headers,origin}})).status,403);
 const other=new Client({name:'numeric-host',version:'1'});t.after(()=>other.close());await other.connect(new StreamableHTTPClientTransport(new URL(server.url),{requestInit:{headers:{...headers,host:`192.0.2.8:${new URL(server.url).port}`}}}));assert.equal((await other.listTools()).tools.length,names.length);
 assert.equal((await request(server.url,{headers,body:'{'})).status,400);assert.equal((await request(server.url,{headers,body:' '.repeat(1024*1024+1)})).status,413);assert.equal((await request(server.url,{headers:{...headers,'content-type':'text/plain'}})).status,415);assert.equal((await request(server.url,{headers,method:'GET'})).status,405);
 await assert.rejects(startPhoneMcpHttp({port:Number(new URL(server.url).port)}),/EADDRINUSE/);await Promise.all([server.stop(),server.stop()]);await assert.rejects(fetch(server.url));const replacement=await startPhoneMcpHttp({port:Number(new URL(server.url).port)},services);await replacement.stop();
});

test('independent MCP IPv6 wildcard validates bracketed IP Host and cleans up',async t=>{
 const {services}=fake();let server;try{server=await startPhoneMcpHttp({host:'::',port:0,mcpToken:'ipv6-phone-test'},services);}catch(error){if(['EAFNOSUPPORT','EADDRNOTAVAIL'].includes(error.code)){t.skip('IPv6 unavailable');return;}throw error;}t.after(()=>server.stop());
 const headers={authorization:'Bearer ipv6-phone-test'};const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}});assert.equal((await request(server.url,{headers,body})).status,200);
 for(const host of [`localhost:${new URL(server.url).port}`,`127.0.0.1:${new URL(server.url).port}`,`[0:0:0:0:0:0:0:0]:${new URL(server.url).port}`])assert.equal((await request(server.url,{headers:{...headers,host},body})).status,403);
});

test('phonectl mcp CLI signal cleanup stops only its own temporary listener', {timeout:20000},async t=>{
 const bin=new URL('../bin/phonectl.js',import.meta.url).pathname;const child=spawn(process.execPath,[bin,'--json','mcp','--port','0'],{env:{...process.env,PHONECTL_MCP_TOKEN:'cli-phone-test'},stdio:['ignore','pipe','pipe']});
 t.after(()=>{if(child.exitCode===null)child.kill('SIGTERM');});let diagnostic='';child.stderr.on('data',chunk=>diagnostic+=chunk);
 const startup=await new Promise((resolve,reject)=>{let text='';child.stdout.on('data',chunk=>{text+=chunk;if(text.includes('\n'))resolve(JSON.parse(text.split('\n')[0]));});child.once('error',reject);child.once('exit',code=>reject(new Error(`CLI exited ${code}: ${diagnostic}`)));});
 assert.equal(startup.result.transport,'streamable-http');assert.equal(startup.result.bindHost,'127.0.0.1');const client=new Client({name:'cli-phone',version:'1'});t.after(()=>client.close());await client.connect(new StreamableHTTPClientTransport(new URL(startup.result.url),{requestInit:{headers:{authorization:'Bearer cli-phone-test'}}}));assert.equal((await client.listTools()).tools.length,names.length);await client.close();const exited=once(child,'exit');child.kill('SIGTERM');assert.deepEqual(await exited,[0,null]);await assert.rejects(fetch(startup.result.url));
});

test('global-compatible CLI mcp and script help require no device or bridge',async()=>{
 const exec=promisify(execFile);const bin=new URL('../bin/phonectl.js',import.meta.url).pathname;
 for(const args of [['--help'],['mcp','--help'],['script','run','--help']]){const {stdout}=await exec(process.execPath,[bin,...args],{timeout:15000});assert.match(stdout,args[0]==='mcp'?/PHONECTL_MCP_TOKEN/:args[0]==='script'?/rhino/:/mcp/);}
});
