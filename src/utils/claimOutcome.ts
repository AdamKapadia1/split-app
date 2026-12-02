import type { TelemetryHints } from '@/utils/errorClassification';

/**
 * One claim attempt. Expected business results stay on the device.
 * Only auth and system faults are eligible for a single Sentry report.
 */
export type ClaimOutcome =
  | { ok: true; claimId: string; allocatedPence: number; remainingTicks: number; idempotentReplay?: boolean }
  | {
      ok: false;
      category: 'conflict' | 'validation' | 'auth' | 'system';
      code: string;
      userMessage: string;
      remainingTicks?: number;
      lastClaimantName?: string | null;
      sqlstate?: string;
    };

export type ClaimTelemetryMeta = {
  billItemId?: string;
  requestedTicks?: number;
  remainingTicks?: number;
  sqlstate?: string;
};

const PLACEHOLDER_PARTICIPANT_IDS = new Set([
  '11111111-1111-4111-a111-111111111111',
  '22222222-2222-4222-a222-222222222222',
  '33333333-3333-4333-a333-333333333333',
]);

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONFLICT_CODES = new Set(['INSUFFICIENT_REMAINING', 'ALREADY_PAID', 'CONFLICT']);
const VALIDATION_CODES = new Set([
  'COMPLIMENTARY_ITEM',
  'NOT_CLAIMABLE',
  'INVALID_TICKS',
  'INVALID_PAYLOAD',
  'INVALID_PARTICIPANT',
  'ITEM_NOT_FOUND',
  'NOT_FOUND',
]);
const AUTH_CODES = new Set(['UNAUTHORIZED', 'FORBIDDEN']);

const USER_MESSAGE: Record<string, string> = {
  INSUFFICIENT_REMAINING: 'Someone else just took the rest of this item.',
  ALREADY_PAID: 'This item is already settled.',
  COMPLIMENTARY_ITEM: 'This item is complimentary, so there is nothing to claim.',
  NOT_CLAIMABLE: 'This item is complimentary, so there is nothing to claim.',
  INVALID_TICKS: 'Choose a valid share of this item.',
  INVALID_PAYLOAD: 'Choose a valid share of this item.',
  INVALID_PARTICIPANT: 'Choose a real person before claiming.',
  ITEM_NOT_FOUND: 'That item is no longer on the bill.',
  NOT_FOUND: 'That item is no longer on the bill.',
  UNAUTHORIZED: 'You do not have access to this bill.',
  FORBIDDEN: 'You do not have access to this bill.',
  CONFLICT: 'That claim was just updated. Pull to refresh and try again.',
};

