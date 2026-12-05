/**
 * One integer-pence settlement for receipt detail.
 * Manual bills and scanned bills both render the hero, status pill, and
 * confirm copy from this module. A zero claimable mirror must not collapse
 * unclaimed items into "All settled".
 */

import { activeClaimPence, TICKS_PER_UNIT } from '@/utils/ledgerMath';
import { formatPence, toMinorUnits } from '@/utils/money';
import { equalSplitTickShares } from '@/utils/webGuestClaim';

export type ReceiptSettlementStatus = 'all_settled' | 'unclaimed' | 'awaiting_payment' | 'in_progress';

export type SettlementPillTone = 'settled' | 'unclaimed' | 'awaiting' | 'progress';

export type SettlementClaimStatus = 'paid' | 'settled' | 'claimed' | 'unpaid';

export type SettlementClaimInput = {
  participantId: string;
  isHost?: boolean;
  /** Share of the line. Omitted ticks do not count as a full claim. */
  ticks?: number;
  /** Explicit pence. When every claim on the line sets this, it wins over tick allocation. */
  cents?: number;
  status?: SettlementClaimStatus;
};

export type SettlementItemInput = {
  id?: string;
  lineTotalCents: number;
  totalTicks?: number;
  complimentary?: boolean;
  claims?: readonly SettlementClaimInput[];
};

export type DeriveReceiptSettlementInput = {
  totalCents: number;
  /**
   * Stored mirror only. Zero or null never replaces a positive line-item sum,
   * and it is not a bill total on its own when line items are missing.
   */
  claimableSubtotalPence?: number | null;
  serviceChargePence?: number | null;
  taxPence?: number | null;
  tipPence?: number | null;
  discountPence?: number | null;
  payerName?: string;
  payerId?: string | null;
  items: readonly SettlementItemInput[];
};

export type ReceiptSettlementState = {
  totalCents: number;
  hostClaimedCents: number;
  paidGuestCents: number;
  unpaidGuestCents: number;
  totalClaimedCents: number;
  unclaimedCents: number;
  amountLeftCents: number;
  totalItemsCount: number;
  claimedItemsCount: number;
  unclaimedItemsCount: number;
  status: ReceiptSettlementStatus;
  /** True only when every item is claimed and nothing is left unpaid or unclaimed. */
  isSettled: boolean;
  totalPence: number;
  unclaimedPence: number;
  unpaidGuestPence: number;
  amountLeftPence: number;
  pillLabel: string;
  pillTone: SettlementPillTone;
  subLabel: string;
  heroLabel: string;
};

export type ConfirmItemsPhase = 'unconfirmed' | 'saving' | 'confirmed' | 'dirty' | 'error';

export type SettlementFooterButton = {
  id: 'confirm' | 'share' | 'assign' | 'confirm-none' | 'done';
  label: string;
  role: 'primary' | 'secondary';
};

type ItemBuckets = {
  fullyTicked: boolean;
  hostCents: number;
  paidCents: number;
  unpaidCents: number;
  unclaimedCents: number;
};

type DraftClaim = {
  participantId: string;
  isHost: boolean;
  ticks: number;
  paid: boolean;
};

export type DetailSettlementItem = {
  id: string;
  lineTotalCents: number;
  quantity: number;
  totalTicks: number | null;
  claimedTicks: number | null;
  splitMode?: string | null;
};

export type DetailSharedClaim = {
  id: string;
  userId: string | null;
  isHost: boolean;
  claimedTwelfths: number | null;
};

export type DetailParticipant = {
  id: string;
  userId: string | null;
  isHost: boolean;
  isPaid: boolean;
};

export function settlementTotalCents(totalAmount: number, grandTotalPence: number | null | undefined): number {
  const grand = Math.trunc(Number(grandTotalPence ?? 0));
  if (Number.isFinite(grand) && grand > 0) return grand;
  const printed = Number(totalAmount);
  if (!Number.isFinite(printed)) return 0;
  return Math.max(0, toMinorUnits(printed));
}

export function resolvedLineTotalCents(
  lineTotalPence: number | null | undefined,
  unitPrice: number,
  quantity: number,
): number {
  const stored = Math.trunc(Number(lineTotalPence ?? 0));
  if (Number.isFinite(stored) && stored > 0) return stored;
  const qty = Math.max(1, Math.trunc(Number(quantity)) || 1);
  const price = Number(unitPrice);
  if (!Number.isFinite(price)) return 0;
  return Math.max(0, toMinorUnits(price) * qty);
}

export function deriveReceiptSettlementState(input: DeriveReceiptSettlementInput): ReceiptSettlementState {
  const payerName = input.payerName?.trim() || 'Host';
  const payerId = input.payerId ?? null;
  const lines = (input.items ?? []).filter((item) => item.complimentary !== true);
  const lineItemsSumPence = lines.reduce((sum, item) => sum + nonNegative(item.lineTotalCents), 0);
  const netCharges = nonNegative(input.serviceChargePence ?? 0)
    + nonNegative(input.taxPence ?? 0)
    + nonNegative(input.tipPence ?? 0)
    - nonNegative(input.discountPence ?? 0);
  let totalCents = nonNegative(input.totalCents);
  // A stored 0 (total, grand, or claimable mirror) must not erase open lines.
  if (totalCents <= 0 && lineItemsSumPence > 0) {
    const lifted = lineItemsSumPence + netCharges;
    totalCents = lifted > 0 ? lifted : lineItemsSumPence;
  } else if (totalCents <= 0) {
    const claimable = nonNegative(input.claimableSubtotalPence ?? 0);
    if (claimable > 0) totalCents = Math.max(0, claimable + netCharges);
  }
  const buckets = lines.map((item) => itemBuckets(item, payerId));

  let host = 0;
  let paid = 0;
  let unpaid = 0;
  let unclaimed = 0;
  let claimedItemsCount = 0;
  for (const row of buckets) {
    host += row.hostCents;
    paid += row.paidCents;
    unpaid += row.unpaidCents;
    unclaimed += row.unclaimedCents;
    if (row.fullyTicked) claimedItemsCount += 1;
  }

  const lineSum = host + paid + unpaid + unclaimed;
  const adjustment = totalCents - lineSum;
  if (lineSum > 0 && adjustment !== 0) {
    const parts = allocateByWeight(Math.abs(adjustment), [host, paid, unpaid, unclaimed]);
    if (adjustment > 0) {
      host += parts[0] ?? 0;
      paid += parts[1] ?? 0;
      unpaid += parts[2] ?? 0;
      unclaimed += parts[3] ?? 0;
    } else {
      host = Math.max(0, host - (parts[0] ?? 0));
      paid = Math.max(0, paid - (parts[1] ?? 0));
      unpaid = Math.max(0, unpaid - (parts[2] ?? 0));
      unclaimed = Math.max(0, unclaimed - (parts[3] ?? 0));
    }
  }

  let balanced = balanceToTotal(totalCents, host, paid, unpaid);
  const totalItemsCount = lines.length;
  const ticksComplete = totalItemsCount > 0 && claimedItemsCount === totalItemsCount && buckets.every((row) => row.fullyTicked);
  if (ticksComplete && balanced.unclaimed > 0 && balanced.unclaimed <= 1) {
    if (balanced.host > 0) balanced = { ...balanced, host: balanced.host + balanced.unclaimed, unclaimed: 0 };
    else if (balanced.paid > 0) balanced = { ...balanced, paid: balanced.paid + balanced.unclaimed, unclaimed: 0 };
    else balanced = { ...balanced, unpaid: balanced.unpaid + balanced.unclaimed, unclaimed: 0 };
    balanced = balanceToTotal(totalCents, balanced.host, balanced.paid, balanced.unpaid);
  }

  const hostClaimedCents = balanced.host;
  const paidGuestCents = balanced.paid;
  const unpaidGuestCents = balanced.unpaid;
  const unclaimedCents = balanced.unclaimed;
  const totalClaimedCents = Math.min(totalCents, hostClaimedCents + paidGuestCents + unpaidGuestCents);
  const amountLeftCents = Math.max(0, totalCents - hostClaimedCents - paidGuestCents);
  const unclaimedItemsCount = Math.max(0, totalItemsCount - claimedItemsCount);
  const status = settlementStatus({
    totalItemsCount,
    claimedItemsCount,
    unclaimedCents,
    unpaidGuestCents,
    amountLeftCents,
  });

  return {
    totalCents,
    hostClaimedCents,
    paidGuestCents,
    unpaidGuestCents,
    totalClaimedCents,
    unclaimedCents,
    amountLeftCents,
    totalItemsCount,
    claimedItemsCount,
    unclaimedItemsCount,
    status,
    isSettled: status === 'all_settled',
    totalPence: totalCents,
    unclaimedPence: unclaimedCents,
    unpaidGuestPence: unpaidGuestCents,
    amountLeftPence: amountLeftCents,
    pillLabel: pillLabel(status, unclaimedItemsCount),
    pillTone: pillTone(status),
    subLabel: settlementSubLabel({ status, unclaimedCents, unpaidGuestCents, payerName }),
    heroLabel: `${formatPence(amountLeftCents)} left`,
  };
}

