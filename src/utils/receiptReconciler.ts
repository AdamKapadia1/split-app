/**
 * Deterministic receipt reconciliation. The vision model only supplies text
 * and printed integers. This module decides quantities, pence, and split mode.
 */

import { TICKS_PER_UNIT, ticksForTable, ticksForUnits } from '@/utils/ledgerMath';

export type ReceiptLineCategory =
  | 'food_drink'
  | 'service_charge'
  | 'discount'
  | 'complimentary'
  | 'vat_info';

export type ReconciliationStatus = 'EXACT_MATCH' | 'AUTO_SOLVED' | 'HOST_VERIFIED' | 'NEEDS_HOST_REVIEW';

export type SplitMode = 'single' | 'units' | 'table_shared' | 'complimentary';

export interface RawExtractedLine {
  raw_line: string;
  item_name: string;
  printed_qty: number;
  is_portion_number: boolean;
  printed_unit_price_pence: number | null;
  printed_line_total_pence: number;
  category: ReceiptLineCategory;
}

export interface RawReceiptExtraction {
  merchant_name: string | null;
  currency: 'GBP' | 'EUR' | 'USD';
  line_items: RawExtractedLine[];
  printed_subtotal_pence: number | null;
  printed_service_charge_pence: number;
  printed_discount_pence: number;
  printed_grand_total_pence: number;
}

export type ReconciledLine = {
  raw_lines: string[];
  item_name: string;
  quantity: number;
  is_portion_number: boolean;
  unit_price_pence: number | null;
  line_total_pence: number;
  category: ReceiptLineCategory;
  split_mode: SplitMode;
  total_ticks: number;
  needs_qty_check: boolean;
};

export type ReconciledReceipt = {
  merchant_name: string | null;
  currency: RawReceiptExtraction['currency'];
  reconciliation_status: ReconciliationStatus;
  variance_pence: number;
  claimable_subtotal_pence: number;
  service_charge_pence: number;
  discount_pence: number;
  grand_total_pence: number;
  items: ReconciledLine[];
  excluded_lines: ReconciledLine[];
};

const CATEGORIES = new Set<ReceiptLineCategory>([
  'food_drink',
  'service_charge',
  'discount',
  'complimentary',
  'vat_info',
]);

const CURRENCIES = new Set(['GBP', 'EUR', 'USD']);

const DRINK_NAME = /\b(pint|guinness|lager|beer|ale|stout|cider|wine|merlot|prosecco|champagne)\b/i;

const MAX_SUBSET_CANDIDATES = 16;

export function reconcileReceipt(extraction: RawReceiptExtraction): ReconciledReceipt {
  const consolidated = consolidateFoodLines(extraction.line_items);
  const target = targetSubtotal(extraction);
  const proved = proveLineTotals(consolidated, target);
  const flagged = flagOutlierQuantities(proved.lines);
  const items: ReconciledLine[] = [];
  const excluded: ReconciledLine[] = [];

  for (const line of flagged) {
    const reconciled = toReconciledLine(line);
    if (line.category === 'vat_info' || line.category === 'service_charge' || line.category === 'discount') {
      excluded.push(reconciled);
      continue;
    }
    items.push(reconciled);
  }

  for (const line of extraction.line_items) {
    if (line.category === 'food_drink' || line.category === 'complimentary') continue;
    if (items.some((item) => item.raw_lines.includes(line.raw_line)) || excluded.some((item) => item.raw_lines.includes(line.raw_line))) {
      continue;
    }
    excluded.push(toReconciledLine({
      ...line,
      raw_lines: [line.raw_line],
      quantity: Math.max(1, line.printed_qty),
      line_total_pence: line.printed_line_total_pence,
      needs_qty_check: false,
    }));
  }

  const claimable = items
    .filter((item) => item.split_mode !== 'complimentary' && item.line_total_pence > 0)
    .reduce((sum, item) => sum + item.line_total_pence, 0);

  return {
    merchant_name: extraction.merchant_name,
    currency: extraction.currency,
    reconciliation_status: proved.status,
    variance_pence: proved.variancePence,
    claimable_subtotal_pence: claimable,
    service_charge_pence: extraction.printed_service_charge_pence,
    discount_pence: extraction.printed_discount_pence,
    grand_total_pence: extraction.printed_grand_total_pence,
    items,
    excluded_lines: excluded,
  };
}

