import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from '../wire/record.js';
import { salvageTape } from '../wire/salvage.js';

function packet(kind, actor, sequence, visit, ticket, tick, detail = 0) {
  const bytes = Buffer.alloc(32);
  Buffer.from('VLOG').copy(bytes);
  bytes.writeUInt8(1, 4);
  bytes.writeUInt8(kind, 5);
  bytes.writeUInt8(actor, 6);
  for (const [index, value] of [sequence, visit, ticket, tick, detail].entries()) {
    bytes.writeUInt32LE(value, 8 + index * 4);
  }
  bytes.writeUInt32LE(crc32(bytes.subarray(0, 28)), 28);
  return bytes;
}

// Two visits in one batch, mirroring the native parallel workbench.
function parallelBatch() {
  return [
    packet(1, 1, 1, 41, 0, 100, 2000),   // open 41
    packet(2, 1, 2, 41, 91, 200, 1100),  // grant 41
    packet(1, 1, 3, 42, 0, 210, 2200),   // open 42
    packet(2, 1, 4, 42, 92, 260, 1800),  // grant 42
    packet(7, 1, 5, 41, 0, 2000),        // close 41
    packet(7, 1, 6, 42, 0, 2200),        // close 42
    packet(4, 2, 1, 41, 91, 400),        // arrive 41
    packet(4, 2, 2, 42, 92, 520),        // arrive 42
    packet(6, 2, 3, 42, 92, 825),        // depart 42
    packet(5, 3, 1, 41, 91, 440),        // verify 41
    packet(6, 2, 4, 41, 91, 600),        // depart 41
    packet(8, 1, 7, 0, 0, 2300, 2),      // end
  ];
}

test('an intact batch salvages without defects and keeps every verified frame', () => {
  const tape = salvageTape(Buffer.concat(parallelBatch()));
  assert.equal(tape.salvaged, true);
  assert.deepEqual(tape.defects, []);
  assert.equal(tape.records.length, 11);
  assert.equal(tape.end.kind, 'end');
  assert.equal(tape.physicalFrames, 12);
});

test('a checksum failure keeps the surviving envelope hint without poisoning later frames', () => {
  const frames = parallelBatch();
  const damaged = Buffer.from(frames[8]);
  damaged[20] ^= 1; // tick byte; identity fields stay readable
  const tape = salvageTape(Buffer.concat([...frames.slice(0, 8), damaged, ...frames.slice(9)]));
  assert.equal(tape.records.length, 10);
  assert.equal(tape.defects.length, 1);
  const [defect] = tape.defects;
  assert.equal(defect.kind, 'corrupt-frame');
  assert.equal(defect.frame, 9);
  assert.equal(defect.reason, 'CHECKSUM');
  assert.equal(defect.actor, 'terminal');
  assert.equal(defect.hint.kind, 'depart');
  assert.equal(defect.hint.visit, 42);
  assert.equal(defect.hint.ticket, 92);
  assert.equal(tape.end.frame, 12);
  assert.deepEqual(tape.records.map(({ frame }) => frame), [1, 2, 3, 4, 5, 6, 7, 8, 10, 11]);
});

test('an erased frame loses identity, reports an unrecoverable defect and a follow-on track gap', () => {
  const frames = parallelBatch();
  const erased = Buffer.alloc(32);
  const tape = salvageTape(Buffer.concat([...frames.slice(0, 8), erased, ...frames.slice(9)]));
  const corrupt = tape.defects.find(({ kind }) => kind === 'corrupt-frame');
  assert.equal(corrupt.frame, 9);
  assert.equal(corrupt.actor, null);
  assert.equal(corrupt.hint, null);
  // Without an actor hint the reader cannot advance the terminal track, so the
  // next verified frame reveals the lost sequence position as well.
  assert.equal(tape.defects.some(({ kind }) => kind === 'sequence-gap'), true);
});

test('a removed frame becomes a source sequence gap that names the track but not the visit', () => {
  const frames = parallelBatch();
  const bytes = Buffer.concat([...frames.slice(0, 8), ...frames.slice(9)]);
  const tape = salvageTape(bytes);
  const gap = tape.defects.find(({ kind }) => kind === 'sequence-gap');
  assert.deepEqual(tape.defects.map(({ kind }) => kind), ['sequence-gap']);
  assert.equal(gap.actor, 'terminal');
  assert.equal(gap.expectedSequence, 3);
  assert.equal(gap.observedSequence, 4);
  assert.equal(gap.revealedAtFrame, 10);
  assert.equal(gap.frame, null);
});

test('a gap healed by a later identical redelivery fully disappears from the active defects', () => {
  const frames = parallelBatch();
  // Terminal sequence 3 is missing; it is redelivered after sequence 4, before end.
  const withReplay = [...frames.slice(0, 8), ...frames.slice(9, 11), frames[8], frames[11]];
  const tape = salvageTape(Buffer.concat(withReplay));
  assert.deepEqual(tape.defects, []);
  assert.equal(tape.records.filter(({ kind }) => kind === 'depart').length, 2);
  assert.equal(tape.duplicates.length, 0);
});

test('truncated tails, missing end markers and trailing frames are each recorded distinctly', () => {
  const full = Buffer.concat(parallelBatch());
  const truncated = salvageTape(full.subarray(0, full.length - 10));
  assert.equal(truncated.defects.some(({ kind }) => kind === 'truncated-tail'), true);
  assert.equal(truncated.defects.some(({ kind }) => kind === 'missing-end'), true);
  const noEnd = salvageTape(full.subarray(0, full.length - 32));
  assert.deepEqual(noEnd.defects.map(({ kind }) => kind), ['missing-end']);
  const trailing = salvageTape(Buffer.concat([full, parallelBatch()[6]]));
  const marker = trailing.defects.find(({ kind }) => kind === 'trailing-frame');
  assert.equal(marker.frame, 13);
});

test('same-sequence conflicts and end count disagreement are salvaged as defects', () => {
  const frames = parallelBatch();
  // A second, validly-checksummed terminal frame reuses sequence 4 with other bytes.
  const reuse = packet(6, 2, 4, 42, 92, 900);
  const tape = salvageTape(Buffer.concat([...frames.slice(0, 10), frames[10], reuse, frames[11]]));
  assert.equal(tape.defects.some(({ kind }) => kind === 'sequence-conflict'), true);
  const wrongCount = parallelBatch();
  wrongCount[11] = packet(8, 1, 7, 0, 0, 2300, 1);
  const miscount = salvageTape(Buffer.concat(wrongCount));
  assert.equal(miscount.defects.some(({ kind }) => kind === 'end-count-mismatch'), true);
});
