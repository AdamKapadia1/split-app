import type { PostgrestError } from '@supabase/supabase-js';

import { supabase } from '@/lib/supabase';
import { reportReceiptServiceFailure } from '@/services/receiptServiceReport';
import { logger } from '@/utils/logger';
import { mapErrorToUserMessage } from '@/utils/errorMapper';
import type { BillItemClaim, Item, Receipt, ReceiptSplit, ReceiptStatus, SetReceiptSettledArgs, Split } from '@/types/database.types';
import {
  claimOutcomeFromRpc,
  claimOutcomeFromThrown,
  createClaimIdempotencyKey,
  guardClaimRequest,
  reportClaimOutcome,
  type ClaimOutcome,
} from '@/utils/claimOutcome';
import { reportClassifiedError } from '@/utils/sentry';
import { parseStoredLine, settlementFromStoredReceipt, type StoredSettlementLine } from '@/utils/receiptSettlementState';
import { toMinorUnits } from '@/utils/money';
import type { ShareSeat } from '@/utils/splitRoster';
import { parseLedgerSummary, type CanonicalLedgerSummary } from '@/utils/canonicalLedger';
import { prepareReceiptSplitRows } from '@/utils/receiptSplitSave';
import { assertReceiptImagePath } from '@/utils/receiptImage';
import {
  buildReceiptHistoryKeysetFilter,
  escapeIlikePattern,
  isValidGroupUuid,
  normalizeHistorySearchQuery,
  sliceLookaheadPage,
  type ReceiptHistoryCursor,
  type ReceiptHistoryGroupFilter,
  type ReceiptHistoryItem,
  type ReceiptHistoryPage,
} from '@/utils/receiptHistory';

const DEFAULT_CURRENCY = 'GBP';
const MONEY_LIMIT = 99_999_999.99;

type ReceiptServiceCode = 'INSERT_FAILED' | 'UPDATE_FAILED' | 'FETCH_FAILED' | 'CLAIM_FAILED' | 'SAVE_FAILED' | 'SETTLE_FAILED' | 'VALIDATION_ERROR' | 'NOT_CONFIGURED';

const RECEIPT_COLUMNS = 'id, host_id, paid_by, group_id, merchant_name, restaurant_name, website, currency_code, subtotal, tax_amount, service_charge, tip_amount, total_amount, image_url, image_path, status, settled_at, settled_by, created_at, claimable_subtotal_pence, service_charge_pence, discount_pence, grand_total_pence, variance_pence, table_headcount, service_split_mode, reconciliation_status, scanned_on, date_confidence, informational_vat_pence, service_assignment, service_party_size, service_claim_key';

const CLAIM_COLUMNS = 'id, bill_id, bill_item_id, claimant_user_id, guest_session_id, claimant_display_name, claimed_ticks, allocated_pence, status';

type ReceiptTotalsUpdate = Partial<
  Pick<Receipt, 'subtotal' | 'tax_amount' | 'service_charge' | 'total_amount' | 'status' | 'merchant_name'> & {
    restaurant_name?: string | null;
    website?: string | null;
    claimable_subtotal_pence?: number | null;
    service_charge_pence?: number | null;
    discount_pence?: number | null;
    grand_total_pence?: number | null;
    variance_pence?: number | null;
    reconciliation_status?: string | null;
    scanned_on?: string | null;
    date_confidence?: 'FULL' | 'PARTIAL_OCCLUDED' | null;
    informational_vat_pence?: number | null;
  }
>;

type ScannedItem = Omit<Item, 'id' | 'receipt_id'> & { name?: string };

const RECEIPT_STATUSES: readonly ReceiptStatus[] = ['scanning', 'open', 'locked', 'unsplit', 'split', 'settled'];

export class ReceiptServiceError extends Error {
  readonly code: ReceiptServiceCode;
  readonly originalError: PostgrestError | Error | null;

  constructor(code: ReceiptServiceCode, message: string, originalError: PostgrestError | Error | null = null) {
    super(message);
    this.name = 'ReceiptServiceError';
    this.code = code;
    this.originalError = originalError;
  }
}

export class ReceiptService {
  async createEmptyReceipt(hostId: string, groupId: string | null = null): Promise<Receipt> {
    try {
      const host = requireId(hostId, 'hostId');
      const client = requireClient();
      const { data, error } = await client
        .from('receipts')
        .insert({
          host_id: host,
          group_id: groupId, // Maps to the selected group, or null for personal
          currency_code: DEFAULT_CURRENCY,
          subtotal: 0,
          tax_amount: 0,
          service_charge: 0,
          tip_amount: 0,
          total_amount: 0,
          status: 'scanning' satisfies ReceiptStatus,
        })
        .select(RECEIPT_COLUMNS)
        .maybeSingle();

      if (error) throw new ReceiptServiceError('INSERT_FAILED', error.message, error);
      if (!data) throw new ReceiptServiceError('INSERT_FAILED', 'The new receipt was not returned.');
      return parseReceipt(data, 'INSERT_FAILED');
    } catch (caught) {
      throw logged('createEmptyReceipt', 'INSERT_FAILED', 'Could not create the receipt.', caught);
    }
  }

