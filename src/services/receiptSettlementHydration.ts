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
  resolveParticipantPaidStatus,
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

/** Guest payment rows. `status` is `confirmed` or `paid`. */
export const SETTLEMENT_BILL_SETTLEMENT_COLUMNS = 'bill_id, claimant_user_id, guest_session_id, status';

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
  rpc?: (fn: string, args?: Record<string, unknown>) => PromiseLike<QueryResult>;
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
  const [linesByReceipt, splitsByReceipt, sharesByReceipt, paidByReceipt] = await Promise.all([
    loadLines(client, ids, options),
    loadSplits(client, ids, options),
    loadShareClaims(client, ids, options),
    loadPaidParticipantKeys(client, ids, options),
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
    const paidKeys = paidByReceipt.get(id);
    const shareClaims = (sharesByReceipt.get(id) ?? []).map((claim) => ({
      ...claim,
      paid: resolveParticipantPaidStatus({
        participantId: claim.participantId,
        userId: claim.participantId.startsWith('guest:') ? null : claim.participantId,
        guestSessionId: claim.participantId.startsWith('guest:') ? claim.participantId.slice('guest:'.length) : null,
        isPaid: claim.paid || paidKeys?.has(claim.participantId) === true,
        status: claim.paid ? 'paid' : 'claimed',
        payerId,
        hostId,
      }),
    }));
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
    const participantId = claimParticipantId(userId, guestId);
    if (!participantId) continue;
    const list = claims.get(receiptId) ?? [];
    list.push({
      itemId,
      participantId,
      ticks,
      paid: resolveParticipantPaidStatus({
        participantId,
        userId: userId || null,
        guestSessionId: guestId || null,
        status,
        payerId: null,
        hostId: null,
      }),
    });
    claims.set(receiptId, list);
  }
  return claims;
}

const PAID_LOOKUP_CONCURRENCY = 6;

/**
 * People already marked paid. `receipt_share_participants` is not selectable by
 * the signed-in role. Receipt Detail reads `is_paid` from `get_shared_bill`
 * and joins it on the seat id (`claimed_by.id` or `user_id`). That RPC also
 * rewrites share rows, so list screens stay on the read-only
 * `get_receipt_ledger_summary`, which copies the same `is_paid` into
 * `paid_pence` / `owed_pence` and then drops the boolean. Web-link claims are
 * keyed `guest:${guest_session_id}` because `claimant_user_id` is null — the
 * ledger row's `id` is the seat uuid, not that claim key. `bill_settlements`
 * status `paid` is included from the granted table. A web guest who taps Paid
 * leaves `bill_item_claims.status` as `claimed`.
 */
async function loadPaidParticipantKeys(
  client: SettlementHydrationClient,
  receiptIds: readonly string[],
  options: HydrateReceiptOptions | undefined,
): Promise<Map<string, Set<string>>> {
  const paid = new Map<string, Set<string>>();
  const remember = (receiptId: string, ...ids: (string | null | undefined)[]) => {
    const keys = paid.get(receiptId) ?? new Set<string>();
    for (const id of ids) {
      const value = text(id);
      if (value) keys.add(value);
    }
    if (keys.size > 0) paid.set(receiptId, keys);
  };

  const settlementRows = await loadChunks(
    client,
    'bill_settlements',
    SETTLEMENT_BILL_SETTLEMENT_COLUMNS,
    'bill_id',
    receiptIds,
    options,
    'BILL_SETTLEMENTS_FAILED',
  );
  for (const entry of settlementRows) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const receiptId = text(row.bill_id);
    if (!receiptId) continue;
    const userId = text(row.claimant_user_id);
    const guestId = text(row.guest_session_id);
    if (!resolveParticipantPaidStatus({
      participantId: userId || (guestId ? `guest:${guestId}` : ''),
      userId: userId || null,
      guestSessionId: guestId || null,
      status: text(row.status),
    })) continue;
    remember(receiptId, userId, guestId ? `guest:${guestId}` : '');
  }

  if (typeof client.rpc !== 'function') return paid;
  const ids = receiptIds.filter((id) => id.trim().length > 0);
  for (let index = 0; index < ids.length; index += PAID_LOOKUP_CONCURRENCY) {
    if (options?.isAbandoned?.() || options?.signal?.aborted) return paid;
    const chunk = ids.slice(index, index + PAID_LOOKUP_CONCURRENCY);
    await Promise.all(chunk.map(async (receiptId) => {
      try {
        const result = readResult(await client.rpc!('get_receipt_ledger_summary', {
          p_receipt_id: receiptId,
          p_share_token: null,
        }));
        if (result.error) throw result.error;
        const payload = result.data;
        if (!payload || typeof payload !== 'object') return;
        const record = payload as { ok?: unknown; participants?: unknown };
        if (record.ok === false) return;
        const participants = record.participants;
        if (!Array.isArray(participants)) return;
        for (const person of participants) {
          if (!person || typeof person !== 'object') continue;
          const row = person as Record<string, unknown>;
          if (!ledgerParticipantIsPaid(row)) continue;
          const userId = text(row.user_id);
          const guestId = text(row.guest_session_id);
          const seatId = text(row.id);
          remember(
            receiptId,
            seatId,
            userId,
            claimParticipantId(userId, guestId),
            guestId ? `guest:${guestId}` : '',
          );
        }
      } catch (error) {
        if (options?.signal?.aborted || options?.isAbandoned?.()) return;
        logger.error('settlement-hydration', { operation: 'PAID_STATUS_FAILED', error });
      }
    }));
  }
  return paid;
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

/**
 * Same identity `loadShareClaims` stores. A signed-in claimant is their user
 * id. A web-link guest has a null `claimant_user_id`, so the key is the session.
 */
function claimParticipantId(userId: string, guestSessionId: string): string {
  if (userId) return userId;
  if (guestSessionId) return `guest:${guestSessionId}`;
  return '';
}

/**
 * Receipt Detail's Paid pill is `get_shared_bill` `participants[].is_paid`.
 * `get_receipt_ledger_summary` never returns that boolean. A guest who has
 * paid has `owed_pence === 0` and `paid_pence` equal to their share. The host
 * is paid either way. An explicit `paid` / `is_paid` / `paid_at` still counts.
 */
function ledgerParticipantIsPaid(row: Record<string, unknown>): boolean {
  if (row.is_host === true || row.paid === true || row.is_paid === true) return true;
  if (text(row.paid_at)) return true;
  const owed = readPence(row.owed_pence);
  const paid = readPence(row.paid_pence);
  return owed === 0 && paid != null && paid > 0;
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
