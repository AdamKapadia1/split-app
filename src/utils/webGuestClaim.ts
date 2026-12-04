/**
 * Claim payload for a web guest added with "+ I'm not listed".
 * Postgres 22023 is invalid_parameter_value. The share RPC raises it when
 * the participant id is not a UUID, the guest session is not a UUID, or the
 * requested twelfths do not fit the line. A null fraction is one unit.
 */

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

/** Why this claim would raise Postgres 22023. Null means the RPC can accept it. */
export function guestClaimRejection(input: {
  guestSessionId: string;
  participantId: string;
  quantity: number;
  requestedTwelfths: number;
  claims: readonly GuestFractionClaim[];
}): GuestClaimRejection | null {
  if (!isGuestSessionUuid(input.participantId)) return 'invalid_participant';
  if (!isGuestSessionUuid(input.guestSessionId)) return 'invalid_guest';
  const requested = Math.trunc(input.requestedTwelfths);
  if (!Number.isInteger(input.requestedTwelfths) || requested < 0 || requested > 2400) return 'invalid_share';
  if (requested > guestClaimRoom(input)) return 'invalid_share';
  const ticks = guestLedgerTicks(requested);
  const capacityTicks = Math.max(1, Math.trunc(input.quantity) || 1) * TICKS_PER_UNIT;
  if (ticks != null && ticks > capacityTicks) return 'invalid_share';
  return null;
}