  async addScannedItems(receiptId: string, items: ScannedItem[]): Promise<Item[]> {
    if (items.length === 0) return [];

    try {
      const id = requireId(receiptId, 'receiptId');
      const rows = items.map((item, index) => ({
        receipt_id: id,
        line_index: index, // Saves the exact layout order
        original_name: requireName(item.original_name || item.name || '', index),
        display_name: requireNullableName(item.display_name ?? null, index),
        price: requireMoney(item.price, `items[${index}].price`),
        quantity: requireQuantity(item.quantity ?? 1, index),
        is_tax_exempt: requireBoolean(item.is_tax_exempt ?? false, index),
        ...(typeof item.line_total_pence === 'number' && Number.isSafeInteger(item.line_total_pence) && item.line_total_pence >= 0
          ? { line_total_pence: item.line_total_pence }
          : {}),
      }));

      const client = requireClient();
      const { data, error } = await client.from('items').insert(rows).select();

      if (error) throw new ReceiptServiceError('INSERT_FAILED', error.message, error);
      return parseItems(data, 'INSERT_FAILED');
    } catch (caught) {
      throw logged('addScannedItems', 'INSERT_FAILED', 'Could not save the scanned items.', caught);
    }
  }

  async updateItemPrice(itemId: string, price: number): Promise<void> {
    try {
      const id = requireId(itemId, 'itemId');
      const amount = requireMoney(price, 'price');
      const client = requireClient();
      const { error } = await client.from('items').update({ price: amount }).eq('id', id);
      if (error) throw new ReceiptServiceError('UPDATE_FAILED', error.message, error);
    } catch (caught) {
      throw logged('updateItemPrice', 'UPDATE_FAILED', 'Could not update that item.', caught);
    }
  }

