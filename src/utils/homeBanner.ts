import { formatPence } from '@/utils/money';

const ZERO_SETTLED_TEXT = '(£0.00) settled';

export const HOME_BANNER_VISIBLE_MS = 4000;

export const EMPTY_HOME_BANNER_PARAMS: Record<string, string> = {
  settledNotice: '',
  settledMerchant: '',
  settledMinor: '',
  bannerKind: '',
  bannerRemaining: '',
  bannerReceiptId: '',
  bannerSettled: '',
  bannerTotal: '',
  bannerUnclaimed: '',
  bannerUnpaid: '',
};

export type HomeBannerKind = 'settled' | 'saved';

export type HomeBanner = {
  kind: HomeBannerKind;
  merchant: string;
  /** Pence shown in the banner. The settled total, never the host's own share. */
  amountPence: number;
  totalPence: number;
  remainingPence: number;
  receiptId: string;
  text: string;
};

export type HomeBannerDecision = {
  banner: HomeBanner | null;
  /** Drop the route params. False while a receipt cross-check is still loading. */
  clearParams: boolean;
  token: string;
};

export type HomeBannerReceipt = {
  id?: string | null;
  merchantName?: string | null;
  restaurantName?: string | null;
  settled?: boolean | null;
  isSettled?: boolean | null;
  unclaimedPence?: number | null;
  remainingPence?: number | null;
  amountLeftPence?: number | null;
  unpaidGuestPence?: number | null;
  totalPence?: number | null;
  settlement?: {
    isSettled?: boolean | null;
    status?: string | null;
    unclaimedPence?: number | null;
    unclaimedCents?: number | null;
    remainingPence?: number | null;
    amountLeftPence?: number | null;
    amountLeftCents?: number | null;
    unpaidGuestPence?: number | null;
    totalPence?: number | null;
    totalCents?: number | null;
  } | null;
};

/**
 * Route params and direct payloads share one shape.
 * `hostSharePence` is accepted so a call site can pass the host's own items
 * without that figure ever becoming the settled total.
 */
export type HomeBannerInput = {
  kind?: unknown;
  action?: unknown;
  notice?: unknown;
  settledNotice?: unknown;
  merchant?: unknown;
  settledMerchant?: unknown;
  amountPence?: unknown;
  totalPence?: unknown;
  settledMinor?: unknown;
  remainingPence?: unknown;
  unclaimedPence?: unknown;
  unpaidPence?: unknown;
  isSettled?: unknown;
  receiptId?: unknown;
  hostSharePence?: unknown;
  bannerKind?: unknown;
  bannerRemaining?: unknown;
  bannerReceiptId?: unknown;
  bannerSettled?: unknown;
  bannerTotal?: unknown;
  bannerUnclaimed?: unknown;
  bannerUnpaid?: unknown;
};

export type HostBannerAction = 'settle' | 'confirm' | 'save' | 'share';

export type HostBannerActionInput = {
  action: HostBannerAction;
  merchant?: string | null;
  totalPence?: number | null;
  remainingPence?: number | null;
  unclaimedPence?: number | null;
  unpaidPence?: number | null;
  isSettled?: boolean | null;
  hostSharePence?: number | null;
  receiptId?: string | null;
  receipts?: readonly HomeBannerReceipt[] | null;
};

function firstString(value: unknown): string | null {
  if (Array.isArray(value)) return firstString(value[0]);
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

function readPence(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.round(value);
  }
  const text = firstString(value)?.trim() ?? '';
  if (!text) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed);
}

function readMaxPence(values: readonly unknown[]): number | null {
  let seen = false;
  let max = 0;
  for (const value of values) {
    const pence = readPence(value);
    if (pence == null) continue;
    seen = true;
    if (pence > max) max = pence;
  }
  return seen ? max : null;
}

function readFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  const text = firstString(value)?.trim().toLowerCase() ?? '';
  if (!text) return null;
  if (text === '1' || text === 'true') return true;
  if (text === '0' || text === 'false') return false;
  return null;
}

function cleanMerchant(value: unknown, fallback: unknown): string {
  const merchant = firstString(value)?.trim() || firstString(fallback)?.trim() || '';
  return merchant || 'Bill';
}

function cleanId(value: unknown, fallback?: unknown): string {
  return firstString(value)?.trim() || firstString(fallback)?.trim() || '';
}

function requestedKind(input: HomeBannerInput): HomeBannerKind | null {
  const action = firstString(input.action)?.trim().toLowerCase() ?? '';
  const kind = (firstString(input.bannerKind) ?? firstString(input.kind) ?? '').trim().toLowerCase();
  const notice = (firstString(input.settledNotice) ?? firstString(input.notice) ?? '').trim().toLowerCase();
  if (action === 'confirm' || action === 'save' || action === 'share') return 'saved';
  if (kind === 'saved' || kind === 'confirm' || kind === 'save' || kind === 'share') return 'saved';
  if (action === 'settle' || kind === 'settled' || notice === '1' || notice === 'true') return 'settled';
  return null;
}