export function validateRawReceiptExtraction(value: unknown): RawReceiptExtraction | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.line_items)) return null;
  const currency = record.currency;
  if (typeof currency !== 'string' || !CURRENCIES.has(currency)) return null;
  const lineItems: RawExtractedLine[] = [];
  for (const entry of record.line_items) {
    const line = readLine(entry);
    if (!line) return null;
    lineItems.push(line);
  }
  const subtotal = record.printed_subtotal_pence == null ? null : readInt(record.printed_subtotal_pence);
  if (record.printed_subtotal_pence != null && subtotal == null) return null;
  const service = readInt(record.printed_service_charge_pence);
  const discount = readInt(record.printed_discount_pence);
  const grand = readInt(record.printed_grand_total_pence);
  if (service == null || service < 0 || discount == null || discount < 0 || grand == null) return null;
  const merchant = record.merchant_name;
  if (merchant != null && typeof merchant !== 'string') return null;
  return {
    merchant_name: typeof merchant === 'string' && merchant.trim() ? merchant.trim() : null,
    currency: currency as RawReceiptExtraction['currency'],
    line_items: lineItems,
    printed_subtotal_pence: subtotal,
    printed_service_charge_pence: service,
    printed_discount_pence: discount,
    printed_grand_total_pence: grand,
  };
}

type WorkingLine = RawExtractedLine & {
  raw_lines: string[];
  quantity: number;
  line_total_pence: number;
  needs_qty_check: boolean;
};

function consolidateFoodLines(lines: readonly RawExtractedLine[]): WorkingLine[] {
  const pooled: WorkingLine[] = [];
  for (const line of lines) {
    const working = toWorking(line);
    if (line.category !== 'food_drink') {
      pooled.push(working);
      continue;
    }
    const unit = unitPrice(working);
    const key = `${working.item_name.trim().toLowerCase()}|${unit ?? 'none'}|${working.is_portion_number ? 'portion' : 'qty'}`;
    const existing = pooled.find((row) => row.category === 'food_drink' && poolKey(row) === key);
    if (!existing || unit == null) {
      pooled.push(working);
      continue;
    }
    existing.quantity += working.quantity;
    existing.printed_qty = existing.quantity;
    existing.line_total_pence += working.line_total_pence;
    existing.printed_line_total_pence = existing.line_total_pence;
    existing.raw_lines.push(...working.raw_lines);
  }
  return pooled;
}

function poolKey(line: WorkingLine): string {
  const unit = unitPrice(line);
  return `${line.item_name.trim().toLowerCase()}|${unit ?? 'none'}|${line.is_portion_number ? 'portion' : 'qty'}`;
}

function proveLineTotals(lines: WorkingLine[], targetSubtotalPence: number): {
  lines: WorkingLine[];
  status: ReconciliationStatus;
  variancePence: number;
} {
  const next = lines.map((line) => ({ ...line, raw_lines: [...line.raw_lines] }));
  const sumLines = () => next
    .filter((line) => line.category === 'food_drink')
    .reduce((sum, line) => sum + line.line_total_pence, 0);

  const initial = sumLines();
  if (initial === targetSubtotalPence) {
    return { lines: next, status: 'EXACT_MATCH', variancePence: 0 };
  }
  if (initial < targetSubtotalPence) {
    const solved = solveShortfall(next, targetSubtotalPence - initial);
    if (solved) {
      return { lines: next, status: 'AUTO_SOLVED', variancePence: 0 };
    }
  }
  const variance = sumLines() - targetSubtotalPence;
  return { lines: next, status: 'NEEDS_HOST_REVIEW', variancePence: variance };
}

function solveShortfall(lines: WorkingLine[], deficit: number): boolean {
  const candidates = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.category === 'food_drink' && !line.is_portion_number && line.quantity > 1)
    .slice(0, MAX_SUBSET_CANDIDATES);
  const increases = candidates.map(({ line }) => (line.quantity - 1) * line.line_total_pence);
  const count = candidates.length;
  const limit = 1 << count;
  let bestMask = 0;
  let bestSize = count + 1;
  for (let mask = 1; mask < limit; mask += 1) {
    let added = 0;
    let size = 0;
    for (let bit = 0; bit < count; bit += 1) {
      if ((mask & (1 << bit)) === 0) continue;
      added += increases[bit];
      size += 1;
    }
    if (added === deficit && size < bestSize) {
      bestSize = size;
      bestMask = mask;
    }
  }
  if (bestMask === 0) return false;
  for (let bit = 0; bit < count; bit += 1) {
    if ((bestMask & (1 << bit)) === 0) continue;
    const { line } = candidates[bit];
    line.line_total_pence = line.quantity * line.line_total_pence;
    line.printed_line_total_pence = line.line_total_pence;
  }
  return true;
}

