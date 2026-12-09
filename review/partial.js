import { demand } from '../lib/contract.js';
import { auditTape } from './findings.js';
import { reference } from './authority.js';

export const POLICY_PARTIAL = 'visit-witness/partial-1';
const actorOfCode = new Map([[1, 'office'], [2, 'terminal'], [3, 'witness']]);
const actorForKind = new Map([
  ['open', 'office'], ['grant', 'office'], ['revoke', 'office'], ['close', 'office'], ['end', 'office'],
  ['arrive', 'terminal'], ['depart', 'terminal'],
  ['verify', 'witness'],
]);

function grantIndex(records) {
  const grants = new Map();
  for (const event of records) {
    if (event.kind === 'grant' && event.ticket > 0 && event.visit > 0) grants.set(event.ticket, event);
  }
  return grants;
}

// A corrupted frame can still be attributed to a single visit only when its
// surviving envelope identity is internally coherent and agrees with the
// independently verified grant records. Untrusted bytes never decide a visit
// by themselves.
function attest(defect, grants) {
  if (defect.kind !== 'corrupt-frame' || !defect.hint) return null;
  const hint = defect.hint;
  if (!hint.envelopeIntact || actorOfCode.get(hint.actorCode) !== hint.actor ||
      hint.kind === null || hint.visit <= 0) {
    return null;
  }
  if (actorForKind.get(hint.kind) !== hint.actor) return null;
  if (hint.actor === 'office') {
    if (['grant', 'revoke'].includes(hint.kind) && (hint.ticket <= 0 || !grants.has(hint.ticket))) return null;
    if (['open', 'close'].includes(hint.kind) && hint.ticket !== 0) return null;
    return { visit: hint.visit, basis: 'corroborated-identity' };
  }
  if (hint.ticket <= 0 || !grants.has(hint.ticket)) return null;
  if (grants.get(hint.ticket).visit !== hint.visit) return null;
  return { visit: hint.visit, basis: 'ticket-grant-corroboration' };
}

function qualificationFor(defect) {
  if (defect.actor === 'office') {
    return { qualification: 'authority-window', cannotConfirm: ['opening', 'grant', 'revocation', 'closure'] };
  }
  if (defect.actor === 'terminal') {
    return { qualification: 'contact-sequence', cannotConfirm: ['arrival', 'departure', 'minimum-contact'] };
  }
  if (defect.actor === 'witness') {
    return { qualification: 'witness-sighting', cannotConfirm: ['confirmation'] };
  }
  return {
    qualification: 'stream-integrity',
    cannotConfirm: ['authority-window', 'contact-sequence', 'witness-sighting'],
  };
}

function scopeDefect(defect, grants) {
  if (defect.kind === 'corrupt-frame') {
    const proven = attest(defect, grants);
    if (proven) {
      return { ...defect, scope: 'visit', visit: proven.visit, basis: proven.basis, ...qualificationFor(defect) };
    }
    return {
      ...defect,
      scope: 'batch',
      basis: defect.hint ? 'uncorroborated-identity' : 'identity-unrecoverable',
      ...qualificationFor(defect),
    };
  }
  if (defect.kind === 'sequence-gap' || defect.kind === 'sequence-conflict' ||
      defect.kind === 'sequence-regression' || defect.kind === 'occurrence-after-end') {
    return {
      ...defect,
      scope: 'batch',
      basis: 'source-sequence-position-cannot-identify-the-visit',
      ...qualificationFor(defect),
    };
  }
  return { ...defect, scope: 'batch', basis: 'batch-integrity-boundary-lost', ...qualificationFor(defect) };
}

function gapEntry(defect) {
  return {
    kind: defect.kind,
    frame: defect.frame ?? null,
    actor: defect.actor ?? null,
    basis: defect.basis,
    qualification: defect.qualification,
    cannotConfirm: defect.cannotConfirm,
    claimed: defect.hint ? {
      kind: defect.hint.kind,
      visit: defect.hint.visit,
      ticket: defect.hint.ticket,
      tick: defect.hint.tick,
      detail: defect.hint.detail,
    } : null,
  };
}

