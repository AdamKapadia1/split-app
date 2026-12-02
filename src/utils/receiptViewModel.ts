import { allocateBillAdjustmentPence } from '@/utils/ledgerMath';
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

function openPrimary(shareLinkShared: boolean): FooterButton {
  if (shareLinkShared) return { id: 'assign', label: 'Assign Items', role: 'primary' };
  return { id: 'share', label: 'Share Split Link', role: 'primary' };
}
