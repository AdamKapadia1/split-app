/**
 * One integer-pence bill summary for the native app and the web guest link.
 * The PostgreSQL function get_receipt_ledger_summary uses the same waterfall:
 * claimed items plus the unclaimed bucket (or empty equal seats) absorb
 * service and discount, and the last bucket keeps the residual penny.
 */

import { allocateBillAdjustmentPence, TICKS_PER_UNIT, activeClaimPence, type ServiceSplitMode } from '@/utils/ledgerMath';
import { vatIncludedCaption } from '@/utils/receiptLedger';

export type CanonicalParticipant = {
  id: string;
  userId?: string | null;
  guestSessionId?: string | null;
  displayName: string;
  isHost: boolean;
  itemsPence: number;
  servicePence: number;
  discountPence: number;
  totalPence: number;
  paidPence: number;
  owedPence: number;
};

export type CanonicalLedgerSummary = {
  ok: true;
  grandTotalPence: number;
  claimableSubtotalPence: number;
  serviceChargePence: number;
  discountPence: number;
  netAdjustmentPence: number;
  vatPence: number | null;
  claimedItemsPence: number;
  unclaimedItemsPence: number;
  allocatedAdjustmentPence: number;
  unallocatedAdjustmentPence: number;
  unclaimedTotalPence: number;
  claimableItemsCount: number;
  fullyClaimedItemsCount: number;
  participants: CanonicalParticipant[];
  unpaidByGuestsPence: number;
  owedToHostPence: number;
  isFullyClaimed: boolean;
  isFullySettled: boolean;
};

export type CanonicalClaim = {
  itemId: string;
  participantId: string;
  allocatedPence: number;
  status: 'claimed' | 'paid';
};

export type CanonicalPerson = {
  id: string;
  displayName: string;
  isHost: boolean;
  /** True only when this person has actually paid the host. Claiming does not set this. */
  paid: boolean;
};

export type CanonicalItem = {
  id: string;
  lineTotalPence: number;
  splitMode: string;
  totalTicks: number;
  claimedTicks: number;
};

const RECONCILED = new Set(['EXACT_MATCH', 'AUTO_SOLVED', 'HOST_VERIFIED']);

export const HOST_REVIEW_WARNING = 'Totals need a host check before this bill is shared.';

export function displayVatPence(vatPence: number | null | undefined, grandTotalPence: number): number | null {
  const vat = Math.trunc(Number(vatPence ?? 0));
  const grand = Math.trunc(Number(grandTotalPence));
  if (!Number.isFinite(vat) || !Number.isFinite(grand)) return null;
  if (vat <= 0 || grand <= 0 || vat >= grand) return null;
  return vat;
}

/** Never renders the grand total as VAT. `Includes £82.39 VAT` is impossible on an £82.39 bill. */
export function vatCaption(vatPence: number | null | undefined, grandTotalPence: number): string | null {
  const safe = displayVatPence(vatPence, grandTotalPence);
  if (safe == null) return null;
  return vatIncludedCaption(safe, 0);
}

export function hostReviewWarningVisible(input: {
  variancePence: number;
  reconciliationStatus: string | null;
  settled: boolean;
}): boolean {
  if (input.settled) return false;
  if (Math.trunc(input.variancePence) === 0) return false;
  if (input.reconciliationStatus && RECONCILED.has(input.reconciliationStatus)) return false;
  return true;
}

