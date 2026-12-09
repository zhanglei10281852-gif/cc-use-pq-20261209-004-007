import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { sha256 } from '../lib/contract.js';

const command = promisify(execFile);

async function visit(...args) {
  const executed = await command(process.execPath, ['bin/visit.js', ...args], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 3_200_000,
  });
  assert.equal(executed.stderr, '');
  return JSON.parse(executed.stdout);
}

test('salvage keeps the parallel visit with intact evidence decidable while the damaged one waits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'visit-salvage-cli-'));
  try {
    const scoped = await visit('salvage', '--cabinet', dir, '--id', 'scoped', '--situation', 'parallel');
    assert.equal(scoped.review.mode, 'partial-evidence');
    assert.deepEqual(scoped.review.counts, { confirmed: 1, outsideAuthority: 0, needsEvidence: 1 });
    const [first, second] = scoped.review.visits;
    assert.equal(first.result, 'confirmed');
    assert.equal(first.partial, false);
    assert.equal(second.result, 'needs-evidence');
    assert.equal(second.partial, true);
    const defect = scoped.review.defects[0];
    assert.equal(defect.scope, 'visit');
    assert.equal(defect.visit, second.visit);
    assert.equal(defect.basis, 'ticket-grant-corroboration');
    const reopened = await visit('review', '--cabinet', dir, '--id', 'scoped');
    assert.deepEqual(reopened.review, scoped.review);
    assert.equal(sha256(Buffer.from(reopened.intactTapeBase64, 'base64')), reopened.intactTapeSha256);
    assert.notEqual(reopened.intactTapeSha256, reopened.tapeSha256);
    const frame = await visit('frame', '--cabinet', dir, '--id', 'scoped', '--number', String(defect.frame));
    assert.equal(frame.type, 'damaged-frame');
    assert.equal(frame.executed.decodable, false);
    assert.ok(frame.intactReference.bytes.length > 0);
    const intactFrame = first.witnesses.arrival.frame;
    const raw = await visit('frame', '--cabinet', dir, '--id', 'scoped', '--number', String(intactFrame));
    assert.equal(raw.type, 'record');
    assert.equal(raw.executed.kind, 'arrive');
    const extracted = await visit('extract', '--cabinet', dir, '--id', 'scoped',
      '--first', '1', '--last', String(scoped.review.stream.physicalFrames));
    assert.deepEqual(extracted.damagedFrames, [defect.frame]);
    assert.deepEqual(await readdir(dir), ['scoped.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('indeterminate salvage damage blocks every visit and still supports all read-only reviews', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'visit-salvage-blur-'));
  try {
    const erased = await visit('salvage', '--cabinet', dir, '--id', 'blur',
      '--situation', 'parallel', '--mode', 'erase');
    assert.equal(erased.damage.mode, 'erase');
    assert.deepEqual(erased.review.counts, { confirmed: 0, outsideAuthority: 0, needsEvidence: 2 });
    assert.ok(erased.review.defects.every(({ scope }) => scope === 'batch'));
    for (const visitReport of erased.review.visits) {
      assert.ok(visitReport.gaps.every((gap) => gap.cannotConfirm.length > 0));
    }
    const listing = await visit('list', '--cabinet', dir);
    assert.equal(listing.items[0].mode, 'partial-evidence');
    const tape = await visit('tape', '--cabinet', dir, '--id', 'blur');
    assert.equal(tape.physical.count > 0, true);
    const sources = await visit('sources', '--cabinet', dir, '--id', 'blur');
    assert.ok(Array.isArray(sources.sources));
    const timing = await visit('timing', '--cabinet', dir, '--id', 'blur');
    assert.equal(typeof timing.overall.records, 'number');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('salvage rejects bad inputs without writing an archive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'visit-salvage-err-'));
  try {
    const cases = [
      ['salvage', '--cabinet', dir, '--id', 'x', '--situation', 'parallel', '--mode', 'shred'],
      ['salvage', '--cabinet', dir, '--id', 'x', '--situation', 'parallel', '--frame', '9999'],
      ['salvage', '--cabinet', dir, '--id', 'x', '--situation', 'nope'],
    ];
    for (const args of cases) {
      await assert.rejects(visit(...args), (error) => {
        assert.equal(error.code, 64);
        return true;
      });
    }
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
