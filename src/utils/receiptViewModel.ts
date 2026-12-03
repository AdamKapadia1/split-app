import type { CanonicalLedgerSummary, CanonicalParticipant } from '@/utils/canonicalLedger';
import { allocateBillAdjustmentPence, TICKS_PER_UNIT } from '@/utils/ledgerMath';
import { formatPence } from '@/utils/money';

export type FooterAction = 'confirm' | 'share' | 'assign' | 'confirm-none' | 'done';

export type FooterButton = {
  id: FooterAction;
  label: string;
  role: 'primary' | 'secondary';
};

export type ReceiptFooterState = {
  buttons: FooterButton[];
  adjustmentPreview: string | null;
};

export type ReceiptStatusPill = {
  tone: 'neutral' | 'warning' | 'settled';
  label: string;
};

export type BreakdownRow = {
  label: string;
  pence: number;
  emphasis?: boolean;
};

export function getReceiptFooterState(input: {
  settled: boolean;
  selectedCount: number;
  hasUnconfirmedChanges: boolean;
  shareLinkShared: boolean;
  confirmAmountLabel: string;
  adjustmentPreview?: string | null;
  viewerIsHost?: boolean;
  needsReview?: boolean;
}): ReceiptFooterState {
  const state = footerForOpenBill(input);
  if (!input.needsReview || input.settled) return state;
  const buttons = state.buttons.filter((button) => button.id !== 'share');
  if (!buttons.some((button) => button.role === 'primary')) {
    return { buttons: [{ id: 'assign', label: 'Assign Items', role: 'primary' }], adjustmentPreview: null };
  }
  return { ...state, buttons };
}

function footerForOpenBill(input: {
  settled: boolean;
  selectedCount: number;
  hasUnconfirmedChanges: boolean;
  shareLinkShared: boolean;
  confirmAmountLabel: string;
  adjustmentPreview?: string | null;
  viewerIsHost?: boolean;
}): ReceiptFooterState {
  if (input.settled) {
    return {
      buttons: [{ id: 'done', label: 'Done', role: 'primary' }],
      adjustmentPreview: null,
    };
  }

  const host = input.viewerIsHost !== false;
  if (host && input.selectedCount > 0 && input.hasUnconfirmedChanges) {
    return {
      buttons: [
        { id: 'confirm', label: `Confirm my items (${input.confirmAmountLabel})`, role: 'primary' },
        { id: 'assign', label: 'Assign for table', role: 'secondary' },
      ],
      adjustmentPreview: input.adjustmentPreview ?? null,
    };
  }

  if (input.selectedCount > 0 || !host) {
    return {
      buttons: [openPrimary(input.shareLinkShared)],
      adjustmentPreview: null,
    };
  }

  return {
    buttons: [
      openPrimary(input.shareLinkShared),
      { id: 'confirm-none', label: "I didn't have anything (£0.00)", role: 'secondary' },
    ],
    adjustmentPreview: null,
  };
}

export function footerHasSinglePrimary(state: ReceiptFooterState): boolean {
  return state.buttons.filter((button) => button.role === 'primary').length === 1;
}

export function getReceiptStatusPill(input: {
  settled: boolean;
  variancePence: number;
  reconciliationStatus: string | null;
  remainingPence: number;
}): ReceiptStatusPill {
  if (input.settled) return { tone: 'settled', label: 'All settled' };
  if (input.reconciliationStatus === 'NEEDS_HOST_REVIEW' || input.variancePence !== 0) {
    return { tone: 'warning', label: `Check total (${formatPence(Math.abs(input.variancePence))} diff)` };
  }
  return { tone: 'neutral', label: `${formatPence(Math.max(0, input.remainingPence))} remaining` };
}

export function heroRemainingLabel(remainingPence: number): string {
  const remaining = Math.max(0, Math.round(remainingPence));
  if (remaining === 0) return `${formatPence(0)} left`;
  return `${formatPence(remaining)} left to split`;
}