export function formatLedgerDate(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return null;
  return utc.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function checkDateVisible(input: {
  scannedOn: string | null | undefined;
  createdAt: string | null | undefined;
  variancePence: number;
  reconciliationStatus: string | null;
  settled: boolean;
}): boolean {
  if (formatLedgerDate(input.scannedOn) || formatLedgerDate(input.createdAt)) return false;
  if (input.settled) return false;
  const unconfirmed = input.reconciliationStatus === 'NEEDS_HOST_REVIEW'
    || hostReviewWarningVisible(input);
  return unconfirmed;
}

export function tableChipText(input: {
  serviceSplitMode: string | null;
  hasTableSharedItem: boolean;
  tableHeadcount: number | null;
  participantCount: number;
}): string | null {
  if (input.serviceSplitMode !== 'equal' && !input.hasTableSharedItem) return null;
  const derived = Math.max(2, Math.trunc(input.participantCount) || 0);
  const explicit = input.tableHeadcount != null && input.tableHeadcount >= 1
    ? Math.trunc(input.tableHeadcount)
    : null;
  return `Table of ${Math.max(2, explicit ?? derived)}`;
}

export function ledgerHeroBadge(input: {
  isFullySettled: boolean;
  isFullyClaimed: boolean;
  unpaidByGuestsPence: number;
}): { tone: 'settled' | 'claimed' | 'open'; label: string } {
  if (input.isFullySettled) return { tone: 'settled', label: 'All settled' };
  if (input.isFullyClaimed && input.unpaidByGuestsPence > 0) return { tone: 'claimed', label: 'All claimed' };
  return { tone: 'open', label: 'Open' };
}

export function buildCanonicalLedgerSummary(input: {
  grandTotalPence: number;
  claimableSubtotalPence: number;
  serviceChargePence: number;
  discountPence: number;
  informationalVatPence?: number | null;
  serviceSplitMode?: ServiceSplitMode | null;
  /** 1-of-N party size. Wins over `tableHeadcount` when both are set. */
  servicePartySize?: number | null;
  tableHeadcount?: number | null;
  explicitSettled?: boolean;
  items: readonly CanonicalItem[];
  participants: readonly CanonicalPerson[];
  claims: readonly CanonicalClaim[];
}): CanonicalLedgerSummary {
  const grand = nonNegative(input.grandTotalPence);
  const claimable = nonNegative(input.claimableSubtotalPence);
  const service = nonNegative(input.serviceChargePence);
  const discount = nonNegative(input.discountPence);
  const net = service - discount;
  const mode: ServiceSplitMode = input.serviceSplitMode === 'equal' ? 'equal' : 'proportional';
  const rawClaimed = input.claims.reduce((sum, claim) => sum + nonNegative(claim.allocatedPence), 0);
  const claimedItems = Math.min(rawClaimed, claimable);
  const unclaimedItems = claimable - claimedItems;

  const people = dedupePeople(input.participants, input.claims);
  const itemsByPerson = new Map<string, number>();
  const paidClaims = new Map<string, { paid: number; open: number }>();
  for (const person of people) {
    itemsByPerson.set(person.id, 0);
    paidClaims.set(person.id, { paid: 0, open: 0 });
  }
  for (const claim of input.claims) {
    const amount = nonNegative(claim.allocatedPence);
    itemsByPerson.set(claim.participantId, (itemsByPerson.get(claim.participantId) ?? 0) + amount);
    const bucket = paidClaims.get(claim.participantId) ?? { paid: 0, open: 0 };
    if (claim.status === 'paid') bucket.paid += 1;
    else bucket.open += 1;
    paidClaims.set(claim.participantId, bucket);
  }

  const claimants = people
    .filter((person) => (itemsByPerson.get(person.id) ?? 0) > 0)
    .sort(bySeat);
  const weights = adjustmentWeights({
    mode,
    claimable,
    claimedItems,
    unclaimedItems,
    claimants,
    itemsByPerson,
    servicePartySize: input.servicePartySize ?? null,
    tableHeadcount: input.tableHeadcount ?? null,
    participantCount: claimants.length > 0 ? claimants.length : people.length,
  });
  const serviceShares = walkPot(service, weights, mode);
  const discountShares = walkPot(discount, weights, mode);
  const unallocatedService = serviceShares.__unallocated ?? 0;
  const unallocatedDiscount = discountShares.__unallocated ?? 0;
  const unallocatedAdjustment = unallocatedService - unallocatedDiscount;
  const allocatedAdjustment = net - unallocatedAdjustment;
  const unclaimedTotal = Math.max(0, unclaimedItems + unallocatedAdjustment);

  const participants: CanonicalParticipant[] = people.sort(bySeat).map((person) => {
    const itemsPence = itemsByPerson.get(person.id) ?? 0;
    const servicePence = serviceShares[person.id] ?? 0;
    const discountPence = discountShares[person.id] ?? 0;
    const totalPence = itemsPence + servicePence - discountPence;
    const flags = paidClaims.get(person.id) ?? { paid: 0, open: 0 };
    const markedPaid = person.paid || (flags.paid > 0 && flags.open === 0);
    const paidPence = person.isHost || markedPaid ? totalPence : 0;
    const owedPence = person.isHost ? 0 : Math.max(0, totalPence - paidPence);
    return {
      id: person.id,
      displayName: person.displayName,
      isHost: person.isHost,
      itemsPence,
      servicePence,
      discountPence,
      totalPence,
      paidPence,
      owedPence,
    };
  });

  const unpaid = participants.reduce((sum, person) => sum + (person.isHost ? 0 : person.owedPence), 0);
  const explicit = input.explicitSettled === true;
  const fullySettled = explicit || (unclaimedTotal === 0 && unpaid === 0);
  const claimableItems = input.items.filter((item) => item.splitMode !== 'complimentary');
  const fullyClaimedItems = claimableItems.filter((item) => item.totalTicks > 0 && item.claimedTicks >= item.totalTicks);

  return {
    ok: true,
    grandTotalPence: grand,
    claimableSubtotalPence: claimable,
    serviceChargePence: service,
    discountPence: discount,
    netAdjustmentPence: net,
    vatPence: displayVatPence(input.informationalVatPence, grand),
    claimedItemsPence: claimedItems,
    unclaimedItemsPence: unclaimedItems,
    allocatedAdjustmentPence: allocatedAdjustment,
    unallocatedAdjustmentPence: unallocatedAdjustment,
    unclaimedTotalPence: unclaimedTotal,
    claimableItemsCount: claimableItems.length,
    fullyClaimedItemsCount: fullyClaimedItems.length,
    participants,
    unpaidByGuestsPence: unpaid,
    owedToHostPence: fullySettled ? 0 : Math.max(0, unpaid + unclaimedTotal),
    isFullyClaimed: unclaimedTotal === 0,
    isFullySettled: fullySettled,
  };
}

export function summaryFromSharedBill(input: {
  totalPence: number;
  servicePence: number;
  informationalVatPence?: number | null;
  serviceAssignment: string;
  servicePartySize?: number | null;
  explicitSettled?: boolean;
  participants: readonly { id: string; displayName: string; isHost: boolean; isPaid: boolean }[];
  items: readonly {
    id: string;
    quantity: number;
    lineTotalPence: number;
    claimedBy: readonly { id: string; claimedTwelfths: number | null; isHost: boolean }[];
  }[];
}): CanonicalLedgerSummary {
  const people = input.participants.map((person) => ({
    id: person.id,
    displayName: person.displayName,
    isHost: person.isHost,
    paid: person.isHost || person.isPaid,
  }));
  const paidById = new Map(people.map((person) => [person.id, person.paid]));
  const items: CanonicalItem[] = [];
  const claims: CanonicalClaim[] = [];
  for (const item of input.items) {
    const quantity = Math.max(1, Math.trunc(item.quantity) || 1);
    const totalTicks = quantity * TICKS_PER_UNIT;
    const drafted = ticksForSharedItem(totalTicks, item.claimedBy);
    const allocated = activeClaimPence({
      lineTotalPence: nonNegative(item.lineTotalPence),
      totalTicks,
      claims: drafted.map((row) => ({ id: row.id, ticks: row.ticks })),
    });
    const tickById = new Map(drafted.map((row) => [row.id, row.ticks]));
    let claimedTicks = 0;
    for (const share of allocated.claims) {
      const ticks = tickById.get(share.id) ?? 0;
      claimedTicks += ticks;
      claims.push({
        itemId: item.id,
        participantId: share.id,
        allocatedPence: share.allocatedPence,
        status: paidById.get(share.id) ? 'paid' : 'claimed',
      });
    }
    items.push({
      id: item.id,
      lineTotalPence: nonNegative(item.lineTotalPence),
      splitMode: quantity > 1 ? 'units' : 'single',
      totalTicks,
      claimedTicks,
    });
  }
  const claimable = items.reduce((sum, item) => sum + item.lineTotalPence, 0);
  const equal = input.serviceAssignment === 'equal' || input.serviceAssignment === 'table';
  return buildCanonicalLedgerSummary({
    grandTotalPence: input.totalPence,
    claimableSubtotalPence: claimable,
    serviceChargePence: input.servicePence,
    discountPence: 0,
    informationalVatPence: input.informationalVatPence,
    serviceSplitMode: equal ? 'equal' : 'proportional',
    servicePartySize: input.servicePartySize ?? null,
    explicitSettled: input.explicitSettled,
    items,
    participants: people,
    claims,
  });
}

export function parseLedgerSummary(value: unknown): CanonicalLedgerSummary | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.ok !== true) return null;
  const participants = Array.isArray(row.participants)
    ? row.participants.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const person = entry as Record<string, unknown>;
      if (typeof person.id !== 'string') return [];
      return [{
        id: person.id,
        userId: typeof person.user_id === 'string' ? person.user_id : null,
        guestSessionId: typeof person.guest_session_id === 'string' ? person.guest_session_id : null,
        displayName: typeof person.display_name === 'string' ? person.display_name : 'Guest',
        isHost: person.is_host === true,
        itemsPence: intField(person.items_pence),
        servicePence: intField(person.service_pence),
        discountPence: intField(person.discount_pence),
        totalPence: intField(person.total_pence),
        paidPence: intField(person.paid_pence),
        owedPence: intField(person.owed_pence),
      }];
    })
    : [];
  const vat = row.vat_pence == null ? null : intField(row.vat_pence);
  return {
    ok: true,
    grandTotalPence: intField(row.grand_total_pence),
    claimableSubtotalPence: intField(row.claimable_subtotal_pence),
    serviceChargePence: intField(row.service_charge_pence),
    discountPence: intField(row.discount_pence),
    netAdjustmentPence: intField(row.net_adjustment_pence),
    vatPence: displayVatPence(vat, intField(row.grand_total_pence)),
    claimedItemsPence: intField(row.claimed_items_pence),
    unclaimedItemsPence: intField(row.unclaimed_items_pence),
    allocatedAdjustmentPence: intField(row.allocated_adjustment_pence),
    unallocatedAdjustmentPence: intField(row.unallocated_adjustment_pence),
    unclaimedTotalPence: intField(row.unclaimed_total_pence),
    claimableItemsCount: intField(row.claimable_items_count),
    fullyClaimedItemsCount: intField(row.fully_claimed_items_count),
    participants,
    unpaidByGuestsPence: intField(row.unpaid_by_guests_pence),
    owedToHostPence: intField(row.owed_to_host_pence),
    isFullyClaimed: row.is_fully_claimed === true,
    isFullySettled: row.is_fully_settled === true,
  };
}