const WEB_GUEST_TWELFTHS_PER_UNIT = 12;

export type WebGuestSettlementClaim = {
  id: string;
  isHost?: boolean;
  /** Null is an equal-split seat. A number is twelfths of one unit. */
  claimedTwelfths?: number | null;
  createdAt?: string | null;
  status?: SettlementClaimStatus;
};

export type WebGuestSettlementItem = {
  id?: string;
  lineTotalPence?: number | null;
  unitPricePence?: number | null;
  quantity?: number | null;
  complimentary?: boolean;
  claimedBy?: readonly WebGuestSettlementClaim[];
};

export type WebGuestSettlementParticipant = {
  id: string;
  isHost?: boolean;
  isPaid?: boolean;
};

/**
 * Web guest payload. Zero header mirrors are inputs so they can be ignored.
 * `claimableSubtotalPence` never replaces a positive line-item sum.
 */
export type WebGuestSettlementInput = {
  totalPence?: number | null;
  grandTotalPence?: number | null;
  claimableSubtotalPence?: number | null;
  /** Major units (pounds), the same shape as `total_amount`. */
  totalAmount?: number | null;
  serviceChargePence?: number | null;
  taxPence?: number | null;
  tipPence?: number | null;
  discountPence?: number | null;
  payerName?: string | null;
  payerId?: string | null;
  activeParticipantId?: string | null;
  participants?: readonly WebGuestSettlementParticipant[];
  items?: readonly WebGuestSettlementItem[];
};

export type WebGuestSettlementState = {
  billTotalPence: number;
  leftToClaimPence: number;
  unclaimedPence: number;
  leftToPayHostPence: number;
  amountLeftToPayHostPence: number;
  yourSharePence: number;
  activeGuestSharePence: number;
  yourItemsPence: number;
  yourServicePence: number;
  unpaidGuestPence: number;
  totalClaimedPence: number;
  claimedItemsCount: number;
  totalItemsCount: number;
  progressRatio: number;
  progressFill: string;
  isSettled: boolean;
  status: ReceiptSettlementStatus;
  statusLabel: string;
  pillLabel: string;
  pillTone: SettlementPillTone;
  subLabel: string;
  progressLabel: string;
};

export type WebGuestProgressLabelInput = {
  claimedItemsCount: number;
  totalItemsCount: number;
  unclaimedPence: number;
  leftToPayHostPence: number;
  isSettled: boolean;
  payerName?: string | null;
};

/**
 * Guest-link settlement. Line items feed `deriveReceiptSettlementState`.
 * A stored total of 0 cannot collapse the bill or mark it settled.
 */
export function deriveWebGuestSettlementState(input: WebGuestSettlementInput): WebGuestSettlementState {
  const participants = input.participants ?? [];
  const payerId = resolveWebGuestPayerId(input);
  const payerName = input.payerName?.trim() || 'Host';
  const activeId = input.activeParticipantId?.trim() || null;
  const lines = webGuestLines(input, participants, payerId);
  const lineItemsSumPence = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
  const billTotalPence = webGuestBillTotalPence(input, lineItemsSumPence);
  const settled = deriveReceiptSettlementState({
    totalCents: billTotalPence,
    payerName,
    payerId,
    items: lines,
  });
  const isSettled = settled.totalItemsCount > 0
    && settled.claimedItemsCount === settled.totalItemsCount
    && settled.unclaimedPence === 0
    && settled.unpaidGuestPence === 0;
  const status = webGuestStatus({
    isSettled,
    unclaimedPence: settled.unclaimedPence,
    unpaidGuestPence: settled.unpaidGuestPence,
  });
  const leftToPayHostPence = isSettled ? 0 : settled.unpaidGuestPence;
  const share = webGuestActiveShare(lines, activeId, billTotalPence, lineItemsSumPence);
  const progressRatio = settled.totalItemsCount > 0
    ? settled.claimedItemsCount / settled.totalItemsCount
    : 0;
  const labelInput: WebGuestProgressLabelInput = {
    claimedItemsCount: settled.claimedItemsCount,
    totalItemsCount: settled.totalItemsCount,
    unclaimedPence: settled.unclaimedPence,
    leftToPayHostPence,
    isSettled,
    payerName,
  };
  const statusLabel = webGuestStatusLabel(status, settled.unclaimedItemsCount);
  return {
    billTotalPence,
    leftToClaimPence: settled.unclaimedPence,
    unclaimedPence: settled.unclaimedPence,
    leftToPayHostPence,
    amountLeftToPayHostPence: leftToPayHostPence,
    yourSharePence: share.totalPence,
    activeGuestSharePence: share.totalPence,
    yourItemsPence: share.itemsPence,
    yourServicePence: share.servicePence,
    unpaidGuestPence: settled.unpaidGuestPence,
    totalClaimedPence: settled.totalClaimedCents,
    claimedItemsCount: settled.claimedItemsCount,
    totalItemsCount: settled.totalItemsCount,
    progressRatio,
    progressFill: progressFillFromRatio(progressRatio),
    isSettled,
    status,
    statusLabel,
    pillLabel: statusLabel,
    pillTone: pillTone(status),
    subLabel: webGuestSubLabel(labelInput),
    progressLabel: formatWebGuestProgressLabel(labelInput),
  };
}

/** Items claimed, then either the unclaimed amount, what guests still owe, or both. */
export function formatWebGuestProgressLabel(input: WebGuestProgressLabelInput): string {
  const count = `${nonNegative(input.claimedItemsCount)} of ${nonNegative(input.totalItemsCount)} items claimed`;
  return `${count} · ${webGuestSubLabel(input)}`;
}

export type GroupSettlementStatus = 'empty' | 'all_settled' | 'unclaimed' | 'awaiting_payment' | 'in_progress';

export type GroupSettlementState = {
  totalSpendPence: number;
  totalUnclaimedPence: number;
  totalUnpaidGuestPence: number;
  totalAmountLeftPence: number;
  settledReceiptCount: number;
  unsettledReceiptCount: number;
  groupStatus: GroupSettlementStatus;
};

export type HistorySettlementSummary = {
  totalSplitPence: number;
  totalBillsCount: number;
  settledCount: number;
  unsettledCount: number;
};

export type HistoryBadge = {
  label: string;
  tone: SettlementPillTone;
};

export type HostSelectionSlice = {
  itemId: string;
  ticks: number;
  pence: number;
};

export type StoredSettlementLine = {
  id: string;
  receiptId: string;
  price: number;
  quantity: number;
  lineTotalPence: number | null;
  totalTicks: number | null;
  claimedTicks: number | null;
  splitMode: string | null;
};

export type StoredSettlementClaim = {
  userId: string;
  itemIds?: readonly string[];
  paid?: boolean;
};

/** One active `bill_item_claims` row. Partial ticks stay partial. */
export type StoredShareClaim = {
  itemId: string;
  participantId: string;
  ticks: number;
  isHost?: boolean;
  paid?: boolean;
};