export function getBreakdownRows(input: {
  subtotalPence: number;
  taxPence: number;
  servicePence: number;
  discountPence: number;
  tipPence: number;
  totalPence: number;
}): BreakdownRow[] {
  const tax = Math.round(input.taxPence);
  const service = Math.round(input.servicePence);
  const discount = Math.round(input.discountPence);
  const tip = Math.round(input.tipPence);
  const subtotal = Math.round(input.subtotalPence);
  const total = Math.round(input.totalPence);
  const rows: BreakdownRow[] = [];
  const noisy = tax !== 0 || service !== 0 || discount !== 0 || tip !== 0 || subtotal !== total;
  if (noisy && subtotal !== total) rows.push({ label: 'Subtotal', pence: subtotal });
  if (tax !== 0) rows.push({ label: 'Tax', pence: tax });
  if (service !== 0) rows.push({ label: 'Service Charge', pence: service });
  if (discount !== 0) rows.push({ label: 'Discount', pence: discount });
  if (tip !== 0) rows.push({ label: 'Tip', pence: tip });
  rows.push({ label: 'Total', pence: total, emphasis: true });
  return rows;
}

export function breakdownCaption(reconciliationStatus: string | null): string {
  if (reconciliationStatus === 'EXACT_MATCH' || reconciliationStatus === 'AUTO_SOLVED' || reconciliationStatus === 'HOST_VERIFIED') {
    return 'UK VAT-inclusive · Reconciled';
  }
  return 'UK VAT-inclusive · Verified';
}

export function participantShareLabel(input: { isCurrentUser: boolean; name: string }): string {
  if (input.isCurrentUser) return 'YOUR SHARE';
  const first = input.name.trim().split(/\s+/).filter(Boolean)[0] ?? 'Their';
  const titled = first.charAt(0).toUpperCase() + first.slice(1);
  return `${titled}'s share`;
}

export function selectionAdjustmentPreview(input: {
  servicePence: number;
  discountPence: number;
  claimablePence: number;
  selectedPence: number;
}): string | null {
  const service = Math.round(input.servicePence);
  const discount = Math.round(input.discountPence);
  if (service === 0 && discount === 0) return null;
  if (input.selectedPence <= 0 || input.claimablePence <= 0) return null;
  const adjustment = allocateBillAdjustmentPence({
    serviceChargePence: service,
    discountPence: discount,
    claimableSubtotalPence: input.claimablePence,
    previouslyClaimedSubtotalPence: 0,
    previouslyAllocatedAdjustmentPence: 0,
    newClaimSubtotalPence: input.selectedPence,
  });
  if (adjustment === 0) return null;
  if (service > 0 && discount > 0) return `Service and discount ${formatPence(adjustment)}`;
  if (discount > 0 && service === 0) return `Discount ${formatPence(adjustment)}`;
  return `Service ${formatPence(adjustment)}`;
}

export type ConfirmShareItem = {
  lineTotalPence: number;
  totalTicks: number;
  claimedTicks: number;
};

export type ReceiptConfirmShare = {
  totalPence: number;
  itemsPence: number;
  servicePence: number;
  /** `Service £X.XX` from the same share as the confirm total. */
  subtitle: string | null;
};

/**
 * Confirm button and service subtitle for Receipt Detail.
 * A loaded ledger summary wins. Until it arrives, each line is weighted by
 * the viewer's claimed ticks, and service follows equal or proportional mode.
 */
export function resolveReceiptConfirmShare(input: {
  ledgerSummary: CanonicalLedgerSummary | null;
  currentUserId: string | null;
  viewerIsHost: boolean;
  serviceSplitMode: 'equal' | 'proportional';
  servicePence: number;
  discountPence: number;
  claimablePence: number;
  equalPartySize: number | null;
  /** Host is seat 0. Anyone else uses the next seat so the remainder stays on the last open seat. */
  seatIndex?: number;
  items: readonly ConfirmShareItem[];
}): ReceiptConfirmShare {
  const fallback = fallbackConfirmShare(input);
  const person = input.ledgerSummary
    ? participantForViewer(input.ledgerSummary, input.currentUserId, input.viewerIsHost)
    : null;
  if (!person) return fallback;
  if (person.totalPence > 0 || person.itemsPence > 0 || person.servicePence > 0 || person.discountPence > 0) {
    return shareFromParticipant(person);
  }
  if (fallback.itemsPence > 0 || fallback.servicePence > 0) return fallback;
  return shareFromParticipant(person);
}

