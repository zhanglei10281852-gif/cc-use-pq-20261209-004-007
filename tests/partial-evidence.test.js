import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from '../wire/record.js';
import { salvageTape } from '../wire/salvage.js';
import { auditPartialTape } from '../review/partial.js';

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

function parallelBatch() {
  return [
    packet(1, 1, 1, 41, 0, 100, 2000),
    packet(2, 1, 2, 41, 91, 200, 1100),
    packet(1, 1, 3, 42, 0, 210, 2200),
    packet(2, 1, 4, 42, 92, 260, 1800),
    packet(7, 1, 5, 41, 0, 2000),
    packet(7, 1, 6, 42, 0, 2200),
    packet(4, 2, 1, 41, 91, 400),
    packet(4, 2, 2, 42, 92, 520),
    packet(6, 2, 3, 42, 92, 825),
    packet(5, 3, 1, 41, 91, 440),
    packet(6, 2, 4, 41, 91, 600),
    packet(8, 1, 7, 0, 0, 2300, 2),
  ];
}

function salvage(frames) {
  return auditPartialTape(salvageTape(Buffer.concat(frames)));
}

test('a defect corroborated as belonging to one visit leaves the other visit decidable', () => {
  const frames = parallelBatch();
  const damaged = Buffer.from(frames[8]);
  damaged[20] ^= 1;
  frames[8] = damaged;
  const outcome = salvage(frames);
  assert.equal(outcome.mode, 'partial-evidence');
  assert.deepEqual(outcome.counts, { confirmed: 1, outsideAuthority: 0, needsEvidence: 1 });
  const [defect] = outcome.defects;
  assert.equal(defect.scope, 'visit');
  assert.equal(defect.visit, 42);
  assert.equal(defect.basis, 'ticket-grant-corroboration');
  const first = outcome.visits.find(({ visit }) => visit === 41);
  assert.equal(first.result, 'confirmed');
  assert.equal(first.partial, false);
  assert.deepEqual(first.gaps, []);
  const second = outcome.visits.find(({ visit }) => visit === 42);
  assert.equal(second.result, 'needs-evidence');
  assert.equal(second.partial, true);
  assert.equal(second.gaps[0].qualification, 'contact-sequence');
  assert.deepEqual(second.gaps[0].cannotConfirm, ['arrival', 'departure', 'minimum-contact']);
});

test('an unidentifiable gap can affect either meeting and blocks both visits', () => {
  const frames = parallelBatch();
  frames[8] = Buffer.alloc(32); // erased depart 42, no identity survives
  const outcome = salvage(frames);
  assert.deepEqual(outcome.counts, { confirmed: 0, outsideAuthority: 0, needsEvidence: 2 });
  const defect = outcome.defects.find(({ kind }) => kind === 'corrupt-frame');
  assert.equal(defect.scope, 'batch');
  assert.equal(defect.basis, 'identity-unrecoverable');
  assert.equal(defect.visit, null);
  for (const visit of outcome.visits) {
    assert.equal(visit.result, 'needs-evidence');
    assert.equal(visit.provisional, true);
    assert.ok(visit.gaps.some((gap) => gap.cannotConfirm.includes('witness-sighting')));
  }
});

test('a pure source sequence gap never names a visit and preserves the original gap facts', () => {
  const frames = parallelBatch();
  frames.splice(8, 1); // remove terminal sequence 3
  const outcome = salvage(frames);
  assert.deepEqual(outcome.counts, { confirmed: 0, outsideAuthority: 0, needsEvidence: 2 });
  const [gap] = outcome.defects;
  assert.equal(gap.kind, 'sequence-gap');
  assert.equal(gap.scope, 'batch');
  assert.equal(gap.frame, null);
  assert.equal(gap.actor, 'terminal');
  for (const visit of outcome.visits) {
    assert.deepEqual(visit.gaps.map(({ kind }) => kind), ['sequence-gap']);
    assert.equal(visit.gaps[0].claimed, null);
  }
});

test('a missing office frame could carry a revocation and suspends the authority window', () => {
  const frames = parallelBatch();
  const damagedGrant = Buffer.from(frames[3]); // grant for visit 42
  damagedGrant[20] ^= 1;
  frames[3] = damagedGrant;
  const outcome = salvage(frames);
  const defect = outcome.defects.find(({ kind }) => kind === 'corrupt-frame');
  assert.equal(defect.actor, 'office');
  assert.equal(defect.qualification, 'authority-window');
  assert.deepEqual(defect.cannotConfirm, ['opening', 'grant', 'revocation', 'closure']);
  assert.deepEqual(outcome.visits.map(({ result }) => result), ['needs-evidence', 'needs-evidence']);
});

test('a lost revoke turns an outside-authority visit into needs-evidence rather than confirmed', () => {
  const revoked = [
    packet(1, 1, 1, 41, 0, 100, 2000),
    packet(2, 1, 2, 41, 91, 200, 1100),
    packet(3, 1, 3, 41, 91, 300),
    packet(4, 2, 1, 41, 91, 400),
    packet(5, 3, 1, 41, 91, 440),
    packet(6, 2, 2, 41, 91, 600),
    packet(7, 1, 4, 41, 0, 2000),
    packet(8, 1, 5, 0, 0, 2300, 1),
  ];
  const damaged = Buffer.from(revoked[2]);
  damaged[20] ^= 1;
  revoked[2] = damaged;
  const outcome = salvage(revoked);
  const [visit] = outcome.visits;
  assert.equal(visit.result, 'needs-evidence');
  assert.equal(visit.gaps[0].qualification, 'authority-window');
  // The surviving contact facts are still shown to the reviewer.
  assert.equal(visit.witnesses.arrival.tick, 400);
  assert.equal(visit.witnesses.confirmation.tick, 440);
  assert.equal(visit.window.deadline, 1100); // grant cutoff only; revoke is untrusted now
});

test('an unattested claimed identity is ignored: a forged-looking visit hint cannot isolate the gap', () => {
  const frames = parallelBatch();
  const damaged = Buffer.from(frames[8]);
  damaged[20] ^= 1;
  damaged.writeUInt32LE(77, 16); // ticket with no matching grant
  frames[8] = damaged;
  const outcome = salvage(frames);
  const [defect] = outcome.defects;
  assert.equal(defect.scope, 'batch');
  assert.equal(defect.basis, 'uncorroborated-identity');
  assert.deepEqual(outcome.counts.needsEvidence, 2);
});

test('a visit whose every frame was lost still lists its surviving facts and the blocking gap', () => {
  // Keep the office records for 42 but erase both terminal frames for it.
  const frames = parallelBatch();
  const erasedArrive = Buffer.alloc(32);
  const erasedDepart = Buffer.alloc(32);
  const rebuilt = frames.map((frame, index) =>
    index === 7 ? erasedArrive : index === 8 ? erasedDepart : frame);
  const outcome = salvage(rebuilt);
  const visit42 = outcome.visits.find(({ visit }) => visit === 42);
  assert.equal(visit42.result, 'needs-evidence');
  assert.equal(visit42.window.ticket, 92); // office authority for 42 survived
  assert.equal(visit42.witnesses.arrival, null);
  assert.ok(visit42.gaps.length >= 2);
  assert.ok(visit42.gaps.every((gap) => gap.frame === 8 || gap.frame === 9 || gap.frame === null));
});