export function deriveGroupSettlementState(receiptStates: readonly ReceiptSettlementState[] | null | undefined): GroupSettlementState {
  const rows = Array.isArray(receiptStates) ? receiptStates : [];
  let totalSpendPence = 0;
  let totalUnclaimedPence = 0;
  let totalUnpaidGuestPence = 0;
  let settledReceiptCount = 0;
  for (const row of rows) {
    totalSpendPence += nonNegative(row.totalPence ?? row.totalCents);
    totalUnclaimedPence += nonNegative(row.unclaimedPence ?? row.unclaimedCents);
    totalUnpaidGuestPence += nonNegative(row.unpaidGuestPence ?? row.unpaidGuestCents);
    if (row.isSettled === true) settledReceiptCount += 1;
  }
  const unsettledReceiptCount = rows.length - settledReceiptCount;
  const totalAmountLeftPence = totalUnclaimedPence + totalUnpaidGuestPence;
  return {
    totalSpendPence,
    totalUnclaimedPence,
    totalUnpaidGuestPence,
    totalAmountLeftPence,
    settledReceiptCount,
    unsettledReceiptCount,
    groupStatus: groupStatusOf({
      count: rows.length,
      unsettledReceiptCount,
      totalAmountLeftPence,
      totalUnclaimedPence,
      totalUnpaidGuestPence,
    }),
  };
}

export function deriveHistorySettlementSummary(receiptStates: readonly ReceiptSettlementState[] | null | undefined): HistorySettlementSummary {
  const rows = Array.isArray(receiptStates) ? receiptStates : [];
  let totalSplitPence = 0;
  let settledCount = 0;
  for (const row of rows) {
    totalSplitPence += nonNegative(row.totalPence ?? row.totalCents);
    if (row.isSettled === true) settledCount += 1;
  }
  const unsettledCount = rows.length - settledCount;
  return {
    totalSplitPence,
    totalBillsCount: rows.length,
    settledCount,
    unsettledCount,
  };
}

export function groupListStatusLabel(summary: { allSettled: boolean; totalAmountLeftPence: number; openGroupCount: number }, activeCount: number): string {
  if (summary.allSettled) {
    return `All settled across ${activeCount} active ${activeCount === 1 ? 'group' : 'groups'}`;
  }
  if (summary.totalAmountLeftPence > 0) return `${formatPence(summary.totalAmountLeftPence)} left to settle`;
  const open = Math.max(summary.openGroupCount, 1);
  return `${open} ${open === 1 ? 'group' : 'groups'} still open`;
}

export function summarizeGroupList(groups: readonly GroupSettlementState[] | null | undefined): {
  openGroupCount: number;
  totalAmountLeftPence: number;
  allSettled: boolean;
} {
  const rows = Array.isArray(groups) ? groups : [];
  const active = rows.filter((group) => group.groupStatus !== 'empty');
  const open = active.filter((group) => group.groupStatus !== 'all_settled');
  return {
    openGroupCount: open.length,
    totalAmountLeftPence: rows.reduce((sum, group) => sum + nonNegative(group.totalAmountLeftPence), 0),
    allSettled: active.length > 0 && open.length === 0,
  };
}

/** Badge copy for a history or home row. The screen does not decide settled itself. */
export function historyReceiptBadge(state: ReceiptSettlementState): HistoryBadge {
  if (state.isSettled) return { label: 'Settled', tone: 'settled' };
  if (state.status === 'awaiting_payment') return { label: `${formatPence(state.unpaidGuestPence)} owed`, tone: 'awaiting' };
  if (state.status === 'in_progress') return { label: `${formatPence(state.amountLeftPence)} left`, tone: 'progress' };
  if (state.unclaimedPence > 0) return { label: `${formatPence(state.unclaimedPence)} unclaimed`, tone: 'unclaimed' };
  return { label: 'Unclaimed', tone: 'unclaimed' };
}

/** Home recent splits. A receipt with no loaded lines stays here: it is not settled. */
export function recentOpenSplits<T extends { settlement: { isSettled: boolean } }>(
  receipts: readonly T[] | null | undefined,
  limit = 3,
): T[] {
  const rows = Array.isArray(receipts) ? receipts : [];
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 3;
  return rows.filter((receipt) => receipt?.settlement?.isSettled !== true).slice(0, cap);
}

export type ParticipantPaidInput = {
  participantId?: string | null;
  userId?: string | null;
  guestSessionId?: string | null;
  isHost?: boolean | null;
  /** `receipt_share_participants.is_paid`, or a ledger `paid` flag. */
  isPaid?: boolean | null;
  paidAt?: string | null;
  settledAt?: string | null;
  /** `paid` or `settled` on a claim, split, or settlement row. */
  status?: string | null;
  payerId?: string | null;
  hostId?: string | null;
};

/**
 * Whether this person has paid their share.
 * The host and the payer are never unpaid guests. A guest is paid when the
 * share row says so (`is_paid`, `paid_at`, `settled_at`) or the claim status
 * is `paid`.
 */
export function resolveParticipantPaidStatus(input: ParticipantPaidInput): boolean {
  const userId = textId(input.userId);
  const participantId = textId(input.participantId);
  const payerId = textId(input.payerId);
  const hostId = textId(input.hostId);
  if (input.isHost === true) return true;
  if (payerId && (userId === payerId || participantId === payerId)) return true;
  if (hostId && (userId === hostId || participantId === hostId)) return true;
  if (input.isPaid === true) return true;
  if (textId(input.paidAt)) return true;
  if (textId(input.settledAt)) return true;
  const status = textId(input.status).toLowerCase();
  return status === 'paid' || status === 'settled';
}

function textId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

export type HomeSettlementHero = {
  allSettled: boolean;
  openSplitCount: number;
  unclaimedPence: number;
  unpaidGuestPence: number;
  amountLeftPence: number;
  statusLabel: string;
  caption: string;
};

export type HomeMetricReceipt = {
  hostId?: string | null;
  paidBy?: string | null;
  settlement: ReceiptSettlementState;
  /** Unpaid pence the signed-in person owes on a bill someone else paid. */
  viewerOwesPence?: number;
};

export type HomeSettlementMetrics = HomeSettlementHero & {
  owedToYouPence: number;
  youOwePence: number;
  headlinePence: number;
};

/**
 * Home hero figures from one settlement list.
 * `headlinePence` is `owedToYouPence + youOwePence + unclaimedPence`, so the
 * main figure and the two sub-metrics cannot disagree.
 */
export function deriveHomeSettlementMetrics(
  receipts: readonly HomeMetricReceipt[] | null | undefined,
  currentUserId: string | null | undefined,
): HomeSettlementMetrics {
  const viewer = textId(currentUserId);
  const rows = Array.isArray(receipts) ? receipts : [];
  let owedToYouPence = 0;
  let youOwePence = 0;
  let unclaimedPence = 0;
  let unpaidGuestPence = 0;
  let openSplitCount = 0;
  for (const row of rows) {
    const state = row?.settlement;
    if (!state || state.isSettled === true) continue;
    openSplitCount += 1;
    const unclaimed = nonNegative(state.unclaimedPence);
    const unpaid = nonNegative(state.unpaidGuestPence);
    unclaimedPence += unclaimed;
    unpaidGuestPence += unpaid;
    const payer = textId(row.paidBy) || textId(row.hostId);
    if (viewer && payer === viewer) owedToYouPence += unpaid;
    else youOwePence += nonNegative(row.viewerOwesPence ?? 0);
  }
  const headlinePence = owedToYouPence + youOwePence + unclaimedPence;
  const allSettled = openSplitCount === 0;
  const statusLabel = allSettled
    ? 'ALL SETTLED UP'
    : openSplitCount === 1 ? '1 OPEN SPLIT' : `${openSplitCount} OPEN SPLITS`;
  const captionParts: string[] = [];
  if (unclaimedPence > 0) captionParts.push(`${formatPence(unclaimedPence)} unclaimed`);
  if (owedToYouPence > 0) captionParts.push(`${formatPence(owedToYouPence)} owed`);
  if (youOwePence > 0) captionParts.push(`${formatPence(youOwePence)} you owe`);
  return {
    allSettled,
    openSplitCount,
    unclaimedPence,
    unpaidGuestPence,
    amountLeftPence: headlinePence,
    owedToYouPence,
    youOwePence,
    headlinePence,
    statusLabel,
    caption: allSettled ? 'All settled up' : captionParts.join(' · ') || statusLabel.toLowerCase(),
  };
}

/**
 * Home hero. A £0 guest-share net is not "all settled" while any bill still
 * has unclaimed items or an unpaid guest.
 */
