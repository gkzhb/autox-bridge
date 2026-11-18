import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { execute, PhoneError } from './index.js';
import type { ExecOptions, ExecResult } from './index.js';

export interface ControlOptions {
  /** Explicit rish by default: no bridge or HTTP pairing is needed. Never auto-start backends. */
  backend?: 'rish' | 'autox-http' | 'autox';
  timeoutMs?: number;
}
export interface ControlRuntime { execute?: (options: ExecOptions) => Promise<ExecResult> }
export interface ScreenState {
  observedAt: string;
  size: { width: number; height: number } | null;
  foreground: string | null;
  locked: boolean | 'unknown';
  awake: boolean | 'unknown';
  backend: ExecResult['backend'];
  notes: string[];
  diagnostics: { stage: string; elapsedMs: number; budgetMs: number; identity: {uid:number|null;verified:boolean}; retryable: boolean; nextStep: string; missingFields: string[] };
}
export type InputAction =
  | { action: 'tap'; x: number; y: number }
  | { action: 'swipe'; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { action: 'text'; text: string }
  | { action: 'key'; key: 'back' | 'home' | 'recents' | 'enter' | 'delete' };

function invalid(message: string): never { throw new PhoneError('INVALID_ARGUMENT', message); }
function options(input: ControlOptions): Required<ControlOptions> {
  const backend = input.backend ?? 'rish', timeoutMs = input.timeoutMs ?? 10000;
  if (!['rish', 'autox-http', 'autox'].includes(backend) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) invalid('Control backend must be rish/autox-http/autox; timeoutMs 1..60000');
  return { backend, timeoutMs };
}
interface Budget { started:number; deadline:number; ms:number; identity:{uid:number|null;verified:boolean} }
function budget(input:ControlOptions):Budget { const ms=options(input).timeoutMs,started=performance.now();return {started,deadline:started+ms,ms,identity:{uid:null,verified:false}}; }
function diagnostic(b:Budget,stage:string,identity=b.identity,retryable=false,nextStep='Re-observe only after checking the reported stage; do not repeat uncertain actions automatically.') {
  return {stage,elapsedMs:Math.round(performance.now()-b.started),budgetMs:b.ms,identity,retryable,nextStep,cancellation:'unconfirmed'};
}
/** Whitelisted technical phrases only: arbitrary stderr can contain private UI text or secrets. */
function stderrDiagnostic(stderr:string) {
  const safe=stderr.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/[\x00-\x1f\x7f-\x9f]/g,' ');
  const patterns=[/UI XML exceeds output limit/gi,/File size limit exceeded/gi,/Permission denied/gi,/SecurityException/gi,/not found/gi,/No such file or directory/gi,/Unknown (?:option|command)/gi,/unsupported/gi,/could not get idle state/gi,/could not get root node/gi,/UiAutomation[^\s]*\s+(?:already|not)\s+(?:connected|registered)/gi,/timed? out/gi];
  const phrases=[...new Set(patterns.flatMap(pattern=>safe.match(pattern)??[]))];
  const preview=phrases.join('; ')|| (stderr?'[unrecognized stderr redacted]':'');
  return {stderrPreview:preview.slice(0,256),stderrPreviewTruncated:preview.length>256||Buffer.byteLength(stderr)>512,stderrRedacted:!!stderr&&preview!==safe.trim()};
}
async function command(argv: string[], input: ControlOptions, runtime: ControlRuntime, b:Budget, stage:string, maxOutputBytes = 16384): Promise<ExecResult> {
  const opt = options(input);
  if (opt.backend === 'autox-http' && maxOutputBytes > 16384) maxOutputBytes = 16384;
  const remaining=Math.floor(b.deadline-performance.now());
  if(remaining<1)throw new PhoneError('CONTROL_TIMEOUT','Control end-to-end deadline exceeded',diagnostic(b,stage));
  let timer:ReturnType<typeof setTimeout>|undefined;
  let result:ExecResult;
  try {
    result=await Promise.race([(runtime.execute??execute)({as:'shell',...opt,timeoutMs:remaining,argv,maxOutputBytes}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new PhoneError('CONTROL_TIMEOUT','Control end-to-end deadline exceeded; underlying completion unknown',diagnostic(b,stage))),remaining);})]);
  } catch(error) {
    if(error instanceof PhoneError&&error.code==='CONTROL_TIMEOUT')throw error;
    const e=error instanceof PhoneError?error:undefined;
    const details=e?.details as {identity?:{uid:number|null;verified:boolean};stage?:string;[key:string]:unknown}|undefined;
    const receipt:Record<string,unknown>={};
    for(const key of ['requestId','wireBytes','captureLimitBytes','transportLimitBytes','transportLimitReached','captureLimitReached','incomplete','expectedBytes','actualBytes','lengthMatches','hashMatches','check','stream','encodedBytes'])if(details?.[key]!==undefined)receipt[key]=details[key];
    throw new PhoneError(e?.code??'CONTROL_UNCONFIRMED',e?.message??'Control backend failed',{...diagnostic(b,details?.stage??stage,details?.identity,false,e?.code==='SHIZUKU_UNAVAILABLE'?'Check existing rish/Shizuku service and authorization manually; no automatic grant/restart.':'Check receipt transport/encoding or backend command support; do not retry uncertain side effects.'),...receipt});
  } finally {clearTimeout(timer);}
  b.identity=result.identity;
  const info=()=>({...diagnostic(b,stage,result.identity),exitCode:result.exitCode,stdoutBytes:Buffer.byteLength(result.stdout),stderrBytes:Buffer.byteLength(result.stderr),...stderrDiagnostic(result.stderr)});
  if(performance.now()>b.deadline||result.timedOut)throw new PhoneError('CONTROL_TIMEOUT','Control deadline exceeded; cancellation unconfirmed',info());
  if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > maxOutputBytes) throw new PhoneError('OUTPUT_LIMIT', 'Control output exceeds bound',info());
  if (!result.identity.verified || result.identity.uid !== 2000) throw new PhoneError('IDENTITY_MISMATCH', 'Control requires verified Android shell UID2000',info());
  if (result.completion !== 'exited') throw new PhoneError('CONTROL_UNCONFIRMED', 'Control command completion unknown; never automatically retry',info());
  if (result.exitCode !== 0) {
    const preview=stderrDiagnostic(result.stderr).stderrPreview;
    const code=stage==='hierarchy'?(/UI XML exceeds output limit/.test(preview)?'OUTPUT_LIMIT':result.exitCode===127||/not found|No such file/.test(preview)?'UI_TOOL_UNAVAILABLE':/Permission denied|SecurityException/.test(preview)?'UI_PERMISSION_DENIED':/Unknown option|Unknown command|unsupported/i.test(preview)?'UI_UNSUPPORTED':'CONTROL_FAILED'):'CONTROL_FAILED';
    const nextStep=code==='OUTPUT_LIMIT'?'UI XML exceeds the bounded result size; no partial XML is returned. Use a supported smaller hierarchy or explicitly review output limits.':code==='UI_TOOL_UNAVAILABLE'?'Confirm Android uiautomator is installed and executable; no automatic installation.':code==='UI_PERMISSION_DENIED'?'Ask user to inspect existing accessibility/automation authorization; do not grant or stop services automatically.':code==='UI_UNSUPPORTED'?'Check this Android uiautomator command/options compatibility; no blind fallback.':/File size limit/.test(preview)?'Check inherited runtime file limits separately from output capture bounds.':'Check Android command/field support and the redacted stderr preview; no automatic permission changes.';
    throw new PhoneError(code,'Android read/input command exited nonzero; not evidence of denied authorization by itself',{...info(),nextStep});
  }
  return result;
}

