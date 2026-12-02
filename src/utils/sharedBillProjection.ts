/**
 * Projects the host ledger (bill item claims, in ticks) into the shared-bill
 * payload `get_shared_bill` returns. Null twelfths stay a Build 14 whole-item
 * claim. A positive tick count becomes twelfths of a unit (12 per unit).
 */

import { TICKS_PER_UNIT } from '@/utils/ledgerMath';
import { TWELFTHS_PER_UNIT } from '@/utils/guestShareLedger';

export type LedgerClaim = {
  itemId: string;
  userId: string | null;
  guestSessionId: string | null;
  displayName: string;
  ticks: number;
};

export type LedgerGuest = {
  participantId: string;
  guestSessionId: string;
  name: string;
};

export type LedgerItem = {
  id: string;
  name: string;
  quantity: number;
  lineTotalPence: number;
};

const TICKS_PER_TWELFTH = TICKS_PER_UNIT / TWELFTHS_PER_UNIT;

export function ticksToTwelfths(ticks: number): number {
  if (!Number.isFinite(ticks) || ticks <= 0) return 0;
  return Math.floor(ticks / TICKS_PER_TWELFTH);
}

export function sharedBillFromLedger(input: {
  billId: string;
  host: { participantId: string; userId: string; name: string };
  guests: readonly LedgerGuest[];
  items: readonly LedgerItem[];
  claims: readonly LedgerClaim[];
  servicePence: number;
  partySize: number | null;
  serviceAssignment?: 'proportional' | 'equal' | 'claim' | null;
}): Record<string, unknown> {
  const guests = new Map(input.guests.map((guest) => [guest.guestSessionId, guest]));
  const participants = [
    {
      id: input.host.participantId,
      display_name: input.host.name,
      user_id: input.host.userId,
      is_host: true,
      is_guest: false,
      amount_owed_pence: 0,
      items_subtotal_pence: 0,
      service_charge_pence: 0,
      is_paid: true,
    },
    ...input.guests.map((guest) => ({
      id: guest.participantId,
      display_name: guest.name,
      user_id: null,
      guest_session_id: guest.guestSessionId,
      is_host: false,
      is_guest: true,
      amount_owed_pence: 0,
      items_subtotal_pence: 0,
      service_charge_pence: 0,
      is_paid: false,
    })),
  ];

  const storedAssignment = input.partySize != null && input.partySize >= 1
    ? 'equal'
    : (input.serviceAssignment ?? 'proportional');

  return {
    bill: {
      id: input.billId,
      merchant_name: 'Cafe',
      total_pence: 0,
      service_charge_pence: input.servicePence,
      service_assignment: storedAssignment,
      service_party_size: input.partySize,
      service_claimed_by: null,
    },
    owner: { host_display_name: input.host.name },
    items: input.items.map((item) => ({
      id: item.id,
      name: item.name,
      quantity: item.quantity,
      unit_price_pence: item.quantity > 0 ? Math.round(item.lineTotalPence / item.quantity) : item.lineTotalPence,
      total_price_pence: item.lineTotalPence,
      line_total_pence: item.lineTotalPence,
      claimed_by: claimsForItem(item.id, input, guests),
    })),
    participants,
  };
}

function claimsForItem(
  itemId: string,
  input: {
    host: { participantId: string; userId: string; name: string };
    claims: readonly LedgerClaim[];
  },
  guests: Map<string, LedgerGuest>,
): Record<string, unknown>[] {
  const grouped = new Map<string, { id: string; displayName: string; userId: string | null; isHost: boolean; ticks: number }>();
  for (const claim of input.claims) {
    if (claim.itemId !== itemId || claim.ticks <= 0) continue;
    const guest = claim.guestSessionId ? guests.get(claim.guestSessionId) : undefined;
    const isHost = !guest && claim.userId === input.host.userId;
    const id = guest?.participantId ?? (isHost ? input.host.participantId : claim.userId ?? claim.guestSessionId ?? '');
    if (!id) continue;
    const current = grouped.get(id);
    if (current) {
      current.ticks += claim.ticks;
      continue;
    }
    grouped.set(id, {
      id,
      displayName: guest?.name ?? claim.displayName,
      userId: guest ? null : claim.userId,
      isHost,
      ticks: claim.ticks,
    });
  }
  return [...grouped.values()].map((row) => ({
    id: row.id,
    display_name: row.displayName,
    user_id: row.userId,
    is_host: row.isHost,
    claimed_twelfths: ticksToTwelfths(row.ticks),
  }));
}