export function deriveHomeSettlementHero(
  states: readonly ReceiptSettlementState[] | null | undefined,
): HomeSettlementHero {
  const rows = Array.isArray(states) ? states : [];
  const open = rows.filter((row) => row?.isSettled !== true);
  const unclaimedPence = open.reduce((sum, row) => sum + nonNegative(row.unclaimedPence), 0);
  const unpaidGuestPence = open.reduce((sum, row) => sum + nonNegative(row.unpaidGuestPence), 0);
  const amountLeftPence = unclaimedPence + unpaidGuestPence;
  const allSettled = open.length === 0 && amountLeftPence === 0;
  const openSplitCount = open.length;
  let statusLabel = 'ALL SETTLED UP';
  if (!allSettled) {
    statusLabel = openSplitCount === 1 ? '1 OPEN SPLIT' : `${openSplitCount} OPEN SPLITS`;
  }
  const captionParts: string[] = [];
  if (unclaimedPence > 0) captionParts.push(`${formatPence(unclaimedPence)} unclaimed`);
  if (unpaidGuestPence > 0) captionParts.push(`${formatPence(unpaidGuestPence)} owed`);
  const caption = allSettled
    ? 'All settled up'
    : captionParts.join(' · ') || (openSplitCount === 1 ? '1 open split' : `${openSplitCount} open splits`);
  return {
    allSettled,
    openSplitCount,
    unclaimedPence,
    unpaidGuestPence,
    amountLeftPence,
    statusLabel,
    caption,
  };
}

/** Single hero label. `All settled up` is reserved for a group with nothing left. */
export function groupSettlementLabel(group: GroupSettlementState): string {
  if (group.groupStatus === 'empty') return 'No bills yet';
  if (group.groupStatus === 'all_settled') return 'All settled up';
  if (group.groupStatus === 'unclaimed') return `${formatPence(group.totalUnclaimedPence)} unclaimed`;
  if (group.groupStatus === 'awaiting_payment') return `${formatPence(group.totalUnpaidGuestPence)} owed`;
  return `${formatPence(group.totalAmountLeftPence)} left to settle`;
}

/**
 * Sorted `itemId:ticks` plus the host's selected pence.
 * Adding or removing an item changes the string even when a previous confirm is stored.
 */
export function buildHostSelectionFingerprint(selectedItems: readonly HostSelectionSlice[] | null | undefined): string {
  const rows = (Array.isArray(selectedItems) ? selectedItems : [])
    .map((item) => ({
      itemId: typeof item?.itemId === 'string' ? item.itemId.trim() : '',
      ticks: nonNegative(item?.ticks ?? 0),
      pence: nonNegative(item?.pence ?? 0),
    }))
    .filter((item) => item.itemId.length > 0 && (item.ticks > 0 || item.pence > 0))
    .sort((left, right) => (left.itemId < right.itemId ? -1 : left.itemId > right.itemId ? 1 : left.ticks - right.ticks));
  const hostSelectedPence = rows.reduce((sum, row) => sum + row.pence, 0);
  return `${rows.map((row) => `${row.itemId}:${row.ticks}`).join(',')}#${hostSelectedPence}`;
}

export function hostSelectedPenceFromFingerprint(fingerprint: string | null | undefined): number {
  if (typeof fingerprint !== 'string') return 0;
  const marker = fingerprint.lastIndexOf('#');
  if (marker < 0) return 0;
  const parsed = Number(fingerprint.slice(marker + 1));
  return Number.isFinite(parsed) ? nonNegative(parsed) : 0;
}

export function selectionMatchesFingerprint(currentFingerprint: string, confirmedFingerprint: string | null): {
  isConfirmed: boolean;
  isDirty: boolean;
} {
  const confirmed = confirmedFingerprint !== null && currentFingerprint === confirmedFingerprint;
  return {
    isConfirmed: confirmed,
    isDirty: confirmedFingerprint !== null && !confirmed,
  };
}

export function confirmPhaseFromFingerprint(input: {
  saving: boolean;
  failed: boolean;
  confirmedFingerprint: string | null;
  currentFingerprint: string;
}): ConfirmItemsPhase {
  if (input.saving) return 'saving';
  const match = selectionMatchesFingerprint(input.currentFingerprint, input.confirmedFingerprint);
  if (match.isDirty) return 'dirty';
  if (match.isConfirmed) return 'confirmed';
  if (input.failed) return 'error';
  return 'unconfirmed';
}

/**
 * List-screen settlement. Line ticks win over a host split that merely lists
 * item ids: `claimed_ticks === 0` leaves the line unclaimed. Share-link claims
 * (`bill_item_claims`) and guest splits are merged into the same buckets.
 * A zero header falls through to the line items inside `deriveReceiptSettlementState`.
 */
export function settlementFromStoredReceipt(input: {
  totalAmount: number;
  grandTotalPence?: number | null;
  claimableSubtotalPence?: number | null;
  serviceChargePence?: number | null;
  taxPence?: number | null;
  tipPence?: number | null;
  discountPence?: number | null;
  hostId: string | null;
  payerId?: string | null;
  payerName?: string;
  items: readonly StoredSettlementLine[];
  claims?: readonly StoredSettlementClaim[];
  shareClaims?: readonly StoredShareClaim[];
}): ReceiptSettlementState {
  const payerId = input.payerId || input.hostId;
  const assigneesByItem = new Map<string, { userId: string; paid: boolean }[]>();
  for (const claim of input.claims ?? []) {
    const userId = claim.userId.trim();
    if (!userId) continue;
    for (const itemId of claim.itemIds ?? []) {
      if (!itemId) continue;
      const list = assigneesByItem.get(itemId) ?? [];
      if (!list.some((row) => row.userId === userId)) list.push({ userId, paid: claim.paid === true });
      assigneesByItem.set(itemId, list);
    }
  }
  const sharesByItem = new Map<string, StoredShareClaim[]>();
  for (const share of input.shareClaims ?? []) {
    const itemId = share.itemId.trim();
    const participantId = share.participantId.trim();
    if (!itemId || !participantId || nonNegative(share.ticks) <= 0) continue;
    const list = sharesByItem.get(itemId) ?? [];
    list.push(share);
    sharesByItem.set(itemId, list);
  }

  const items: SettlementItemInput[] = [];
  for (const item of input.items) {
    if (item.splitMode === 'complimentary') continue;
    const quantity = Math.max(1, Math.trunc(item.quantity) || 1);
    const totalTicks = item.totalTicks != null && item.totalTicks > 0
      ? Math.trunc(item.totalTicks)
      : quantity * TICKS_PER_UNIT;
    const claims = claimsForStoredLine({
      totalTicks,
      claimedTicks: item.claimedTicks,
      payerId,
      hostId: input.hostId,
      assignees: assigneesByItem.get(item.id) ?? [],
      shares: sharesByItem.get(item.id) ?? [],
    });
    items.push({
      id: item.id,
      lineTotalCents: resolvedLineTotalCents(item.lineTotalPence, item.price, item.quantity),
      totalTicks,
      claims,
    });
  }

  return deriveReceiptSettlementState({
    totalCents: settlementTotalCents(input.totalAmount, input.grandTotalPence),
    claimableSubtotalPence: input.claimableSubtotalPence,
    serviceChargePence: input.serviceChargePence,
    taxPence: input.taxPence,
    tipPence: input.tipPence,
    discountPence: input.discountPence,
    payerName: input.payerName ?? 'Host',
    payerId,
    items,
  });
}

function claimsForStoredLine(input: {
  totalTicks: number;
  claimedTicks: number | null;
  payerId: string | null;
  hostId: string | null;
  assignees: readonly { userId: string; paid: boolean }[];
  shares: readonly StoredShareClaim[];
}): SettlementClaimInput[] {
  const totalTicks = Math.max(1, input.totalTicks);
  if (input.shares.length > 0) {
    const claims = shareClaimsToInput(input.shares, totalTicks, input.payerId, input.hostId);
    const used = claims.reduce((sum, claim) => sum + nonNegative(claim.ticks ?? 0), 0);
    const stored = input.claimedTicks == null ? used : Math.max(0, Math.trunc(input.claimedTicks));
    const room = Math.min(Math.max(0, totalTicks - used), Math.max(0, stored - used));
    if (room > 0 && !claims.some((claim) => claim.isHost === true)) {
      claims.push(hostTickClaim(input.payerId, input.hostId, room));
    }
    return claims;
  }

  // Tick column present (including 0): item ids do not invent a full claim.
  if (input.claimedTicks != null) {
    const budget = Math.min(totalTicks, Math.max(0, Math.trunc(input.claimedTicks)));
    if (budget <= 0) return [];
    if (input.assignees.length === 0) return [hostTickClaim(input.payerId, input.hostId, budget)];
    return splitTicks(budget, input.assignees.map((row) => row.userId)).map((part) => (
      assigneeTickClaim(part, input.assignees, input.payerId, input.hostId)
    ));
  }

  if (input.assignees.length === 0) return [];
  return splitTicks(totalTicks, input.assignees.map((row) => row.userId)).map((part) => (
    assigneeTickClaim(part, input.assignees, input.payerId, input.hostId)
  ));
}

