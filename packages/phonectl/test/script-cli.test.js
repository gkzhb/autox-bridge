import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const bin=new URL('../bin/phonectl.js',import.meta.url).pathname;
async function run(args){try{return {...await exec(process.execPath,[bin,...args],{timeout:15000}),code:0};}catch(e){return {stdout:e.stdout,stderr:e.stderr,code:e.code};}}
test('script run exposes engine and mutually exclusive single-file/inline inputs',async()=>{
 const help=await run(['script','run','--help']);assert.match(help.stdout,/--engine/);assert.match(help.stdout,/--file/);assert.match(help.stdout,/--script/);assert.match(help.stdout,/--no-wait/);
 for(const args of [[],['--engine','v8','--script','x'],['--file','missing','--script','x'],['--script','']]){
  const r=await run(['--json','script','run',...args]);assert.equal(r.code,1);assert.equal(JSON.parse(r.stdout).error.code,'INVALID_ARGUMENT');
 }
});