/** Bounded read-only command output; no wake, permission request or backend startup. */
export async function screenState(input: ControlOptions = {}, runtime: ControlRuntime = {}): Promise<ScreenState> {
  return observeScreen(input,runtime,budget(input));
}
async function observeScreen(input:ControlOptions,runtime:ControlRuntime,b:Budget):Promise<ScreenState> {
  // Android12 on this device exposes showing/mAwake in the complete window dump,
  // not the previous policy/windows subcommands. grep no-match is not permission denial.
  // Filter while streaming: a full dumpsys file can exceed execute's inherited
  // file-size limit even though selected fields are tiny. pipefail keeps real
  // producer failures, while sed no-match succeeds and becomes parse/unknown.
  const script = `set -e; set -o pipefail; /system/bin/wm size; /system/bin/dumpsys window | /system/bin/sed -n -E '/mShowingLockscreen=|isStatusBarKeyguard=|isKeyguardShowing=|^[[:space:]]*showing=|mAwake=|mScreenOnFully=|mCurrentFocus=|mFocusedApp=/p'`;
  const result = await command(['/system/bin/sh', '-c', script], input, runtime,b,'screen');
  const sizes = [...result.stdout.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)];
  const size = sizes.at(-1);
  const bools = (regex: RegExp): boolean | 'unknown' => {
    const values = [...result.stdout.matchAll(regex)].map(match => match[1]);
    return values.length && values.every(value => value === values[0]) ? values[0] === 'true' : 'unknown';
  };
  const locked=bools(/(?:mShowingLockscreen|isStatusBarKeyguard|isKeyguardShowing|\bshowing)=(true|false)/g);
  const awake=bools(/mAwake=/.test(result.stdout)?/mAwake=(true|false)/g:/mScreenOnFully=(true|false)/g);
  const missingFields=[...(!size?['size']:[]),...(locked==='unknown'?['locked']:[]),...(awake==='unknown'?['awake']:[])];
  return { observedAt: new Date().toISOString(), size: size ? { width: Number(size[1]), height: Number(size[2]) } : null,
    foreground: /mCurrentFocus=([^\r\n]+)/.exec(result.stdout)?.[1].trim() ?? /mFocusedApp=([^\r\n]+)/.exec(result.stdout)?.[1].trim() ?? null,
    locked, awake, backend: result.backend,
    notes: ['Snapshot only; display size may be unrotated. UI/foreground can change immediately.', 'Unknown/locked/asleep preflight blocks structured input; no wake/unlock.'],
    diagnostics:{...diagnostic(b,missingFields.length?'parse':'complete',result.identity,true,missingFields.length?'Missing or conflicting Android fields remain unknown; inspect device-version field support, not permissions alone.':'Snapshot complete; locked/asleep is a device state, not a transport or authorization failure.'),missingFields} };
}

