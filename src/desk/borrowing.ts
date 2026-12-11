import { createHash } from 'node:crypto';
import { openSheet, type Sheet } from '../sheet.js';
import { LAYERS, type Envelope, type Intake, type Layer, acceptDeliveries } from './intake.js';
import { assemblyPlan, readBoard, type Assembly, type Board } from './assembly.js';
import type { Tryout } from './trials.js';

const SLUG = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_SERIALS = 96;

export interface PermitRule {
  layer: Layer;
  serials: string[];
}

/**
 * A workbench-registered authorisation for one trial fitter to rehearse a new
 * edition with named originals of the previous edition (`source`).
 */
export interface Permit {
  id: string;
  edition: number;
  participant: string;
  source: number;
  allow: PermitRule[];
}

/** An original that was actually taken from the source edition and used. */
export interface BorrowRecord {
  layer: Layer;
  serial: string;
  edition: number;
  fingerprint: string;
}

export type LoanProblem = 'absent' | 'damaged' | 'ambiguous' | 'claim-mismatch' | 'unused';

export interface LoanIssue {
  layer: Layer;
  serial: string;
  code: LoanProblem;
}

export interface PartRef {
  layer: Layer;
  piece: number;
  support: number;
  origin: string;
  serial: string | null;
  borrowed: boolean;
  reason: string;
}

export interface Shift {
  layer: Layer;
  piece: number;
  kind: 'support-shifted' | 'shape-changed';
  before: number | null;
  after: number | null;
  sourceSerial: string;
}

export interface SourceSheet {
  layer: Layer;
  serial: string;
  fingerprint: string;
  borrowed: boolean;
  pieces: {piece: number; support: number;
    shifted: 'support-shifted' | 'shape-changed' | null}[];
}

export interface BorrowView {
  edition: number;
  permit: Permit;
  intake: Intake;
  plan: Assembly;
  borrowed: BorrowRecord[];
  unavailable: LoanIssue[];
  shifted: Shift[];
  sources: SourceSheet[];
  categories: {rehearsal: PartRef[]; display: PartRef[]; retrial: PartRef[]};
  approved: boolean;
}

interface Candidate {
  layer: Layer;
  serial: string;
  edition: number;
  fingerprint: string;
  sheet: Sheet;
}

interface Slot {
  claimedLayer: Layer;
  claimedEdition: number;
  fingerprints: Set<string>;
  raw: Buffer | null;
  sheet: Sheet | null;
}

function digest(raw: Buffer) {
  return createHash('sha256').update(raw).digest('hex');
}

function layerIndex(layer: Layer) {
  return LAYERS.indexOf(layer);
}

function orderParts<T extends {layer: Layer; piece: number}>(rows: T[]) {
  return rows.sort((a, b) => layerIndex(a.layer) - layerIndex(b.layer) || a.piece - b.piece);
}

export function readPermit(raw: Permit): Permit {
  if (!raw || typeof raw !== 'object') {
    throw new RangeError('借用许可无效');
  }
  const {id, edition, participant, source, allow} = raw;
  if (typeof id !== 'string' || !SLUG.test(id)) {
    throw new RangeError('借用许可编号无法识别');
  }
  if (typeof participant !== 'string' || !SLUG.test(participant)) {
    throw new RangeError('借用许可的持有人无效');
  }
  if (!Number.isInteger(source) || source < 1 || source > 65535
      || !Number.isInteger(edition) || edition < 1 || edition > 65535 || source === edition) {
    throw new RangeError('借用许可的新版与来源版号无效');
  }
  if (!Array.isArray(allow) || !allow.length || allow.length > LAYERS.length) {
    throw new RangeError('借用许可的暂借范围无效');
  }
  const layers = new Set<Layer>();
  const serials = new Set<string>();
  const rules: PermitRule[] = [];
  for (const entry of allow) {
    const layer = entry?.layer as Layer;
    const list = entry?.serials;
    if (!LAYERS.includes(layer) || layers.has(layer)) {
      throw new RangeError('借用许可的暂借层重复或不受支持');
    }
    if (!Array.isArray(list) || !list.length || list.length > MAX_SERIALS) {
      throw new RangeError('借用许可的暂借原件清单无效');
    }
    const accepted: string[] = [];
    for (const serial of list) {
      if (typeof serial !== 'string' || !SLUG.test(serial) || serials.has(serial)) {
        throw new RangeError('借用许可中的原件编号无效或重复');
      }
      serials.add(serial);
      accepted.push(serial);
    }
    layers.add(layer);
    rules.push({layer, serials: accepted.sort()});
  }
  rules.sort((a, b) => layerIndex(a.layer) - layerIndex(b.layer));
  return {id, edition, participant, source, allow: rules};
}

