/**
 * Integer-pence receipt rules. Every total is a safe integer number of minor
 * units. Callers format pounds only at the edge of the screen.
 */

export type TaxRegime = 'VAT_INCLUSIVE' | 'TAX_EXCLUSIVE' | 'UNBALANCED';

export type DateConfidence = 'FULL' | 'PARTIAL_OCCLUDED';

export type ServiceAssignment = 'proportional' | 'equal' | 'claim' | 'table';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SIZE_UNIT = /^(oz|ml|cl|fl|g|kg|cm|mm|inch|inches)\b/i;

/** Hamilton split of one line across its units. Index 0 receives the first leftover penny. */
export function allocateUnitMinor(lineTotalMinor: number, quantity: number): number[] {
  const count = Math.max(1, Math.trunc(quantity));
  const total = BigInt(Math.max(0, Math.trunc(lineTotalMinor)));
  const people = BigInt(count);
  const base = total / people;
  let remainder = Number(total - base * people);
  const units = Array.from({ length: count }, () => Number(base));
  for (let index = 0; index < units.length && remainder > 0; index += 1) {
    units[index] += 1;
    remainder -= 1;
  }
  return units;
}

/**
 * Decimal unit price safe to store in `items.price` when `quantity` is also stored.
 * An even line uses that exact unit. An uneven line uses the first unit, never the
 * whole line, so `price × quantity` cannot triple-count a multi-buy.
 */
export function storageUnitPricePounds(lineTotalMinor: number, quantity: number): number {
  const units = allocateUnitMinor(lineTotalMinor, quantity);
  return units[0] / 100;
}

export function resolvePrintedQuantity(input: {
  raw: string;
  name: string;
  printedQty: number;
  isPortion: boolean;
}): number {
  if (input.isPortion) return 1;
  const printed = Math.max(1, Math.trunc(input.printedQty) || 1);
  const hinted = explicitQuantity(input.raw) ?? explicitQuantity(input.name);
  if (hinted == null) return printed;
  return Math.max(printed, hinted);
}

export function detectTaxRegime(input: {
  itemsSubtotalMinor: number;
  serviceMinor: number;
  discountMinor: number;
  candidateTaxMinor: number;
  printedTotalMinor: number;
}): { regime: TaxRegime; additiveTaxMinor: number; varianceMinor: number } {
  const items = asMinor(input.itemsSubtotalMinor);
  const service = asMinor(input.serviceMinor);
  const discount = asMinor(input.discountMinor);
  const tax = asMinor(input.candidateTaxMinor);
  const printed = asMinor(input.printedTotalMinor);
  const inclusive = items + service - discount;
  if (inclusive === printed) {
    return { regime: 'VAT_INCLUSIVE', additiveTaxMinor: 0, varianceMinor: 0 };
  }
  if (tax > 0 && inclusive + tax === printed) {
    return { regime: 'TAX_EXCLUSIVE', additiveTaxMinor: tax, varianceMinor: 0 };
  }
  return { regime: 'UNBALANCED', additiveTaxMinor: 0, varianceMinor: printed - inclusive };
}

export function sumsToLine(units: readonly number[], lineTotalMinor: number): boolean {
  return units.reduce((sum, unit) => sum + unit, 0) === Math.trunc(lineTotalMinor);
}

/** INV-3: assigned shares plus whatever is still open equal the printed total. */
export function sharesMatchPrinted(sharesMinor: readonly number[], unassignedMinor: number, printedTotalMinor: number): boolean {
  const assigned = sharesMinor.reduce((sum, share) => sum + Math.trunc(share), 0);
  return assigned + Math.trunc(unassignedMinor) === Math.trunc(printedTotalMinor);
}

/** INV-4: a fully assigned bill has no orphan penny. */
export function closedBillMatchesPrinted(sharesMinor: readonly number[], unassignedMinor: number, printedTotalMinor: number): boolean {
  if (Math.trunc(unassignedMinor) !== 0) return true;
  return sharesMinor.reduce((sum, share) => sum + Math.trunc(share), 0) === Math.trunc(printedTotalMinor);
}

export function canSettleBill(input: {
  printedTotalMinor: number;
  assignedMinor: number;
  participants: readonly { owedMinor: number; paidMinor: number }[];
}): { ok: boolean; reason: string | null } {
  const printed = asMinor(input.printedTotalMinor);
  const assigned = asMinor(input.assignedMinor);
  const unassigned = printed - assigned;
  if (unassigned !== 0) {
    return { ok: false, reason: 'Assign the remaining balance before settling.' };
  }
  if (!sharesMatchPrinted([assigned], unassigned, printed) || !closedBillMatchesPrinted([assigned], unassigned, printed)) {
    return { ok: false, reason: 'The shares do not match the printed total.' };
  }
  const unpaid = input.participants.some((person) => asMinor(person.owedMinor) !== asMinor(person.paidMinor));
  if (unpaid) {
    return { ok: false, reason: 'Everyone needs to pay their exact share first.' };
  }
  return { ok: true, reason: null };
}

export function readScanDate(value: unknown): { isoDate: string | null; dateConfidence: DateConfidence | null } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { isoDate: null, dateConfidence: null };
  }
  const record = value as { iso_date?: unknown; date_confidence?: unknown; dateConfidence?: unknown };
  const confidenceRaw = record.date_confidence ?? record.dateConfidence;
  if (confidenceRaw === 'PARTIAL_OCCLUDED') {
    return { isoDate: null, dateConfidence: 'PARTIAL_OCCLUDED' };
  }
  const iso = typeof record.iso_date === 'string' ? record.iso_date.trim() : '';
  if (confidenceRaw === 'FULL' && ISO_DATE.test(iso)) {
    return { isoDate: iso, dateConfidence: 'FULL' };
  }
  if (ISO_DATE.test(iso)) {
    return { isoDate: iso, dateConfidence: 'FULL' };
  }
  return { isoDate: null, dateConfidence: null };
}

export function vatIncludedCaption(informationalVatMinor: number, additiveTaxMinor: number): string | null {
  if (asMinor(additiveTaxMinor) !== 0 || asMinor(informationalVatMinor) <= 0) return null;
  const minor = asMinor(informationalVatMinor);
  const pounds = `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
  return `Includes £${pounds} VAT`;
}

function explicitQuantity(text: string): number | null {
  const source = text.trim();
  if (!source) return null;
  const prefixed = source.match(/^(\d+)\s*x\b/i);
  if (prefixed) return clampQty(Number(prefixed[1]));
  const suffixed = source.match(/\bx\s*(\d+)\b/i);
  if (suffixed) return clampQty(Number(suffixed[1]));
  const at = source.match(/^(\d+)\s*@/);
  if (at) return clampQty(Number(at[1]));
  const leading = source.match(/^(\d+)\s+([A-Za-z])/);
  if (!leading) return null;
  const rest = source.slice(source.search(/[A-Za-z]/));
  if (SIZE_UNIT.test(rest)) return null;
  return clampQty(Number(leading[1]));
}

function clampQty(value: number): number | null {
  if (!Number.isInteger(value) || value < 2 || value > 99) return null;
  return value;
}

function asMinor(value: number): number {
  if (!Number.isSafeInteger(value)) return Math.trunc(value) || 0;
  return value;
}
