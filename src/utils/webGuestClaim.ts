/**
 * Claim payload for a web guest added with "+ I'm not listed".
 * Postgres 22023 is invalid_parameter_value. The share RPC raises it when
 * the participant id is not a UUID, the guest session is not a UUID, or the
 * requested twelfths do not fit the line. A null fraction is one unit.
 * Equal-split joins are a separate action: a full line is not a refusal.
 */

import { activeClaimPence } from '@/utils/ledgerMath';

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKS_PER_UNIT = 720720;
const TWELFTHS_PER_UNIT = 12;

export type GuestFractionClaim = {
  participantId: string;
  twelfths: number | null;
};

export function isGuestSessionUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_TEXT.test(value.trim());
}

/** A missing fraction is one unit, never the whole multi-quantity line. */
export function occupiedTwelfths(claimedTwelfths: number | null, quantity: number): number {
  const capacity = Math.max(1, Math.trunc(quantity) || 1) * TWELFTHS_PER_UNIT;
  if (claimedTwelfths == null) return Math.min(TWELFTHS_PER_UNIT, capacity);
  const ticks = Math.trunc(claimedTwelfths);
  if (!Number.isFinite(ticks)) return 0;
  return Math.max(0, Math.min(capacity, ticks));
}

/** Twelfths still available to this person. Their own row does not count against them. */
export function guestClaimRoom(input: {
  quantity: number;
  claims: readonly GuestFractionClaim[];
  participantId: string;
}): number {
  const capacity = Math.max(1, Math.trunc(input.quantity) || 1) * TWELFTHS_PER_UNIT;
  const others = input.claims.reduce((sum, claim) => (
    claim.participantId === input.participantId ? sum : sum + occupiedTwelfths(claim.twelfths, input.quantity)
  ), 0);
  return Math.max(0, capacity - Math.min(capacity, others));
}

/**
 * Twelfths safe to send. Null means the row would not change, so the client
 * must not call the RPC (a full line used to raise 22023).
 */
export function capGuestClaimTwelfths(input: {
  requested: number;
  quantity: number;
  claims: readonly GuestFractionClaim[];
  participantId: string;
}): number | null {
  const requested = Math.trunc(input.requested);
  if (!Number.isFinite(requested)) return null;
  const room = guestClaimRoom(input);
  const capped = Math.max(0, Math.min(Math.max(0, requested), room));
  const mine = input.claims.find((claim) => claim.participantId === input.participantId);
  const current = mine ? occupiedTwelfths(mine.twelfths, input.quantity) : 0;
  if (capped === current) return null;
  return capped;
}

export function webGuestJoinPayload(
  displayName: string,
  guestSessionId: string,
): { display_name: string; guest_session_id: string } | null {
  const name = displayName.trim();
  if (!isGuestSessionUuid(guestSessionId)) return null;
  if (name.length < 1 || name.length > 40 || name.includes('@')) return null;
  return { display_name: name, guest_session_id: guestSessionId.trim() };
}

export function webGuestClaimPayload(input: {
  itemId: string;
  participantId: string;
  guestSessionId?: string | null;
  displayName?: string | null;
  twelfths: number;
}): Record<string, unknown> | null {
  if (!isGuestSessionUuid(input.itemId) || !isGuestSessionUuid(input.participantId)) return null;
  const twelfths = Math.trunc(input.twelfths);
  if (!Number.isInteger(twelfths) || twelfths < 0 || twelfths > 2400) return null;
  const payload: Record<string, unknown> = {
    item_id: input.itemId.trim(),
    participant_id: input.participantId.trim(),
    claimed_twelfths: twelfths,
  };
  const session = input.guestSessionId?.trim() ?? '';
  const name = input.displayName?.trim() ?? '';
  // A non-UUID session is omitted. Sending it used to fail the claim RPC.
  if (!isGuestSessionUuid(session)) return payload;
  payload.guest_session_id = session;
  if (name.length >= 1 && name.length <= 40 && !name.includes('@')) payload.display_name = name;
  return payload;
}

