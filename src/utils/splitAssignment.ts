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
    const totalUnits = Math.max(1, Math.round(total / TICKS_PER_UNIT));
    const claimedUnits = Math.max(0, Math.round(claimed / TICKS_PER_UNIT));
    const left = Math.max(0, totalUnits - claimedUnits);
    if (left <= 0) {
      const name = input.claimantName?.trim();
      return name ? `Claimed by ${name}` : 'Fully claimed';
    }
    if (left === 1) return '1 left';
    return `${left} of ${totalUnits} left`;
  }
  if (claimed === 0) return '1 left';
  return 'Split';
}

export function unitCountForTicks(ticks: number): number {
  if (ticks <= 0) return 0;
  return Math.max(0, Math.round(ticks / TICKS_PER_UNIT));
}
