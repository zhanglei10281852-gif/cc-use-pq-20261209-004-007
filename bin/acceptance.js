import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatch } from './visit.js';

const directory = await mkdtemp(join(tmpdir(), 'visit-witness-accept-'));
const run = (command, ...args) => dispatch([command, '--cabinet', directory, ...args]);

function synopsis(report) {
  return {
    id: report.id,
    digest: report.origin.elfSha256,
    receipt: report.capture,
    status: report.review.status,
    visits: report.review.visits.map(({ visit, result, window, issues, witnesses }) => ({
      visit, result, cutoff: window?.deadline, arrived: witnesses.arrival?.tick,
      confirmed: witnesses.confirmation?.tick, issues: issues.map(({ code }) => code),
    })),
  };
}

try {
  const reports = [];
  for (const situation of ['routine', 'revoked', 'unconfirmed', 'late', 'parallel']) {
    const evidence = await run('collect', '--id', situation, '--situation', situation);
    assert.equal(evidence.capture.exitCode, 0);
    assert.ok(evidence.capture.size > 0 && evidence.capture.size % 32 === 0);
    reports.push(evidence);
  }
  const [routine, revoked, unconfirmed, late, parallel] = reports;
  assert.equal(routine.review.status, 'confirmed');
  assert.equal(revoked.review.status, 'outside-authority');
  assert.equal(unconfirmed.review.status, 'needs-evidence');
  assert.equal(late.review.visits[0].issues[0].code, 'after-cutoff-arrive');
  assert.deepEqual(parallel.review.visits.map(({ result }) => result), ['confirmed', 'needs-evidence']);
  assert.equal(new Set(reports.map(({ origin }) => origin.elfSha256)).size, 1);
  assert.equal(routine.review.visits[0].witnesses.arrival.tick, revoked.review.visits[0].witnesses.arrival.tick);
  const reopened = await run('review', '--id', 'revoked');
  assert.deepEqual(reopened.review, revoked.review);
  const record = await run('tape', '--id', 'parallel', '--visit', '42');
  assert.equal(record.selectedVisitFound, true);
  assert.ok(record.physical.items.find(({ kind }) => kind === 'arrive'));
  assert.ok(record.reconstructed[0].outOfArrivalOrder.some(({ kind }) => kind === 'close') ||
    record.reconstructed[0].sorted.at(-1).kind === 'close');
  const comparison = await run('compare', '--a', 'routine', '--b', 'revoked');
  assert.equal(comparison.comparison, 'different-findings');
  const rerun = await run('reproduce', '--id', 'routine');
  assert.equal(rerun.result, 'same-findings');
  await assert.rejects(run('collect', '--id', 'routine', '--situation', 'late'), { code: 'CONFLICT' });
  const physicalFiles = await readdir(directory);
  assert.ok(physicalFiles.every((path) => path.endsWith('.json')));
  const arrivedFrame = revoked.review.visits[0].witnesses.arrival.frame;
  const proof = await run('frame', '--id', 'revoked', '--number', String(arrivedFrame));
  assert.equal(proof.decision.assessment, 'expired');
  assert.ok(proof.decision.affected.includes('after-revocation-arrive'));
  const source = await run('sources', '--id', 'parallel');
  assert.equal(source.sources.find(({ actor }) => actor === 'terminal').clockOrderMatchesReceipt, false);
  const qualified = await run('qualify', '--anchor', 'routine');
  assert.equal(qualified.result, 'qualified-for-fixture');

  // Partial evidence: the same real parallel batch, with one segment damaged.
  const scoped = await run('salvage', '--id', 'parallel-scoped', '--situation', 'parallel');
  assert.equal(scoped.review.mode, 'partial-evidence');
  assert.deepEqual(scoped.review.counts, { confirmed: 1, outsideAuthority: 0, needsEvidence: 1 });
  const [intactVisit, blockedVisit] = scoped.review.visits;
  assert.equal(intactVisit.result, 'confirmed');
  assert.equal(intactVisit.partial, false);
  assert.deepEqual(intactVisit.gaps, []);
  assert.equal(blockedVisit.result, 'needs-evidence');
  assert.equal(blockedVisit.partial, true);
  const scopedDefect = scoped.review.defects[0];
  assert.equal(scopedDefect.scope, 'visit');
  assert.equal(scopedDefect.visit, blockedVisit.visit);
  assert.ok(blockedVisit.gaps[0].cannotConfirm.includes('departure'));
  const reopenedScoped = await run('review', '--id', 'parallel-scoped');
  assert.deepEqual(reopenedScoped.review, scoped.review);
  const damagedFrame = await run('frame', '--id', 'parallel-scoped',
    '--number', String(scopedDefect.frame));
  assert.equal(damagedFrame.type, 'damaged-frame');
  assert.equal(damagedFrame.executed.decodable, false);
  assert.notEqual(damagedFrame.executed.bytes, damagedFrame.intactReference.bytes);
  const stillRaw = await run('frame', '--id', 'parallel-scoped',
    '--number', String(intactVisit.witnesses.arrival.frame));
  assert.equal(stillRaw.type, 'record');
  assert.equal(stillRaw.executed.kind, 'arrive');

  const blurred = await run('salvage', '--id', 'parallel-blurred', '--situation', 'parallel', '--mode', 'erase');
  assert.deepEqual(blurred.review.counts, { confirmed: 0, outsideAuthority: 0, needsEvidence: 2 });
  assert.ok(blurred.review.defects.every(({ scope }) => scope === 'batch'));
  for (const visit of blurred.review.visits) {
    assert.equal(visit.result, 'needs-evidence');
    assert.ok(visit.gaps.every((gap) => gap.cannotConfirm.length > 0 && gap.basis));
  }
  const requalified = await run('qualify', '--anchor', 'routine');
  assert.equal(requalified.result, 'qualified-for-fixture');
  assert.deepEqual(requalified.partialEvidence.map(({ id }) => id).sort(),
    ['parallel-blurred', 'parallel-scoped']);

  console.log(JSON.stringify({ proof, source, qualified, compiledArtifacts: await dispatch(['artifact']), reports: reports.map(synopsis),
    contrast: comparison.reports.map(({ visit, changed }) => ({ visit, changed })),
    reconstruction: record, reproduced: { sameFindings: rerun.result, samePhysicalBytes: rerun.rawMatch },
    partialEvidence: {
      scoped: {
        defect: { frame: scopedDefect.frame, scope: scopedDefect.scope, visit: scopedDefect.visit,
          basis: scopedDefect.basis },
        visits: scoped.review.visits.map(({ visit, result, partial }) => ({ visit, result, partial })),
      },
      blurred: {
        defects: blurred.review.defects.map(({ kind, scope, basis }) => ({ kind, scope, basis })),
        visits: blurred.review.visits.map(({ visit, result }) => ({ visit, result })),
      },
    },
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