function flagOutlierQuantities(lines: WorkingLine[]): WorkingLine[] {
  const drinkUnits = lines.flatMap((line) => {
    if (line.category !== 'food_drink' || !DRINK_NAME.test(line.item_name)) return [];
    const unit = unitPrice(line);
    return unit != null && unit > 0 ? [unit] : [];
  });
  return lines.map((line) => {
    if (line.category !== 'food_drink' || line.quantity !== 1 || line.is_portion_number) return line;
    const price = line.line_total_pence;
    const suspicious = drinkUnits.some((unit) => {
      if (price <= unit || price % unit !== 0) return false;
      const multiple = price / unit;
      return multiple >= 2 && multiple <= 10;
    });
    return suspicious ? { ...line, needs_qty_check: true } : line;
  });
}

function toReconciledLine(line: WorkingLine): ReconciledLine {
  const complimentary = line.category === 'complimentary' || line.line_total_pence === 0;
  const quantity = Math.max(1, line.quantity);
  let splitMode: SplitMode = 'single';
  let totalTicks = TICKS_PER_UNIT;
  if (line.category === 'vat_info' || line.category === 'service_charge' || line.category === 'discount') {
    splitMode = 'single';
    totalTicks = TICKS_PER_UNIT;
  } else if (complimentary) {
    splitMode = 'complimentary';
    totalTicks = TICKS_PER_UNIT;
  } else if (quantity > 1) {
    splitMode = 'units';
    totalTicks = ticksForUnits(quantity);
  }
  return {
    raw_lines: line.raw_lines,
    item_name: line.item_name,
    quantity,
    is_portion_number: line.is_portion_number,
    unit_price_pence: unitPrice({ ...line, quantity, line_total_pence: line.line_total_pence }),
    line_total_pence: Math.max(0, line.line_total_pence),
    category: complimentary && line.category === 'food_drink' ? 'complimentary' : line.category,
    split_mode: splitMode,
    total_ticks: totalTicks,
    needs_qty_check: line.needs_qty_check,
  };
}

export function tableSharedTicks(headcount: number): { totalTicks: number; ticksPerSeat: number } {
  return ticksForTable(headcount);
}

function toWorking(line: RawExtractedLine): WorkingLine {
  const quantity = line.is_portion_number ? 1 : Math.max(1, Math.trunc(line.printed_qty));
  return {
    ...line,
    printed_qty: quantity,
    quantity,
    line_total_pence: line.printed_line_total_pence,
    raw_lines: [line.raw_line],
    needs_qty_check: false,
  };
}

function unitPrice(line: Pick<WorkingLine, 'printed_unit_price_pence' | 'line_total_pence' | 'quantity'>): number | null {
  if (line.printed_unit_price_pence != null) return line.printed_unit_price_pence;
  if (line.quantity > 0 && line.line_total_pence % line.quantity === 0) {
    return line.line_total_pence / line.quantity;
  }
  return null;
}

function targetSubtotal(extraction: RawReceiptExtraction): number {
  if (extraction.printed_subtotal_pence != null) return extraction.printed_subtotal_pence;
  return extraction.printed_grand_total_pence - extraction.printed_service_charge_pence + extraction.printed_discount_pence;
}

function readLine(value: unknown): RawExtractedLine | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.raw_line !== 'string' || !record.raw_line.trim()) return null;
  if (typeof record.item_name !== 'string' || !record.item_name.trim()) return null;
  const qty = readInt(record.printed_qty);
  const lineTotal = readInt(record.printed_line_total_pence);
  if (qty == null || qty < 1 || lineTotal == null) return null;
  if (typeof record.is_portion_number !== 'boolean') return null;
  if (record.is_portion_number && qty !== 1) return null;
  const category = record.category;
  if (typeof category !== 'string' || !CATEGORIES.has(category as ReceiptLineCategory)) return null;
  let unit: number | null = null;
  if (record.printed_unit_price_pence != null) {
    unit = readInt(record.printed_unit_price_pence);
    if (unit == null) return null;
  }
  return {
    raw_line: record.raw_line,
    item_name: record.item_name.trim(),
    printed_qty: qty,
    is_portion_number: record.is_portion_number,
    printed_unit_price_pence: unit,
    printed_line_total_pence: lineTotal,
    category: category as ReceiptLineCategory,
  };
}

function readInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}
