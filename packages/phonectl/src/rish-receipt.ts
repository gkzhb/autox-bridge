import { createHash } from 'node:crypto';
import { PhoneError } from './index.js';

/** Strict receipt decoder. v2 adds byte counts + SHA256; legacy framed test/backends remain readable. */
export function decodeRishReceipt(wire: string, marker: string, maxBytes: number) {
  const metrics:Record<string,unknown>={requestId:marker,wireBytes:Buffer.byteLength(wire),captureLimitBytes:maxBytes,transportLimitBytes:maxBytes*3+8192,transportLimitReached:Buffer.byteLength(wire)>=maxBytes*3+8192,incomplete:false};
  const verified = wire.includes(`${marker}:verified\n`) || wire.includes(`${marker}:verified:v2\n`);
  const details = (stage: string, retryable = true) => ({ stage, identity: { uid: verified ? 2000 : null, verified }, retryable,
    nextStep: verified ? 'Check rish receipt transport; do not repeat an operation whose completion is unknown.' : 'Check existing Shizuku/rish authorization and availability manually; no automatic permission changes.', completion: 'unconfirmed',...metrics });
  if (wire.includes(`${marker}:mismatch:`)) throw new PhoneError('IDENTITY_MISMATCH', 'rish did not execute as Android shell uid=2000', details('identity', false));
  if (!verified) throw new PhoneError('SHIZUKU_UNAVAILABLE', 'rish did not confirm shell identity', details('identity'));
  const frame = new RegExp(`${marker}:result:(\\d+)\\n([A-Za-z0-9+/=\\s]*)\\n${marker}:stderr\\n([A-Za-z0-9+/=\\s]*)\\n${marker}:end\\n`).exec(wire);
  if (!frame) {metrics.incomplete=true; throw new PhoneError('RESULT_UNCONFIRMED', 'rish receipt is incomplete or malformed; command completion unknown', details('receipt'));}
  const exitCode = Number(frame[1]);
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new PhoneError('RESULT_CORRUPT', 'Invalid receipt exit status', details('receipt'));
  metrics.encodedBytes=[frame[2],frame[3]].map(value=>value.replace(/\s/g,'').length);
  const buffers = [frame[2], frame[3]].map((value,index) => {
    metrics.check='base64';metrics.stream=index===0?'stdout':'stderr';
    const encoded = value.replace(/\s/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new PhoneError('RESULT_CORRUPT', 'Invalid base64 receipt data', details('decode',false));
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw new PhoneError('RESULT_CORRUPT', 'Noncanonical base64 receipt', details('decode',false));
    return bytes;
  });
  metrics.actualBytes=buffers.map(b=>b.length);metrics.captureLimitReached=buffers.some(b=>b.length>maxBytes);
  if (buffers[0].length + buffers[1].length > maxBytes) throw new PhoneError('OUTPUT_LIMIT', 'Decoded command output exceeded limit', details('decode', false));
  if (wire.includes(`${marker}:verified:v2\n`)) {
    const integrity = new RegExp(`${marker}:integrity:(\\d+):(\\d+):([a-f0-9]{64}):([a-f0-9]{64})\\n`).exec(wire);
    if (!integrity) {metrics.incomplete=true;metrics.check='integrity-record';throw new PhoneError('RESULT_UNCONFIRMED', 'Missing receipt integrity record', details('receipt',false));}
    metrics.expectedBytes=[Number(integrity[1]),Number(integrity[2])];
    metrics.lengthMatches=buffers.map((bytes,index)=>bytes.length===Number(integrity[index+1]));
    metrics.hashMatches=buffers.map((bytes,index)=>createHash('sha256').update(bytes).digest('hex')===integrity[index+3]);
    if ((metrics.lengthMatches as boolean[]).includes(false)||(metrics.hashMatches as boolean[]).includes(false)) {metrics.check=(metrics.lengthMatches as boolean[]).includes(false)?'length':'hash';metrics.incomplete=(metrics.lengthMatches as boolean[]).includes(false);throw new PhoneError('RESULT_CORRUPT', 'Receipt byte count/checksum mismatch', details('decode',false));}
  }
  metrics.check='encoding';
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    metrics.stream='stdout';const stdout=decoder.decode(buffers[0]);
    metrics.stream='stderr';const stderr=decoder.decode(buffers[1]);
    return { exitCode, stdout, stderr, identity: { uid: 2000, verified: true } };
  } catch { throw new PhoneError('RESULT_CORRUPT', 'Command output is not complete UTF-8 text; binary output is unsupported', details('decode', false)); }
}
