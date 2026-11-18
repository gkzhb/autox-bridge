import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {executeAutoX} from './autox.js';
import {executeHttp} from './autox-http.js';
import {decodeRishReceipt} from './rish-receipt.js';
export {installHttp} from './autox-http.js';
export {installAutoX} from './autox.js';
export { status } from './status.js';
export {runScript, scriptStatus} from './script.js';
export type {ScriptOptions, ScriptResult, ScriptEngine, ScriptRuntime} from './script.js';
export type { StatusOptions } from './status.js';
export { screenState, uiHierarchy, inputAction } from './control.js';
export type { ControlOptions, ControlRuntime, ScreenState, InputAction } from './control.js';

export class PhoneError extends Error {
  constructor(public code: string, message: string, public details?: unknown) { super(message); this.name = 'PhoneError'; }
}
export interface ExecOptions { as: 'termux' | 'shell'; argv: string[]; timeoutMs?: number; maxOutputBytes?: number; rishPath?: string; backend?: 'auto' | 'rish' | 'autox' | 'autox-http'; script?: string }
export interface ExecResult {
  backend: 'termux' | 'shell' | 'rish' | 'autox' | 'autox-http'; fallback?: {from: 'autox-http'; reason: string}; requestId?: string; attempt?: string; execution?: import('./autox.js').AutoXExecution; identity: { uid: number | null; verified: boolean };
  exitCode: number | null; signal: string | null; stdout: string; stderr: string;
  timedOut: boolean; completion: 'exited' | 'unconfirmed';
}
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
export async function execute(options: ExecOptions): Promise<ExecResult> {
  if(options.backend!==undefined&&options.as!=='shell')throw new PhoneError('INVALID_ARGUMENT','Shizuku backends require shell identity; use --as termux without --backend');
  if(options.backend==='auto'){
    try{return await executeHttp(options);}catch(e){
      const details=e instanceof PhoneError?e.details as {phase?:string;executionSubmitted?:unknown;fallbackSafe?:boolean}|undefined:undefined;
      if(!details?.fallbackSafe||details.executionSubmitted!==false||!['pairing','preflight'].includes(details.phase??'')||!(e instanceof PhoneError)||!['HTTP_NOT_PAIRED','HTTP_EXPIRED','HTTP_UNAVAILABLE'].includes(e.code))throw e;
      const fallback={from:'autox-http' as const,reason:(e as PhoneError).code};
      const argv=options.script===undefined?options.argv:['/system/bin/sh','-c',options.script];
      try{return {...await execute({...options,backend:'rish',script:undefined,argv,timeoutMs:options.timeoutMs??15000,maxOutputBytes:options.maxOutputBytes??16384}),fallback};}
      catch(error){if(error instanceof PhoneError)throw new PhoneError(error.code,error.message,{backend:'rish',fallback});throw error;}
    }
  }
  if(options.backend==='rish')return {...await execute({...options,backend:undefined}),backend:'rish'};
  if(options.backend==='autox')return executeAutoX(options);
  if(options.backend==='autox-http')return executeHttp(options);
  if(options.backend!==undefined||options.script!==undefined)throw new PhoneError('INVALID_ARGUMENT','Unsupported backend/script selection');
  if (!['termux','shell'].includes(options.as) || !options.argv.length || options.argv.some(v => typeof v !== 'string' || v.includes('\0')) || !options.argv[0]) throw new PhoneError('INVALID_ARGUMENT', 'Expected backend and nonempty argv without NUL');
  const timeoutMs = options.timeoutMs ?? 30000;
  const limit = options.maxOutputBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4 * 1024 * 1024) throw new PhoneError('INVALID_ARGUMENT', 'Timeout must be 1..3600000 ms; output limit 1..4194304 bytes');
  const marker = 'phonectl-' + randomUUID();
  const shell = options.as === 'shell';
  // rish on this device can discard stderr and return 0 for a nonzero command.
  // Frame BOTH command streams and status; never trust rish exit 0.
  // Buffer the complete receipt before transport. A single remote writer avoids
  // rish's competing stream readers; checksum verification rejects any corruption.
  // Identity and execution share one invocation. Per-run shell-owned directory
  // is mode0700; capture pipes bound output without imposing RLIMIT_FSIZE on ART.
  // Android app_process/uiautomator fails SIGXFSZ even for help under a finite
  // inherited hard file limit. This is an output bound, not a process file sandbox.
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const command = [
    'u=$(id -u) || exit 125',
    `if [ "$u" != 2000 ]; then printf '${marker}:mismatch:%s\\n' "$u"; exit 125; fi`,
    `printf '${marker}:verified:v2\\n'`,
    'umask 077',
    'd=$(/system/bin/mktemp -d /data/local/tmp/phonectl.XXXXXXXXXX) || exit 125',
    'trap \'/system/bin/rm -rf -- "$d"\' EXIT',
    // Anonymous pipes are allowed where Android SELinux denies filesystem FIFOs.
    // fd3 carries original stdout; stderr uses the inner pipeline. Drain excess
    // bytes without storing them, and record the command status separately.
    `{ { /system/bin/timeout -s KILL ${seconds} ${options.argv.map(quote).join(' ')}; printf '%s' "$?" >"$d/status"; } 2>&1 1>&3 | { /system/bin/head -c ${limit + 1}; /system/bin/cat >/dev/null; } >"$d/err"; } 3>&1 | { /system/bin/head -c ${limit + 1}; /system/bin/cat >/dev/null; } >"$d/out"`,
    'r=$(/system/bin/cat "$d/status")',
    `printf '${marker}:result:%s\\n' "$r"`,
    '/system/bin/base64 "$d/out"',
    `printf '\\n${marker}:stderr\\n'`,
    '/system/bin/base64 "$d/err"',
    `printf '\\n${marker}:end\\n'`,
  ].join('; ');
  const file = shell ? options.rishPath ?? process.env.PHONECTL_RISH ?? path.join(os.homedir(),'rish') : options.argv[0]!;
  // rish reads stdout/stderr concurrently. Build one bounded receipt off-channel,
  // then use one writer; merging JS callbacks cannot reconstruct split pipe order.
  const buffered = command.replace('d=$(/system/bin/mktemp -d /data/local/tmp/phonectl.XXXXXXXXXX) || exit 125', ':')
    .replace('trap \'/system/bin/rm -rf -- "$d"\' EXIT', ':');
  const integrity = `printf '${marker}:integrity:%s:%s:%s:%s\\n' "$(/system/bin/wc -c <\"$d/out\" | /system/bin/tr -d ' ')" "$(/system/bin/wc -c <\"$d/err\" | /system/bin/tr -d ' ')" "$(/system/bin/sha256sum \"$d/out\" | /system/bin/cut -d ' ' -f 1)" "$(/system/bin/sha256sum \"$d/err\" | /system/bin/cut -d ' ' -f 1)"`;
  const receiptCommand = `umask 077; d=$(/system/bin/mktemp -d /data/local/tmp/phonectl.XXXXXXXXXX) || exit 125; trap '/system/bin/rm -rf -- "$d"' EXIT; ( ${buffered}; ${integrity}; ) >"$d/frame"; /system/bin/cat "$d/frame"`;
  const args = shell ? ['-c', `{ ${receiptCommand}; } 2>&1`] : options.argv.slice(1);
  // Android rish's non-PTY reader paths can reorder large byte chunks even when
  // the remote command writes one receipt. One PTY gives an ordered stream.
  // script records nothing (/dev/null), disables echo, and runs quoted argv.
  const pty = shell && process.platform === 'android';
  const executable = pty ? path.join(process.env.PREFIX ?? '/data/data/com.termux/files/usr', 'bin/script') : file;
  const spawnArgs = pty ? ['-q', '-e', '-E', 'never', '-c', 'exec ' + [file, ...args].map(quote).join(' '), '/dev/null'] : args;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, spawnArgs, { shell:false, stdio:['ignore','pipe','pipe'], env:{...process.env, ...(shell ? {RISH_APPLICATION_ID:'com.termux'} : {}), ...(pty ? {SHELL:'/system/bin/sh'} : {})} });
    const out: Buffer[] = [], err: Buffer[] = []; let bytes=0, settled=false;
    const wireLimit=shell?limit*3+8192:limit;
    const clear=()=>{clearTimeout(timer); child.stdout.destroy(); child.stderr.destroy();child.unref();};
    const fail=(e: PhoneError)=>{if(!settled){settled=true;clear();reject(e);}};
    const result=(exitCode:number|null,signal:string|null,timedOut:boolean)=>{
      if(settled)return;
      let stdout=Buffer.concat(out).toString('utf8'),stderr=Buffer.concat(err).toString('utf8');
      // Only the ASCII envelope sees terminal CRLF; encoded command bytes remain
      // untouched and must still pass strict length/hash/UTF-8 checks.
      if(pty)stdout=stdout.replace(/\r\n/g,'\n');
      let verified=false;
      if(shell){
        try {
          const decoded=decodeRishReceipt(stdout,marker,limit);
          verified=true;exitCode=decoded.exitCode;stdout=decoded.stdout;stderr=decoded.stderr;
          timedOut=timedOut||exitCode===124||exitCode===137;
        } catch(error) {
          if(!timedOut){fail(error instanceof PhoneError?error:new PhoneError('RESULT_CORRUPT','Invalid receipt'));return;}
          verified=stdout.includes(marker+':verified');stdout='';stderr='';exitCode=null;
        }
      }
      settled=true;clear();resolve({backend:options.as,identity:{uid:shell?(verified?2000:null):process.getuid?.()??null,verified:shell?verified:process.getuid!==undefined},exitCode,signal,stdout,stderr,timedOut,completion:timedOut?'unconfirmed':'exited'});
    };
    const timer=setTimeout(()=>{child.kill('SIGKILL');result(null,'SIGKILL',true);},timeoutMs);
    const append=(target:Buffer[],chunk:Buffer)=>{bytes+=chunk.length;if(bytes>wireLimit){child.kill('SIGKILL');fail(new PhoneError('OUTPUT_LIMIT','Command output exceeded limit; descendants may still be running'));}else target.push(chunk);};
    child.stdout.on('data',b=>append(out,b));child.stderr.on('data',b=>append(shell?out:err,b));
    child.once('error',e=>fail(new PhoneError(pty?'RISH_TRANSPORT_UNAVAILABLE':shell?'SHIZUKU_UNAVAILABLE':'COMMAND_UNAVAILABLE',pty?'Required Termux util-linux script PTY transport unavailable; install/repair it manually, no pipe fallback.':e.message,pty?{stage:'transport',requestId:marker,identity:{uid:null,verified:false},retryable:false,nextStep:'Verify $PREFIX/bin/script (util-linux) supports -q -e -E never -c; no automatic install or permission changes.'}:undefined)));
    child.once('close',(code,signal)=>result(code,signal,false));
  });
}