function adjustmentWeights(input: {
  mode: ServiceSplitMode;
  claimable: number;
  claimedItems: number;
  unclaimedItems: number;
  claimants: readonly CanonicalPerson[];
  itemsByPerson: ReadonlyMap<string, number>;
  servicePartySize: number | null;
  tableHeadcount: number | null;
  participantCount: number;
}): { id: string; weight: number }[] {
  if (input.mode === 'equal') {
    const party = positiveHeadcount(input.servicePartySize);
    const table = positiveHeadcount(input.tableHeadcount);
    const active = Math.max(1, input.participantCount);
    const headcount = party ?? table ?? active;
    const seated = input.claimants.slice(0, headcount);
    const weights = seated.map((person) => ({ id: person.id, weight: 1 }));
    const open = Math.max(0, headcount - seated.length);
    if (open > 0) weights.push({ id: '__unallocated', weight: open });
    return weights;
  }
  const weights = input.claimants.map((person) => ({
    id: person.id,
    weight: input.itemsByPerson.get(person.id) ?? 0,
  })).filter((row) => row.weight > 0);
  if (input.unclaimedItems > 0) weights.push({ id: '__unallocated', weight: input.unclaimedItems });
  if (weights.length === 0 && input.claimable > 0) weights.push({ id: '__unallocated', weight: input.claimable });
  return weights;
}

