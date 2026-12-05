import { formatPence } from '@/utils/money';
import type { ServiceAssignment } from '@/utils/receiptLedger';
import { deriveReceiptSettlementState, settlementTotalCents, type SettlementClaimInput } from '@/utils/receiptSettlementState';
import { allocateLargestRemainder } from '@/utils/sharedSplitMath';
import { tableServiceShares, type TableSeat } from '@/utils/tableService';

export type SplitClaimShare = {
  participantKey: string;
  allocatedPence: number;
};

export type SplitParticipantTotal = {
  key: string;
  itemsMinor: number;
  serviceMinor: number;
  totalMinor: number;
};

export type SplitLedger = {
  totals: Record<string, SplitParticipantTotal>;
  unassignedMinor: number;
  itemUnassignedMinor: number;
  serviceUnassignedMinor: number;
};

/**
 * One ledger for the participant pills and the footer share.
 * `totalMinor` is items plus that person's service share.
 */
export function splitParticipantTotals(input: {
  participantKeys: readonly string[];
  claims: readonly SplitClaimShare[];
  itemTotalMinor: number;
  serviceMinor: number;
  serviceMode: ServiceAssignment;
  serviceClaimKey: string | null;
  servicePartySize?: number | null;
  serviceSeats?: readonly TableSeat[];
  /** Share-participant ids, parallel to `participantKeys`, so an even split matches the web page. */
  equalIdentityKeys?: readonly string[];
}): SplitLedger {
  const assignedByKey: Record<string, number> = {};
  for (const claim of input.claims) {
    const amount = Math.round(claim.allocatedPence);
    assignedByKey[claim.participantKey] = (assignedByKey[claim.participantKey] ?? 0) + amount;
  }
  const itemsAssignedMinor = Object.values(assignedByKey).reduce((sum, amount) => sum + amount, 0);
  const serviceMinor = Math.max(0, Math.round(input.serviceMinor));
  const tableSplit = input.serviceMode === 'table'
    ? tableServiceShares({
      totalPence: serviceMinor,
      partySize: input.servicePartySize ?? Math.max(1, (input.serviceSeats ?? input.participantKeys).length),
      seats: input.serviceSeats ?? input.participantKeys.map((key) => ({
        id: key,
        isHost: false,
        name: key,
        tieBreak: key,
      })),
    })
    : null;
  const evenSplit = input.serviceMode === 'equal';
  const equalIdentities = evenSplit && input.equalIdentityKeys?.length === input.participantKeys.length
    ? input.equalIdentityKeys
    : input.participantKeys;
  const equalWeights: Record<string, number> = {};
  if (evenSplit) {
    for (const id of equalIdentities) equalWeights[id] = 1;
  }
  const equalShares = evenSplit && serviceMinor > 0 ? allocateLargestRemainder(serviceMinor, equalWeights) : null;
  const serviceWeights: Record<string, number> = {};
  for (const key of input.participantKeys) {
    serviceWeights[key] = assignedByKey[key] ?? 0;
  }
  const proportional = serviceMinor > 0 && !evenSplit && input.serviceMode !== 'claim' && input.serviceMode !== 'table'
    ? allocateLargestRemainder(serviceMinor, serviceWeights)
    : {};

  const totals: Record<string, SplitParticipantTotal> = {};
  let serviceAssignedMinor = 0;
  input.participantKeys.forEach((key, index) => {
    const itemsMinor = assignedByKey[key] ?? 0;
    let personService = 0;
    if (serviceMinor > 0) {
      if (input.serviceMode === 'claim') personService = key === input.serviceClaimKey ? serviceMinor : 0;
      else if (tableSplit) personService = tableSplit.shares[key] ?? 0;
      else if (equalShares) personService = equalShares[equalIdentities[index] ?? key] ?? 0;
      else personService = proportional[key] ?? 0;
    }
    serviceAssignedMinor += personService;
    totals[key] = {
      key,
      itemsMinor,
      serviceMinor: personService,
      totalMinor: itemsMinor + personService,
    };
  });

  const itemUnassignedMinor = Math.max(0, Math.round(input.itemTotalMinor) - itemsAssignedMinor);
  const serviceUnassignedMinor = tableSplit
    ? tableSplit.unassignedPence
    : Math.max(0, serviceMinor - serviceAssignedMinor);
  return {
    totals,
    itemUnassignedMinor,
    serviceUnassignedMinor,
    unassignedMinor: itemUnassignedMinor + serviceUnassignedMinor,
  };
}

export function participantSharePaid(input: {
  totalMinor: number;
  markedTotalMinor: number | null;
  isPayer: boolean;
}): boolean {
  if (input.totalMinor <= 0) return true;
  if (input.isPayer) return true;
  return input.markedTotalMinor === input.totalMinor;
}

export type SplitFooterAction = 'assign' | 'mark-paid' | 'settle' | 'home';

export type SplitFooterParticipant = {
  key: string;
  name: string;
  isYou: boolean;
  totalMinor: number;
  paid: boolean;
};

export type SplitFooterCta = {
  action: SplitFooterAction;
  label: string;
  hint: string | null;
  enabled: boolean;
  participantKey: string | null;
};