/** Twelfths of one unit, or one unit when a multi-quantity row has no fraction yet. */
export function ticksFromSharedClaim(input: {
  claimedTwelfths: number | null;
  quantity: number;
  totalTicks: number;
}): number {
  const total = Math.max(1, Math.trunc(input.totalTicks));
  const quantity = Math.max(1, Math.trunc(input.quantity) || 1);
  if (input.claimedTwelfths == null) {
    if (quantity <= 1) return total;
    return Math.min(total, TICKS_PER_UNIT);
  }
  const ticks = Math.trunc((Math.max(0, Math.trunc(input.claimedTwelfths)) * TICKS_PER_UNIT) / 12);
  return Math.max(0, Math.min(total, ticks));
}

export function viewerClaimedTicks(input: {
  quantity: number;
  totalTicks: number;
  itemClaimedTicks: number;
  viewerId: string | null;
  viewerIsHost: boolean;
  claimantIds: readonly string[];
  sharedClaims: readonly { userId: string | null; isHost: boolean; claimedTwelfths: number | null }[];
  selected: boolean;
}): number {
  const total = Math.max(1, Math.trunc(input.totalTicks));
  const quantity = Math.max(1, Math.trunc(input.quantity) || 1);
  const mine = input.sharedClaims.filter((person) => (
    (input.viewerId != null && person.userId === input.viewerId)
    || (input.viewerIsHost && person.isHost)
  ));
  if (mine.length > 0) {
    return mine.reduce((sum, person) => sum + ticksFromSharedClaim({
      claimedTwelfths: person.claimedTwelfths,
      quantity,
      totalTicks: total,
    }), 0);
  }
  const soleClaimant = input.viewerId != null
    && input.claimantIds.length === 1
    && input.claimantIds[0] === input.viewerId
    && input.itemClaimedTicks > 0;
  if (soleClaimant) return Math.min(total, Math.trunc(input.itemClaimedTicks));
  if (!input.selected) return 0;
  if (quantity <= 1) return total;
  return Math.min(total, TICKS_PER_UNIT);
}

/** Integer slice of a line. A partial claim never takes the whole multi-quantity total. */
export function claimedSlicePence(lineTotalPence: number, totalTicks: number, claimedTicks: number): number {
  const line = Math.max(0, Math.trunc(lineTotalPence));
  const total = Math.max(1, Math.trunc(totalTicks));
  const ticks = Math.max(0, Math.min(total, Math.trunc(claimedTicks)));
  if (ticks === 0 || line === 0) return 0;
  if (ticks >= total) return line;
  return Number((BigInt(line) * BigInt(ticks)) / BigInt(total));
}

function fallbackConfirmShare(input: {
  serviceSplitMode: 'equal' | 'proportional';
  servicePence: number;
  discountPence: number;
  claimablePence: number;
  equalPartySize: number | null;
  seatIndex?: number;
  viewerIsHost: boolean;
  items: readonly ConfirmShareItem[];
}): ReceiptConfirmShare {
  const itemsPence = input.items.reduce((sum, item) => (
    sum + claimedSlicePence(item.lineTotalPence, item.totalTicks, item.claimedTicks)
  ), 0);
  const servicePot = Math.max(0, Math.trunc(input.servicePence));
  const discountPot = Math.max(0, Math.trunc(input.discountPence));
  let servicePence = 0;
  let discountPence = 0;
  if (input.serviceSplitMode === 'equal') {
    const seats = Math.max(1, Math.trunc(input.equalPartySize ?? 1));
    const seat = input.viewerIsHost ? 0 : Math.min(1, seats - 1);
    const index = input.seatIndex ?? seat;
    servicePence = seatPotShare(servicePot, seats, index);
    discountPence = seatPotShare(discountPot, seats, index);
  } else if (itemsPence > 0) {
    const claimable = Math.max(0, Math.trunc(input.claimablePence));
    servicePence = proportionalPotShare(servicePot, claimable, itemsPence);
    discountPence = proportionalPotShare(discountPot, claimable, itemsPence);
  }
  return {
    itemsPence,
    servicePence,
    totalPence: Math.max(0, itemsPence + servicePence - discountPence),
    subtitle: shareSubtitle(servicePence, discountPence),
  };
}

function shareFromParticipant(person: CanonicalParticipant): ReceiptConfirmShare {
  return {
    itemsPence: person.itemsPence,
    servicePence: person.servicePence,
    totalPence: person.totalPence,
    subtitle: shareSubtitle(person.servicePence, person.discountPence),
  };
}