function collect(serials: readonly string[], inputs: readonly Envelope[]) {
  const slots = new Map<string, Slot>();
  for (const envelope of inputs) {
    if (!serials.includes(envelope.serial)) {
      continue;
    }
    const slot = slots.get(envelope.serial) ?? {
      claimedLayer: envelope.claimedLayer, claimedEdition: envelope.claimedEdition,
      fingerprints: new Set<string>(), raw: null, sheet: null,
    };
    slot.fingerprints.add(digest(envelope.raw));
    if (!slot.sheet) {
      try {
        slot.sheet = openSheet(envelope.raw);
        slot.raw = envelope.raw;
      } catch {
        slot.sheet = null;
        slot.raw = null;
      }
    }
    slots.set(envelope.serial, slot);
  }
  return slots;
}

/**
 * Resolve the permitted source sheets for one layer. A sheet counts only when
 * its serial arrives once, the file opens, and both the arrival label and the
 * sheet itself name the permitted source edition and layer.
 */
function loanCandidates(rule: PermitRule, inputs: readonly Envelope[], permit: Permit,
  report: (issue: LoanIssue) => void) {
  const slots = collect(rule.serials, inputs);
  const usable: Candidate[] = [];
  for (const serial of rule.serials) {
    const slot = slots.get(serial);
    if (!slot) {
      report({layer: rule.layer, serial, code: 'absent'});
      continue;
    }
    if (slot.fingerprints.size > 1) {
      report({layer: rule.layer, serial, code: 'ambiguous'});
      continue;
    }
    if (!slot.sheet || !slot.raw) {
      report({layer: rule.layer, serial, code: 'damaged'});
      continue;
    }
    if (slot.claimedLayer !== rule.layer || slot.claimedEdition !== permit.source
        || slot.sheet.edition !== permit.source || slot.sheet.layer !== rule.layer) {
      report({layer: rule.layer, serial, code: 'claim-mismatch'});
      continue;
    }
    usable.push({layer: rule.layer, serial, edition: slot.sheet.edition,
      fingerprint: digest(slot.raw), sheet: slot.sheet});
  }
  return usable.sort((a, b) => a.serial.localeCompare(b.serial, 'en'));
}

function readBorrowing(rawBoard: Board, inputs: readonly Envelope[], rawPermit: Permit,
  participant?: string) {
  const board = readBoard(rawBoard);
  const permit = readPermit(rawPermit);
  if (permit.edition !== board.edition) {
    throw new RangeError('借用许可与展台版号不一致');
  }
  if (participant !== undefined && permit.participant !== participant) {
    throw new RangeError('借用许可不属于本次试贴员');
  }
  return {board, permit, intake: acceptDeliveries(inputs, board.edition)};
}

/**
 * Genuine new-edition originals always win. A source sheet is borrowed only
 * for a layer with no admitted new-edition original, and only within the
 * permit. Every permitted source sheet is still compared with the admitted
 * new-edition sheet so support shifts and shape changes are visible even when
 * that layer does not need borrowing.
 */
