import { displayVatPence, vatCaption } from '@/utils/canonicalLedger';
import { allocateLargestRemainder, splitEquallyDeterministic } from '@/utils/sharedSplitMath';
import { tableServiceShares, type TableSeat } from '@/utils/tableService';

/** One unit is 12 twelfths, so 1/2, 1/3, and 1/4 of a unit are 6, 4, and 3. */
export const TWELFTHS_PER_UNIT = 12;

/** A missing fraction is one unit. It is never `quantity × 12`. */
export function effectiveClaimTwelfths(claimedTwelfths: number | null): number {
  if (claimedTwelfths == null) return TWELFTHS_PER_UNIT;
  return Math.max(0, Math.trunc(claimedTwelfths));
}

export type GuestServiceMode = 'proportional' | 'equal' | 'claim' | 'table';

export type GuestUnitClaim = {
  participantId: string;
  /** Null is a legacy whole-item claim. A number is twelfths of one unit. */
  twelfths: number | null;
};

export function fractionTwelfths(denominator: 2 | 3 | 4): number {
  return TWELFTHS_PER_UNIT / denominator;
}

export function unitsLeftLabel(remainingTwelfths: number, quantity = 0): string {
  if (remainingTwelfths <= 0) return 'Claimed';
  const whole = Math.floor(remainingTwelfths / TWELFTHS_PER_UNIT);
  if (whole <= 0) return 'Split';
  const total = Math.trunc(quantity);
  if (total > 1) return `${whole} of ${total} left`;
  return whole === 1 ? '1 left' : `${whole} left`;
}

export function guestVatCaption(input: {
  informationalVatPence: number;
  vatPence: number;
  itemsPence: number;
  servicePence: number;
  totalPence: number;
}): string | null {
  const total = Math.max(0, Math.trunc(input.totalPence));
  const info = Math.max(0, Math.trunc(input.informationalVatPence));
  if (info > 0) return vatCaption(displayVatPence(info, total), total);
  const items = Math.max(0, Math.trunc(input.itemsPence));
  const service = Math.max(0, Math.trunc(input.servicePence));
  const vat = Math.max(0, Math.trunc(input.vatPence));
  const inclusive = Math.abs(items + service - total) <= 1;
  if (!(inclusive && vat > 0)) return null;
  return vatCaption(displayVatPence(vat, total), total);
}

export function guestItemAllocation(input: {
  lineTotalMinor: number;
  quantity: number;
  claims: readonly GuestUnitClaim[];
}): { shares: Record<string, number>; remainingTwelfths: number } {
  const quantity = Math.max(1, Math.trunc(input.quantity));
  const line = Math.max(0, Math.trunc(input.lineTotalMinor));
  const capacity = quantity * TWELFTHS_PER_UNIT;
  const claims = dedupeClaims(input.claims).map((claim) => (
    claim.twelfths == null && quantity > 1
      ? { ...claim, twelfths: TWELFTHS_PER_UNIT }
      : claim
  ));
  if (claims.length === 0) {
    return { shares: {}, remainingTwelfths: capacity };
  }
  if (claims.every((claim) => claim.twelfths == null)) {
    return {
      shares: splitEquallyDeterministic(line, claims.map((claim) => claim.participantId)),
      remainingTwelfths: 0,
    };
  }

  const weights: Record<string, number> = {};
  let left = capacity;
  const explicit = claims.filter((claim) => claim.twelfths != null).sort(byId);
  for (const claim of explicit) {
    const want = Math.max(0, Math.min(capacity, Math.trunc(claim.twelfths ?? 0)));
    const take = Math.min(want, left);
    if (take > 0) weights[claim.participantId] = (weights[claim.participantId] ?? 0) + take;
    left -= take;
  }
  const legacy = claims.filter((claim) => claim.twelfths == null).sort(byId);
  if (legacy.length > 0 && left > 0) {
    const base = Math.floor(left / legacy.length);
    let extra = left - base * legacy.length;
    for (const claim of legacy) {
      const take = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      if (take > 0) weights[claim.participantId] = (weights[claim.participantId] ?? 0) + take;
    }
    left = 0;
  }
  if (left > 0) weights.__unassigned = left;
  const parts = allocateLargestRemainder(line, weights);
  const shares: Record<string, number> = {};
  for (const [id, amount] of Object.entries(parts)) {
    if (id === '__unassigned') continue;
    shares[id] = amount;
  }
  return { shares, remainingTwelfths: left };
}

