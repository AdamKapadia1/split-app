import { TICKS_PER_UNIT } from '@/utils/ledgerMath';
import type { Item } from '@/types/database.types';

export type ItemSplitMode = 'single' | 'units' | 'table_shared' | 'complimentary';

export function itemSplitMode(item: Pick<Item, 'quantity' | 'price'> & Partial<Pick<Item, 'split_mode' | 'line_total_pence'>>): ItemSplitMode {
  if (item.split_mode === 'single' || item.split_mode === 'units' || item.split_mode === 'table_shared' || item.split_mode === 'complimentary') {
    return item.split_mode;
  }
  const pence = item.line_total_pence ?? Math.round(Number(item.price) * 100) * Math.max(1, item.quantity);
  if (pence <= 0) return 'complimentary';
  if (item.quantity > 1) return 'units';
  return 'single';
}

export function itemTotalTicks(item: Pick<Item, 'quantity' | 'price'> & Partial<Pick<Item, 'split_mode' | 'line_total_pence' | 'total_ticks'>>): number {
  if (typeof item.total_ticks === 'number' && item.total_ticks > 0) return item.total_ticks;
  const mode = itemSplitMode(item);
  if (mode === 'units') return Math.max(1, item.quantity) * TICKS_PER_UNIT;
  return TICKS_PER_UNIT;
}

export function itemLinePence(item: Pick<Item, 'quantity' | 'price'> & Partial<Pick<Item, 'line_total_pence'>>): number {
  if (typeof item.line_total_pence === 'number' && item.line_total_pence >= 0) return item.line_total_pence;
  return Math.round(Number(item.price) * 100) * Math.max(1, item.quantity);
}

/** `1 left`, `2 of 4 left`, or `Claimed by Adam`. */
export function remainingCapacityLabel(input: {
  mode: ItemSplitMode;
  totalTicks: number;
  claimedTicks: number;
  quantity: number;
  claimantName?: string | null;
}): string | null {
  if (input.mode === 'complimentary') return 'Complimentary';
  const claimed = Math.max(0, input.claimedTicks);
  const total = Math.max(1, input.totalTicks);
  if (claimed >= total) {
    const name = input.claimantName?.trim();
    return name ? `Claimed by ${name}` : 'Fully claimed';
  }
  if (input.mode === 'units') {
    const totalUnits = Math.max(1, input.quantity);
    const remainingTicks = Math.max(0, total - claimed);
    const wholeLeft = Math.floor(remainingTicks / TICKS_PER_UNIT);
    if (wholeLeft <= 0) {
      if (remainingTicks > 0) return 'Split';
      const name = input.claimantName?.trim();
      return name ? `Claimed by ${name}` : 'Fully claimed';
    }
    return `${wholeLeft} of ${totalUnits} left`;
  }
  if (claimed === 0) return '1 left';
  return 'Split';
}

/** Whole units already claimed. A leftover fraction stays out of this count. */
export function unitCountForTicks(ticks: number): number {
  if (!Number.isFinite(ticks) || ticks <= 0) return 0;
  return Math.floor(ticks / TICKS_PER_UNIT);
}

/** Stepper text. A half unit reads `1/2`, never `0` or `1`. */
export function unitStepperLabel(ticks: number): string {
  if (!Number.isFinite(ticks) || ticks <= 0) return '0';
  const whole = Math.floor(ticks / TICKS_PER_UNIT);
  const remainder = ticks - whole * TICKS_PER_UNIT;
  if (remainder === 0) return String(whole);
  const fraction = fractionLabel(remainder);
  if (!fraction) return whole > 0 ? `${whole}+` : 'Split';
  return whole > 0 ? `${whole} ${fraction}` : fraction;
}

function fractionLabel(remainder: number): string | null {
  const half = TICKS_PER_UNIT / 2;
  const third = TICKS_PER_UNIT / 3;
  const quarter = TICKS_PER_UNIT / 4;
  if (remainder === half) return '1/2';
  if (remainder === third * 2) return '2/3';
  if (remainder === third) return '1/3';
  if (remainder === quarter * 3) return '3/4';
  if (remainder === quarter) return '1/4';
  return null;
}
