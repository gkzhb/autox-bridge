import {execute,status,PhoneError,runScript,scriptStatus} from 'phonectl';
import type {ScriptOptions,ScriptResult,ScriptEngine} from 'phonectl';
const scriptOptions:ScriptOptions={engine:'node',script:'import fs from \"node:fs\"; await Promise.resolve();'};
const scriptResult:Promise<ScriptResult>=runScript(scriptOptions);
const engine:ScriptEngine='rhino';
// @ts-expect-error exactly one input is required
runScript({engine:'rhino'});
// @ts-expect-error cannot mix source modes
runScript({file:'task.js',script:'x'});
// @ts-expect-error unsupported native engine
runScript({engine:'v8',script:'x'});
void [scriptResult,scriptStatus,engine];
import type {ExecResult,ExecOptions,StatusOptions} from 'phonectl';
const opts:ExecOptions={as:'termux',argv:['id']};
const result:Promise<ExecResult>=execute(opts);
const statusOpts:StatusOptions={};
const observed=status(statusOpts);
// @ts-expect-error no implicit root identity
execute({as:'root',argv:['id']});
// @ts-expect-error argv is mandatory
execute({as:'termux'});
const automatic:ExecOptions={as:'shell',backend:'auto',argv:['id']};
const explicitRish:ExecOptions={as:'shell',backend:'rish',argv:['id']};
const legacyHttp:ExecOptions={as:'shell',backend:'autox-http',argv:['id']};
function actualBackend(r:ExecResult){const backend:ExecResult['backend']=r.backend;const reason:string|undefined=r.fallback?.reason;return [backend,reason];}
void [result,observed,PhoneError,automatic,explicitRish,legacyHttp,actualBackend];
import {screenState,uiHierarchy,inputAction} from 'phonectl';
import type {ControlOptions,InputAction,ScreenState} from 'phonectl';
const controlOptions:ControlOptions={backend:'rish',timeoutMs:5000};
const screen:Promise<ScreenState>=screenState(controlOptions);
const tap:InputAction={action:'tap',x:1,y:2};
inputAction(tap,controlOptions);
// @ts-expect-error structured controls never request Termux identity
screenState({backend:'termux'});
// @ts-expect-error power/unlock keys are not part of safe structured controls
inputAction({action:'key',key:'power'});
void [screen,uiHierarchy];