  async setReceiptImagePath(receiptId: string, imagePath: string): Promise<void> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const path = assertReceiptImagePath(imagePath);
      const client = requireClient();
      const { error } = await client.from('receipts').update({ image_path: path }).eq('id', id);
      if (error) throw new ReceiptServiceError('UPDATE_FAILED', error.message, error);
    } catch (caught) {
      throw logged('setReceiptImagePath', 'UPDATE_FAILED', 'Could not save the receipt photo.', caught);
    }
  }

  async updateReceiptTotals(receiptId: string, updates: ReceiptTotalsUpdate): Promise<Receipt> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const payload = normalizeTotals(updates);
      const client = requireClient();
      const { data, error } = await client.from('receipts').update(payload).eq('id', id).select(RECEIPT_COLUMNS).maybeSingle();

      if (error) throw new ReceiptServiceError('UPDATE_FAILED', error.message, error);
      if (!data) throw new ReceiptServiceError('UPDATE_FAILED', 'That receipt could not be found.');
      return parseReceipt(data, 'UPDATE_FAILED');
    } catch (caught) {
      throw logged('updateReceiptTotals', 'UPDATE_FAILED', 'Could not update the receipt totals.', caught);
    }
  }

  async getReceiptWithItems(receiptId: string): Promise<{ receipt: Receipt; items: Item[]; splits: Split[] } | null> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const client = requireClient();

      const receiptResult = await client.from('receipts').select(RECEIPT_COLUMNS).eq('id', id).maybeSingle();
      if (receiptResult.error) throw new ReceiptServiceError('FETCH_FAILED', receiptResult.error.message, receiptResult.error);
      if (!receiptResult.data) return null;

      // Fetches items sorted by line_index instead of random ID
      const itemsResult = await client.from('items').select('*').eq('receipt_id', id).order('line_index', { ascending: true });
      if (itemsResult.error) throw new ReceiptServiceError('FETCH_FAILED', itemsResult.error.message, itemsResult.error);

      const splitsResult = await client.from('splits').select('*').eq('receipt_id', id);
      if (splitsResult.error) throw new ReceiptServiceError('FETCH_FAILED', splitsResult.error.message, splitsResult.error);

      return {
        receipt: parseReceipt(receiptResult.data, 'FETCH_FAILED'),
        items: parseItems(itemsResult.data, 'FETCH_FAILED'),
        splits: parseSplits(splitsResult.data, 'FETCH_FAILED'),
      };
    } catch (caught) {
      throw logged('getReceiptWithItems', 'FETCH_FAILED', 'Could not load the receipt.', caught);
    }
  }

  /**
   * Claims one whole unit for a real participant.
   * Returns the typed outcome. Domain conflicts are not reported to Sentry.
   */
  async toggleItemClaim(itemId: string, userId: string, receiptId: string): Promise<ClaimOutcome> {
    requireId(receiptId, 'receiptId');
    return this.claimBillItem({
      billItemId: itemId,
      requestedTicks: 720720,
      claimantDisplayName: 'You',
      idempotencyKey: createClaimIdempotencyKey(),
      onBehalfOfUserId: userId,
    });
  }

  async claimBillItem(input: {
    billItemId: string;
    requestedTicks: number;
    claimantDisplayName: string;
    idempotencyKey: string;
    guestSessionId?: string | null;
    onBehalfOfUserId?: string | null;
  }): Promise<ClaimOutcome> {
    const guarded = guardClaimRequest({
      requestedTicks: input.requestedTicks,
      onBehalfOfUserId: input.onBehalfOfUserId,
    });
    if (guarded) return guarded;

    const displayName = input.claimantDisplayName.trim();
    if (!displayName) {
      return claimOutcomeFromRpc({ ok: false, code: 'INVALID_TICKS' });
    }
    const meta = {
      billItemId: input.billItemId,
      requestedTicks: input.requestedTicks,
    };
    try {
      const client = requireClient();
      const { data, error } = await client.rpc('claim_bill_item', {
        p_bill_item_id: requireId(input.billItemId, 'billItemId'),
        p_requested_ticks: input.requestedTicks,
        p_claimant_display_name: displayName,
        p_idempotency_key: requireId(input.idempotencyKey, 'idempotencyKey'),
        p_guest_session_id: input.guestSessionId ?? null,
        p_on_behalf_of: input.onBehalfOfUserId ?? null,
      });
      if (error) {
        const outcome = claimOutcomeFromThrown(error);
        reportClaimOutcome(outcome, reportClassifiedError, meta);
        return outcome;
      }
      const outcome = claimOutcomeFromRpc(data);
      reportClaimOutcome(outcome, reportClassifiedError, {
        ...meta,
        remainingTicks: outcome.remainingTicks,
        sqlstate: outcome.ok ? undefined : outcome.sqlstate,
      });
      return outcome;
    } catch (caught) {
      const outcome = claimOutcomeFromThrown(caught);
      reportClaimOutcome(outcome, reportClassifiedError, meta);
      return outcome;
    }
  }

  async releaseBillItemClaim(claimId: string): Promise<ClaimOutcome> {
    const meta = { billItemId: claimId };
    try {
      const client = requireClient();
      const { data, error } = await client.rpc('release_bill_item_claim', {
        p_claim_id: requireId(claimId, 'claimId'),
      });
      if (error) {
        const outcome = claimOutcomeFromThrown(error);
        reportClaimOutcome(outcome, reportClassifiedError, meta);
        return outcome;
      }
      const outcome = claimOutcomeFromRpc(data);
      reportClaimOutcome(outcome, reportClassifiedError, {
        ...meta,
        remainingTicks: outcome.remainingTicks,
        sqlstate: outcome.ok ? undefined : outcome.sqlstate,
      });
      return outcome;
    } catch (caught) {
      const outcome = claimOutcomeFromThrown(caught);
      reportClaimOutcome(outcome, reportClassifiedError, meta);
      return outcome;
    }
  }

  async fetchLedgerSummary(receiptId: string, shareToken?: string | null): Promise<CanonicalLedgerSummary | null> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const client = requireClient();
      const token = typeof shareToken === 'string' && shareToken.trim() ? shareToken.trim() : null;
      const { data, error } = await client.rpc('get_receipt_ledger_summary', {
        p_receipt_id: id,
        p_share_token: token,
      });
      if (error) return null;
      return parseLedgerSummary(data);
    } catch {
      return null;
    }
  }

  async listBillItemClaims(receiptId: string): Promise<BillItemClaim[]> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const client = requireClient();
      const { data, error } = await client.from('bill_item_claims').select(CLAIM_COLUMNS).eq('bill_id', id);
      if (error) throw new ReceiptServiceError('FETCH_FAILED', error.message, error);
      return parseBillItemClaims(data);
    } catch (caught) {
      throw logged('listBillItemClaims', 'FETCH_FAILED', 'Could not load claims.', caught);
    }
  }

  /** Host, group members, and share-link guests, including people with no claims yet. */
  async listShareParticipants(receiptId: string): Promise<ShareSeat[]> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const client = requireClient();
      const { data, error } = await client.rpc('list_receipt_share_participants', { p_receipt_id: id });
      if (error) throw new ReceiptServiceError('FETCH_FAILED', error.message, error);
      return parseShareSeats(data);
    } catch (caught) {
      throw logged('listShareParticipants', 'FETCH_FAILED', 'Could not load people on this bill.', caught);
    }
  }

  async getSignedInClaimant(): Promise<{ userId: string; displayName: string } | null> {
    try {
      const client = requireClient();
      const { data, error } = await client.auth.getUser();
      if (error || !data.user?.id) return null;
      const userId = data.user.id;
      const profile = await client.from('profiles').select('full_name').eq('id', userId).maybeSingle();
      const stored = profile.data && typeof profile.data === 'object' && 'full_name' in profile.data
        ? profile.data.full_name
        : null;
      const metadata = data.user.user_metadata as { full_name?: unknown; name?: unknown } | undefined;
      const displayName = firstText(stored, metadata?.full_name, metadata?.name) ?? 'You';
      return { userId, displayName };
    } catch {
      return null;
    }
  }

  async updateSplitSettings(
    receiptId: string,
    settings: {
      tableHeadcount: number | null;
      serviceSplitMode: 'proportional' | 'equal' | 'claim' | 'table';
      servicePartySize?: number | null;
      serviceClaimKey?: string | null;
    },
  ): Promise<void> {
    try {
      const id = requireId(receiptId, 'receiptId');
      if (settings.tableHeadcount != null && (!Number.isInteger(settings.tableHeadcount) || settings.tableHeadcount < 1 || settings.tableHeadcount > 50)) {
        throw new ReceiptServiceError('VALIDATION_ERROR', 'tableHeadcount must be from 1 to 50.');
      }
      const mode = settings.serviceSplitMode;
      if (mode !== 'proportional' && mode !== 'equal' && mode !== 'claim' && mode !== 'table') {
        throw new ReceiptServiceError('VALIDATION_ERROR', 'serviceSplitMode is invalid.');
      }
      const party = settings.servicePartySize ?? null;
      if (mode === 'table' && (party == null || !Number.isInteger(party) || party < 1 || party > 50)) {
        throw new ReceiptServiceError('VALIDATION_ERROR', 'servicePartySize must be from 1 to 50.');
      }
      const claimKey = settings.serviceClaimKey?.trim() || null;
      if (claimKey && claimKey.length > 80) {
        throw new ReceiptServiceError('VALIDATION_ERROR', 'serviceClaimKey is too long.');
      }
      const client = requireClient();
      // Build 14 only accepts proportional or equal on service_split_mode.
      // 1 of N is stored as equal plus service_party_size. Claim stays proportional there.
      const legacyMode = mode === 'table' || mode === 'equal' ? 'equal' : 'proportional';
      const assignment = mode === 'table' ? 'equal' : mode;
      const { error } = await client.from('receipts').update({
        table_headcount: settings.tableHeadcount,
        service_split_mode: legacyMode,
        service_assignment: assignment,
        service_party_size: mode === 'table' ? party : null,
        service_claim_key: mode === 'claim' ? claimKey : null,
      }).eq('id', id);
      if (error) throw new ReceiptServiceError('UPDATE_FAILED', error.message, error);
    } catch (caught) {
      throw logged('updateSplitSettings', 'UPDATE_FAILED', 'Could not save split settings.', caught);
    }
  }

  /** Puts a host-added person on the shared bill before they claim anything. */
  async ensureShareGuest(receiptId: string, guestSessionId: string, displayName: string): Promise<void> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const session = guestSessionId.trim();
      const name = displayName.trim();
      if (!/^[0-9a-f-]{8,80}$/i.test(session)) {
        throw new ReceiptServiceError('VALIDATION_ERROR', 'guestSessionId is invalid.');
      }
      if (!name || name.length > 40) {
        throw new ReceiptServiceError('VALIDATION_ERROR', 'Guest name must be 1 to 40 characters.');
      }
      const client = requireClient();
      const { error } = await client.rpc('ensure_share_guest', {
        p_receipt_id: id,
        p_guest_session_id: session,
        p_display_name: name,
      });
      if (error) throw new ReceiptServiceError('UPDATE_FAILED', error.message, error);
    } catch (caught) {
      throw logged('ensureShareGuest', 'UPDATE_FAILED', 'Could not add that person to the shared bill.', caught);
    }
  }

  async getReceiptSplits(receiptId: string): Promise<ReceiptSplit[]> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const client = requireClient();
      const { data, error } = await client.from('receipt_splits').select('*').eq('receipt_id', id);
      if (error) throw new ReceiptServiceError('FETCH_FAILED', error.message, error);
      return parseReceiptSplits(data, 'FETCH_FAILED');
    } catch (caught) {
      throw logged('getReceiptSplits', 'FETCH_FAILED', 'Could not load the saved split.', caught);
    }
  }

  async saveReceiptSplits(
    receiptId: string,
    paidByUserId: string,
    splits: { user_id: string; amount_minor: number; item_ids: string[] }[],
  ): Promise<void> {
    try {
      const id = requireId(receiptId, 'receiptId');
      const paidBy = requireId(paidByUserId, 'paidByUserId');
      const payload = prepareReceiptSplitRows(splits).map((split, index) => ({
        user_id: requireId(split.user_id, `splits[${index}].user_id`),
        amount_minor: requireMinor(split.amount_minor, index),
        item_ids: requireItemIds(split.item_ids, index),
      }));
      const client = requireClient();
      const { error } = await client.rpc('save_receipt_splits', {
        p_receipt_id: id,
        p_paid_by: paidBy,
        p_splits: payload,
      });
      if (error) throw new ReceiptServiceError('SAVE_FAILED', error.message, error);
    } catch (caught) {
      throw logged('saveReceiptSplits', 'SAVE_FAILED', 'Could not save the split.', caught);
    }
  }

  async setReceiptSettled(receiptId: string, settled: boolean): Promise<Receipt> {
    const id = requireId(receiptId, 'receiptId');
    if (typeof settled !== 'boolean') {
      throw new ReceiptServiceError('VALIDATION_ERROR', 'settled must be a boolean.');
    }

    try {
      const client = requireClient();
      const args: SetReceiptSettledArgs = { p_receipt_id: id, p_settled: settled };
      const { data, error } = await client.rpc('set_receipt_settled', args);
      if (error) {
        throw new ReceiptServiceError('SETTLE_FAILED', 'Could not update the receipt.', error);
      }

      const row = Array.isArray(data) ? data[0] : data;
      if (!row) {
        throw new ReceiptServiceError('SETTLE_FAILED', 'Could not update the receipt.');
      }
      return parseReceipt(row, 'SETTLE_FAILED');
    } catch (caught) {
      if (caught instanceof ReceiptServiceError) throw caught;
      throw new ReceiptServiceError('SETTLE_FAILED', 'Could not update the receipt.', caught instanceof Error ? caught : null);
    }
  }

  /**
   * One keyset page of History, newest first.
   * Reads `limit + 1` rows so the extra row can say "there is another page"
   * without a full-table count. Group names are resolved in the same round trip.
   * A missing or deleted group leaves `group_name` null so the row stays Personal.
   * Search and group chips are applied in Postgres, across the whole RLS-visible ledger.
   */
  async fetchReceiptHistoryPage({
    limit,
    cursor,
    searchQuery,
    groupFilter,
    signal,
  }: {
    limit: number;
    cursor?: ReceiptHistoryCursor | null;
    searchQuery?: string;
    groupFilter?: ReceiptHistoryGroupFilter;
    signal?: AbortSignal;
  }): Promise<ReceiptHistoryPage<ReceiptHistoryItem>> {
    try {
      const pageLimit = requirePageLimit(limit);
      const keyset = cursor ? requireKeysetFilter(cursor) : null;
      const client = requireClient();
      let receiptsQuery = client
        .from('receipts')
        .select(RECEIPT_COLUMNS)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(pageLimit + 1);

      receiptsQuery = applyHistoryGroupFilter(receiptsQuery, groupFilter);
      const merchantQuery = normalizeHistorySearchQuery(searchQuery ?? '');
      if (merchantQuery.length > 0) {
        receiptsQuery = receiptsQuery.ilike('merchant_name', `%${escapeIlikePattern(merchantQuery)}%`);
      }
      if (keyset) receiptsQuery = receiptsQuery.or(keyset);

      let groupsQuery = client.from('groups').select('id, name');
      if (signal) {
        receiptsQuery = receiptsQuery.abortSignal(signal);
        groupsQuery = groupsQuery.abortSignal(signal);
      }

      const [receiptsResult, groupsResult] = await Promise.all([
        receiptsQuery,
        groupsQuery,
      ]);

      if (signal?.aborted || isAbortError(receiptsResult.error)) throw abortError(receiptsResult.error);
      if (receiptsResult.error) {
        throw new ReceiptServiceError('FETCH_FAILED', receiptsResult.error.message, receiptsResult.error);
      }
      if (signal?.aborted || isAbortError(groupsResult.error)) throw abortError(groupsResult.error);
      if (groupsResult.error) {
        logger.error('ReceiptService', { method: 'fetchReceiptHistoryPage', code: 'GROUPS_FAILED' });
      }

      const names = groupsResult.error ? new Map<string, string>() : groupNameMap(groupsResult.data);
      const parsed: StoredReceipt[] = [];
      for (const row of receiptsResult.data ?? []) {
        try {
          parsed.push(parseReceipt(row, 'FETCH_FAILED'));
        } catch {
          logger.error('ReceiptService', { method: 'fetchReceiptHistoryPage', code: 'ROW_FAILED' });
        }
      }

      const page = sliceLookaheadPage(parsed, pageLimit);
      const receiptIds = page.items.map((receipt) => receipt.id);
      const [shares, lines] = await Promise.all([
        loadHistoryShares(client, receiptIds, signal),
        loadHistoryLines(client, receiptIds, signal),
      ]);
      return {
        items: page.items.map((receipt) => toReceiptHistoryItem(
          receipt,
          names,
          shares.get(receipt.id) ?? [],
          lines.get(receipt.id) ?? [],
        )),
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      };
    } catch (caught) {
      if (signal?.aborted || isAbortError(caught)) throw abortError(caught);
      throw logged('fetchReceiptHistoryPage', 'FETCH_FAILED', 'Could not load receipt history.', caught);
    }
  }
}