function participantForViewer(
  summary: CanonicalLedgerSummary,
  userId: string | null,
  viewerIsHost: boolean,
): CanonicalParticipant | null {
  if (userId) {
    const byAccount = summary.participants.find((person) => person.userId === userId || person.id === userId);
    if (byAccount) return byAccount;
  }
  if (viewerIsHost) return summary.participants.find((person) => person.isHost) ?? null;
  return null;
}

function shareSubtitle(servicePence: number, discountPence: number): string | null {
  if (servicePence > 0) return `Service ${formatPence(servicePence)}`;
  if (discountPence > 0) return `Discount ${formatPence(-discountPence)}`;
  return null;
}

function seatPotShare(pot: number, seats: number, seatIndex: number): number {
  if (pot === 0 || seats < 1) return 0;
  const index = Math.max(0, Math.min(seats - 1, Math.trunc(seatIndex)));
  let previousWeight = 0;
  let previousAllocated = 0;
  let mine = 0;
  for (let seat = 0; seat < seats; seat += 1) {
    const part = allocateBillAdjustmentPence({
      serviceChargePence: pot,
      discountPence: 0,
      claimableSubtotalPence: seats,
      previouslyClaimedSubtotalPence: previousWeight,
      previouslyAllocatedAdjustmentPence: previousAllocated,
      newClaimSubtotalPence: 1,
      serviceSplitMode: 'equal',
      tableHeadcount: seats,
    });
    if (seat === index) mine = part;
    previousWeight += 1;
    previousAllocated += part;
  }
  return mine;
}

function proportionalPotShare(pot: number, claimablePence: number, claimedPence: number): number {
  if (pot === 0 || claimablePence <= 0 || claimedPence <= 0) return 0;
  return allocateBillAdjustmentPence({
    serviceChargePence: pot,
    discountPence: 0,
    claimableSubtotalPence: claimablePence,
    previouslyClaimedSubtotalPence: 0,
    previouslyAllocatedAdjustmentPence: 0,
    newClaimSubtotalPence: Math.min(claimablePence, claimedPence),
    serviceSplitMode: 'proportional',
  });
}

export type ConfirmClaimWrite = {
  itemId: string;
  claimedTicks: number;
  totalTicks: number;
};

/**
 * Confirm payload. An existing partial hold is kept tick for tick.
 * A new selection on a multi-unit line is one unit, never the whole line.
 */
export function confirmClaimWrites(items: readonly {
  itemId: string;
  quantity: number;
  totalTicks: number;
  existingTicks: number;
  selected: boolean;
}[]): ConfirmClaimWrite[] {
  const writes: ConfirmClaimWrite[] = [];
  for (const item of items) {
    const total = Math.max(1, Math.trunc(item.totalTicks));
    const quantity = Math.max(1, Math.trunc(item.quantity) || 1);
    if (!item.selected) continue;
    const existing = Math.max(0, Math.min(total, Math.trunc(item.existingTicks)));
    const ticks = existing > 0
      ? existing
      : (quantity <= 1 ? total : Math.min(total, TICKS_PER_UNIT));
    if (ticks <= 0) continue;
    writes.push({
      itemId: item.itemId,
      claimedTicks: Math.min(total, ticks),
      totalTicks: total,
    });
  }
  return writes;
}

/**
 * Ticks the host already holds.
 * An explicit twelfth wins. Otherwise a sole host claim keeps `item.claimed_ticks`,
 * so 2 of 2 stays 2 of 2 and 1 of 3 stays 1 of 3.
 */