function settledTotalPence(input: HomeBannerInput): number {
  const explicit = readMaxPence([input.totalPence, input.bannerTotal]);
  if (explicit != null && explicit > 0) return explicit;
  const hostShare = readPence(input.hostSharePence);
  const declared = readMaxPence([input.amountPence, input.settledMinor]);
  if (declared != null && declared > 0 && (hostShare == null || declared !== hostShare)) return declared;
  return 0;
}

function payloadContradictsSettled(input: HomeBannerInput): boolean {
  const settled = readFlag(input.isSettled) ?? readFlag(input.bannerSettled);
  if (settled === false) return true;
  const remaining = readMaxPence([input.remainingPence, input.bannerRemaining]);
  const unclaimed = readMaxPence([input.unclaimedPence, input.bannerUnclaimed]);
  const unpaid = readMaxPence([input.unpaidPence, input.bannerUnpaid]);
  return (remaining ?? 0) > 0 || (unclaimed ?? 0) > 0 || (unpaid ?? 0) > 0;
}

function payloadProvesSettled(input: HomeBannerInput): boolean {
  if (payloadContradictsSettled(input)) return false;
  const settled = readFlag(input.isSettled) ?? readFlag(input.bannerSettled);
  const remaining = readMaxPence([input.remainingPence, input.bannerRemaining]);
  const unclaimed = readMaxPence([input.unclaimedPence, input.bannerUnclaimed]);
  const unpaid = readMaxPence([input.unpaidPence, input.bannerUnpaid]);
  const clearBalance = (remaining == null || remaining === 0)
    && (unclaimed == null || unclaimed === 0)
    && (unpaid == null || unpaid === 0);
  if (!clearBalance) return false;
  if (settled === true) return true;
  return remaining === 0;
}

export function formatSettledHomeBanner(merchant: string, amountPence: number): string | null {
  if (!Number.isFinite(amountPence) || amountPence <= 0) return null;
  const text = `✓ ${cleanMerchant(merchant, null)} (${formatPence(amountPence)}) settled`;
  if (text.includes(ZERO_SETTLED_TEXT)) return null;
  return text;
}

export function formatSavedHomeBanner(merchant: string, remainingPence: number): string | null {
  if (!Number.isFinite(remainingPence) || remainingPence <= 0) return null;
  const text = `✓ ${cleanMerchant(merchant, null)} split saved · ${formatPence(remainingPence)} left to claim`;
  if (text.includes(ZERO_SETTLED_TEXT)) return null;
  return text;
}

function receiptIsOpen(receipt: HomeBannerReceipt): boolean {
  const settlement = receipt.settlement ?? null;
  const unclaimed = readMaxPence([
    settlement?.unclaimedPence,
    settlement?.unclaimedCents,
    receipt.unclaimedPence,
  ]);
  const remaining = readMaxPence([
    settlement?.remainingPence,
    settlement?.amountLeftPence,
    settlement?.amountLeftCents,
    receipt.remainingPence,
    receipt.amountLeftPence,
  ]);
  const unpaid = readMaxPence([
    settlement?.unpaidGuestPence,
    receipt.unpaidGuestPence,
  ]);
  if ((unclaimed ?? 0) > 0 || (remaining ?? 0) > 0 || (unpaid ?? 0) > 0) return true;
  const derived = settlement?.isSettled ?? receipt.isSettled;
  if (derived === false) return true;
  const status = firstString(settlement?.status)?.trim() ?? '';
  if (status && status !== 'all_settled') return true;
  if (derived !== true && receipt.settled === false) return true;
  return false;
}

function matchingReceipts(input: HomeBannerInput, receipts: readonly HomeBannerReceipt[] | null): HomeBannerReceipt[] {
  if (!receipts || receipts.length === 0) return [];
  const id = cleanId(input.receiptId, input.bannerReceiptId);
  if (id) return receipts.filter((receipt) => (receipt.id ?? '') === id);
  const only = receipts.length === 1 ? receipts[0] : null;
  if (only) return [only];
  const merchant = cleanMerchant(input.merchant, input.settledMerchant).toLowerCase();
  if (!merchant || merchant === 'bill') return [];
  const named = receipts.filter((receipt) => {
    const name = (receipt.merchantName ?? receipt.restaurantName ?? '').trim().toLowerCase();
    return name === merchant;
  });
  return named.length === 1 ? named : [];
}

function decision(token: string, banner: HomeBanner | null, clearParams: boolean): HomeBannerDecision {
  if (banner?.text.includes(ZERO_SETTLED_TEXT)) {
    return { banner: null, clearParams: true, token: `clear:${token}` };
  }
  return { banner, clearParams, token };
}

