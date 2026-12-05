/**
 * One list-screen load for Home, History, Groups, and Group Detail.
 * Items live on `public.items`. Guest claims live on `public.bill_item_claims`
 * (there is no `receipt_items` or `bill_share_claims` table). Splits live on
 * `public.receipt_splits`. Every receipt is mapped by `settlementFromStoredReceipt`.
 */

import { logger } from '@/utils/logger';
import { toMinorUnits } from '@/utils/money';
import {
  parseStoredLine,
  settlementFromStoredReceipt,
  type ReceiptSettlementState,
  type StoredSettlementLine,
  type StoredShareClaim,
} from '@/utils/receiptSettlementState';

const CHUNK = 80;

/** Columns that exist on `public.items` after the ledger migrations. */
export const SETTLEMENT_ITEM_COLUMNS = 'id, receipt_id, price, quantity, line_total_pence, total_ticks, claimed_ticks, split_mode';

/** Columns that exist on `public.receipt_splits`. */
export const SETTLEMENT_SPLIT_COLUMNS = 'receipt_id, user_id, amount_minor, item_ids';

/** Active share claims. `bill_item_claims` is the share-link claim table. */
export const SETTLEMENT_SHARE_CLAIM_COLUMNS = 'bill_id, bill_item_id, claimant_user_id, guest_session_id, claimed_ticks, allocated_pence, status';

/** Header mirrors read by the settlement mapper. Zero values are not a bill total. */
export const SETTLEMENT_HEADER_COLUMNS = 'total_amount, grand_total_pence, claimable_subtotal_pence, service_charge_pence, service_charge, tax_amount, tip_amount, discount_pence';

export type HydratedSplit = {
  receiptId: string;
  userId: string;
  amountPence: number;
  itemIds: string[];
};

export type HydratedReceipt = {
  settlement: ReceiptSettlementState;
  lines: StoredSettlementLine[];
  splits: HydratedSplit[];
};

type QueryResult = { data: unknown; error: unknown };

export type SettlementHydrationQuery = PromiseLike<QueryResult> & {
  in: (column: string, values: readonly string[]) => SettlementHydrationQuery;
  abortSignal?: (signal: AbortSignal) => SettlementHydrationQuery;
};

export type SettlementHydrationClient = {
  from: (table: string) => {
    select: (columns: string) => SettlementHydrationQuery;
  };
};

export type HydrateReceiptOptions = {
  signal?: AbortSignal;
  isAbandoned?: () => boolean;
  payerNames?: ReadonlyMap<string, string>;
};

/**
 * Fetches line items, splits, and active share claims for the given receipt
 * rows, then maps each receipt through the one settlement function.
 * A failed relation load leaves that relation empty. Empty lines are not settled.
 */
export async function hydrateReceiptsWithSettlementState(
  client: SettlementHydrationClient,
  receipts: readonly unknown[],
  options?: HydrateReceiptOptions,
): Promise<Map<string, HydratedReceipt>> {
  const rows = (Array.isArray(receipts) ? receipts : []).filter((row) => row && typeof row === 'object');
  const ids = rows.flatMap((row) => {
    const id = text((row as { id?: unknown }).id);
    return id ? [id] : [];
  });
  const [linesByReceipt, splitsByReceipt, sharesByReceipt] = await Promise.all([
    loadLines(client, ids, options),
    loadSplits(client, ids, options),
    loadShareClaims(client, ids, options),
  ]);

  const hydrated = new Map<string, HydratedReceipt>();
  for (const row of rows) {
    const record = row as Record<string, unknown>;
    const id = text(record.id);
    if (!id || hydrated.has(id)) continue;
    const hostId = text(record.host_id) || text(record.hostId) || null;
    const payerId = text(record.paid_by) || text(record.paidBy) || hostId;
    const lines = linesByReceipt.get(id) ?? [];
    const splits = splitsByReceipt.get(id) ?? [];
    const shareClaims = sharesByReceipt.get(id) ?? [];
    hydrated.set(id, {
      lines,
      splits,
      settlement: settlementFromStoredReceipt({
        totalAmount: majorNumber(record.total_amount ?? record.totalAmount),
        grandTotalPence: optionalPence(record.grand_total_pence ?? record.grandTotalPence),
        claimableSubtotalPence: optionalPence(record.claimable_subtotal_pence ?? record.claimableSubtotalPence),
        serviceChargePence: chargePence(record.service_charge_pence ?? record.serviceChargePence, record.service_charge ?? record.serviceCharge),
        taxPence: majorToPence(record.tax_amount ?? record.taxAmount),
        tipPence: majorToPence(record.tip_amount ?? record.tipAmount),
        discountPence: nonNegativeInt(record.discount_pence ?? record.discountPence),
        hostId,
        payerId,
        payerName: (payerId && options?.payerNames?.get(payerId)) || 'Host',
        items: lines,
        claims: splits.map((split) => ({ userId: split.userId, itemIds: split.itemIds })),
        shareClaims,
      }),
    });
  }
  return hydrated;
}