export function hostExistingClaimTicks(input: {
  quantity: number;
  totalTicks: number;
  itemClaimedTicks: number;
  viewerId: string | null;
  sharedClaims: readonly { userId: string | null; isHost: boolean; claimedTwelfths: number | null }[];
}): number {
  const total = Math.max(1, Math.trunc(input.totalTicks));
  const fromShare = viewerClaimedTicks({
    quantity: input.quantity,
    totalTicks: total,
    itemClaimedTicks: input.itemClaimedTicks,
    viewerId: input.viewerId,
    viewerIsHost: true,
    claimantIds: [],
    sharedClaims: input.sharedClaims,
    selected: false,
  });
  const mine = input.sharedClaims.filter((person) => (
    person.isHost || (input.viewerId != null && person.userId === input.viewerId)
  ));
  if (mine.some((person) => person.claimedTwelfths != null)) return fromShare;
  const onlyHost = input.sharedClaims.length === 0 || (
    input.sharedClaims.length === 1
    && (input.sharedClaims[0].isHost || input.sharedClaims[0].userId === input.viewerId)
  );
  if (onlyHost && input.itemClaimedTicks > 0) {
    return Math.min(total, Math.max(0, Math.trunc(input.itemClaimedTicks)));
  }
  return fromShare;
}

/** SETTLEMENTS pence. The ledger total wins; a full-line share row is never used. */
export function settlementDisplayPence(input: {
  summary: CanonicalLedgerSummary | null;
  participantId: string;
  userId?: string | null;
  isHost?: boolean;
}): number {
  const people = input.summary?.participants ?? [];
  const byIdentity = people.find((entry) => (
    entry.id === input.participantId
    || (input.userId != null && (entry.userId === input.userId || entry.id === input.userId))
  ));
  if (byIdentity) return byIdentity.totalPence;
  if (input.isHost) return people.find((entry) => entry.isHost)?.totalPence ?? 0;
  return 0;
}

/** Selected rows only. Existing ticks on those rows are copied; nothing else is expanded. */
export function sharedConfirmClaimWrites(input: {
  viewerIsHost: boolean;
  currentUserId: string | null;
  selectedItemIds: readonly string[];
  items: readonly {
    id: string;
    quantity: number;
    claimedBy: readonly { userId: string | null; isHost: boolean; claimedTwelfths: number | null }[];
  }[];
}): ConfirmClaimWrite[] {
  return confirmClaimWrites(input.items.map((item) => {
    const quantity = Math.max(1, Math.trunc(item.quantity) || 1);
    const totalTicks = quantity * TICKS_PER_UNIT;
    return {
      itemId: item.id,
      quantity,
      totalTicks,
      existingTicks: viewerClaimedTicks({
        quantity,
        totalTicks,
        itemClaimedTicks: 0,
        viewerId: input.currentUserId,
        viewerIsHost: input.viewerIsHost,
        claimantIds: [],
        sharedClaims: item.claimedBy,
        selected: false,
      }),
      selected: input.selectedItemIds.includes(item.id),
    };
  }));
}

/** Host confirm amount for the web split, using the same ledger-or-tick rule as Receipt Detail. */
export function sharedHostConfirmShare(input: {
  ledgerSummary: CanonicalLedgerSummary | null;
  viewerIsHost: boolean;
  currentUserId: string | null;
  serviceSplitMode: 'equal' | 'proportional';
  servicePence: number;
  discountPence: number;
  claimablePence: number;
  equalPartySize: number | null;
  selectedItemIds: readonly string[];
  items: readonly {
    id: string;
    quantity: number;
    lineTotalPence: number;
    claimedBy: readonly { userId: string | null; isHost: boolean; claimedTwelfths: number | null }[];
  }[];
}): ReceiptConfirmShare {
  const writes = sharedConfirmClaimWrites(input);
  const ticksById = new Map(writes.map((row) => [row.itemId, row.claimedTicks]));
  return resolveReceiptConfirmShare({
    ledgerSummary: input.ledgerSummary,
    currentUserId: input.currentUserId,
    viewerIsHost: input.viewerIsHost,
    serviceSplitMode: input.serviceSplitMode,
    servicePence: input.servicePence,
    discountPence: input.discountPence,
    claimablePence: input.claimablePence,
    equalPartySize: input.equalPartySize,
    items: input.items.map((item) => {
      const quantity = Math.max(1, Math.trunc(item.quantity) || 1);
      return {
        lineTotalPence: item.lineTotalPence,
        totalTicks: quantity * TICKS_PER_UNIT,
        claimedTicks: ticksById.get(item.id) ?? 0,
      };
    }),
  });
}

function openPrimary(shareLinkShared: boolean): FooterButton {
  if (shareLinkShared) return { id: 'assign', label: 'Assign Items', role: 'primary' };
  return { id: 'share', label: 'Share Split Link', role: 'primary' };
}