/**
 * True when a History query was cancelled by a newer search, chip, or refresh.
 * Callers should ignore this. It is not a failed load.
 */
export function isAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;

  const record = err as {
    name?: unknown;
    message?: unknown;
    signal?: { aborted?: boolean } | null;
    originalError?: unknown;
  };
  if (record.signal?.aborted === true) return true;

  const name = typeof record.name === 'string' ? record.name : '';
  const message = typeof record.message === 'string' ? record.message : '';
  if (name === 'AbortError') return true;
  if (message.length > 0 && (/abort/i.test(message) || /the operation was aborted/i.test(message))) return true;

  const original = record.originalError;
  if (original && original !== err && isAbortError(original)) return true;
  return false;
}

type StoredReceipt = Receipt & {
  restaurant_name: string | null;
  website: string | null;
};

export const receiptService = new ReceiptService();

function groupNameMap(rows: unknown) {
  const names = new Map<string, string>();
  if (!Array.isArray(rows)) return names;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as { id?: unknown; name?: unknown };
    if (typeof record.id !== 'string' || !record.id.trim()) continue;
    if (typeof record.name !== 'string' || !record.name.trim()) continue;
    names.set(record.id, record.name.trim());
  }

  return names;
}

function requireClient() {
  if (!supabase) {
    throw new ReceiptServiceError('NOT_CONFIGURED', 'Supabase is not configured.');
  }
  return supabase;
}