function shareClaimsToInput(
  shares: readonly StoredShareClaim[],
  totalTicks: number,
  payerId: string | null,
  hostId: string | null,
): SettlementClaimInput[] {
  let left = totalTicks;
  const claims: SettlementClaimInput[] = [];
  for (const share of shares) {
    if (left <= 0) break;
    const participantId = share.participantId.trim();
    if (!participantId) continue;
    const ticks = Math.min(left, nonNegative(share.ticks));
    if (ticks <= 0) continue;
    left -= ticks;
    const isHost = share.isHost === true || participantId === payerId || participantId === hostId;
    claims.push({
      participantId,
      isHost,
      ticks,
      status: isHost || share.paid === true ? 'paid' : 'claimed',
    });
  }
  return claims;
}

function hostTickClaim(payerId: string | null, hostId: string | null, ticks: number): SettlementClaimInput {
  return {
    participantId: payerId || hostId || 'host',
    isHost: true,
    ticks,
    status: 'paid',
  };
}

function assigneeTickClaim(
  part: { id: string; ticks: number },
  assignees: readonly { userId: string; paid: boolean }[],
  payerId: string | null,
  hostId: string | null,
): SettlementClaimInput {
  const isHost = part.id === payerId || part.id === hostId;
  const paid = isHost || assignees.some((row) => row.userId === part.id && row.paid);
  return {
    participantId: part.id,
    isHost,
    ticks: part.ticks,
    status: paid ? 'paid' : 'claimed',
  };
}

export function parseStoredLine(value: unknown): StoredSettlementLine | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  const receiptId = typeof row.receipt_id === 'string' ? row.receipt_id.trim() : '';
  if (!id || !receiptId) return null;
  return {
    id,
    receiptId,
    price: finiteNumber(row.price),
    quantity: Math.max(1, Math.trunc(finiteNumber(row.quantity)) || 1),
    lineTotalPence: optionalInt(row.line_total_pence),
    totalTicks: optionalInt(row.total_ticks),
    claimedTicks: optionalInt(row.claimed_ticks),
    splitMode: typeof row.split_mode === 'string' ? row.split_mode : null,
  };
}

export function deriveConfirmItemsPhase(input: {
  saving: boolean;
  failed: boolean;
  confirmed: boolean;
  dirty: boolean;
}): ConfirmItemsPhase {
  if (input.saving) return 'saving';
  if (input.confirmed && input.dirty) return 'dirty';
  if (input.confirmed) return 'confirmed';
  if (input.failed) return 'error';
  return 'unconfirmed';
}

export function confirmItemsButtonLabel(phase: ConfirmItemsPhase, amountLabel: string, selectedCount = 1): string {
  if (phase === 'saving') return 'Confirming…';
  if (phase === 'confirmed') return `✓ My items confirmed (${amountLabel})`;
  if (phase === 'dirty') return `Update my items (${amountLabel})`;
  if (selectedCount <= 0) return "I didn't have anything (£0.00)";
  return `Confirm my items (${amountLabel})`;
}

export function confirmItemsSuccessMessage(confirmedCents: number, unclaimedCents: number): string {
  const share = formatPence(nonNegative(confirmedCents));
  const remaining = nonNegative(unclaimedCents);
  if (remaining > 0) {
    return `Confirmed your ${share} share — share the link for the remaining ${formatPence(remaining)}`;
  }
  return `Confirmed your ${share} share`;
}

export function applyConfirmFooter(input: {
  buttons: readonly SettlementFooterButton[];
  phase: ConfirmItemsPhase;
  amountLabel: string;
  amountLeftCents: number;
  viewerIsHost: boolean;
  archived: boolean;
  needsReview: boolean;
  selectedCount: number;
}): SettlementFooterButton[] {
  if (input.archived || !input.viewerIsHost) return input.buttons.map((button) => ({ ...button }));

  if (input.phase === 'saving') {
    return input.buttons.map((button) => (
      button.id === 'confirm' || button.id === 'confirm-none'
        ? { ...button, label: confirmItemsButtonLabel('saving', input.amountLabel, input.selectedCount), role: 'primary' }
        : { ...button }
    ));
  }

  if (input.phase === 'confirmed') {
    const confirmed: SettlementFooterButton = {
      id: 'confirm',
      label: confirmItemsButtonLabel('confirmed', input.amountLabel, input.selectedCount),
      role: 'secondary',
    };
    if (input.amountLeftCents > 0 && !input.needsReview) {
      return [
        { id: 'share', label: 'Share Split Link', role: 'primary' },
        confirmed,
      ];
    }
    return [confirmed];
  }

  if (input.phase === 'dirty' && input.selectedCount > 0) {
    return [
      { id: 'confirm', label: confirmItemsButtonLabel('dirty', input.amountLabel, input.selectedCount), role: 'primary' },
      ...input.buttons.filter((button) => button.id === 'assign').map((button) => ({ ...button })),
    ];
  }

  return input.buttons.map((button) => (
    button.id === 'confirm'
      ? { ...button, label: confirmItemsButtonLabel(input.phase === 'error' ? 'error' : 'unconfirmed', input.amountLabel, input.selectedCount) }
      : { ...button }
  ));
}

/**
 * Manual receipts (selection, group splits, tick columns) and scanned receipts
 * (share-link claims) become the same `deriveReceiptSettlementState` input.
 * `claimable_subtotal_pence` is intentionally not an input.
 */
export function receiptDetailSettlementInput(input: {
  totalAmount: number;
  grandTotalPence?: number | null;
  payerName: string;
  hostId: string | null;
  payerId: string | null;
  viewerIsHost: boolean;
  items: readonly DetailSettlementItem[];
  hostSelectedIds: readonly string[];
  assigneesByItemId: Readonly<Record<string, readonly string[]>>;
  sharedItems: readonly { id: string; claimedBy: readonly DetailSharedClaim[] }[];
  participants: readonly DetailParticipant[];
}): DeriveReceiptSettlementInput {
  const payerId = input.payerId || input.hostId;
  const selected = new Set(input.hostSelectedIds);
  const sharedById = new Map(input.sharedItems.map((item) => [item.id, item]));
  const shareLoaded = input.sharedItems.length > 0;
  const items: SettlementItemInput[] = [];

  for (const item of input.items) {
    if (item.splitMode === 'complimentary') continue;
    const quantity = Math.max(1, Math.trunc(item.quantity) || 1);
    const totalTicks = item.totalTicks != null && item.totalTicks > 0
      ? Math.trunc(item.totalTicks)
      : quantity * TICKS_PER_UNIT;
    const persisted = persistedClaims({
      item,
      totalTicks,
      quantity,
      payerId,
      hostId: input.hostId,
      participants: input.participants,
      shared: shareLoaded ? sharedById.get(item.id) ?? null : null,
      shareLoaded,
      assignees: input.assigneesByItemId[item.id] ?? [],
    });
    const selectedClaims = input.viewerIsHost
      ? claimsForHostSelection({
        drafts: persisted,
        selected: selected.has(item.id),
        totalTicks,
        quantity,
        payerId: payerId || 'host',
      })
      : persisted;
    // A saved 1/2, 1/3, or 1/4 must survive a null twelfth and a selected row.
    const claims = fitDraftsToStoredTicks(selectedClaims, item.claimedTicks, totalTicks);

    items.push({
      id: item.id,
      lineTotalCents: nonNegative(item.lineTotalCents),
      totalTicks,
      claims: claims.map((claim) => ({
        participantId: claim.participantId,
        isHost: claim.isHost,
        ticks: claim.ticks,
        status: claim.paid || claim.isHost ? 'paid' : 'claimed',
      })),
    });
  }

  return {
    totalCents: settlementTotalCents(input.totalAmount, input.grandTotalPence),
    payerName: input.payerName,
    payerId,
    items,
  };
}