function walkPot(pot: number, weights: readonly { id: string; weight: number }[], mode: ServiceSplitMode): Record<string, number> {
  const total = weights.reduce((sum, row) => sum + row.weight, 0);
  if (pot === 0 || total <= 0) {
    return pot === 0 ? {} : { __unallocated: pot };
  }
  const shares: Record<string, number> = {};
  let previousWeight = 0;
  let previousAllocated = 0;
  for (const row of weights) {
    const part = allocateBillAdjustmentPence({
      serviceChargePence: pot,
      discountPence: 0,
      claimableSubtotalPence: total,
      previouslyClaimedSubtotalPence: previousWeight,
      previouslyAllocatedAdjustmentPence: previousAllocated,
      newClaimSubtotalPence: row.weight,
      serviceSplitMode: mode,
      tableHeadcount: mode === 'equal' ? total : null,
    });
    shares[row.id] = part;
    previousWeight += row.weight;
    previousAllocated += part;
  }
  return shares;
}

function ticksForSharedItem(
  totalTicks: number,
  claimedBy: readonly { id: string; claimedTwelfths: number | null }[],
): { id: string; ticks: number }[] {
  if (claimedBy.length === 0 || totalTicks <= 0) return [];
  // A missing fraction on a multi-unit line is one unit, never the whole line.
  if (claimedBy.every((row) => row.claimedTwelfths == null) && totalTicks <= TICKS_PER_UNIT) {
    const base = Math.floor(totalTicks / claimedBy.length);
    let extra = totalTicks - base * claimedBy.length;
    return claimedBy.map((row) => {
      const ticks = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      return { id: row.id, ticks };
    });
  }
  let left = totalTicks;
  const rows: { id: string; ticks: number }[] = [];
  for (const row of claimedBy) {
    const oneUnit = Math.min(TICKS_PER_UNIT, left);
    const wanted = row.claimedTwelfths == null
      ? (totalTicks > TICKS_PER_UNIT ? oneUnit : left)
      : Math.trunc((Math.max(0, row.claimedTwelfths) * TICKS_PER_UNIT) / 12);
    const ticks = Math.max(0, Math.min(left, wanted));
    left -= ticks;
    if (ticks > 0) rows.push({ id: row.id, ticks });
  }
  return rows;
}

