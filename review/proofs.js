import { int } from '../lib/contract.js';
import { RECORD_SIZE } from '../wire/record.js';

const stages = ['arrival', 'confirmation', 'departure'];

function premise(record) {
  if (!record) return null;
  return {
    tick: record.tick,
    actor: record.actor,
    sequence: record.sequence,
    receivedFrame: record.frame,
  };
}

function boundaries(findings, tick) {
  const window = findings.window;
  if (window === null) return { authority: 'unknown', available: [] };
  const { start, deadline } = window;
  const available = [
    { kind: 'opened', tick: window.opening.tick, ref: premise(window.opening) },
    { kind: 'granted', tick: start, ref: premise(window.granted) },
    { kind: 'grant-expiry', tick: window.grantDeadline, ref: premise(window.granted) },
    { kind: 'planned-expiry', tick: window.plannedDeadline, ref: premise(window.opening) },
    { kind: 'closed', tick: window.closing.tick, ref: premise(window.closing) },
  ];
  if (window.revoked) {
    available.push({ kind: 'revoked', tick: window.revoked.tick, ref: premise(window.revoked) });
  }
  return {
    authority: tick < start ? 'not-yet-issued' : tick < deadline ? 'active' : 'expired',
    ticket: window.ticket,
    cutoff: deadline,
    available: available.filter((boundary) => boundary.tick <= tick),
    next: available.filter((boundary) => boundary.tick > tick).sort((a, b) => a.tick - b.tick)[0] ?? null,
  };
}

function relevantDecision(findings, frame, tick) {
  if (findings.window === null) return { assessment: 'not-verifiable', role: null, affected: [] };
  const observed = stages.find((key) => findings.witnesses[key]?.frame === frame) ?? null;
  const authority = boundaries(findings, tick);
  const affected = findings.issues.filter(({ evidence }) =>
    evidence.some((entry) => entry?.frame === frame)).map(({ code }) => code);
  return { assessment: authority.authority, role: observed, affected };
}

function actualRecord(record, raw) {
  const at = (record.frame - 1) * 32;
  return { ...record, bytes: raw.subarray(at, at + 32).toString('hex') };
}

function initialRecord(tape, frame) {
  if (tape.end?.frame === frame) return tape.end;
  return tape.records.find((event) => event.frame === frame);
}

function salvageFrame(body, tape, frame) {
  const defect = body.review.defects.find((entry) => entry.frame === frame);
  if (!defect) return null;
  const damaged = Buffer.from(body.tapeBase64, 'base64');
  const damagedOffset = (frame - 1) * RECORD_SIZE;
  const damagedBytes = damagedOffset + RECORD_SIZE <= damaged.length
    ? damaged.subarray(damagedOffset, damagedOffset + RECORD_SIZE).toString('hex') : null;
  const intact = Buffer.from(body.intactTapeBase64, 'base64');
  const intactOffset = (frame - 1) * RECORD_SIZE;
  const intactBytes = intactOffset + RECORD_SIZE <= intact.length
    ? intact.subarray(intactOffset, intactOffset + RECORD_SIZE).toString('hex') : null;
  const scoped = defect.scope === 'visit';
  return {
    frame,
    found: true,
    type: 'damaged-frame',
    defect,
    conclusion: scoped ?
      `defect proven to concern visit ${defect.visit}; other visits remain decidable` :
      'defect cannot be attributed to a single visit; affected visits stay needs-evidence',
    executed: damagedBytes === null ? null : { bytes: damagedBytes, decodable: false },
    intactReference: intactBytes === null ? null : {
      bytes: intactBytes,
      note: 'pre-damage bytes retained from the same collection round; not part of the salvage decision',
    },
    gaps: body.review.visits
      .filter((visit) => visit.gaps.some((gap) => gap.frame === frame))
      .map((visit) => ({
        visit: visit.visit,
        result: visit.result,
        blockedQualifications: visit.gaps
          .filter((gap) => gap.frame === frame)
          .flatMap((gap) => gap.cannotConfirm),
      })),
  };
}

export function explainFrame(body, tape, frame) {
  int(frame, 1, 4096, 'frame number');
  if (body.review.mode === 'partial-evidence') {
    const damaged = salvageFrame(body, tape, frame);
    if (damaged) return damaged;
  }
  if (frame > tape.physicalFrames) return { frame, found: false };
  const raw = Buffer.from(body.tapeBase64, 'base64');
  const direct = initialRecord(tape, frame);
  if (direct?.kind === 'end') {
    return {
      frame,
      found: true,
      type: 'batch-end',
      executed: actualRecord(direct, raw),
      distinctRecords: body.review.stream.distinctRecords,
      declaredVisits: direct.detail,
    };
  }
  const replay = tape.duplicates.find((entry) => entry.frame === frame);
  const record = direct ?? initialRecord(tape, replay.originalFrame);
  const finding = body.review.visits.find(({ visit }) => visit === record.visit);
  const related = finding.timeline.filter((event) => event.frame !== record.frame &&
    (event.ticket === record.ticket || event.actor === 'office')).map(premise);
  return {
    frame,
    found: true,
    type: replay ? 'duplicate-delivery' : 'record',
    ...(replay ? { replay } : {}),
    executed: actualRecord(record, raw),
    scopeAtEvent: boundaries(finding, record.tick),
    decision: relevantDecision(finding, record.frame, record.tick),
    related,
  };
}

export function deliveryBreakdown(body, tape, { visit } = {}) {
  if (visit !== undefined) int(visit, 1, 0xffffffff, 'visit number');
  const disposition = body.review.visits.find((candidate) => candidate.visit === visit);
  const selection = tape.records.filter((event) => visit === undefined || visit === event.visit);
  const arrival = new Map();
  for (const event of selection) {
    if (!arrival.has(event.actor)) arrival.set(event.actor, []);
    arrival.get(event.actor).push(event);
  }
  const groups = [...arrival.entries()].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([actor, events]) => {
    const occurrences = [...events].sort((a, b) => a.tick - b.tick || a.sequence - b.sequence);
    const actual = events.map(({ sequence }) => sequence);
    const byClock = occurrences.map(({ sequence }) => sequence);
    return {
      actor,
      records: events.length,
      firstReceived: premise(events[0]),
      lastReceived: premise(events.at(-1)),
      firstOccurred: premise(occurrences[0]),
      lastOccurred: premise(occurrences.at(-1)),
      clockOrderMatchesReceipt: actual.every((sequence, index) => sequence === byClock[index]),
    };
  });
  return {
    visit: visit ?? null,
    result: visit === undefined ? body.review.status : disposition?.result ?? null,
    sources: groups,
    diagnostics: {
      physicalFrames: tape.physicalFrames,
      literalRedeliveries: tape.duplicates.length,
      terminalEnd: premise(tape.end),
    },
  };
}