function persistedClaims(input: {
  item: DetailSettlementItem;
  totalTicks: number;
  quantity: number;
  payerId: string | null;
  hostId: string | null;
  participants: readonly DetailParticipant[];
  shared: { id: string; claimedBy: readonly DetailSharedClaim[] } | null;
  shareLoaded: boolean;
  assignees: readonly string[];
}): DraftClaim[] {
  if (input.shareLoaded && input.shared && input.shared.claimedBy.length > 0) {
    const drafts: DraftClaim[] = [];
    for (const person of input.shared.claimedBy) {
      const isHost = personIsPayer(person, input.payerId, input.hostId);
      const participantId = person.userId || person.id;
      pushDraft(drafts, {
        participantId,
        isHost,
        ticks: ticksFromTwelfths(person.claimedTwelfths, input.quantity, input.totalTicks),
        paid: isHost || guestHasPaid(participantId, input.participants, input.payerId, input.hostId),
      });
    }
    return drafts;
  }

  const assignees = uniqueIds(input.assignees);
  // `claimed_ticks === 0` is unclaimed. Item ids must not invent a 100% hold.
  // A partial tick count is the whole budget, not a hint to split the full line.
  if (assignees.length > 0 && storedClaimTicks(input.item.claimedTicks) !== 0) {
    const stored = storedClaimTicks(input.item.claimedTicks);
    const budget = stored == null ? input.totalTicks : Math.min(input.totalTicks, stored);
    if (budget <= 0) return [];
    return splitTicks(budget, assignees).map((part) => {
      const isHost = part.id === input.payerId || part.id === input.hostId;
      return {
        participantId: part.id,
        isHost,
        ticks: part.ticks,
        paid: isHost || guestHasPaid(part.id, input.participants, input.payerId, input.hostId),
      };
    });
  }

  const claimed = Math.max(0, Math.trunc(input.item.claimedTicks ?? 0));
  if (claimed <= 0) return [];
  return [{
    participantId: input.payerId || input.hostId || 'host',
    isHost: true,
    ticks: Math.min(input.totalTicks, claimed),
    paid: true,
  }];
}

/**
 * A positive partial `claimed_ticks` is the hold that was saved.
 * Null twelfths and a selected row otherwise mean one whole unit.
 * A full hold (`claimed_ticks` at the line capacity) stays a 100% claim.
 */
export function cappedStoredTicks(
  storedTicks: number | null | undefined,
  expandedTicks: number,
  totalTicks: number,
): number {
  const total = Math.max(1, Math.trunc(totalTicks) || 1);
  const expanded = Math.max(0, Math.min(total, Math.trunc(expandedTicks) || 0));
  const stored = storedClaimTicks(storedTicks);
  if (stored != null && stored > 0 && stored < total && expanded > stored) return stored;
  return expanded;
}

function storedClaimTicks(storedTicks: number | null | undefined): number | null {
  if (storedTicks == null) return null;
  const stored = Math.trunc(storedTicks);
  if (!Number.isFinite(stored)) return null;
  return Math.max(0, stored);
}

/** Shrink an expanded draft so it cannot exceed a saved partial hold. */
function fitDraftsToStoredTicks(
  drafts: readonly DraftClaim[],
  storedTicks: number | null | undefined,
  totalTicks: number,
): DraftClaim[] {
  const stored = storedClaimTicks(storedTicks);
  if (stored == null || stored <= 0 || stored >= totalTicks) return drafts.map((draft) => ({ ...draft }));
  const used = drafts.reduce((sum, draft) => sum + draft.ticks, 0);
  if (used <= stored) return drafts.map((draft) => ({ ...draft }));
  if (drafts.length === 1) return [{ ...drafts[0], ticks: stored }];
  let over = used - stored;
  const next = drafts.map((draft) => ({ ...draft }));
  for (let index = next.length - 1; index >= 0 && over > 0; index -= 1) {
    const cut = Math.min(next[index].ticks, over);
    next[index].ticks -= cut;
    over -= cut;
  }
  return next.filter((draft) => draft.ticks > 0);
}

function claimsForHostSelection(input: {
  drafts: readonly DraftClaim[];
  selected: boolean;
  totalTicks: number;
  quantity: number;
  payerId: string;
}): DraftClaim[] {
  const guests = input.drafts.filter((draft) => !draft.isHost);
  if (!input.selected) return guests;
  const hostTicks = input.drafts.filter((draft) => draft.isHost).reduce((sum, draft) => sum + draft.ticks, 0);
  const guestTicks = guests.reduce((sum, draft) => sum + draft.ticks, 0);
  const room = Math.max(0, input.totalTicks - guestTicks);
  const wanted = hostTicks > 0
    ? hostTicks
    : (input.quantity <= 1 ? input.totalTicks : Math.min(input.totalTicks, TICKS_PER_UNIT));
  const ticks = Math.min(room, wanted);
  if (ticks <= 0) return guests;
  return [...guests, { participantId: input.payerId, isHost: true, ticks, paid: true }];
}

function itemBuckets(item: SettlementItemInput, payerId: string | null): ItemBuckets {
  const line = nonNegative(item.lineTotalCents);
  const totalTicks = Math.max(1, Math.trunc(item.totalTicks ?? 1) || 1);
  const claims = capTicks(normalizeClaims(item.claims ?? [], payerId), totalTicks);
  const fullyTicked = claims.reduce((sum, claim) => sum + claim.ticks, 0) >= totalTicks;
  const explicit = claims.length > 0 && claims.every((claim) => claim.cents != null);

  let host = 0;
  let paid = 0;
  let unpaid = 0;
  if (explicit) {
    for (const claim of claims) addClaimCents(claim, claim.cents ?? 0);
  } else {
    const active = claims.filter((claim) => claim.ticks > 0);
    if (active.length > 0 && line > 0) {
      const allocated = activeClaimPence({
        lineTotalPence: line,
        totalTicks,
        claims: active.map((claim, index) => ({ id: String(index), ticks: claim.ticks })),
      });
      allocated.claims.forEach((share, index) => {
        const claim = active[index];
        if (!claim) return;
        addClaimCents(claim, share.allocatedPence);
      });
    }
  }

  const allocated = host + paid + unpaid;
  if (allocated > line) {
    let overflow = allocated - line;
    const cut = (value: number) => {
      const take = Math.min(value, overflow);
      overflow -= take;
      return value - take;
    };
    unpaid = cut(unpaid);
    paid = cut(paid);
    host = cut(host);
  }

  return {
    fullyTicked,
    hostCents: host,
    paidCents: paid,
    unpaidCents: unpaid,
    unclaimedCents: Math.max(0, line - (host + paid + unpaid)),
  };

  function addClaimCents(claim: NormalizedClaim, cents: number) {
    const amount = nonNegative(cents);
    if (claim.isHost) host += amount;
    else if (claim.paid) paid += amount;
    else unpaid += amount;
  }
}

type NormalizedClaim = {
  participantId: string;
  isHost: boolean;
  ticks: number;
  cents: number | null;
  paid: boolean;
};

function normalizeClaims(claims: readonly SettlementClaimInput[], payerId: string | null): NormalizedClaim[] {
  return claims.flatMap((claim) => {
    const participantId = claim.participantId.trim();
    if (!participantId) return [];
    const ticks = Math.max(0, Math.trunc(claim.ticks ?? 0));
    const cents = claim.cents == null ? null : nonNegative(claim.cents);
    if (ticks <= 0 && cents == null) return [];
    const isHost = claim.isHost === true || (payerId != null && participantId === payerId);
    return [{
      participantId,
      isHost,
      ticks,
      cents,
      paid: claim.status === 'paid' || claim.status === 'settled',
    }];
  });
}

function capTicks(claims: readonly NormalizedClaim[], totalTicks: number): NormalizedClaim[] {
  let used = 0;
  const capped: NormalizedClaim[] = [];
  for (const claim of claims) {
    const room = totalTicks - used;
    if (room <= 0) break;
    const ticks = Math.min(room, claim.ticks);
    used += ticks;
    capped.push({ ...claim, ticks });
  }
  return capped;
}

