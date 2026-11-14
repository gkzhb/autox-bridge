import {open, mkdir, readFile, writeFile, rm, stat} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';
import {PhoneError} from './index.js';

export type ScriptEngine = 'rhino' | 'node';
export type ScriptOptions = { engine?: ScriptEngine; timeoutMs?: number; wait?: boolean } &
  ({file: string; script?: never} | {script: string; file?: never});
export interface ScriptResult {
  requestId: string; engine: ScriptEngine; actualEngine: ScriptEngine | null; engineId: number | null;
  inputMode: 'file' | 'inline'; sourceHash: string; sourceBytes: number;
  state: 'submitted' | 'started' | 'completed' | 'failed' | 'unknown';
  timedOut: boolean; lastKnownState?: 'submitted' | 'started';
  error?: {code: string; message: string}; cleanup: 'pending' | 'complete';
}
/** OS boundary for embedders/tests. launch must submit at most once and must not retry. */
export interface ScriptRuntime { directory?: string; launch?: (launcher: string) => Promise<void> }
const DIRECTORY='/sdcard/phonectl';
const LIMIT=262144;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function input(options:ScriptOptions):Promise<Buffer> {
  if(!options||!['rhino','node'].includes(options.engine===undefined?'rhino':options.engine)||(options.file!==undefined)===(options.script!==undefined))throw new PhoneError('INVALID_ARGUMENT','Choose exactly one of file or script; engine must be rhino or node');
  if(options.script!==undefined){
    if(typeof options.script!=='string')throw new PhoneError('INVALID_ARGUMENT','script must be text');
    const b=Buffer.from(options.script);if(b.length>LIMIT)throw new PhoneError('SCRIPT_TOO_LARGE','Single script limit is 262144 bytes');
    if(!options.script.trim())throw new PhoneError('INVALID_ARGUMENT','Script must not be empty');
    if(b.toString('utf8')!==options.script)throw new PhoneError('INVALID_ARGUMENT','Inline script must be valid Unicode text');return b;
  }
  if(typeof options.file!=='string'||!options.file)throw new PhoneError('INVALID_ARGUMENT','file must be a path');
  let handle;
  try{
    // Check before opening to avoid blocking on FIFOs; recheck the opened file.
    if(!(await stat(options.file)).isFile())throw new Error('not a regular file');
    handle=await open(options.file,constants.O_RDONLY | constants.O_NONBLOCK);const info=await handle.stat();
    if(!info.isFile())throw new Error('not a regular file');
    if(info.size>LIMIT)throw new PhoneError('SCRIPT_TOO_LARGE','Single script limit is 262144 bytes');
    const b=Buffer.alloc(LIMIT+1);let bytesRead=0;
    while(bytesRead<b.length){const read=await handle.read(b,bytesRead,b.length-bytesRead,bytesRead);if(!read.bytesRead)break;bytesRead+=read.bytesRead;}
    if(bytesRead>LIMIT)throw new PhoneError('SCRIPT_TOO_LARGE','Single script limit is 262144 bytes');
    const source=b.subarray(0,bytesRead);if(!source.toString('utf8').trim())throw new PhoneError('INVALID_ARGUMENT','Script must not be empty');
    // Reject invalid UTF-8 rather than silently rewriting source bytes.
    new TextDecoder('utf-8',{fatal:true}).decode(source);return source;
  }catch(e){if(e instanceof PhoneError)throw e;throw new PhoneError('SCRIPT_INPUT_ERROR','Cannot read regular UTF-8 script file');}
  finally{await handle?.close();}
}
async function launch(launcher:string):Promise<void>{
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(path.join(process.env.PREFIX??'/data/data/com.termux/files/usr','bin/am'),['start','-n','org.autojs.autoxjs.v7/org.autojs.autojs.external.open.RunIntentActivity','-d',pathToFileURL(launcher).href],{stdio:'ignore',shell:false});
    const timer=setTimeout(()=>{child.kill();reject(new Error('launcher timed out'));},8000);
    child.once('error',()=>{clearTimeout(timer);reject(new Error('launcher unavailable'));});
    child.once('close',code=>{clearTimeout(timer);code===0?resolve():reject(new Error('launcher rejected'));});
  });
}
function validate(expected:ScriptResult,value:unknown):ScriptResult {
  const r=value as ScriptResult;
  if(!r||r.requestId!==expected.requestId||r.engine!==expected.engine||r.inputMode!==expected.inputMode||r.sourceHash!==expected.sourceHash||r.sourceBytes!==expected.sourceBytes||!['submitted','started','completed','failed'].includes(r.state)||!['pending','complete'].includes(r.cleanup)||typeof r.timedOut!=='boolean'||(r.actualEngine!==null&&r.actualEngine!==expected.engine)||(r.engineId!==null&&(!Number.isSafeInteger(r.engineId)||r.engineId<0))||(['started','completed'].includes(r.state)&&(r.actualEngine!==expected.engine||r.engineId===null))||(r.error&&(!['SCRIPT_EXCEPTION','SCRIPT_LAUNCH_FAILED','ENGINE_MISMATCH','REQUEST_EXPIRED','SOURCE_CHANGED'].includes(r.error.code)||typeof r.error.message!=='string'||Buffer.byteLength(r.error.message)>8192)))throw new PhoneError('SCRIPT_RESULT_MISMATCH','Invalid or unrelated script receipt');
  if(r.state==='failed'&&!r.error)throw new PhoneError('SCRIPT_RESULT_MISMATCH','Failure receipt lacks error');
  // Select fields explicitly; do not reflect arbitrary public receipt fields/source.
  return {requestId:expected.requestId,engine:expected.engine,inputMode:expected.inputMode,sourceHash:expected.sourceHash,sourceBytes:expected.sourceBytes,state:r.state,actualEngine:r.actualEngine,engineId:r.engineId,cleanup:r.cleanup,timedOut:r.timedOut,...(r.error?{error:{code:r.error.code,message:r.error.message}}:{})};
}
export async function runScript(options:ScriptOptions,runtime:ScriptRuntime={}):Promise<ScriptResult>{
  const source=await input(options);const timeout=options.timeoutMs??30000;
  if(!Number.isSafeInteger(timeout)||timeout<1||timeout>3600000|| (options.wait!==undefined&&typeof options.wait!=='boolean'))throw new PhoneError('INVALID_ARGUMENT','timeoutMs must be 1..3600000; wait must be boolean');
  const expected:ScriptResult={requestId:randomUUID(),engine:options.engine??'rhino',actualEngine:null,engineId:null,inputMode:options.file===undefined?'inline':'file',sourceHash:createHash('sha256').update(source).digest('hex'),sourceBytes:source.length,state:'submitted',timedOut:false,cleanup:'pending'};
  const dir=path.join(runtime.directory??DIRECTORY,'script-'+expected.requestId);
  const launcher=path.join(dir,'launcher.js');
  // AutoX embedded Node changes the Android process cwd. Never remove this parent:
  // deleting a per-request cwd makes the NEXT Node runtime abort in uv_cwd.
  const nodeSources=path.join(runtime.directory??DIRECTORY,'scripts');
  const sourcePath=expected.engine==='node'?path.join(nodeSources,'source-'+expected.requestId+'.mjs'):path.join(dir,'source.js');
  const config={version:1,dir,sourcePath,deadline:Date.now()+timeout,expected};
  const template=await readFile(new URL('../runner/script-runner.js',import.meta.url),'utf8');
  const started=performance.now();
  await mkdir(dir,{recursive:true});
  if(expected.engine==='node')await mkdir(nodeSources,{recursive:true});
  let sourceCreated=false;
  try{
    await writeFile(sourcePath,source,{flag:'wx'});sourceCreated=true;
    await writeFile(path.join(dir,'request.json'),JSON.stringify(config),{flag:'wx'});
    await writeFile(path.join(dir,'metadata.json'),JSON.stringify(expected),{flag:'wx'});
    await writeFile(launcher,template.replace('/*PHONECTL_SCRIPT_CONFIG*/null',JSON.stringify(config)),{flag:'wx'});
  }catch(e){if(sourceCreated)await rm(sourcePath,{force:true});await rm(dir,{recursive:true,force:true});throw e;}
  // From this call onward even a launcher error may follow submission: never retry or remove live source.
  try{await (runtime.launch??launch)(launcher);}catch{
    return {...expected,state:'unknown',lastKnownState:'submitted',error:{code:'SCRIPT_LAUNCH_UNCONFIRMED',message:'Intent outcome unknown; no retry; source retained until engine cleanup'}};
  }
  if(options.wait===false)return expected;
  let last=expected;
  while(performance.now()-started<timeout){
    const value=await readReceipt(dir);
    if(value!==undefined){last=validate(expected,value);if(['completed','failed'].includes(last.state)&&last.cleanup==='complete'){await rm(dir,{recursive:true,force:true});return last;}}
    await sleep(Math.min(100,Math.max(1,timeout-(performance.now()-started))));
  }
  return {...last,state:'unknown',lastKnownState:last.engineId===null?'submitted':'started',timedOut:true};
}
async function readReceipt(dir:string):Promise<unknown|undefined>{
  try{const file=path.join(dir,'receipt.json');if((await stat(file)).size>16384)throw new PhoneError('SCRIPT_RESULT_MISMATCH','Oversized script receipt');return JSON.parse(await readFile(file,'utf8'));}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;if(e instanceof PhoneError)throw e;throw new PhoneError('SCRIPT_RESULT_MISMATCH','Unreadable script receipt');}
}
/** Query a retained detached/timed-out receipt; never starts/restarts anything. Consumes terminal metadata. */
export async function scriptStatus(requestId:string,runtime:Pick<ScriptRuntime,'directory'>={}):Promise<ScriptResult>{
  if(!uuid.test(requestId))throw new PhoneError('INVALID_ARGUMENT','Expected script UUID');
  const dir=path.join(runtime.directory??DIRECTORY,'script-'+requestId);
  let expected:ScriptResult;
  try{
    const metadata=path.join(dir,'metadata.json');
    if((await stat(metadata)).size>4096)throw new PhoneError('SCRIPT_RESULT_MISMATCH','Oversized metadata');
    expected=JSON.parse(await readFile(metadata,'utf8'));
  }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')throw new PhoneError('SCRIPT_NOT_FOUND','No retained script metadata');if(e instanceof PhoneError)throw e;throw new PhoneError('SCRIPT_RESULT_MISMATCH','Invalid retained metadata');}
  if(!expected||expected.requestId!==requestId||!['rhino','node'].includes(expected.engine)||!['file','inline'].includes(expected.inputMode)||!/^[a-f0-9]{64}$/.test(expected.sourceHash)||!Number.isSafeInteger(expected.sourceBytes)||expected.sourceBytes<1||expected.sourceBytes>LIMIT)throw new PhoneError('SCRIPT_RESULT_MISMATCH','Metadata request mismatch');
  expected=validate(expected,{requestId,engine:expected.engine,inputMode:expected.inputMode,sourceHash:expected.sourceHash,sourceBytes:expected.sourceBytes,state:'submitted',actualEngine:null,engineId:null,cleanup:'pending',timedOut:false});
  const value=await readReceipt(dir);const result=value===undefined?{...expected,state:'unknown' as const,lastKnownState:'submitted' as const}:validate(expected,value);
  if(['completed','failed'].includes(result.state)&&result.cleanup==='complete')await rm(dir,{recursive:true,force:true});
  return result;
}