export function auditPartialTape(tape) {
  demand(tape?.salvaged === true, 'REVIEW', 'Partial audit requires a salvaged tape');
  const grants = grantIndex(tape.records);
  const scoped = tape.defects.map((defect) => scopeDefect(defect, grants));

  const observedVisits = new Set(tape.records.filter(({ visit }) => visit > 0).map(({ visit }) => visit));
  for (const defect of scoped) if (defect.scope === 'visit') observedVisits.add(defect.visit);
  const visitIds = [...observedVisits].sort((a, b) => a - b);

  // Strict reconstruction over the frames that remain independently verified.
  const syntheticEnd = tape.end ?? {
    kind: 'end', actor: 'office', sequence: 0, visit: 0, ticket: 0,
    tick: 0, detail: visitIds.size, frame: tape.physicalFrames + 1,
  };
  const baseline = auditTape({
    records: tape.records,
    duplicates: tape.duplicates,
    physicalFrames: tape.physicalFrames,
    end: syntheticEnd,
  });
  const byVisit = new Map(baseline.visits.map((entry) => [entry.visit, entry]));

  const visits = visitIds.map((visit) => {
    const touching = scoped.filter((defect) => defect.scope === 'batch' || defect.visit === visit);
    const prior = byVisit.get(visit);
    const gaps = touching.map(gapEntry);
    if (!prior) {
      // Every verified frame for this visit is gone: keep the bare facts that remain.
      const surviving = tape.records.filter((event) => event.visit === visit).map(reference);
      return {
        visit,
        result: 'needs-evidence',
        partial: true,
        provisional: true,
        window: null,
        elapsed: null,
        witnesses: { arrival: null, confirmation: null, departure: null },
        issues: gaps.map((gap) => ({
          code: gap.kind + '-unresolved',
          severity: 'unresolved',
          evidence: gap.frame ? [{ frame: gap.frame, actor: gap.actor, sequence: null, tick: null }] : [],
        })),
        gaps,
        survivingFrames: surviving,
      };
    }
    if (touching.length === 0) {
      // Every defect is proven to concern another visit; the strict finding stands.
      return { ...prior, partial: false, provisional: false, gaps: [] };
    }
    // A gap that may carry this visit's authority or sighting evidence blocks
    // any conclusion: the missing material could change the judgment.
    return {
      ...prior,
      result: 'needs-evidence',
      partial: true,
      provisional: true,
      issues: [
        ...prior.issues,
        ...gaps.map((gap) => ({
          code: gap.kind + (gap.basis === 'ticket-grant-corroboration' ||
            gap.basis === 'corroborated-identity' ? '-scoped' : '-unresolved'),
          severity: 'unresolved',
          evidence: gap.frame ? [{ frame: gap.frame, actor: gap.actor, sequence: null, tick: null }] : [],
        })),
      ],
      gaps,
    };
  });

  const counts = { confirmed: 0, outsideAuthority: 0, needsEvidence: 0 };
  for (const { result } of visits) {
    if (result === 'confirmed') counts.confirmed++;
    else if (result === 'outside-authority') counts.outsideAuthority++;
    else counts.needsEvidence++;
  }

  return {
    policy: POLICY_PARTIAL,
    mode: 'partial-evidence',
    status: counts.needsEvidence > 0 ? 'needs-evidence' :
      counts.outsideAuthority > 0 ? 'outside-authority' : 'confirmed',
    counts,
    visits,
    defects: scoped.map((defect) => ({
      kind: defect.kind,
      frame: defect.frame ?? null,
      actor: defect.actor ?? null,
      scope: defect.scope,
      visit: defect.scope === 'visit' ? defect.visit : null,
      basis: defect.basis,
      qualification: defect.qualification,
      cannotConfirm: defect.cannotConfirm,
      reason: defect.reason,
      claimed: defect.hint ? {
        kind: defect.hint.kind,
        visit: defect.hint.visit,
        ticket: defect.hint.ticket,
        tick: defect.hint.tick,
        detail: defect.hint.detail,
      } : null,
    })),
    stream: {
      physicalFrames: tape.physicalFrames,
      distinctRecords: tape.records.length + (tape.end ? 1 : 0),
      duplicates: tape.duplicates.length,
      terminalEnd: reference(tape.end),
      defects: tape.defects.length,
    },
  };
}