function settlementStatus(input: {
  totalItemsCount: number;
  claimedItemsCount: number;
  unclaimedCents: number;
  unpaidGuestCents: number;
  amountLeftCents: number;
}): ReceiptSettlementStatus {
  // No loaded lines can never be settled, even when every money bucket is 0.
  const allSettled = input.totalItemsCount > 0
    && input.claimedItemsCount === input.totalItemsCount
    && input.unclaimedCents === 0
    && input.unpaidGuestCents === 0
    && input.amountLeftCents === 0;
  if (allSettled) return 'all_settled';
  if (input.unclaimedCents > 0 && input.unpaidGuestCents === 0) return 'unclaimed';
  if (input.unclaimedCents === 0 && input.unpaidGuestCents > 0) return 'awaiting_payment';
  if (input.unclaimedCents > 0 && input.unpaidGuestCents > 0) return 'in_progress';
  return 'unclaimed';
}

function pillLabel(status: ReceiptSettlementStatus, unclaimedItemsCount: number): string {
  if (status === 'all_settled') return 'All settled';
  if (status === 'awaiting_payment') return 'Awaiting payment';
  if (status === 'in_progress') return 'In progress';
  if (unclaimedItemsCount === 1) return '1 item left';
  if (unclaimedItemsCount > 1) return `${unclaimedItemsCount} items left`;
  return 'Unclaimed';
}

function pillTone(status: ReceiptSettlementStatus): SettlementPillTone {
  if (status === 'all_settled') return 'settled';
  if (status === 'awaiting_payment') return 'awaiting';
  if (status === 'in_progress') return 'progress';
  return 'unclaimed';
}

function settlementSubLabel(input: {
  status: ReceiptSettlementStatus;
  unclaimedCents: number;
  unpaidGuestCents: number;
  payerName: string;
}): string {
  if (input.status === 'all_settled') return 'Everyone paid';
  const parts: string[] = [];
  if (input.unclaimedCents > 0) parts.push(`${formatPence(input.unclaimedCents)} unclaimed`);
  if (input.unpaidGuestCents > 0) parts.push(`${formatPence(input.unpaidGuestCents)} owed to ${input.payerName}`);
  if (parts.length > 0) return parts.join(' · ');
  return 'Everyone paid';
}

function balanceToTotal(total: number, host: number, paid: number, unpaid: number) {
  let nextHost = nonNegative(host);
  let nextPaid = nonNegative(paid);
  let nextUnpaid = nonNegative(unpaid);
  let overflow = nextHost + nextPaid + nextUnpaid - total;
  if (overflow > 0) {
    const cut = (value: number) => {
      const take = Math.min(value, overflow);
      overflow -= take;
      return value - take;
    };
    nextUnpaid = cut(nextUnpaid);
    nextPaid = cut(nextPaid);
    nextHost = cut(nextHost);
  }
  return {
    host: nextHost,
    paid: nextPaid,
    unpaid: nextUnpaid,
    unclaimed: Math.max(0, total - nextHost - nextPaid - nextUnpaid),
  };
}

function allocateByWeight(total: number, weights: readonly number[]): number[] {
  const pot = Math.trunc(total);
  const safe = weights.map((weight) => nonNegative(weight));
  if (pot === 0 || safe.length === 0) return safe.map(() => 0);
  const sum = safe.reduce((left, right) => left + right, 0);
  if (sum <= 0) return safe.map((_, index) => (index === safe.length - 1 ? pot : 0));
  const bases = safe.map((weight) => Number((BigInt(pot) * BigInt(weight)) / BigInt(sum)));
  let leftover = pot - bases.reduce((left, right) => left + right, 0);
  const order = bases.map((_, index) => index).sort((left, right) => {
    const leftFraction = Number((BigInt(pot) * BigInt(safe[left] ?? 0)) % BigInt(sum));
    const rightFraction = Number((BigInt(pot) * BigInt(safe[right] ?? 0)) % BigInt(sum));
    if (rightFraction !== leftFraction) return rightFraction - leftFraction;
    return left - right;
  });
  for (const index of order) {
    if (leftover <= 0) break;
    bases[index] = (bases[index] ?? 0) + 1;
    leftover -= 1;
  }
  return bases;
}

function ticksFromTwelfths(claimedTwelfths: number | null, quantity: number, totalTicks: number): number {
  const total = Math.max(1, Math.trunc(totalTicks));
  const qty = Math.max(1, Math.trunc(quantity) || 1);
  if (claimedTwelfths == null) {
    if (qty <= 1) return total;
    return Math.min(total, TICKS_PER_UNIT);
  }
  const ticks = Math.trunc((Math.max(0, Math.trunc(claimedTwelfths)) * TICKS_PER_UNIT) / 12);
  return Math.max(0, Math.min(total, ticks));
}

function personIsPayer(
  person: { id: string; userId: string | null; isHost: boolean },
  payerId: string | null,
  hostId: string | null,
): boolean {
  if (person.isHost) return true;
  if (payerId && (person.userId === payerId || person.id === payerId)) return true;
  if (hostId && (person.userId === hostId || person.id === hostId)) return true;
  return false;
}

function guestHasPaid(
  participantId: string,
  participants: readonly DetailParticipant[],
  payerId: string | null,
  hostId: string | null,
): boolean {
  if (!participantId || participantId === payerId || participantId === hostId) return false;
  const match = participants.find((person) => person.id === participantId || person.userId === participantId);
  if (!match || match.isHost) return false;
  return match.isPaid;
}

function pushDraft(drafts: DraftClaim[], draft: DraftClaim) {
  if (!draft.participantId || draft.ticks <= 0) return;
  const existing = drafts.find((row) => row.participantId === draft.participantId && row.isHost === draft.isHost);
  if (existing) {
    existing.ticks += draft.ticks;
    if (draft.paid) existing.paid = true;
    return;
  }
  drafts.push({ ...draft });
}

function splitTicks(totalTicks: number, ids: readonly string[]): { id: string; ticks: number }[] {
  const people = uniqueIds(ids);
  if (people.length === 0 || totalTicks <= 0) return [];
  const base = Math.floor(totalTicks / people.length);
  let extra = totalTicks - base * people.length;
  return people.flatMap((id) => {
    const bonus = extra > 0 ? 1 : 0;
    if (bonus === 1) extra -= 1;
    const ticks = base + bonus;
    return ticks > 0 ? [{ id, ticks }] : [];
  });
}

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function groupStatusOf(input: {
  count: number;
  unsettledReceiptCount: number;
  totalAmountLeftPence: number;
  totalUnclaimedPence: number;
  totalUnpaidGuestPence: number;
}): GroupSettlementStatus {
  if (input.count === 0) return 'empty';
  if (input.unsettledReceiptCount === 0 && input.totalAmountLeftPence === 0) return 'all_settled';
  if (input.totalUnclaimedPence > 0 && input.totalUnpaidGuestPence === 0) return 'unclaimed';
  if (input.totalUnclaimedPence === 0 && input.totalUnpaidGuestPence > 0) return 'awaiting_payment';
  if (input.totalUnclaimedPence > 0 && input.totalUnpaidGuestPence > 0) return 'in_progress';
  return 'unclaimed';
}

function finiteNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function optionalInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function webGuestBillTotalPence(input: WebGuestSettlementInput, lineItemsSumPence: number): number {
  const lines = nonNegative(lineItemsSumPence);
  const netCharges = nonNegative(input.serviceChargePence ?? 0)
    + nonNegative(input.taxPence ?? 0)
    + nonNegative(input.tipPence ?? 0)
    - nonNegative(input.discountPence ?? 0);
  const header = firstPositivePence([
    input.totalPence,
    input.grandTotalPence,
    majorUnitsToPence(input.totalAmount),
  ]);
  // Any positive stored total is the bill, including one reduced by a discount.
  // Zero or missing totals fall back to the lines plus service, tax, and tip.
  // A zero claimable_subtotal_pence never replaces those lines.
  if (header > 0) return header;
  if (lines > 0) return Math.max(0, lines + netCharges);
  const claimableMirror = nonNegative(input.claimableSubtotalPence ?? 0);
  if (claimableMirror > 0) return Math.max(0, claimableMirror + netCharges);
  return Math.max(0, netCharges);
}