/** Dump only the current accessibility hierarchy. Secure/unsupported windows may be absent. */
export async function uiHierarchy(input: ControlOptions = {}, runtime: ControlRuntime = {}) {
  const b=budget(input);
  const screen = await observeScreen(input, runtime,b);
  if (screen.locked !== false || screen.awake !== true) throw new PhoneError('SCREEN_UNAVAILABLE', 'Hierarchy requires observed unlocked, awake screen; no automatic wake/unlock', {...diagnostic(b,'preflight',screen.diagnostics.identity),locked:screen.locked,awake:screen.awake,nextStep:'If locked/asleep, ask the user to prepare the screen manually; unknown fields require diagnostic review.'});
  const marker = `phonectl-ui-${randomUUID()}`;
  const xmlLimit=options(input).backend==='autox-http'?16384:262144;
  const script = `set -e; umask 077; d=$(/system/bin/mktemp -d /data/local/tmp/${marker}.XXXXXXXX) || exit 1; trap '/system/bin/rm -rf -- "$d"' EXIT; /system/bin/uiautomator dump "$d/ui.xml" >/dev/null; n=$(/system/bin/wc -c <"$d/ui.xml"); if [ "$n" -gt ${xmlLimit} ]; then printf 'UI XML exceeds output limit\\n' >&2; exit 120; fi; /system/bin/cat "$d/ui.xml"`;
  const result = await command(['/system/bin/sh', '-c', script], input, runtime,b,'hierarchy', 262144);
  const start = result.stdout.indexOf('<?xml');
  const xml = start >= 0 ? result.stdout.slice(start).trim() : result.stdout.trim();
  if (!xml.startsWith('<?xml') || !xml.includes('<hierarchy') || !xml.endsWith('</hierarchy>')) throw new PhoneError('UI_UNAVAILABLE', 'No complete XML hierarchy; permission/UI/backend may be unavailable',diagnostic(b,'parse',result.identity,false,'Check uiautomator/window support; no automatic authorization or retry.'));
  return { screen, xml, bytes: Buffer.byteLength(xml), backend: result.backend, note: 'Untrusted potentially sensitive UI text. This is not a screenshot or a persistent node handle.' };
}

/** First-class bounded input, shared by CLI/MCP. No arbitrary keycodes, wake, PIN, unlock or retries. */
export async function inputAction(action: InputAction, input: ControlOptions = {}, runtime: ControlRuntime = {}) {
  const coord = (value: number) => { if (!Number.isSafeInteger(value) || value < 0 || value > 32767) invalid('Coordinates must be integers 0..32767'); return String(value); };
  let argv: string[];
  switch (action.action) {
    case 'tap': argv = ['tap', coord(action.x), coord(action.y)]; break;
    case 'swipe': {
      const duration = action.durationMs ?? 300;
      if (!Number.isSafeInteger(duration) || duration < 1 || duration > 5000) invalid('Swipe durationMs must be 1..5000');
      argv = ['swipe', coord(action.x1), coord(action.y1), coord(action.x2), coord(action.y2), String(duration)]; break;
    }
    case 'text':
      if (typeof action.text !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(action.text) || action.text.includes('%')) invalid('input text supports 1..512 printable ASCII characters without %; Unicode requires an authorized native script/IME');
      argv = ['text', action.text.replaceAll(' ', '%s')]; break;
    case 'key': {
      const keys = { back: '4', home: '3', recents: '187', enter: '66', delete: '67' };
      if (!Object.hasOwn(keys, action.key)) invalid('Unsupported key; no wake/power/unlock keycodes');
      argv = ['keyevent', keys[action.key]]; break;
    }
    default: return invalid('Unknown input action');
  }
  options(input); // Validate before invoking the backend.
  const b=budget(input);
  const before = await observeScreen(input, runtime,b);
  if (before.locked !== false || before.awake !== true) throw new PhoneError('SCREEN_UNAVAILABLE', 'Input requires observed unlocked, awake screen; no automatic unlock/wake', {...diagnostic(b,'preflight',before.diagnostics.identity),locked:before.locked,awake:before.awake,nextStep:'Ask user to prepare the screen manually if appropriate; never bypass a lock.'});
  const result = await command(['/system/bin/input', ...argv], input, runtime,b,'input');
  return { action: action.action, state: 'command_exited' as const, verifiedEffect: false, before, execution: result,
    note: 'Command exited, not proof of intended UI effect. Read screen/UI again; never automatically retry. Lock state can race preflight.' };
}