function logged(method: string, code: ReceiptServiceCode, fallback: string, caught: unknown): ReceiptServiceError {
  const error = caught instanceof ReceiptServiceError ? caught : new ReceiptServiceError(code, fallback, caught instanceof Error ? caught : null);
  const message = mapErrorToUserMessage(error.originalError ?? error, fallback);
  const reported = message === error.message ? error : new ReceiptServiceError(error.code, message, error.originalError);
  reportReceiptServiceFailure(method, reported);
  return reported;
}

function requirePageLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ReceiptServiceError('VALIDATION_ERROR', 'limit must be an integer from 1 to 100.');
  }
  return limit;
}

function requireKeysetFilter(cursor: ReceiptHistoryCursor): string {
  try {
    return buildReceiptHistoryKeysetFilter(cursor);
  } catch (error) {
    throw new ReceiptServiceError('VALIDATION_ERROR', 'History cursor is invalid.', error instanceof Error ? error : null);
  }
}

function applyHistoryGroupFilter<Query extends { eq: (column: string, value: string) => Query; is: (column: string, value: null) => Query }>(
  query: Query,
  groupFilter: ReceiptHistoryGroupFilter | undefined,
): Query {
  if (groupFilter === undefined || groupFilter === 'all') return query;
  if (groupFilter === 'ungrouped') return query.is('group_id', null);
  if (!isValidGroupUuid(groupFilter)) {
    throw new ReceiptServiceError('VALIDATION_ERROR', 'groupFilter must be "all", "ungrouped", or a group id.');
  }
  return query.eq('group_id', groupFilter);
}

