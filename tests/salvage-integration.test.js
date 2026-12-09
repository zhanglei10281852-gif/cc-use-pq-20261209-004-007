import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { withTerminal } from '../native/artifact.js';
import { runTerminal } from '../native/collection.js';
import { auditTape } from '../review/findings.js';
import { Cabinet } from '../ledger/cabinet.js';
import { applyDamage, decodeSalvage, encodeSalvage, prepareSalvage, SALVAGE_VERSION } from '../ledger/salvage.js';
import { salvageTape } from '../wire/salvage.js';
import { auditPartialTape } from '../review/partial.js';
import { explainFrame } from '../review/proofs.js';
import { extractFrames } from '../wire/extract.js';
import { sha256 } from '../lib/contract.js';

const stamp = '2026-12-09T00:00:00.000Z';
let term;
let release;
let lifetime;
let parallelRun;

before(async () => {
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  release = closed.resolve;
  lifetime = withTerminal(async (workspace) => {
    term = workspace;
    parallelRun = await runTerminal(term, 'parallel');
    ready.resolve();
    await closed.promise;
  });
  lifetime.catch(ready.reject);
  await ready.promise;
});

after(async () => {
  release?.();
  await lifetime;
});

async function isolated(callback) {
  const root = await mkdtemp(join(tmpdir(), 'visit-salvage-tests-'));
  try {
    await callback(new Cabinet(join(root, 'cabinet')), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('same-round real parallel run: a scoped defect keeps one visit confirmed and blocks the other', async () => {
  const intact = auditTape(parallelRun.tape);
  assert.deepEqual(intact.visits.map(({ result }) => result), ['confirmed', 'needs-evidence']);
  const targetFrame = parallelRun.tape.records
    .filter(({ actor, visit }) => actor === 'terminal' && visit === 42).at(-1).frame;
  const body = prepareSalvage({
    id: 'scoped', situation: 'parallel', artifact: term.artifact,
    run: parallelRun, damage: { mode: 'corrupt', frame: targetFrame }, recordedAt: stamp,
  });
  assert.equal(body.format, SALVAGE_VERSION);
  assert.notEqual(body.tapeSha256, body.intactTapeSha256);
  const [defect] = body.review.defects;
  assert.equal(defect.kind, 'corrupt-frame');
  assert.equal(defect.scope, 'visit');
  assert.equal(defect.visit, 42);
  assert.equal(defect.basis, 'ticket-grant-corroboration');
  const [first, second] = body.review.visits;
  assert.equal(first.visit, 41);
  assert.equal(first.result, 'confirmed');
  assert.equal(first.partial, false);
  assert.deepEqual(first.gaps, []);
  assert.equal(second.visit, 42);
  assert.equal(second.result, 'needs-evidence');
  assert.equal(second.partial, true);
  assert.ok(second.gaps[0].cannotConfirm.includes('departure'));
});

test('an indeterminate gap taints both meetings and records which qualifications cannot be confirmed', async () => {
  const targetFrame = parallelRun.tape.records
    .filter(({ actor }) => actor === 'terminal').at(-1).frame;
  const erased = prepareSalvage({
    id: 'erased', situation: 'parallel', artifact: term.artifact,
    run: parallelRun, damage: { mode: 'erase', frame: targetFrame }, recordedAt: stamp,
  });
  assert.deepEqual(erased.review.counts, { confirmed: 0, outsideAuthority: 0, needsEvidence: 2 });
  for (const visit of erased.review.visits) {
    assert.equal(visit.result, 'needs-evidence');
    assert.equal(visit.provisional, true);
    assert.ok(visit.gaps.length > 0);
    assert.ok(visit.gaps.every((gap) => gap.cannotConfirm.length > 0 && gap.basis));
  }
  const removed = prepareSalvage({
    id: 'removed', situation: 'parallel', artifact: term.artifact,
    run: parallelRun,
    damage: { mode: 'gap', frame: parallelRun.tape.records.find(({ actor, kind, visit }) =>
      actor === 'terminal' && kind === 'arrive' && visit === 42).frame },
    recordedAt: stamp,
  });
  assert.equal(removed.review.defects[0].kind, 'sequence-gap');
  assert.equal(removed.review.defects[0].scope, 'batch');
  assert.deepEqual(removed.review.visits.map(({ result }) => result), ['needs-evidence', 'needs-evidence']);
  assert.equal(removed.capture.size, parallelRun.raw.length);
});

test('salvage envelopes self-verify and reject tampered findings or a false damage chain', async () => {
  const targetFrame = parallelRun.tape.records
    .filter(({ actor, visit }) => actor === 'terminal' && visit === 42).at(-1).frame;
  const body = prepareSalvage({
    id: 'chain', situation: 'parallel', artifact: term.artifact,
    run: parallelRun, damage: { mode: 'corrupt', frame: targetFrame }, recordedAt: stamp,
  });
  const restored = decodeSalvage(encodeSalvage(body), 'chain');
  assert.deepEqual(restored.body, body);
  const tampered = structuredClone(body);
  tampered.review.status = 'confirmed';
  assert.throws(() => encodeSalvage(tampered), { code: 'ARCHIVE', message: /partial findings/ });
  const falseChain = structuredClone(body);
  falseChain.damage.frame = targetFrame === 8 ? 9 : 8;
  assert.throws(() => encodeSalvage(falseChain), { code: 'ARCHIVE', message: /reproduce/ });
  const brokenTape = structuredClone(body);
  brokenTape.tapeBase64 = Buffer.alloc(32).toString('base64');
  assert.throws(() => encodeSalvage(brokenTape), { code: 'ARCHIVE' });
});

test('applyDamage is deterministic and gap mode changes the physical frame count', () => {
  const frame = parallelRun.tape.physicalFrames - 2;
  const once = applyDamage(parallelRun.raw, { mode: 'corrupt', frame });
  const twice = applyDamage(parallelRun.raw, { mode: 'corrupt', frame });
  assert.ok(once.equals(twice));
  assert.equal(sha256(once) !== sha256(parallelRun.raw), true);
  const gap = applyDamage(parallelRun.raw, { mode: 'gap', frame });
  assert.equal(gap.length, parallelRun.raw.length - 32);
  const salvaged = salvageTape(gap);
  assert.equal(salvaged.physicalFrames, parallelRun.tape.physicalFrames - 1);
  assert.equal(auditPartialTape(salvaged).mode, 'partial-evidence');
});

test('cabinet stores and reopens salvage alongside complete evidence without cross-contamination', async () => {
  await isolated(async (cabinet) => {
    const targetFrame = parallelRun.tape.records
      .filter(({ actor, visit }) => actor === 'terminal' && visit === 42).at(-1).frame;
    const salvageBody = prepareSalvage({
      id: 'partial', situation: 'parallel', artifact: term.artifact,
      run: parallelRun, damage: { mode: 'corrupt', frame: targetFrame }, recordedAt: stamp,
    });
    await cabinet.put(salvageBody);
    const reopened = await cabinet.get('partial');
    assert.equal(reopened.body.format, SALVAGE_VERSION);
    assert.equal(reopened.tape.salvaged, true);
    assert.deepEqual(reopened.body.review, salvageBody.review);
    const listing = await cabinet.list();
    assert.equal(listing.items[0].mode, 'partial-evidence');
    assert.equal(listing.items[0].status, 'needs-evidence');
    await assert.rejects(cabinet.get('absent'), { code: 'NOT_FOUND' });
  });
});

test('frame recheck keeps raw frame review for intact frames and exposes damaged vs intact bytes', async () => {
  const targetFrame = parallelRun.tape.records
    .filter(({ actor, visit }) => actor === 'terminal' && visit === 42).at(-1).frame;
  const body = prepareSalvage({
    id: 'frames', situation: 'parallel', artifact: term.artifact,
    run: parallelRun, damage: { mode: 'corrupt', frame: targetFrame }, recordedAt: stamp,
  });
  const tape = salvageTape(Buffer.from(body.tapeBase64, 'base64'));
  const damagedReport = explainFrame(body, tape, targetFrame);
  assert.equal(damagedReport.type, 'damaged-frame');
  assert.equal(damagedReport.executed.decodable, false);
  assert.notEqual(damagedReport.executed.bytes, damagedReport.intactReference.bytes);
  assert.ok(damagedReport.gaps.some(({ visit }) => visit === 42));
  const intactFrame = body.review.visits.find(({ visit }) => visit === 41).witnesses.arrival.frame;
  const intactReport = explainFrame(body, tape, intactFrame);
  assert.equal(intactReport.type, 'record');
  assert.equal(intactReport.executed.kind, 'arrive');
  assert.equal(intactReport.decision.role, 'arrival');
  const whole = extractFrames(body, tape, { first: 1, last: tape.physicalFrames });
  assert.equal(whole.format, 'visit-witness/salvage-frames-1');
  assert.deepEqual(whole.damagedFrames, [targetFrame]);
  assert.equal(whole.records.find(({ frame }) => frame === targetFrame).damaged, true);
});