export function guestBillLedger(input: {
  printedTotalMinor: number;
  serviceMinor: number;
  serviceMode: GuestServiceMode;
  serviceClaimedBy: string | null;
  servicePartySize?: number | null;
  serviceSeats?: readonly TableSeat[];
  participantIds: readonly string[];
  items: readonly {
    lineTotalMinor: number;
    quantity: number;
    claims: readonly GuestUnitClaim[];
  }[];
}): {
  itemShares: Record<string, number>;
  serviceShares: Record<string, number>;
  unassignedMinor: number;
} {
  const participants = [...new Set(input.participantIds)];
  const itemShares: Record<string, number> = {};
  for (const id of participants) itemShares[id] = 0;
  let unassignedItems = 0;
  for (const item of input.items) {
    const allocation = guestItemAllocation(item);
    for (const [id, amount] of Object.entries(allocation.shares)) {
      itemShares[id] = (itemShares[id] ?? 0) + amount;
    }
    const assigned = Object.values(allocation.shares).reduce((sum, amount) => sum + amount, 0);
    unassignedItems += Math.max(0, Math.trunc(item.lineTotalMinor) - assigned);
  }

  const service = Math.max(0, Math.trunc(input.serviceMinor));
  const serviceShares: Record<string, number> = {};
  for (const id of participants) serviceShares[id] = 0;
  let unassignedService = service;
  if (service > 0 && participants.length > 0) {
    if (input.serviceMode === 'claim') {
      if (input.serviceClaimedBy && participants.includes(input.serviceClaimedBy)) {
        serviceShares[input.serviceClaimedBy] = service;
        unassignedService = 0;
      }
    } else if (input.serviceMode === 'table') {
      const seats = input.serviceSeats ?? participants.map((id) => ({
        id,
        isHost: false,
        name: id,
        tieBreak: id,
      }));
      const table = tableServiceShares({
        totalPence: service,
        partySize: input.servicePartySize ?? Math.max(1, seats.length),
        seats,
      });
      for (const id of participants) serviceShares[id] = table.shares[id] ?? 0;
      unassignedService = table.unassignedPence;
    } else if (input.serviceMode === 'equal') {
      const weights: Record<string, number> = {};
      for (const id of participants) weights[id] = 1;
      const split = allocateLargestRemainder(service, weights);
      for (const id of participants) serviceShares[id] = split[id] ?? 0;
      unassignedService = 0;
    } else if (Object.values(itemShares).some((amount) => amount > 0)) {
      const split = allocateLargestRemainder(service, itemShares);
      for (const id of participants) serviceShares[id] = split[id] ?? 0;
      unassignedService = service - Object.values(serviceShares).reduce((sum, amount) => sum + amount, 0);
    }
  }

  const printed = Math.max(0, Math.trunc(input.printedTotalMinor));
  const assigned = participants.reduce((sum, id) => sum + (itemShares[id] ?? 0) + (serviceShares[id] ?? 0), 0);
  return {
    itemShares,
    serviceShares,
    unassignedMinor: Math.max(0, printed - assigned, unassignedItems + Math.max(0, unassignedService)),
  };
}

function dedupeClaims(claims: readonly GuestUnitClaim[]): GuestUnitClaim[] {
  const seen = new Set<string>();
  const rows: GuestUnitClaim[] = [];
  for (const claim of claims) {
    if (seen.has(claim.participantId)) continue;
    seen.add(claim.participantId);
    rows.push(claim);
  }
  return rows;
}

function byId(left: GuestUnitClaim, right: GuestUnitClaim): number {
  if (left.participantId < right.participantId) return -1;
  if (left.participantId > right.participantId) return 1;
  return 0;
}