export function planBorrowing(rawBoard: Board, inputs: readonly Envelope[], rawPermit: Permit,
  participant?: string): BorrowView {
  const {board, permit, intake} = readBorrowing(rawBoard, inputs, rawPermit, participant);
  const unavailable: LoanIssue[] = [];
  const chosen: Partial<Record<Layer, Candidate>> = {};
  const sources: SourceSheet[] = [];
  const shifted: Shift[] = [];
  const seenShift = new Set<string>();
  for (const rule of permit.allow) {
    const official = intake.selected[rule.layer];
    const ruleIssues: LoanIssue[] = [];
    const usable = loanCandidates(rule, inputs, permit, issue => ruleIssues.push(issue));
    // Once the genuine new-edition sheet for a layer has arrived no loan is
    // needed, so missing permitted old serials are not reported as problems.
    if (!official) {
      unavailable.push(...ruleIssues);
    }
    for (const candidate of usable) {
      const pieces = candidate.sheet.pieces.map(piece => {
        const now = official?.sheet.pieces.find(entry => entry.id === piece.id);
        let changed: SourceSheet['pieces'][number]['shifted'] = null;
        if (now) {
          const sameShape = piece.x === now.x && piece.y === now.y
            && piece.width === now.width && piece.height === now.height;
          changed = piece.under !== now.under ? 'support-shifted'
            : !sameShape ? 'shape-changed' : null;
          if (changed) {
            const label = rule.layer + '/' + piece.id + '/' + changed;
            if (!seenShift.has(label)) {
              seenShift.add(label);
              shifted.push({layer: rule.layer, piece: piece.id, kind: changed,
                before: changed === 'support-shifted' ? piece.under : null,
                after: changed === 'support-shifted' ? now.under : null,
                sourceSerial: candidate.serial});
            }
          }
        }
        return {piece: piece.id, support: piece.under, shifted: changed};
      }).sort((a, b) => a.piece - b.piece);
      sources.push({layer: rule.layer, serial: candidate.serial,
        fingerprint: candidate.fingerprint, borrowed: false, pieces});
    }
    if (!official && usable.length) {
      // Prefer a sheet whose pieces can assemble against the new board; ties
      // fall to the earliest serial so the choice is reproducible.
      const scored = usable.map(candidate => {
        const trial: Intake = {edition: intake.edition,
          selected: {...intake.selected, [rule.layer]: {serial: candidate.serial,
            claimedLayer: rule.layer, claimedEdition: candidate.edition,
            fingerprint: candidate.fingerprint, sheet: candidate.sheet}},
          absent: [], oldEditions: [], issues: [], repeats: 0};
        const attempt = assemblyPlan(trial, board);
        return {candidate,
          rejected: attempt.rejected.filter(row => row.layer === rule.layer).length};
      }).sort((a, b) => a.rejected - b.rejected
        || a.candidate.serial.localeCompare(b.candidate.serial, 'en'));
      chosen[rule.layer] = scored[0]!.candidate;
      for (const loser of scored.slice(1)) {
        unavailable.push({layer: rule.layer, serial: loser.candidate.serial, code: 'unused'});
      }
    }
  }
  const selected: Intake['selected'] = {...intake.selected};
  for (const layer of LAYERS) {
    const candidate = chosen[layer];
    if (candidate) {
      selected[layer] = {serial: candidate.serial, claimedLayer: layer,
        claimedEdition: candidate.edition, fingerprint: candidate.fingerprint, sheet: candidate.sheet};
    }
  }
  const mixed: Intake = {
    edition: intake.edition, selected,
    absent: LAYERS.filter(layer => !selected[layer]),
    oldEditions: intake.oldEditions, issues: intake.issues, repeats: intake.repeats,
  };
  const plan = assemblyPlan(mixed, board);
  const borrowed: BorrowRecord[] = LAYERS.flatMap(layer => {
    const candidate = chosen[layer];
    return candidate ? [{layer, serial: candidate.serial, edition: candidate.edition,
      fingerprint: candidate.fingerprint}] : [];
  });
  for (const source of sources) {
    source.borrowed = borrowed.some(row => row.layer === source.layer && row.serial === source.serial);
  }
  const loanAt = new Map(borrowed.map(row => [row.layer, row]));
  const placements = new Map(plan.placements.map(piece => [piece.layer + '/' + piece.id, piece]));
  const borrowedAt = (layer: Layer, origin: string) => loanAt.get(layer)?.fingerprint === origin;
  const restsOnBorrowed = (start: Assembly['placements'][number]) => {
    let level = layerIndex(start.layer);
    let under = start.under;
    const guard = new Set<string>();
    while (level > 0) {
      const label = LAYERS[level - 1]! + '/' + under;
      if (guard.has(label)) {
        return false;
      }
      guard.add(label);
      const anchor = placements.get(label);
      if (!anchor) {
        return false;
      }
      if (borrowedAt(anchor.layer, anchor.origin)) {
        return true;
      }
      under = anchor.under;
      level--;
    }
    return false;
  };
  const serialAt = (layer: Layer, origin: string) => {
    const loan = loanAt.get(layer);
    if (loan?.fingerprint === origin) {
      return loan.serial;
    }
    const official = intake.selected[layer];
    return official?.fingerprint === origin ? official.serial : null;
  };
  const rehearsal: PartRef[] = [];
  const display: PartRef[] = [];
  const retrial: PartRef[] = [];
  for (const piece of plan.placements) {
    const ref: PartRef = {layer: piece.layer, piece: piece.id, support: piece.under,
      origin: piece.origin, serial: serialAt(piece.layer, piece.origin),
      borrowed: borrowedAt(piece.layer, piece.origin), reason: ''};
    if (ref.borrowed) {
      rehearsal.push({...ref, reason: 'borrowed'});
    } else if (restsOnBorrowed(piece)) {
      retrial.push({...ref, reason: 'support-borrowed'});
    } else {
      display.push(ref);
    }
  }
  for (const rejection of plan.rejected) {
    const loan = chosen[rejection.layer];
    retrial.push({layer: rejection.layer, piece: rejection.id, support: 0, origin: '',
      serial: intake.selected[rejection.layer]?.serial ?? loan?.serial ?? null,
      borrowed: Boolean(loan), reason: rejection.reason});
  }
  return {
    edition: board.edition, permit, intake: mixed, plan, borrowed,
    unavailable: [...unavailable].sort((a, b) => layerIndex(a.layer) - layerIndex(b.layer)
      || a.serial.localeCompare(b.serial, 'en')),
    shifted: orderParts(shifted),
    sources: sources.sort((a, b) => layerIndex(a.layer) - layerIndex(b.layer)
      || a.serial.localeCompare(b.serial, 'en')),
    categories: {rehearsal: orderParts(rehearsal), display: orderParts(display),
      retrial: orderParts(retrial)},
    approved: plan.approved,
  };
}