function abortError(source: unknown): Error {
  const message = source instanceof Error
    ? source.message
    : source && typeof source === 'object' && 'message' in source && typeof source.message === 'string'
      ? source.message
      : 'The request was aborted.';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function toReceiptHistoryItem(
  receipt: StoredReceipt,
  names: Map<string, string>,
  shares: readonly { userId: string; amountPence: number; itemIds: readonly string[] }[],
  lines: readonly StoredSettlementLine[],
): ReceiptHistoryItem {
  const groupId = receipt.group_id;
  const settlement = settlementFromStoredReceipt({
    totalAmount: Number(receipt.total_amount || 0),
    grandTotalPence: receipt.grand_total_pence,
    hostId: receipt.host_id,
    payerId: receipt.paid_by ?? receipt.host_id,
    items: lines,
    claims: shares.map((share) => ({ userId: share.userId, itemIds: share.itemIds })),
  });
  return {
    id: receipt.id,
    group_id: groupId,
    group_name: groupId ? names.get(groupId) ?? null : null,
    merchant_name: receipt.merchant_name,
    restaurant_name: receipt.restaurant_name,
    total_minor: toMinorUnits(Number(receipt.total_amount || 0)),
    created_at: receipt.created_at,
    balance_settled: settlement.isSettled,
    settlement,
  };
}

async function loadHistoryShares(
  client: NonNullable<typeof supabase>,
  receiptIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, { userId: string; amountPence: number; itemIds: string[] }[]>> {
  const shares = new Map<string, { userId: string; amountPence: number; itemIds: string[] }[]>();
  if (receiptIds.length === 0 || signal?.aborted) return shares;
  try {
    let query = client.from('receipt_splits').select('receipt_id, user_id, amount_minor, item_ids').in('receipt_id', receiptIds);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    if (signal?.aborted || isAbortError(error)) throw abortError(error);
    if (error) throw error;
    if (!Array.isArray(data)) return shares;
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as { receipt_id?: unknown; user_id?: unknown; amount_minor?: unknown; item_ids?: unknown };
      if (typeof row.receipt_id !== 'string' || typeof row.user_id !== 'string') continue;
      const amountPence = typeof row.amount_minor === 'number' && Number.isInteger(row.amount_minor)
        ? row.amount_minor
        : typeof row.amount_minor === 'string' && /^\d+$/.test(row.amount_minor)
          ? Number(row.amount_minor)
          : null;
      if (amountPence === null || !Number.isSafeInteger(amountPence)) continue;
      const itemIds = Array.isArray(row.item_ids)
        ? row.item_ids.filter((itemId): itemId is string => typeof itemId === 'string' && itemId.length > 0)
        : [];
      const list = shares.get(row.receipt_id) ?? [];
      list.push({ userId: row.user_id, amountPence, itemIds });
      shares.set(row.receipt_id, list);
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError(error);
    logger.error('ReceiptService', { method: 'fetchReceiptHistoryPage', code: 'SPLITS_FAILED' });
  }
  return shares;
}

async function loadHistoryLines(
  client: NonNullable<typeof supabase>,
  receiptIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, StoredSettlementLine[]>> {
  const lines = new Map<string, StoredSettlementLine[]>();
  if (receiptIds.length === 0 || signal?.aborted) return lines;
  try {
    let query = client
      .from('items')
      .select('id, receipt_id, price, quantity, line_total_pence, total_ticks, claimed_ticks, split_mode')
      .in('receipt_id', receiptIds);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    if (signal?.aborted || isAbortError(error)) throw abortError(error);
    if (error) throw error;
    if (!Array.isArray(data)) return lines;
    for (const entry of data) {
      const line = parseStoredLine(entry);
      if (!line) continue;
      const list = lines.get(line.receiptId) ?? [];
      list.push(line);
      lines.set(line.receiptId, list);
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw abortError(error);
    logger.error('ReceiptService', { method: 'fetchReceiptHistoryPage', code: 'ITEMS_FAILED' });
  }
  return lines;
}

function requireId(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new ReceiptServiceError('VALIDATION_ERROR', `${field} must be a non-empty string.`);
  return value.trim();
}

function requireMoney(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ReceiptServiceError('VALIDATION_ERROR', `${field} must be a finite numeric(10,2) amount.`);
  const rounded = Number(value.toFixed(2));
  if (Math.abs(rounded) > MONEY_LIMIT) throw new ReceiptServiceError('VALIDATION_ERROR', `${field} exceeds numeric(10,2).`);
  return rounded;
}

function requireName(value: string, index: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new ReceiptServiceError('VALIDATION_ERROR', `items[${index}].original_name must be a non-empty string.`);
  return value.trim();
}

function requireNullableName(value: string | null, index: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new ReceiptServiceError('VALIDATION_ERROR', `items[${index}].display_name must be a string or null.`);
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function requireQuantity(value: number, index: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new ReceiptServiceError('VALIDATION_ERROR', `items[${index}].quantity must be a positive integer.`);
  return value;
}

function requireBoolean(value: boolean, index: number): boolean {
  if (typeof value !== 'boolean') throw new ReceiptServiceError('VALIDATION_ERROR', `items[${index}].is_tax_exempt must be a boolean.`);
  return value;
}

function requireMinor(value: number, index: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ReceiptServiceError('VALIDATION_ERROR', `splits[${index}].amount_minor must be a non-negative integer.`);
  }
  return value;
}

function requireItemIds(value: string[], index: number): string[] {
  if (!Array.isArray(value)) throw new ReceiptServiceError('VALIDATION_ERROR', `splits[${index}].item_ids must be a list.`);
  return value.map((itemId, itemIndex) => requireId(itemId, `splits[${index}].item_ids[${itemIndex}]`));
}

function normalizeTotals(updates: ReceiptTotalsUpdate): ReceiptTotalsUpdate {
  const payload: ReceiptTotalsUpdate = {};
  const moneyFields = ['subtotal', 'tax_amount', 'service_charge', 'total_amount'] as const;
  const stringFields = ['merchant_name', 'restaurant_name', 'website'] as const;

  for (const field of moneyFields) {
    if (updates[field] !== undefined) {
      payload[field] = requireMoney(updates[field], field);
    }
  }

  for (const field of stringFields) {
    if (updates[field] !== undefined) {
      payload[field] = updates[field];
    }
  }

  if (updates.status !== undefined) {
    if (!RECEIPT_STATUSES.includes(updates.status)) throw new ReceiptServiceError('VALIDATION_ERROR', 'invalid status');
    payload.status = updates.status;
  }

  const penceFields = ['claimable_subtotal_pence', 'service_charge_pence', 'discount_pence', 'grand_total_pence', 'variance_pence', 'informational_vat_pence'] as const;
  for (const field of penceFields) {
    if (updates[field] !== undefined) {
      const value = updates[field];
      if (value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value))) {
        throw new ReceiptServiceError('VALIDATION_ERROR', `${field} must be an integer number of pence.`);
      }
      payload[field] = value;
    }
  }
  if (updates.reconciliation_status !== undefined) {
    payload.reconciliation_status = updates.reconciliation_status;
  }
  if (updates.scanned_on !== undefined) {
    if (updates.scanned_on !== null && !/^\d{4}-\d{2}-\d{2}$/.test(updates.scanned_on)) {
      throw new ReceiptServiceError('VALIDATION_ERROR', 'scanned_on must be YYYY-MM-DD.');
    }
    payload.scanned_on = updates.scanned_on;
  }
  if (updates.date_confidence !== undefined) {
    if (updates.date_confidence !== null && updates.date_confidence !== 'FULL' && updates.date_confidence !== 'PARTIAL_OCCLUDED') {
      throw new ReceiptServiceError('VALIDATION_ERROR', 'date_confidence is invalid.');
    }
    payload.date_confidence = updates.date_confidence;
  }

  if (Object.keys(payload).length === 0) throw new ReceiptServiceError('VALIDATION_ERROR', 'updateReceiptTotals requires at least one field.');
  return payload;
}

function parseReceipt(value: unknown, code: ReceiptServiceCode): StoredReceipt {
  const row = asRecord(value, 'Receipt', code);
  return {
    id: readString(row, 'id', code),
    host_id: readString(row, 'host_id', code),
    paid_by: readNullableString(row, 'paid_by', code),
    group_id: readNullableString(row, 'group_id', code),
    merchant_name: readNullableString(row, 'merchant_name', code),
    restaurant_name: readNullableString(row, 'restaurant_name', code),
    website: readNullableString(row, 'website', code),
    currency_code: readString(row, 'currency_code', code),
    subtotal: readStoredMoney(row, 'subtotal', code),
    tax_amount: readStoredMoney(row, 'tax_amount', code),
    service_charge: readStoredMoney(row, 'service_charge', code),
    tip_amount: readStoredMoney(row, 'tip_amount', code),
    total_amount: readStoredMoney(row, 'total_amount', code),
    image_url: readNullableString(row, 'image_url', code),
    image_path: readNullableString(row, 'image_path', code),
    status: readStatus(row, code),
    settled_at: readNullableString(row, 'settled_at', code),
    settled_by: readNullableString(row, 'settled_by', code),
    created_at: readString(row, 'created_at', code),
    claimable_subtotal_pence: readOptionalInt(row, 'claimable_subtotal_pence'),
    service_charge_pence: readOptionalInt(row, 'service_charge_pence'),
    discount_pence: readOptionalInt(row, 'discount_pence'),
    grand_total_pence: readOptionalInt(row, 'grand_total_pence'),
    variance_pence: readOptionalInt(row, 'variance_pence'),
    table_headcount: readOptionalInt(row, 'table_headcount'),
    service_split_mode: readSplitMode(row.service_split_mode),
    reconciliation_status: readLooseString(row.reconciliation_status),
    scanned_on: readLooseString(row.scanned_on),
    date_confidence: readDateConfidence(row.date_confidence),
    informational_vat_pence: readOptionalInt(row, 'informational_vat_pence'),
    service_assignment: readServiceAssignment(row.service_assignment),
    service_party_size: readPartySize(row.service_party_size),
    service_claim_key: readClaimKey(row.service_claim_key),
  };
}

function parseItems(value: unknown, code: ReceiptServiceCode): Item[] {
  if (!Array.isArray(value)) throw new ReceiptServiceError(code, 'Items response was not a list of rows.');
  return value.map((entry) => {
    const row = asRecord(entry, 'Item', code);
    return {
      id: readString(row, 'id', code),
      receipt_id: readString(row, 'receipt_id', code),
      original_name: readString(row, 'original_name', code),
      display_name: readNullableString(row, 'display_name', code),
      price: readStoredMoney(row, 'price', code),
      quantity: readStoredQuantity(row, code),
      is_tax_exempt: readStoredBoolean(row, 'is_tax_exempt', code),
      line_total_pence: readOptionalInt(row, 'line_total_pence'),
      split_mode: readItemSplitMode(row.split_mode),
      total_ticks: readOptionalInt(row, 'total_ticks'),
      claimed_ticks: readOptionalInt(row, 'claimed_ticks'),
    };
  });
}

function parseSplits(value: unknown, code: ReceiptServiceCode): Split[] {
  if (!Array.isArray(value)) throw new ReceiptServiceError(code, 'Splits response was not a list of rows.');
  return value.map((entry) => parseSplit(entry, code));
}

function parseSplit(value: unknown, code: ReceiptServiceCode): Split {
  const row = asRecord(value, 'Split', code);
  return {
    id: readString(row, 'id', code),
    receipt_id: readString(row, 'receipt_id', code),
    item_id: readString(row, 'item_id', code),
    user_id: readString(row, 'user_id', code),
  };
}

function parseReceiptSplits(value: unknown, code: ReceiptServiceCode): ReceiptSplit[] {
  if (!Array.isArray(value)) throw new ReceiptServiceError(code, 'Receipt splits response was not a list of rows.');
  return value.map((entry) => {
    const row = asRecord(entry, 'ReceiptSplit', code);
    return {
      id: readString(row, 'id', code),
      receipt_id: readString(row, 'receipt_id', code),
      user_id: readString(row, 'user_id', code),
      amount_minor: readMinor(row, 'amount_minor', code),
      item_ids: readStringList(row, 'item_ids', code),
      updated_at: readString(row, 'updated_at', code),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, label: string, code: ReceiptServiceCode): Record<string, unknown> {
  if (!isRecord(value)) throw new ReceiptServiceError(code, `${label} response was not a row.`);
  return value;
}

function readString(row: Record<string, unknown>, field: string, code: ReceiptServiceCode): string {
  const value = row[field];
  if (typeof value !== 'string' || value.length === 0) throw new ReceiptServiceError(code, `Response field ${field} was not a string.`);
  return value;
}

function readNullableString(row: Record<string, unknown>, field: string, code: ReceiptServiceCode): string | null {
  const value = row[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ReceiptServiceError(code, `Response field ${field} was not a string or null.`);
  return value;
}

function readStoredMoney(row: Record<string, unknown>, field: string, code: ReceiptServiceCode): number {
  const value = row[field];
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(numeric)) throw new ReceiptServiceError(code, `Response field ${field} was not numeric(10,2).`);
  return requireMoney(numeric, field);
}

function readStatus(row: Record<string, unknown>, code: ReceiptServiceCode): ReceiptStatus {
  const value = row.status;
  if (!isReceiptStatus(value)) throw new ReceiptServiceError(code, 'Response field status was not a receipt status.');
  return value;
}

function isReceiptStatus(value: unknown): value is ReceiptStatus {
  return typeof value === 'string' && RECEIPT_STATUSES.some((status) => status === value);
}

function readStoredQuantity(row: Record<string, unknown>, code: ReceiptServiceCode): number {
  const value = row.quantity;
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isInteger(numeric) || numeric < 1) throw new ReceiptServiceError(code, 'Response field quantity was not a positive integer.');
  return numeric;
}

function readStoredBoolean(row: Record<string, unknown>, field: string, code: ReceiptServiceCode): boolean {
  const value = row[field];
  if (typeof value !== 'boolean') throw new ReceiptServiceError(code, `Response field ${field} was not a boolean.`);
  return value;
}

function readMinor(row: Record<string, unknown>, field: string, code: ReceiptServiceCode): number {
  const value = row[field];
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isInteger(numeric)) throw new ReceiptServiceError(code, `Response field ${field} was not an integer.`);
  return numeric;
}

function parseShareSeats(value: unknown): ShareSeat[] {
  if (!Array.isArray(value)) return [];
  const seats: ShareSeat[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const displayName = typeof row.display_name === 'string' ? row.display_name.trim() : '';
    if (!id || !displayName) continue;
    const userId = typeof row.user_id === 'string' && row.user_id.trim() ? row.user_id.trim() : null;
    const guestSessionId = typeof row.guest_session_id === 'string' && row.guest_session_id.trim()
      ? row.guest_session_id.trim()
      : null;
    seats.push({
      id,
      userId,
      guestSessionId,
      displayName,
      isGuest: row.is_guest === true,
      isHost: row.is_host === true,
    });
  }
  return seats;
}

function parseBillItemClaims(value: unknown): BillItemClaim[] {
  if (!Array.isArray(value)) return [];
  const claims: BillItemClaim[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id : null;
    const billId = typeof row.bill_id === 'string' ? row.bill_id : null;
    const itemId = typeof row.bill_item_id === 'string' ? row.bill_item_id : null;
    const name = typeof row.claimant_display_name === 'string' ? row.claimant_display_name.trim() : '';
    const ticks = readOptionalInt(row, 'claimed_ticks');
    const pence = readOptionalInt(row, 'allocated_pence');
    if (!id || !billId || !itemId || !name || ticks == null || ticks <= 0 || pence == null || pence < 0) continue;
    claims.push({
      id,
      bill_id: billId,
      bill_item_id: itemId,
      claimant_user_id: typeof row.claimant_user_id === 'string' ? row.claimant_user_id : null,
      guest_session_id: typeof row.guest_session_id === 'string' && row.guest_session_id.trim() ? row.guest_session_id.trim() : null,
      claimant_display_name: name,
      claimed_ticks: ticks,
      allocated_pence: pence,
      status: row.status === 'paid' ? 'paid' : 'claimed',
    });
  }
  return claims;
}

function readOptionalInt(row: Record<string, unknown>, field: string): number | null {
  const value = row[field];
  if (value == null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function readLooseString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readDateConfidence(value: unknown): 'FULL' | 'PARTIAL_OCCLUDED' | null {
  if (value === 'FULL' || value === 'PARTIAL_OCCLUDED') return value;
  return null;
}

function readServiceAssignment(value: unknown): 'proportional' | 'equal' | 'claim' | null {
  if (value === 'proportional' || value === 'equal' || value === 'claim') return value;
  return null;
}

function readPartySize(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : null;
  if (parsed == null || !Number.isInteger(parsed) || parsed < 1 || parsed > 50) return null;
  return parsed;
}

function readClaimKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return null;
  return trimmed;
}

function readSplitMode(value: unknown): 'proportional' | 'equal' | null {
  if (value === 'proportional' || value === 'equal') return value;
  return null;
}

function readItemSplitMode(value: unknown): Item['split_mode'] {
  if (value === 'single' || value === 'units' || value === 'table_shared' || value === 'complimentary') return value;
  return null;
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function readStringList(row: Record<string, unknown>, field: string, code: ReceiptServiceCode): string[] {
  const value = row[field];
  if (value == null) return [];
  if (!Array.isArray(value)) throw new ReceiptServiceError(code, `Response field ${field} was not a list.`);
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new ReceiptServiceError(code, `Response field ${field} contained a non-string id.`);
    }
    return entry;
  });
}