export type ReceiptSplitWrite = {
  user_id: string;
  amount_minor: number;
  item_ids: string[];
};

/**
 * Rows safe to send to save_receipt_splits. A zero share is not a claim:
 * bill_item_claims rejects claimed_ticks <= 0, and a fresh group scan
 * includes every member at £0.00.
 */
export function prepareReceiptSplitRows(splits: readonly ReceiptSplitWrite[]): ReceiptSplitWrite[] {
  const byUser = new Map<string, ReceiptSplitWrite>();
  for (const split of splits) {
    const userId = typeof split.user_id === 'string' ? split.user_id.trim() : '';
    if (!userId) continue;
    const amount = Math.round(split.amount_minor);
    if (!Number.isSafeInteger(amount) || amount <= 0) continue;
    const itemIds = [...new Set(
      (Array.isArray(split.item_ids) ? split.item_ids : [])
        .map((itemId) => (typeof itemId === 'string' ? itemId.trim() : ''))
        .filter((itemId) => itemId.length > 0),
    )];
    byUser.set(userId, { user_id: userId, amount_minor: amount, item_ids: itemIds });
  }
  return [...byUser.values()];
}

/**
 * Host, or the person already recorded as paid_by, may replace receipt_splits.
 * A blank paid_by means the host is the payer. Other group members may not.
 */
export function canPersistReceiptSplits(params: {
  callerUserId: string | null | undefined;
  receiptHostId: string | null | undefined;
  receiptPaidBy: string | null | undefined;
}): boolean {
  const caller = params.callerUserId?.trim() ?? '';
  const host = params.receiptHostId?.trim() ?? '';
  if (!caller || !host) return false;
  const payer = params.receiptPaidBy?.trim() || host;
  return caller === host || caller === payer;
}

/**
 * Group balance written to receipt_splits.
 * A loaded ledger summary supplies each member's totalPence.
 * Until it arrives, only tick-weighted allocated_pence is used — never a line total.
 */
export function sharesFromCanonicalLedger(input: {
  summary: { participants: readonly { id: string; userId?: string | null; totalPence: number }[] } | null;
  memberIds: readonly string[];
  claims: readonly { claimant_user_id: string | null; guest_session_id: string | null; allocated_pence: number }[];
}): Record<string, number> {
  const shares: Record<string, number> = {};
  for (const userId of input.memberIds) {
    if (input.summary) {
      const person = input.summary.participants.find((entry) => entry.userId === userId || entry.id === userId);
      shares[userId] = person?.totalPence ?? 0;
      continue;
    }
    shares[userId] = input.claims.reduce((sum, claim) => (
      claim.claimant_user_id === userId && !claim.guest_session_id
        ? sum + Math.max(0, Math.trunc(claim.allocated_pence))
        : sum
    ), 0);
  }
  return shares;
}

/** Post-scan group mirror. Guests stay on bill_item_claims; zero members are omitted. */
export function groupSplitSaveRows(input: {
  memberIds: readonly string[];
  shares: Readonly<Record<string, number>>;
  claims: readonly { claimant_user_id: string | null; guest_session_id: string | null; bill_item_id: string }[];
}): ReceiptSplitWrite[] {
  return prepareReceiptSplitRows(input.memberIds.map((userId) => ({
    user_id: userId,
    amount_minor: input.shares[userId] ?? 0,
    item_ids: [...new Set(input.claims.flatMap((claim) => (
      claim.claimant_user_id === userId && !claim.guest_session_id ? [claim.bill_item_id] : []
    )))],
  })));
}
