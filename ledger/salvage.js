import { canonical, demand, key, sha256, shape, validHex, VisitFault } from '../lib/contract.js';
import { validateSituation } from '../native/collection.js';
import { auditTape } from '../review/findings.js';
import { auditPartialTape } from '../review/partial.js';
import { BYTE_LIMIT, readTape } from '../wire/reader.js';
import { salvageTape } from '../wire/salvage.js';
import { RECORD_SIZE } from '../wire/record.js';

export const SALVAGE_VERSION = 'visit-witness/salvage-1';
const BASE64_LIMIT = Math.ceil(BYTE_LIMIT / 3) * 4;
const MAX_ARCHIVE = 3_145_728;
const damageModes = new Set(['corrupt', 'erase', 'gap']);

function readRaw(raw, label) {
  demand(typeof raw === 'string' && raw.length > 0 && raw.length <= BASE64_LIMIT && raw.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(raw), 'ARCHIVE', 'Invalid binary tape encoding: ' + label);
  const decoded = Buffer.from(raw, 'base64');
  demand(decoded.length <= BYTE_LIMIT && decoded.toString('base64') === raw,
    'ARCHIVE', 'Non-canonical binary tape: ' + label);
  return decoded;
}

// Damage is applied to a copy of the verified collection tape. The descriptor
// must reproduce the exact damaged bytes from the intact bytes, so the
// provenance chain between the two tapes is itself checkable.
export function applyDamage(raw, descriptor) {
  demand(Buffer.isBuffer(raw), 'ARCHIVE', 'Raw tape required');
  const fields = descriptor.mode === 'corrupt' && descriptor.byte !== undefined
    ? ['mode', 'frame', 'byte'] : ['mode', 'frame'];
  shape(descriptor, fields, 'damage descriptor');
  demand(damageModes.has(descriptor.mode), 'INPUT', 'Unknown damage mode');
  const frame = descriptor.frame;
  demand(Number.isSafeInteger(frame) && frame >= 1 && frame * RECORD_SIZE <= raw.length,
    'INPUT', 'Damage target frame is outside the tape');
  const offset = (frame - 1) * RECORD_SIZE;
  if (descriptor.mode === 'gap') return Buffer.concat([raw.subarray(0, offset), raw.subarray(offset + RECORD_SIZE)]);
  const output = Buffer.from(raw);
  if (descriptor.mode === 'erase') output.fill(0, offset, offset + RECORD_SIZE);
  else {
    const byte = descriptor.byte ?? 20;
    demand(Number.isSafeInteger(byte) && byte >= 0 && byte < RECORD_SIZE, 'INPUT', 'Invalid damage byte');
    output[offset + byte] ^= 1;
  }
  return output;
}

export function defaultTargetFrame(tape) {
  const terminal = tape.records.filter(({ actor }) => actor === 'terminal');
  demand(terminal.length > 0, 'INPUT', 'No terminal frame is available to damage');
  const highestVisit = Math.max(...terminal.map(({ visit }) => visit));
  return terminal.filter((event) => event.visit === highestVisit).at(-1).frame;
}

function originOf(artifact) {
  return { kind: 'commissioned-elf', elfSha256: artifact.sha256, buildId: artifact.buildId };
}

export function prepareSalvage(options) {
  const { id, situation, artifact, run, damage, recordedAt = new Date().toISOString() } = options;
  key(id);
  validateSituation(situation);
  demand(typeof recordedAt === 'string', 'ARCHIVE', 'Invalid evidence clock');
  const origin = originOf(artifact);
  const intactTape = readTape(run.raw);
  const descriptor = { mode: damage?.mode ?? 'corrupt', frame: damage?.frame ?? defaultTargetFrame(intactTape) };
  if (descriptor.mode === 'corrupt' && damage?.byte !== undefined) descriptor.byte = damage.byte;
  const damaged = applyDamage(run.raw, descriptor);
  const partialTape = salvageTape(damaged);
  demand(partialTape.defects.length > 0, 'REVIEW', 'Damage did not produce a verifiable defect');
  const review = auditPartialTape(partialTape);
  return {
    format: SALVAGE_VERSION,
    id,
    situation,
    recordedAt,
    origin,
    capture: run.capture,
    damage: descriptor,
    intactTapeBase64: run.raw.toString('base64'),
    intactTapeSha256: sha256(run.raw),
    tapeBase64: damaged.toString('base64'),
    tapeSha256: sha256(damaged),
    review,
    baselineReview: auditTape(intactTape),
  };
}

export function verifySalvage(body, expectedId) {
  shape(body, ['format', 'id', 'situation', 'recordedAt', 'origin', 'capture', 'damage',
    'intactTapeBase64', 'intactTapeSha256', 'tapeBase64', 'tapeSha256', 'review', 'baselineReview'],
    'salvage body');
  demand(body.format === SALVAGE_VERSION && body.id === key(expectedId), 'ARCHIVE', 'Salvage identity mismatch');
  validateSituation(body.situation);
  shape(body.origin, ['kind', 'elfSha256', 'buildId'], 'executable origin');
  demand(body.origin.kind === 'commissioned-elf', 'ARCHIVE', 'Unknown tape origin');
  validHex(body.origin.elfSha256, 64, 'executable digest');
  validHex(body.origin.buildId, 40, 'executable build ID');
  const intact = readRaw(body.intactTapeBase64, 'intact tape');
  validHex(body.intactTapeSha256, 64, 'intact tape digest');
  demand(body.intactTapeSha256 === sha256(intact), 'ARCHIVE', 'Intact tape digest mismatch');
  const damaged = readRaw(body.tapeBase64, 'damaged tape');
  validHex(body.tapeSha256, 64, 'damaged tape digest');
  demand(body.tapeSha256 === sha256(damaged), 'ARCHIVE', 'Damaged tape digest mismatch');
  // The damage descriptor must explain every damaged byte from the intact tape.
  demand(applyDamage(intact, body.damage).equals(damaged), 'ARCHIVE', 'Damage descriptor does not reproduce the tape');
  const intactTape = readTape(intact);
  demand(canonical(auditTape(intactTape)) === canonical(body.baselineReview),
    'ARCHIVE', 'Recorded baseline findings disagree with the intact tape');
  const partialTape = salvageTape(damaged);
  demand(canonical(auditPartialTape(partialTape)) === canonical(body.review),
    'ARCHIVE', 'Recorded partial findings disagree with the salvaged tape');
  shape(body.capture, ['exitCode', 'wallMs', 'size'], 'collection receipt');
  demand(body.capture.exitCode === 0 && body.capture.size === intact.length,
    'ARCHIVE', 'Invalid collection receipt');
  return { body, tape: partialTape, intactTape };
}

export function encodeSalvage(body) {
  verifySalvage(body, body.id);
  const text = canonical({ digest: sha256(canonical(body)), body }) + '\n';
  demand(Buffer.byteLength(text) <= MAX_ARCHIVE, 'ARCHIVE', 'Salvage exceeds storage budget');
  return text;
}

export function decodeSalvage(text, id) {
  demand(typeof text === 'string' && Buffer.byteLength(text) <= MAX_ARCHIVE,
    'ARCHIVE', 'Salvage exceeds storage budget');
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch (error) {
    throw new VisitFault('ARCHIVE', 'Salvage is not complete JSON', { cause: error });
  }
  shape(envelope, ['body', 'digest'], 'salvage envelope');
  validHex(envelope.digest, 64, 'archive digest');
  demand(envelope.digest === sha256(canonical(envelope.body)), 'ARCHIVE', 'Archive digest mismatch');
  return verifySalvage(envelope.body, id);
}