function dedupePeople(participants: readonly CanonicalPerson[], claims: readonly CanonicalClaim[]): CanonicalPerson[] {
  const byId = new Map<string, CanonicalPerson>();
  for (const person of participants) {
    if (!person.id || byId.has(person.id)) continue;
    byId.set(person.id, person);
  }
  for (const claim of claims) {
    if (byId.has(claim.participantId)) continue;
    byId.set(claim.participantId, {
      id: claim.participantId,
      displayName: 'Guest',
      isHost: false,
      paid: false,
    });
  }
  return [...byId.values()];
}

/** Host first, then lower(display name), then id. Same order as the SQL summary. */
export function compareLedgerSeats(left: { id: string; isHost: boolean; displayName: string }, right: { id: string; isHost: boolean; displayName: string }): number {
  if (left.isHost !== right.isHost) return left.isHost ? -1 : 1;
  const name = left.displayName.trim().toLowerCase();
  const other = right.displayName.trim().toLowerCase();
  if (name < other) return -1;
  if (name > other) return 1;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function bySeat(left: CanonicalPerson, right: CanonicalPerson): number {
  return compareLedgerSeats(left, right);
}

function positiveHeadcount(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  const seats = Math.trunc(value);
  if (seats < 1) return null;
  return seats;
}

/** A failed refresh must not wipe the last good server summary. */
export function retainLedgerSummary<T>(previous: T | null, next: T | null): T | null {
  return next ?? previous;
}

/** Ignore a summary that lost the race with a newer tap, and keep the last good one if the fetch failed. */
export function takeFreshLedgerSummary<T>(
  previous: T | null,
  next: T | null,
  requestSeq: number,
  latestSeq: number,
): T | null {
  if (requestSeq !== latestSeq) return previous;
  return retainLedgerSummary(previous, next);
}

function nonNegative(value: number): number {
  const integer = Math.trunc(Number(value));
  if (!Number.isFinite(integer) || integer < 0) return 0;
  return integer;
}

function intField(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return 0;
}