export function createClaimIdempotencyKey(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  const bytes = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isPlaceholderParticipantId(value: string | null | undefined): boolean {
  if (!value) return false;
  return PLACEHOLDER_PARTICIPANT_IDS.has(value.trim().toLowerCase());
}

export function isClaimParticipantId(value: string | null | undefined): value is string {
  if (!value) return false;
  const id = value.trim();
  return UUID_TEXT.test(id) && !isPlaceholderParticipantId(id);
}

/** Stop a claim before it reaches Postgres when the request itself is invalid. */
export function guardClaimRequest(input: {
  requestedTicks: number;
  onBehalfOfUserId?: string | null;
}): ClaimOutcome | null {
  if (!Number.isSafeInteger(input.requestedTicks) || input.requestedTicks <= 0) {
    return failure('validation', 'INVALID_TICKS', USER_MESSAGE.INVALID_TICKS);
  }
  if (input.onBehalfOfUserId == null || input.onBehalfOfUserId === '') return null;
  if (!isClaimParticipantId(input.onBehalfOfUserId)) {
    return failure('validation', 'INVALID_PARTICIPANT', USER_MESSAGE.INVALID_PARTICIPANT);
  }
  return null;
}

export function claimOutcomeFromRpc(payload: unknown): ClaimOutcome {
  const row = asRecord(payload);
  if (!row) {
    return failure('system', 'SYSTEM', 'Could not update that item. Try again.');
  }
  if (row.ok === true) {
    const claimId = text(row.claim_id) ?? text(row.claimId) ?? '';
    return {
      ok: true,
      claimId,
      allocatedPence: integer(row.allocated_pence ?? row.allocatedPence) ?? 0,
      remainingTicks: integer(row.remaining_ticks ?? row.remainingTicks) ?? 0,
      idempotentReplay: row.idempotent_replay === true || row.idempotentReplay === true,
    };
  }
  const code = (text(row.code) ?? 'SYSTEM').toUpperCase();
  const category = categoryFor(code);
  const remaining = integer(row.remaining_ticks ?? row.remainingTicks);
  const outcome = failure(category, code, USER_MESSAGE[code] ?? (category === 'system' ? 'Could not update that item. Try again.' : 'That claim could not be saved.'));
  if (remaining != null) outcome.remainingTicks = remaining;
  const last = text(row.last_claimant_name ?? row.lastClaimantName);
  if (last) outcome.lastClaimantName = last;
  const sqlstate = text(row.sqlstate);
  if (sqlstate) outcome.sqlstate = sqlstate;
  return outcome;
}

export function claimOutcomeFromThrown(error: unknown): ClaimOutcome {
  const row = asRecord(error);
  const message = error instanceof Error ? error.message : text(row?.message) ?? '';
  const pg = text(row?.code);
  const sqlstate = pg && /^[0-9A-Z]{5}$/.test(pg) ? pg : undefined;
  const lowered = message.toLowerCase();
  if (lowered.includes('network') || lowered.includes('failed to fetch') || lowered.includes('offline') || lowered.includes('timeout')) {
    const outcome = failure('system', 'NETWORK', 'You appear to be offline. Try again in a moment.');
    if (sqlstate) outcome.sqlstate = sqlstate;
    return outcome;
  }
  if (sqlstate === '42501' || lowered.includes('permission denied') || lowered.includes('jwt')) {
    const outcome = failure('auth', 'UNAUTHORIZED', USER_MESSAGE.UNAUTHORIZED);
    outcome.sqlstate = sqlstate;
    return outcome;
  }
  const outcome = failure('system', 'SYSTEM', 'Could not update that item. Try again.');
  if (sqlstate) outcome.sqlstate = sqlstate;
  return outcome;
}

/**
 * Service-boundary reporter. Conflict and validation return without a call.
 * Auth and system faults invoke `report` once. Screens must not call it again.
 */
export function reportClaimOutcome(
  outcome: ClaimOutcome,
  report: (error: unknown, hints?: TelemetryHints) => void,
  meta: ClaimTelemetryMeta = {},
): void {
  if (outcome.ok || outcome.category === 'conflict' || outcome.category === 'validation') return;
  const sqlstate = outcome.sqlstate ?? meta.sqlstate ?? 'none';
  report(
    {
      name: 'ClaimError',
      code: outcome.code,
      message: `claim ${outcome.code}`,
    },
    {
      scope: 'receiptservice',
      operation: 'claim',
      tags: {
        domain: 'claim',
        rpc_code: outcome.code,
        pg_code: sqlstate,
        bill_item_id: meta.billItemId,
        requested_ticks: meta.requestedTicks,
        remaining_ticks: meta.remainingTicks ?? outcome.remainingTicks,
      },
    },
  );
}

/** Screen copy only. This never reports. */
export function claimScreenMessage(outcome: ClaimOutcome): string | null {
  if (outcome.ok) return null;
  if (outcome.code === 'INSUFFICIENT_REMAINING' && outcome.lastClaimantName) {
    return `Claimed by ${outcome.lastClaimantName}.`;
  }
  return outcome.userMessage;
}

function categoryFor(code: string): 'conflict' | 'validation' | 'auth' | 'system' {
  if (CONFLICT_CODES.has(code)) return 'conflict';
  if (VALIDATION_CODES.has(code)) return 'validation';
  if (AUTH_CODES.has(code)) return 'auth';
  return 'system';
}

function failure(
  category: 'conflict' | 'validation' | 'auth' | 'system',
  code: string,
  userMessage: string,
): Extract<ClaimOutcome, { ok: false }> {
  return { ok: false, category, code, userMessage };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function integer(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}