/** Null means delete the guest's claim. Zero ticks must not be inserted. */
export function guestLedgerTicks(twelfths: number): number | null {
  const units = Math.trunc(twelfths);
  if (!Number.isFinite(units) || units <= 0) return null;
  return (units * TICKS_PER_UNIT) / TWELFTHS_PER_UNIT;
}

export type GuestClaimRejection = 'invalid_participant' | 'invalid_guest' | 'invalid_share';

/**
 * Why this claim would raise Postgres 22023. Null means the RPC can accept it.
 * A missing session is not a rejection: the share token and unpaid participant
 * id are enough, and the server backfills guest_session_id.
 */
export function guestClaimRejection(input: {
  guestSessionId?: string | null;
  participantId: string;
  quantity: number;
  requestedTwelfths: number;
  claims: readonly GuestFractionClaim[];
}): GuestClaimRejection | null {
  if (!isGuestSessionUuid(input.participantId)) return 'invalid_participant';
  const session = input.guestSessionId?.trim() ?? '';
  if (session && !isGuestSessionUuid(session)) return 'invalid_guest';
  const requested = Math.trunc(input.requestedTwelfths);
  if (!Number.isInteger(input.requestedTwelfths) || requested < 0 || requested > 2400) return 'invalid_share';
  if (requested > guestClaimRoom(input)) return 'invalid_share';
  const ticks = guestLedgerTicks(requested);
  const capacityTicks = Math.max(1, Math.trunc(input.quantity) || 1) * TICKS_PER_UNIT;
  if (ticks != null && ticks > capacityTicks) return 'invalid_share';
  return null;
}

export type WebGuestIdentity =
  | { ok: true; participantId: string; guestSessionId: string | null }
  | { ok: false; code: 'HOST_LOCKED' | 'ALREADY_PAID' | 'INVALID_PARTICIPANT'; message: string };

/**
 * The session the claim RPC will accept for this seat.
 * The server's guest_session_id wins over localStorage. An empty store is
 * fine. A host or paid seat cannot be claimed from an anonymous browser.
 */
export function resolveWebGuestSession(input: {
  participantId: string | null;
  serverSessionId?: string | null;
  storedSessionId?: string | null;
  isHost: boolean;
  isPaid: boolean;
  userId?: string | null;
  hostUserId?: string | null;
  viewerIsHost?: boolean;
}): WebGuestIdentity {
  const participantId = input.participantId?.trim() ?? '';
  if (!isGuestSessionUuid(participantId)) {
    return { ok: false, code: 'INVALID_PARTICIPANT', message: 'Choose who is claiming.' };
  }
  const userId = input.userId?.trim() ?? '';
  const hostId = input.hostUserId?.trim() ?? '';
  const hostSeat = input.isHost || (userId !== '' && hostId !== '' && userId === hostId);
  if (hostSeat && !input.viewerIsHost) {
    return { ok: false, code: 'HOST_LOCKED', message: 'The host claims their own items.' };
  }
  if (!hostSeat && input.isPaid) {
    return { ok: false, code: 'ALREADY_PAID', message: 'This share is already marked paid.' };
  }
  if (hostSeat) return { ok: true, participantId, guestSessionId: null };
  const server = input.serverSessionId?.trim() ?? '';
  const stored = input.storedSessionId?.trim() ?? '';
  const guestSessionId = isGuestSessionUuid(server) ? server : (isGuestSessionUuid(stored) ? stored : null);
  return { ok: true, participantId, guestSessionId };
}

export type GuestClaimDecision =
  | { ok: true; twelfths: number }
  | { ok: false; code: 'UNCHANGED' | 'FULL' | 'INVALID'; message: string };

/** Absolute twelfths to save. UNCHANGED is a no-op. FULL is an inline error. */
export function guestClaimDecision(input: {
  requested: number;
  quantity: number;
  participantId: string;
  claims: readonly GuestFractionClaim[];
}): GuestClaimDecision {
  const requested = Math.trunc(input.requested);
  if (!Number.isFinite(requested)) {
    return { ok: false, code: 'INVALID', message: 'Could not update that item. (INVALID)' };
  }
  const capped = capGuestClaimTwelfths({ ...input, requested });
  if (capped == null) {
    const room = guestClaimRoom(input);
    const mine = input.claims.find((claim) => claim.participantId === input.participantId);
    const current = mine ? occupiedTwelfths(mine.twelfths, input.quantity) : 0;
    if (requested > 0 && current === 0 && room <= 0) {
      return { ok: false, code: 'FULL', message: 'That item is already claimed. (INVALID)' };
    }
    return { ok: false, code: 'UNCHANGED', message: '' };
  }
  return { ok: true, twelfths: capped };
}