async function loadLines(
  client: SettlementHydrationClient,
  receiptIds: readonly string[],
  options: HydrateReceiptOptions | undefined,
): Promise<Map<string, StoredSettlementLine[]>> {
  const lines = new Map<string, StoredSettlementLine[]>();
  const data = await loadChunks(client, 'items', SETTLEMENT_ITEM_COLUMNS, 'receipt_id', receiptIds, options, 'ITEMS_FAILED');
  for (const entry of data) {
    const line = parseStoredLine(entry);
    if (!line) continue;
    const list = lines.get(line.receiptId) ?? [];
    list.push(line);
    lines.set(line.receiptId, list);
  }
  return lines;
}

async function loadSplits(
  client: SettlementHydrationClient,
  receiptIds: readonly string[],
  options: HydrateReceiptOptions | undefined,
): Promise<Map<string, HydratedSplit[]>> {
  const splits = new Map<string, HydratedSplit[]>();
  const data = await loadChunks(client, 'receipt_splits', SETTLEMENT_SPLIT_COLUMNS, 'receipt_id', receiptIds, options, 'SPLITS_FAILED');
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const receiptId = text(row.receipt_id);
    const userId = text(row.user_id);
    const amountPence = readPence(row.amount_minor);
    if (!receiptId || !userId || amountPence === null) continue;
    const itemIds = stringList(row.item_ids);
    const list = splits.get(receiptId) ?? [];
    list.push({ receiptId, userId, amountPence, itemIds });
    splits.set(receiptId, list);
  }
  return splits;
}

async function loadShareClaims(
  client: SettlementHydrationClient,
  receiptIds: readonly string[],
  options: HydrateReceiptOptions | undefined,
): Promise<Map<string, StoredShareClaim[]>> {
  const claims = new Map<string, StoredShareClaim[]>();
  const data = await loadChunks(client, 'bill_item_claims', SETTLEMENT_SHARE_CLAIM_COLUMNS, 'bill_id', receiptIds, options, 'CLAIMS_FAILED');
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const receiptId = text(row.bill_id);
    const itemId = text(row.bill_item_id);
    const ticks = readPence(row.claimed_ticks);
    const status = text(row.status);
    if (!receiptId || !itemId || ticks === null || ticks <= 0) continue;
    if (status !== 'claimed' && status !== 'paid') continue;
    const userId = text(row.claimant_user_id);
    const guestId = text(row.guest_session_id);
    const participantId = userId || (guestId ? `guest:${guestId}` : '');
    if (!participantId) continue;
    const list = claims.get(receiptId) ?? [];
    list.push({
      itemId,
      participantId,
      ticks,
      paid: status === 'paid',
    });
    claims.set(receiptId, list);
  }
  return claims;
}

async function loadChunks(
  client: SettlementHydrationClient,
  table: string,
  columns: string,
  idColumn: string,
  ids: readonly string[],
  options: HydrateReceiptOptions | undefined,
  code: string,
): Promise<unknown[]> {
  const rows: unknown[] = [];
  const unique = ids.filter((id) => id.trim().length > 0);
  try {
    for (let index = 0; index < unique.length; index += CHUNK) {
      if (options?.isAbandoned?.()) return rows;
      const chunk = unique.slice(index, index + CHUNK);
      let query = client.from(table).select(columns);
      if (options?.signal && typeof query.abortSignal === 'function') query = query.abortSignal(options.signal);
      const result = readResult(await query.in(idColumn, chunk));
      if (options?.signal?.aborted) return rows;
      if (result.error) throw result.error;
      if (Array.isArray(result.data)) rows.push(...result.data);
    }
  } catch (error) {
    if (options?.signal?.aborted || options?.isAbandoned?.()) return rows;
    logger.error('settlement-hydration', { operation: code, error });
  }
  return rows;
}

function readResult(value: unknown): QueryResult {
  if (!value || typeof value !== 'object') return { data: null, error: null };
  const record = value as { data?: unknown; error?: unknown };
  return { data: record.data ?? null, error: record.error ?? null };
}

function chargePence(penceField: unknown, majorField: unknown): number {
  const stored = optionalPence(penceField);
  if (stored != null && stored > 0) return stored;
  return majorToPence(majorField);
}

function majorToPence(value: unknown): number {
  const amount = majorNumber(value);
  if (amount <= 0) return 0;
  return toMinorUnits(amount);
}

function majorNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function optionalPence(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function nonNegativeInt(value: unknown): number {
  const parsed = optionalPence(value);
  if (parsed == null || parsed < 0) return 0;
  return parsed;
}

function readPence(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