function webGuestLines(
  input: WebGuestSettlementInput,
  participants: readonly WebGuestSettlementParticipant[],
  payerId: string | null,
): SettlementItemInput[] {
  const lines: SettlementItemInput[] = [];
  for (const item of input.items ?? []) {
    if (item.complimentary === true) continue;
    const quantity = Math.max(1, Math.trunc(Number(item.quantity ?? 1)) || 1);
    const totalTicks = quantity * TICKS_PER_UNIT;
    const claims = webGuestClaimTicks(item, quantity).map((row) => {
      const source = (item.claimedBy ?? []).find((claim) => claim.id === row.id);
      const isHost = webGuestClaimIsHost(source, row.id, participants, payerId);
      const paid = isHost || webGuestClaimIsPaid(source, row.id, participants, payerId);
      return {
        participantId: row.id,
        isHost,
        ticks: row.ticks,
        status: paid ? 'paid' as const : 'claimed' as const,
      };
    });
    lines.push({
      id: item.id,
      lineTotalCents: webGuestLinePence(item),
      totalTicks,
      claims,
    });
  }
  return lines;
}

function webGuestLinePence(item: WebGuestSettlementItem): number {
  const stored = nonNegative(item.lineTotalPence ?? 0);
  if (stored > 0) return stored;
  const quantity = Math.max(1, Math.trunc(Number(item.quantity ?? 1)) || 1);
  const unit = nonNegative(item.unitPricePence ?? 0);
  return unit > 0 ? unit * quantity : 0;
}

function webGuestClaimTicks(
  item: WebGuestSettlementItem,
  quantity: number,
): { id: string; ticks: number }[] {
  const totalTicks = Math.max(1, quantity) * TICKS_PER_UNIT;
  const seen = new Set<string>();
  const claims = (item.claimedBy ?? []).filter((claim) => {
    const id = claim.id.trim();
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  if (claims.length === 0) return [];
  const allEqual = claims.every((claim) => claim.claimedTwelfths == null);
  if (allEqual && totalTicks <= TICKS_PER_UNIT) {
    return capShareTicks(equalSplitTickShares(claims.map((claim) => ({
      participantId: claim.id.trim(),
      createdAt: claim.createdAt ?? '',
    })), quantity).map((row) => ({ id: row.participantId, ticks: row.ticks })), totalTicks);
  }
  let left = totalTicks;
  const rows: { id: string; ticks: number }[] = [];
  for (const claim of claims) {
    const oneUnit = Math.min(TICKS_PER_UNIT, left);
    const fraction = claim.claimedTwelfths;
    const wanted = fraction == null
      ? (totalTicks > TICKS_PER_UNIT ? oneUnit : left)
      : Math.trunc((Math.max(0, Math.trunc(fraction)) * TICKS_PER_UNIT) / WEB_GUEST_TWELFTHS_PER_UNIT);
    const ticks = Math.max(0, Math.min(left, wanted));
    left -= ticks;
    if (ticks > 0) rows.push({ id: claim.id.trim(), ticks });
  }
  return rows;
}

function capShareTicks(rows: readonly { id: string; ticks: number }[], totalTicks: number): { id: string; ticks: number }[] {
  let used = 0;
  const capped: { id: string; ticks: number }[] = [];
  for (const row of rows) {
    const room = totalTicks - used;
    if (room <= 0) break;
    const ticks = Math.min(room, nonNegative(row.ticks));
    used += ticks;
    if (ticks > 0) capped.push({ id: row.id, ticks });
  }
  return capped;
}

function webGuestActiveShare(
  lines: readonly SettlementItemInput[],
  activeId: string | null,
  billTotalPence: number,
  lineItemsSumPence: number,
): { itemsPence: number; servicePence: number; totalPence: number } {
  const shares = new Map<string, number>();
  let lineSum = 0;
  for (const line of lines) {
    const lineTotal = nonNegative(line.lineTotalCents);
    lineSum += lineTotal;
    const totalTicks = Math.max(1, Math.trunc(line.totalTicks ?? 1) || 1);
    const priced = activeClaimPence({
      lineTotalPence: lineTotal,
      totalTicks,
      claims: (line.claims ?? []).map((claim) => ({
        id: claim.participantId,
        ticks: nonNegative(claim.ticks ?? 0),
      })).filter((claim) => claim.ticks > 0),
    });
    for (const share of priced.claims) {
      shares.set(share.id, (shares.get(share.id) ?? 0) + share.allocatedPence);
    }
  }
  const adjustments = webGuestAdjustmentShares(billTotalPence, lineSum > 0 ? lineSum : lineItemsSumPence, shares);
  const itemsPence = activeId ? (shares.get(activeId) ?? 0) : 0;
  const servicePence = activeId ? (adjustments.get(activeId) ?? 0) : 0;
  return {
    itemsPence,
    servicePence,
    totalPence: Math.max(0, itemsPence + servicePence),
  };
}

function webGuestAdjustmentShares(
  billTotalPence: number,
  lineSum: number,
  shares: ReadonlyMap<string, number>,
): Map<string, number> {
  const result = new Map<string, number>();
  const rows = [...shares.entries()]
    .filter(([, pence]) => pence > 0)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const claimed = rows.reduce((sum, [, pence]) => sum + pence, 0);
  const unclaimed = Math.max(0, lineSum - claimed);
  const weights = [...rows.map(([, pence]) => pence), unclaimed];
  const delta = billTotalPence - lineSum;
  if (delta === 0 || weights.every((weight) => weight <= 0)) return result;
  const parts = allocateByWeight(Math.abs(delta), weights);
  rows.forEach(([id, pence], index) => {
    const part = parts[index] ?? 0;
    result.set(id, delta > 0 ? part : -Math.min(pence, part));
  });
  return result;
}

function webGuestStatus(input: {
  isSettled: boolean;
  unclaimedPence: number;
  unpaidGuestPence: number;
}): ReceiptSettlementStatus {
  if (input.isSettled) return 'all_settled';
  if (input.unclaimedPence > 0 && input.unpaidGuestPence === 0) return 'unclaimed';
  if (input.unclaimedPence === 0 && input.unpaidGuestPence > 0) return 'awaiting_payment';
  if (input.unclaimedPence > 0 && input.unpaidGuestPence > 0) return 'in_progress';
  return 'unclaimed';
}

function webGuestStatusLabel(status: ReceiptSettlementStatus, unclaimedItemsCount: number): string {
  if (status === 'unclaimed' && unclaimedItemsCount <= 0) return 'Open bill';
  return pillLabel(status, unclaimedItemsCount);
}

function webGuestSubLabel(input: WebGuestProgressLabelInput): string {
  if (input.isSettled) return 'Everyone paid';
  const payerName = input.payerName?.trim() || 'Host';
  const parts: string[] = [];
  if (input.unclaimedPence > 0) parts.push(`${formatPence(input.unclaimedPence)} unclaimed`);
  if (input.leftToPayHostPence > 0) parts.push(`${formatPence(input.leftToPayHostPence)} left to pay ${payerName}`);
  if (parts.length > 0) return parts.join(' · ');
  return 'Everyone paid';
}

function resolveWebGuestPayerId(input: WebGuestSettlementInput): string | null {
  const explicit = input.payerId?.trim() ?? '';
  if (explicit) return explicit;
  const host = input.participants?.find((person) => person.isHost === true && person.id.trim());
  if (host) return host.id.trim();
  for (const item of input.items ?? []) {
    const claim = item.claimedBy?.find((entry) => entry.isHost === true && entry.id.trim());
    if (claim) return claim.id.trim();
  }
  return null;
}

function webGuestClaimIsHost(
  claim: WebGuestSettlementClaim | undefined,
  id: string,
  participants: readonly WebGuestSettlementParticipant[],
  payerId: string | null,
): boolean {
  if (claim?.isHost === true) return true;
  if (payerId != null && id === payerId) return true;
  return participants.some((person) => person.id === id && person.isHost === true);
}

function webGuestClaimIsPaid(
  claim: WebGuestSettlementClaim | undefined,
  id: string,
  participants: readonly WebGuestSettlementParticipant[],
  payerId: string | null,
): boolean {
  if (claim?.status === 'paid' || claim?.status === 'settled') return true;
  if (payerId != null && id === payerId) return true;
  const person = participants.find((entry) => entry.id === id);
  return person?.isHost === true || person?.isPaid === true;
}

function progressFillFromRatio(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%';
  const percent = Math.round(Math.min(1, ratio) * 100);
  return `${percent}%`;
}

function majorUnitsToPence(amount: number | null | undefined): number {
  if (amount == null) return 0;
  const numeric = Number(amount);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return toMinorUnits(numeric);
}

function firstPositivePence(values: readonly (number | null | undefined)[]): number {
  for (const value of values) {
    const next = nonNegative(value ?? 0);
    if (next > 0) return next;
  }
  return 0;
}

function nonNegative(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}
