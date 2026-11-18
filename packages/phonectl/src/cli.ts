import { Command, Option } from 'commander';
import path from 'node:path';
import { execute, installAutoX, installHttp, PhoneError, status, runScript, scriptStatus } from './index.js';
import type { ExecOptions, ExecResult } from './index.js';

type Selection={as:'termux'|'shell';backend?:ExecOptions['backend']};
const selected=(opts:Selection):Selection=>({as:opts.as,backend:opts.backend??(opts.as==='shell'?'auto':undefined)});
const integer=(s:string)=>{const n=Number(s);if(!Number.isSafeInteger(n)||n<1)throw new PhoneError('INVALID_ARGUMENT','Expected positive integer milliseconds');return n;};
export async function main(argv=process.argv):Promise<void> {
  const delimiter=argv.indexOf('--',2);
  const json=argv.slice(2,delimiter<0?undefined:delimiter).includes('--json');
  const program=new Command().name('phonectl').description('Termux-local phone control; HTTP-first Shizuku shell, explicit rish or Termux').version('0.1.0').option('--json','Single structured JSON result on stdout; diagnostics on stderr');
  program.exitOverride().configureOutput({writeErr:()=>{}});
  const output=(result:unknown)=>console.log(JSON.stringify({ok:true,result},null,json?undefined:2));
  const done=(r:ExecResult)=>{if(json)output(r);else{process.stdout.write(r.stdout);process.stderr.write(r.stderr);}process.exitCode=r.timedOut?124:r.exitCode??1;};
  program.command('mcp').description('Independent phonectl MCP Streamable HTTP; no bridge. Control timeoutMs is one whole-operation budget (default 10s), not per step; timeout does not confirm cancellation.')
    .option('--host <ip>', 'Numeric bind IP; non-loopback requires PHONECTL_MCP_TOKEN', '127.0.0.1')
    .option('--port <port>', 'MCP port (0 chooses temporary)', (value:string)=>{const n=Number(value);if(!/^\d+$/.test(value)||!Number.isInteger(n)||n>65535)throw new PhoneError('INVALID_ARGUMENT','Port must be 0..65535');return n;},9320)
    .addOption(new Option('--mcp-token <token>','Prefer PHONECTL_MCP_TOKEN; full trusted-client phone control').default(process.env.PHONECTL_MCP_TOKEN??'','[redacted]'))
    .action(async(opts:{host:string;port:number;mcpToken:string})=>{
      const {startPhoneMcpHttp}=await import('./mcp-http.js');
      const server=await startPhoneMcpHttp(opts);
      let finish!:()=>void;const stopped=new Promise<void>(resolve=>{finish=resolve;});
      const stop=()=>{void server.stop().catch(e=>{console.error(String(e));process.exitCode=1;}).finally(finish);};
      process.once('SIGINT',stop);process.once('SIGTERM',stop);
      try{output({transport:'streamable-http',url:server.url,bindHost:opts.host,stateless:true});
        if(!['127.0.0.1','::1'].includes(opts.host))console.error('WARNING: Full phone/Termux control over HTTP. Trusted LAN/VPN or TLS only; use numeric IP URL and independent PHONECTL_MCP_TOKEN.');
        await stopped;
      }finally{await server.stop();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
    });
  const scripts=program.command('script').description('Run native AutoX JavaScript, independent of Shizuku');
  scripts.command('run').description('Run a single source unchanged; bounded wait, no retries or timeout cancellation').addOption(new Option('--engine <engine>','Native engine; independent of input filename').choices(['rhino','node']).default('rhino')).option('--file <path>','Single UTF-8 regular file, not a project upload').option('--script <text>','Inline JavaScript source').option('--timeout <ms>','Maximum client wait; does not cancel script',integer,30000).option('--no-wait','Return submitted receipt without waiting for completion').action(async(opts:{engine:'rhino'|'node';file?:string;script?:string;timeout:number;wait:boolean})=>{
    if((opts.file!==undefined)===(opts.script!==undefined))throw new PhoneError('INVALID_ARGUMENT','Choose exactly one of --file or --script');
    const source=opts.file===undefined?{script:opts.script!}:{file:opts.file};
    const r=await runScript({engine:opts.engine,...source,timeoutMs:opts.timeout,wait:opts.wait});output(r);process.exitCode=r.state==='failed'?1:r.state==='unknown'?r.timedOut?124:2:0;
  });
  scripts.command('status').description('Read retained detached/timed-out receipt; consume terminal metadata, never rerun').argument('<requestId>').action(async(id:string)=>{const r=await scriptStatus(id);output(r);process.exitCode=r.state==='failed'?1:r.state==='unknown'?2:0;});
  program.command('http-install').description('Install short-lived AutoX .mjs loopback HTTP server; prints path, never API key').option('--lifetime <ms>','Maximum server lifetime',integer,120000).action(async(opts:{lifetime:number})=>output(await installHttp(opts.lifetime)));
  program.command('autox-install').description('Install fixed public AutoX runner and private receiver').action(async()=>output(await installAutoX()));
  program.command('status').description('Read-only environment facts; unobservable backend state is unknown').action(async()=>output(await status()));
  program.command('exec').description('Execute literal argv (requires --); default HTTP-first shell').addOption(new Option('--as <identity>','Execution identity (default shell)').choices(['termux','shell']).default('shell')).addOption(new Option('--backend <backend>','Shell backend (default auto: HTTP then safe rish fallback)').choices(['auto','rish','autox','autox-http'])).option('--timeout <ms>','Command deadline',integer,30000).argument('[argv...]').allowUnknownOption().action(async(args:string[],opts:Selection&{timeout:number})=>{
    if(!argv.includes('--'))throw new PhoneError('INVALID_ARGUMENT','exec requires -- before executable and arguments');
    done(await execute({...selected(opts),argv:args,timeoutMs:opts.timeout}));
  });
  program.command('shell').description('Explicit trusted shell script; default HTTP-first shell').addOption(new Option('--as <identity>','Execution identity (default shell)').choices(['termux','shell']).default('shell')).requiredOption('--script <text>','Shell text to interpret explicitly').addOption(new Option('--backend <backend>','Shell backend (default auto: HTTP then safe rish fallback)').choices(['auto','rish','autox','autox-http'])).option('--timeout <ms>','Command deadline',integer,30000).action(async(opts:Selection&{script:string;timeout:number})=>{
    const file=opts.as==='shell'?'/system/bin/sh':path.join(process.env.PREFIX??'/data/data/com.termux/files/usr','bin/sh');
    const selection=selected(opts);
    done(await execute({...selection,argv:[file,'-c',opts.script],timeoutMs:opts.timeout,...(selection.backend&&selection.backend!=='rish'?{script:opts.script}:{})}));
  });
  try {await program.parseAsync(argv);}catch(error){
    const e=error as {code?:string;message?:string};
    if(e.code==='commander.helpDisplayed'||e.code==='commander.version')return;
    const failure=error instanceof PhoneError?error:new PhoneError(e.code?.startsWith('commander.')?'INVALID_ARGUMENT':'INTERNAL_ERROR',e.message??String(error));
    if(json)console.log(JSON.stringify({ok:false,error:{code:failure.code,message:failure.message,...(failure.details===undefined?{}:{details:failure.details})}}));
    console.error(`${failure.code}: ${failure.message}`);process.exitCode=1;
  }
}