export interface BorrowVerdict {
  edition: number;
  permit: {id: string; participant: string; source: number};
  approved: boolean;
  borrowed: BorrowRecord[];
  unavailable: LoanIssue[];
  shifted: Shift[];
  sources: SourceSheet[];
  categories: BorrowView['categories'];
}

export function borrowReport(rawBoard: Board, inputs: readonly Envelope[], rawPermit: Permit,
  participant: string): BorrowVerdict {
  const view = planBorrowing(rawBoard, inputs, rawPermit, participant);
  return {
    edition: view.edition,
    permit: {id: view.permit.id, participant: view.permit.participant, source: view.permit.source},
    approved: view.approved, borrowed: view.borrowed, unavailable: view.unavailable,
    shifted: view.shifted, sources: view.sources, categories: view.categories,
  };
}

/** A rehearsal that can be archived and reopened without its input directory. */
export interface RehearsalRecord {
  edition: number;
  participant: string;
  permit: Permit;
  board: Board;
  intake: Intake;
  plan: Assembly;
  borrowed: BorrowRecord[];
  actions: Tryout[];
  receipt: string;
}

export interface Promotion {
  edition: number;
  participant: string;
  rehearsal: string;
  displayEligible: boolean;
  qualified: {layer: Layer; piece: number; support: number; serial: string; origin: string}[];
  retrial: {layer: Layer; piece: number; reason: string; serial: string | null}[];
  evidence: {layer: Layer; borrowedSerial: string; officialSerial: string | null;
    officialFingerprint: string | null; match: boolean}[];
}

export type PromotionProblem = 'official-not-arrived' | 'piece-missing'
  | 'support-shifted' | 'shape-changed' | 'support-missing' | 'unsupported';

/**
 * Compare a confirmed rehearsal against the originals that have since arrived.
 * A rehearsal piece survives only when its own layer and every support beneath
 * it have an actual new-edition original whose support and shape still match.
 * Anything else is sent back for re-trial rather than qualified for display.
 */
