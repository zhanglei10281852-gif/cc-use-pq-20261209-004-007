import { demand, int, sha256 } from '../lib/contract.js';
import { MAX_FRAMES, RECORD_SIZE } from './record.js';

function recordsByPhysicalFrame(tape) {
  const records = new Map(tape.records.map((record) => [record.frame, record]));
  records.set(tape.end.frame, tape.end);
  for (const duplicate of tape.duplicates) {
    const first = records.get(duplicate.originalFrame);
    demand(first, 'WIRE', 'A redelivery has no original');
    records.set(duplicate.frame, { ...first, original: first.frame, frame: duplicate.frame });
  }
  return records;
}

function rangeFor(tape, first, last) {
  int(first, 1, MAX_FRAMES, 'first frame');
  int(last, first, MAX_FRAMES, 'last frame');
  demand(last <= tape.physicalFrames, 'INPUT', 'Tape does not contain all selected frames');
  const count = last - first + 1;
  return { first, last, count, offset: (first - 1) * RECORD_SIZE, length: count * RECORD_SIZE };
}

function inventory(entries, first, last, damagedFrames = new Set()) {
  const result = [];
  for (let frame = first; frame <= last; frame++) {
    const record = entries.get(frame);
    if (!record) {
      result.push({ frame, actor: null, sequence: null, visit: null, kind: null, original: null,
        damaged: damagedFrames.has(frame) });
      continue;
    }
    result.push({ frame, actor: record.actor, sequence: record.sequence, visit: record.visit,
      kind: record.kind, original: record.original ?? frame, damaged: damagedFrames.has(frame) });
  }
  return result;
}

export function extractFrames(body, tape, { first, last = first }) {
  const extent = rangeFor(tape, first, last);
  const partial = body.review.mode === 'partial-evidence';
  const raw = Buffer.from(body.tapeBase64, 'base64');
  const bytes = raw.subarray(extent.offset, extent.offset + extent.length);
  const records = recordsByPhysicalFrame(tape);
  const damagedFrames = partial ? new Set(body.review.defects
    .filter(({ frame }) => frame !== null)
    .map(({ frame }) => frame)) : new Set();
  const result = {
    id: body.id,
    format: partial ? 'visit-witness/salvage-frames-1' : 'visit-witness/physical-frames-1',
    source: { buildId: body.origin.buildId, tapeSha256: body.tapeSha256, frameCount: tape.physicalFrames },
    extent,
    view: extent.count === tape.physicalFrames ? 'entire-tape' : 'fragment',
    sha256: sha256(bytes),
    base64: bytes.toString('base64'),
    records: inventory(records, first, last, damagedFrames),
  };
  if (partial) {
    result.defects = body.review.defects
      .filter(({ frame }) => frame !== null && frame >= first && frame <= last)
      .map(({ frame, kind, scope, visit, qualification, cannotConfirm }) =>
        ({ frame, kind, scope, visit, qualification, cannotConfirm }));
    result.damagedFrames = [...damagedFrames].filter((frame) => frame >= first && frame <= last).sort((a, b) => a - b);
    if (body.intactTapeSha256) {
      const intact = Buffer.from(body.intactTapeBase64, 'base64');
      const intactBytes = intact.subarray(extent.offset, extent.offset + extent.length);
      result.intactReference = {
        intactTapeSha256: body.intactTapeSha256,
        bytesMatchIntact: intactBytes.equals(bytes),
      };
    }
  }
  return result;
}