export function claimsAfterGuestEdit(
  claims: readonly GuestFractionClaim[],
  participantId: string,
  twelfths: number,
): GuestFractionClaim[] {
  const rest = claims.filter((claim) => claim.participantId !== participantId);
  if (twelfths <= 0) return rest;
  return [...rest, { participantId, twelfths }];
}

/** Null refuses a host seat so an anonymous browser cannot mark the host paid. */
export function webGuestPayPayload(input: {
  participantId: string;
  isPaid: boolean;
  isHost: boolean;
  viewerIsHost?: boolean;
}): { participant_id: string; is_paid: boolean } | null {
  if (!isGuestSessionUuid(input.participantId)) return null;
  if (input.isHost && !input.viewerIsHost) return null;
  return { participant_id: input.participantId.trim(), is_paid: input.isPaid === true };
}

/** Inline banner text. Always includes a machine code. */
export function formatShareError(code: string | null | undefined, message: string, fallback: string): string {
  const safeCode = code && /^[A-Z0-9_]{2,40}$/.test(code) ? code : 'FAILED';
  const text = message.trim() || fallback;
  if (text.includes(`(${safeCode})`)) return text;
  return `${text} (${safeCode})`;
}

export function guestParticipantStorageKey(token: string): string {
  return `velor.share.participant.${token}`;
}

export function guestSessionStorageKey(token: string): string {
  return `velor.share.guest-session.${token}`;
}

export type EqualSplitSeat = {
  participantId: string;
  createdAt: string;
};

/** Whole line in ticks. One unit is 720720. A 3× line is 3 × 720720. */
export function equalSplitTotalTicks(quantity = 1): number {
  const count = Math.max(1, Math.trunc(quantity) || 1);
  return count * TICKS_PER_UNIT;
}

/**
 * Equal shares ordered by (createdAt ASC, participantId ASC).
 * The first `total % N` people receive one extra tick. The sum is the line.
 */
export function equalSplitTickShares(
  claimants: readonly EqualSplitSeat[],
  quantity = 1,
): { participantId: string; ticks: number }[] {
  const ordered = sortEqualSeats(claimants);
  const count = ordered.length;
  if (count === 0) return [];
  const total = equalSplitTotalTicks(quantity);
  const base = Math.floor(total / count);
  const remainder = total - base * count;
  return ordered.map((seat, index) => ({
    participantId: seat.participantId,
    ticks: base + (index < remainder ? 1 : 0),
  }));
}

/** Penny waterfall over equal ticks. The slices sum to the line total. */
export function equalSplitLinePence(input: {
  linePence: number;
  quantity?: number;
  claimants: readonly EqualSplitSeat[];
}): {
  ticks: { participantId: string; ticks: number }[];
  pence: { id: string; allocatedPence: number }[];
  totalTicks: number;
  totalPence: number;
} {
  const quantity = input.quantity ?? 1;
  const ticks = equalSplitTickShares(input.claimants, quantity);
  const totalTicks = equalSplitTotalTicks(quantity);
  const priced = activeClaimPence({
    lineTotalPence: input.linePence,
    totalTicks,
    claims: ticks.map((row) => ({ id: row.participantId, ticks: row.ticks })),
  });
  return {
    ticks,
    pence: priced.claims,
    totalTicks,
    totalPence: priced.totalAllocatedPence,
  };
}

/** 1 of 3 on a £37.50 line is one unit of ticks, priced at £12.50. */
export function unitSlicePence(linePence: number, quantity: number, units: number): number {
  const count = Math.max(1, Math.trunc(quantity) || 1);
  const take = Math.max(0, Math.trunc(units));
  const totalTicks = count * TICKS_PER_UNIT;
  const ticks = Math.min(totalTicks, take * TICKS_PER_UNIT);
  if (ticks <= 0) return 0;
  return activeClaimPence({
    lineTotalPence: linePence,
    totalTicks,
    claims: [{ id: 'slice', ticks }],
  }).totalAllocatedPence;
}

