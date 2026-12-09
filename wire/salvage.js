import { demand } from '../lib/contract.js';
import { crc32, decodeRecord, MAX_FRAMES, RECORD_SIZE } from './record.js';
import { BYTE_LIMIT } from './reader.js';

const actorCodes = new Map([[1, 'office'], [2, 'terminal'], [3, 'witness']]);
const kindCodes = new Map([
  [1, 'open'], [2, 'grant'], [3, 'revoke'], [4, 'arrive'],
  [5, 'verify'], [6, 'depart'], [7, 'close'], [8, 'end'],
]);

function readHint(raw) {
  return {
    envelopeIntact: raw.subarray(0, 4).toString('latin1') === 'VLOG' && raw[4] === 1 && raw[7] === 0,
    actorCode: raw[6],
    kindCode: raw[5],
    actor: actorCodes.get(raw[6]) ?? null,
    kind: kindCodes.get(raw[5]) ?? null,
    sequence: raw.readUInt32LE(8),
    visit: raw.readUInt32LE(12),
    ticket: raw.readUInt32LE(16),
    tick: raw.readUInt32LE(20),
    detail: raw.readUInt32LE(24),
    storedCrc: raw.readUInt32LE(28),
    computedCrc: crc32(raw.subarray(0, 28)),
    verified: false,
  };
}

function cite(event) {
  return event === undefined ? null : {
    frame: event.frame,
    actor: event.actor,
    sequence: event.sequence,
    kind: event.kind,
    visit: event.visit,
    ticket: event.ticket,
    tick: event.tick,
  };
}

// Tolerant counterpart of readTape. A frame that fails verification never throws
// away the rest of the batch: it is recorded as a defect together with every
// frame that can still be independently decoded.
export function salvageTape(bytes) {
  demand(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= BYTE_LIMIT,
    'BUDGET', 'Tape exceeds evidence budget');
  const records = [];
  const duplicates = [];
  const defects = [];
  const tracks = new Map();
  const trackFor = (actor) => {
    if (!tracks.has(actor)) tracks.set(actor, { next: 1, seen: new Map() });
    return tracks.get(actor);
  };
  let end = null;
  const physicalFrames = Math.floor(bytes.length / RECORD_SIZE);

  for (let frame = 1; frame <= physicalFrames; frame++) {
    const offset = (frame - 1) * RECORD_SIZE;
    const raw = bytes.subarray(offset, offset + RECORD_SIZE);
    let event;
    try {
      event = decodeRecord(raw, frame);
    } catch (error) {
      const hint = readHint(raw);
      const defect = {
        kind: 'corrupt-frame',
        frame,
        offset,
        reason: error.code ?? 'WIRE',
        message: error.message,
        actor: hint.actor,
        hint: hint.envelopeIntact ? hint : null,
      };
      defects.push(defect);
      if (hint.actor && hint.sequence > 0 && hint.sequence <= MAX_FRAMES) {
        const track = trackFor(hint.actor);
        if (hint.sequence !== track.next) {
          defects.push({
            kind: 'sequence-gap',
            actor: hint.actor,
            expectedSequence: track.next,
            observedSequence: hint.sequence,
            revealedAtFrame: frame,
            frame: null,
            identity: null,
          });
        }
        track.next = Math.max(track.next, hint.sequence + 1);
      }
      continue;
    }

    if (end) {
      defects.push({
        kind: 'trailing-frame',
        frame,
        offset,
        reason: 'record received after the terminal end marker',
        actor: event.actor,
        record: cite(event),
      });
      continue;
    }

    const track = trackFor(event.actor);
    if (event.sequence > track.next) {
      for (let sequence = track.next; sequence < event.sequence; sequence++) {
        defects.push({
          kind: 'sequence-gap',
          actor: event.actor,
          expectedSequence: sequence,
          observedSequence: event.sequence,
          revealedAtFrame: frame,
          frame: null,
          identity: null,
        });
      }
    } else if (event.sequence < track.next) {
      const first = track.seen.get(event.sequence);
      if (first && first.raw.equals(raw)) {
        duplicates.push({
          frame, originalFrame: first.frame, actor: event.actor, sequence: event.sequence,
        });
        continue;
      }
      const gap = defects.find((entry) => entry.kind === 'sequence-gap' &&
        entry.actor === event.actor && entry.expectedSequence === event.sequence &&
        entry.resolvedBy === undefined);
      if (gap) {
        gap.resolvedBy = frame;
        track.seen.set(event.sequence, { frame, raw });
        records.push(event);
        continue;
      }
      defects.push({
        kind: first ? 'sequence-conflict' : 'sequence-regression',
        frame,
        offset,
        reason: first ? 'source sequence was reused with different bytes' : 'source sequence regressed',
        actor: event.actor,
        record: cite(event),
      });
      continue;
    }

    track.seen.set(event.sequence, { frame, raw });
    track.next = event.sequence + 1;
    if (event.kind === 'end') end = event;
    else records.push(event);
  }

  if (bytes.length % RECORD_SIZE !== 0) {
    defects.push({
      kind: 'truncated-tail',
      frame: physicalFrames + 1,
      offset: physicalFrames * RECORD_SIZE,
      remaining: bytes.length % RECORD_SIZE,
      reason: 'partial record at end of evidence',
      actor: null,
    });
  }
  if (!end) {
    defects.push({
      kind: 'missing-end',
      frame: null,
      reason: 'terminal end marker was never verified',
      actor: 'office',
    });
  } else {
    const late = records.filter((record) => record.tick > end.tick);
    for (const record of late) {
      defects.push({
        kind: 'occurrence-after-end',
        frame: record.frame,
        reason: 'occurrence time exceeds end marker',
        actor: record.actor,
        record: cite(record),
      });
    }
    const openings = new Set(records.filter(({ kind }) => kind === 'open').map(({ visit }) => visit));
    if (openings.size !== end.detail) {
      defects.push({
        kind: 'end-count-mismatch',
        frame: end.frame,
        reason: 'terminal visit count disagrees with observed openings',
        actor: 'office',
        declared: end.detail,
        observedOpenings: openings.size,
      });
    }
  }

  // A gap later filled by an identical redelivery is fully recovered: the
  // strict reader accepts exact redeliveries as well, so it leaves no defect.
  const activeDefects = defects.filter((defect) =>
    !(defect.kind === 'sequence-gap' && defect.resolvedBy !== undefined));

  return {
    records,
    duplicates,
    physicalFrames,
    end,
    defects: activeDefects,
    salvaged: true,
  };
}