function evaluate(input: HomeBannerInput, receipts: readonly HomeBannerReceipt[] | null, pending: boolean): HomeBannerDecision {
  const kind = requestedKind(input);
  if (!kind) return decision('idle', null, false);

  const merchant = cleanMerchant(input.merchant, input.settledMerchant);
  const receiptId = cleanId(input.receiptId, input.bannerReceiptId);
  const totalPence = settledTotalPence(input);
  const remainingPence = readMaxPence([
    input.remainingPence,
    input.bannerRemaining,
    input.unclaimedPence,
    input.bannerUnclaimed,
    input.unpaidPence,
    input.bannerUnpaid,
  ]) ?? 0;

  if (kind === 'saved') {
    const text = formatSavedHomeBanner(merchant, remainingPence);
    if (!text) return decision(`clear:saved:${merchant}:${remainingPence}`, null, true);
    return decision(`show:saved:${receiptId}:${remainingPence}:${text}`, {
      kind: 'saved',
      merchant,
      amountPence: remainingPence,
      totalPence,
      remainingPence,
      receiptId,
      text,
    }, false);
  }

  if (totalPence <= 0 || payloadContradictsSettled(input) || !payloadProvesSettled(input)) {
    return decision(`clear:settled:${merchant}:${totalPence}:${remainingPence}:${receiptId}`, null, true);
  }
  if (receiptId && pending && receipts == null) {
    return decision(`wait:${receiptId}:${totalPence}`, null, false);
  }
  if (matchingReceipts(input, receipts).some(receiptIsOpen)) {
    return decision(`clear:open:${receiptId}:${totalPence}`, null, true);
  }
  const text = formatSettledHomeBanner(merchant, totalPence);
  if (!text) return decision(`clear:format:${merchant}:${totalPence}`, null, true);
  return decision(`show:settled:${receiptId}:${totalPence}:${text}`, {
    kind: 'settled',
    merchant,
    amountPence: totalPence,
    totalPence,
    remainingPence: 0,
    receiptId,
    text,
  }, false);
}

/**
 * True while Home is still showing the feed it had before this banner arrived.
 * A mounted Home tab keeps its old feed until the focus refresh lands, and that
 * feed still lists the receipt as open, so a real settled banner would be dropped.
 * Only a banner tied to a receipt id waits.
 */
export function awaitingFreshHomeFeed(input: {
  bannerReceiptId: unknown;
  feedVersion: number;
  arrivalFeedVersion: number;
}): boolean {
  if (!cleanId(input.bannerReceiptId)) return false;
  return input.feedVersion === input.arrivalFeedVersion;
}

export function planHomeBanner(
  input: HomeBannerInput | null | undefined,
  receipts?: readonly HomeBannerReceipt[] | null,
  options?: { pending?: boolean },
): HomeBannerDecision {
  return evaluate(input ?? {}, receipts ?? null, options?.pending === true);
}

/** Second line of defense for Home. Invalid and still-open settled payloads are null. */
export function guardHomeBanner(
  input: HomeBannerInput | null | undefined,
  receipts?: readonly HomeBannerReceipt[] | null,
  options?: { pending?: boolean },
): HomeBanner | null {
  return planHomeBanner(input, receipts, options).banner;
}

/**
 * What a host action is allowed to announce.
 * Confirm, save, and share never produce a settled banner.
 * Settle does only when the derived bill is fully settled and the total is positive.
 * The host's personal share is never the settled amount.
 */
export function bannerForHostAction(input: HostBannerActionInput): HomeBanner | null {
  return guardHomeBanner({
    action: input.action,
    merchant: input.merchant,
    totalPence: input.totalPence,
    remainingPence: input.remainingPence,
    unclaimedPence: input.unclaimedPence,
    unpaidPence: input.unpaidPence,
    isSettled: input.action === 'settle' ? input.isSettled === true : false,
    receiptId: input.receiptId,
    hostSharePence: input.hostSharePence,
  }, input.receipts ?? null);
}

export function homeBannerParams(banner: HomeBanner | null): Record<string, string> {
  if (!banner || banner.text.includes(ZERO_SETTLED_TEXT)) return { ...EMPTY_HOME_BANNER_PARAMS };
  if (banner.kind === 'saved') {
    return {
      ...EMPTY_HOME_BANNER_PARAMS,
      settledMerchant: banner.merchant,
      bannerKind: 'saved',
      bannerRemaining: String(banner.remainingPence),
      bannerReceiptId: banner.receiptId,
      bannerSettled: '0',
      bannerTotal: String(Math.max(0, banner.totalPence)),
      bannerUnclaimed: String(banner.remainingPence),
    };
  }
  if (banner.totalPence <= 0 || banner.amountPence <= 0) return { ...EMPTY_HOME_BANNER_PARAMS };
  return {
    ...EMPTY_HOME_BANNER_PARAMS,
    settledNotice: '1',
    settledMerchant: banner.merchant,
    settledMinor: String(banner.totalPence),
    bannerKind: 'settled',
    bannerRemaining: '0',
    bannerReceiptId: banner.receiptId,
    bannerSettled: '1',
    bannerTotal: String(banner.totalPence),
    bannerUnclaimed: '0',
  };
}