export function joinEqualSplit(seats: readonly EqualSplitSeat[], seat: EqualSplitSeat): EqualSplitSeat[] {
  if (seats.some((row) => row.participantId === seat.participantId)) return [...seats];
  return [...seats, seat];
}

export function leaveEqualSplit(seats: readonly EqualSplitSeat[], participantId: string): EqualSplitSeat[] {
  return seats.filter((row) => row.participantId !== participantId);
}

export type SingleItemTap = 'claim_all' | 'release' | 'join_equal' | 'leave_equal';

/** Row tap on a 1× item. A line other people already hold is a join, never a no-op. */
export function singleItemTap(participantId: string, claimIds: readonly string[]): SingleItemTap {
  const mine = claimIds.includes(participantId);
  const others = claimIds.some((id) => id !== participantId);
  if (!mine && !others) return 'claim_all';
  if (mine && !others) return 'release';
  if (!mine) return 'join_equal';
  return 'leave_equal';
}

/** Split toggles membership. A full line and a Paid claimant do not block the join. */
export function guestEqualSplitDecision(input: {
  participantId: string;
  claimIds: readonly string[];
}): { ok: true; action: 'join_equal' | 'leave_equal' } {
  const action = input.claimIds.includes(input.participantId) ? 'leave_equal' : 'join_equal';
  return { ok: true, action };
}

export function splitWaysLabel(count: number): string | null {
  const people = Math.trunc(count);
  if (people < 2) return null;
  return `Split ${people} ways`;
}

export function splitButtonLabel(inSplit: boolean): string {
  return inSplit ? 'Split · In' : 'Split';
}

export function claimantBadgeOverflow<T>(entries: readonly T[], limit = 4): { shown: T[]; extra: number } {
  const cap = Math.max(1, Math.trunc(limit) || 4);
  if (entries.length <= cap) return { shown: [...entries], extra: 0 };
  return { shown: entries.slice(0, cap), extra: entries.length - cap };
}

export function claimsAfterEqualToggle(
  claims: readonly GuestFractionClaim[],
  participantId: string,
): GuestFractionClaim[] {
  const inSplit = claims.some((claim) => claim.participantId === participantId);
  const next = inSplit
    ? claims.filter((claim) => claim.participantId !== participantId)
    : [...claims, { participantId, twelfths: null }];
  return next.map((claim) => ({ participantId: claim.participantId, twelfths: null }));
}

/** Join or leave. No claimed_twelfths, so a full line is not sent as a unit claim. */
export function webGuestEqualSplitPayload(input: {
  itemId: string;
  participantId: string;
  guestSessionId?: string | null;
  displayName?: string | null;
  isHost?: boolean;
  viewerIsHost?: boolean;
}): Record<string, unknown> | null {
  if (!isGuestSessionUuid(input.itemId) || !isGuestSessionUuid(input.participantId)) return null;
  if (input.isHost && !input.viewerIsHost) return null;
  const payload: Record<string, unknown> = {
    item_id: input.itemId.trim(),
    participant_id: input.participantId.trim(),
    equal_split: true,
  };
  const session = input.guestSessionId?.trim() ?? '';
  const name = input.displayName?.trim() ?? '';
  if (!isGuestSessionUuid(session)) return payload;
  payload.guest_session_id = session;
  if (name.length >= 1 && name.length <= 40 && !name.includes('@')) payload.display_name = name;
  return payload;
}

function sortEqualSeats(claimants: readonly EqualSplitSeat[]): EqualSplitSeat[] {
  const byId = new Map<string, EqualSplitSeat>();
  for (const seat of claimants) {
    const existing = byId.get(seat.participantId);
    if (!existing || seat.createdAt < existing.createdAt) byId.set(seat.participantId, seat);
  }
  return [...byId.values()].sort((left, right) => {
    if (left.createdAt < right.createdAt) return -1;
    if (left.createdAt > right.createdAt) return 1;
    if (left.participantId < right.participantId) return -1;
    if (left.participantId > right.participantId) return 1;
    return 0;
  });
}