export function promote(record: RehearsalRecord, inputs: readonly Envelope[]): Promotion {
  const fresh = acceptDeliveries(inputs, record.edition);
  const officialPlan = assemblyPlan(fresh, record.board);
  const placements = new Map(record.plan.placements.map(piece => [piece.layer + '/' + piece.id, piece]));
  const qualified: Promotion['qualified'] = [];
  const retrial: Promotion['retrial'] = [];
  for (const start of record.plan.placements) {
    let current = start;
    let level = layerIndex(start.layer);
    let reason: PromotionProblem | null = null;
    for (;;) {
      const official = fresh.selected[current.layer];
      if (!official) {
        reason = 'official-not-arrived';
        break;
      }
      const now = official.sheet.pieces.find(piece => piece.id === current.id);
      if (!now) {
        reason = 'piece-missing';
        break;
      }
      const placed = officialPlan.placements.find(piece =>
        piece.layer === current.layer && piece.id === current.id);
      if (!placed) {
        reason = 'unsupported';
        break;
      }
      if (now.under !== current.under) {
        reason = 'support-shifted';
        break;
      }
      if (now.x !== current.x || now.y !== current.y
          || now.width !== current.width || now.height !== current.height) {
        reason = 'shape-changed';
        break;
      }
      if (level === 0) {
        break;
      }
      const below = placements.get(LAYERS[level - 1]! + '/' + current.under);
      if (!below) {
        reason = 'support-missing';
        break;
      }
      current = below;
      level--;
    }
    const loan = record.borrowed.find(row => row.layer === start.layer);
    if (reason) {
      retrial.push({layer: start.layer, piece: start.id, reason,
        serial: loan?.serial ?? record.intake.selected[start.layer]?.serial ?? null});
    } else {
      const official = fresh.selected[start.layer]!;
      qualified.push({layer: start.layer, piece: start.id, support: start.under,
        serial: official.serial, origin: official.fingerprint});
    }
  }
  const evidence: Promotion['evidence'] = record.borrowed.map(loan => {
    const official = fresh.selected[loan.layer];
    const pieces = record.plan.placements.filter(piece => piece.layer === loan.layer);
    const cleared = pieces.every(piece => qualified.some(row =>
      row.layer === piece.layer && row.piece === piece.id));
    return {layer: loan.layer, borrowedSerial: loan.serial,
      officialSerial: official?.serial ?? null,
      officialFingerprint: official?.fingerprint ?? null,
      match: Boolean(official) && cleared};
  });
  return {
    edition: record.edition, participant: record.participant, rehearsal: record.receipt,
    displayEligible: record.plan.approved && officialPlan.approved && retrial.length === 0
      && evidence.every(row => row.match),
    qualified: orderParts(qualified), retrial: orderParts(retrial), evidence,
  };
}

/** Replace rehearsal fingerprints with those of the newly arrived originals. */
export function rebindActions(record: RehearsalRecord, official: Assembly): Tryout[] {
  const placements = new Map(official.placements.map(piece => [piece.layer + '/' + piece.id, piece]));
  return record.actions.map(action => {
    const piece = placements.get(action.layer + '/' + action.piece);
    if (!piece) {
      throw new RangeError('新版原件中找不到排练过的部件：' + action.layer + '/' + action.piece);
    }
    return {...action, fingerprint: piece.origin};
  });
}

export interface LedgerRecord {
  edition: number;
  participant: string;
  receipt: string;
  intake: Intake;
  plan: Assembly;
  borrowed: BorrowRecord[];
  permit: Permit | null;
  trial: Tryout[];
}

/**
 * Remote lookup: per archive, the trial positions and the actual original
 * number used for every piece, including originals borrowed for rehearsal.
 */
export function ledgerRows(records: readonly LedgerRecord[]) {
  if (!records || records.length < 1 || records.length > 8) {
    throw new RangeError('台账核对需要一至八份凭据');
  }
  return records.map(record => {
    const loan = new Map(record.borrowed.map(row => [row.layer, row.serial]));
    const serialFor = (layer: Layer) => loan.get(layer) ?? record.intake.selected[layer]?.serial ?? null;
    return {
      edition: record.edition,
      participant: record.participant,
      receipt: record.receipt,
      temporary: record.borrowed.length > 0,
      permit: record.permit?.id ?? null,
      positions: record.plan.placements.map(piece => ({
        layer: piece.layer, piece: piece.id, x: piece.x, y: piece.y,
        support: piece.under, serial: serialFor(piece.layer),
      })),
      trials: record.trial.map(action => ({index: action.index, kind: action.kind,
        layer: action.layer, piece: action.piece, serial: serialFor(action.layer)})),
      borrowed: record.borrowed,
    };
  }).sort((a, b) => a.edition - b.edition
    || a.participant.localeCompare(b.participant, 'en')
    || a.receipt.localeCompare(b.receipt, 'en'));
}