export function splitFooterCta(input: {
  unassignedMinor: number;
  settled: boolean;
  selectedKey: string | null;
  participants: readonly SplitFooterParticipant[];
}): SplitFooterCta {
  if (input.settled) {
    return {
      action: 'home',
      label: 'Back to Home',
      hint: null,
      enabled: true,
      participantKey: null,
    };
  }

  const unassignedMinor = Math.max(0, Math.round(input.unassignedMinor));
  if (unassignedMinor > 0) {
    const amount = formatPence(unassignedMinor);
    return {
      action: 'assign',
      label: `Assign remaining ${amount}`,
      hint: `Assign the remaining ${amount} before you can settle.`,
      enabled: true,
      participantKey: null,
    };
  }

  const unpaid = input.participants.filter((person) => person.totalMinor > 0 && !person.paid);
  const selectedUnpaid = unpaid.find((person) => person.key === input.selectedKey);
  const next = selectedUnpaid ?? unpaid[0] ?? null;
  if (next) {
    return {
      action: 'mark-paid',
      label: markPaidLabel(next),
      hint: 'Settle unlocks once every share is paid.',
      enabled: true,
      participantKey: next.key,
    };
  }

  return {
    action: 'settle',
    label: 'Settle bill',
    hint: null,
    enabled: true,
    participantKey: null,
  };
}

/**
 * Assign Items shows one unassigned figure. The server ledger wins over the
 * local estimate so the banner, the UNASSIGNED label, and the button cannot drift by a penny.
 */
export function canonicalUnassignedPence(
  ledgerUnclaimedPence: number | null | undefined,
  localUnassignedPence: number,
): number {
  if (typeof ledgerUnclaimedPence === 'number' && Number.isFinite(ledgerUnclaimedPence)) {
    return Math.max(0, Math.round(ledgerUnclaimedPence));
  }
  return Math.max(0, Math.round(localUnassignedPence));
}

export function assignItemsBalanceCopy(unassignedMinor: number): {
  banner: string;
  unassignedLabel: string;
  ctaLabel: string;
} {
  const amount = Math.max(0, Math.round(unassignedMinor));
  const cta = splitFooterCta({
    unassignedMinor: amount,
    settled: false,
    selectedKey: null,
    participants: [],
  });
  return {
    banner: cta.hint ?? `Assign the remaining ${formatPence(amount)} before you can settle.`,
    unassignedLabel: formatPence(amount),
    ctaLabel: cta.label,
  };
}

/** Full-bill settlement is allowed only from the settle action at a zero unassigned balance. */
export function footerCanSettle(cta: SplitFooterCta, unassignedMinor: number): boolean {
  return cta.action === 'settle' && cta.enabled && Math.round(unassignedMinor) === 0;
}

export type AssignItemsFooterItem = {
  lineTotalCents: number;
  totalTicks?: number;
  complimentary?: boolean;
  claims?: readonly SettlementClaimInput[];
};

/**
 * Bill total and unassigned for Assign Items.
 * A positive grand total or `total_amount` is the bill. When those headers are
 * 0 and the lines sum to more than 0, `deriveReceiptSettlementState` supplies
 * the same integer-pence total. A 0 `claimable_subtotal_pence` is not a bill
 * and must not zero the remainder.
 */
export function assignItemsFooterPence(input: {
  totalAmount: number;
  grandTotalPence?: number | null;
  claimableSubtotalPence?: number | null;
  serviceChargePence?: number | null;
  taxPence?: number | null;
  tipPence?: number | null;
  discountPence?: number | null;
  payerId?: string | null;
  serverUnclaimedPence?: number | null;
  localUnassignedPence: number;
  items: readonly AssignItemsFooterItem[];
}): { billTotalPence: number; unassignedPence: number } {
  const settlement = deriveReceiptSettlementState({
    totalCents: settlementTotalCents(input.totalAmount, input.grandTotalPence),
    claimableSubtotalPence: input.claimableSubtotalPence,
    serviceChargePence: input.serviceChargePence,
    taxPence: input.taxPence,
    tipPence: input.tipPence,
    discountPence: input.discountPence,
    payerId: input.payerId,
    items: input.items.map((item) => ({
      lineTotalCents: item.lineTotalCents,
      totalTicks: item.totalTicks,
      complimentary: item.complimentary,
      claims: item.claims,
    })),
  });
  const lineItemsPence = input.items.reduce((sum, item) => (
    item.complimentary ? sum : sum + Math.max(0, Math.trunc(item.lineTotalCents))
  ), 0);
  const claimable = Math.max(0, Math.trunc(input.claimableSubtotalPence ?? 0));
  const unassignedPence = claimable <= 0 && lineItemsPence > 0
    ? settlement.unclaimedPence
    : canonicalUnassignedPence(input.serverUnclaimedPence, input.localUnassignedPence);
  return {
    billTotalPence: settlement.totalPence,
    unassignedPence,
  };
}

function markPaidLabel(person: { name: string; isYou: boolean }): string {
  if (person.isYou) return 'Mark your share paid';
  const first = person.name.trim().split(/\s+/).filter(Boolean)[0] ?? 'their';
  return `Mark ${first}'s share paid`;
}
