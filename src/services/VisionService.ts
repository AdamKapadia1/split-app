import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from '@supabase/supabase-js';

import { supabase } from '@/lib/supabase';
import { logger } from '@/utils/logger';
import {
  detectTaxRegime,
  readScanDate,
  resolvePrintedQuantity,
  storageUnitPricePounds,
  type DateConfidence,
} from '@/utils/receiptLedger';
import { reconcileReceipt, validateRawReceiptExtraction, type ReconciliationStatus } from '@/utils/receiptReconciler';
import { reconcileScannedReceipt } from '@/utils/receiptReconciliation';

const MAX_IMAGE_BASE64_CHARS = 6_800_000;
/** One `scan-receipt-v2` call. Two of these finish inside `SCAN_PIPELINE_TIMEOUT_MS`. */
const SCAN_ATTEMPT_TIMEOUT_MS = 28_000;
/** runPipeline budget for the first read plus one reconciliation retry. */
export const SCAN_PIPELINE_TIMEOUT_MS = 60_000;
const SCAN_FUNCTION = 'scan-receipt-v2';

export type ScannedReceiptItem = {
  name: string;
  /** Unit price in major units. For 3 burgers at £37.50 this is 12.50, never 37.50. */
  price: number;
  quantity: number;
  lineTotalMinor: number;
};

export type ScannedReceipt = {
  merchant_name: string | null;
  website: string | null;
  items: ScannedReceiptItem[];
  subtotal: number;
  tax: number;
  service: number;
  total: number;
  reconciliationStatus: ReconciliationStatus;
  variancePence: number;
  additiveTaxPence: number;
  informationalVatPence: number;
  isoDate: string | null;
  dateConfidence: DateConfidence | null;
  serviceChargePence: number;
  discountPence: number;
  claimableSubtotalPence: number;
  grandTotalPence: number;
};

export type ReceiptScanErrorCode =
  | 'RATE_LIMITED'
  | 'IMAGE_TOO_LARGE'
  | 'UNAUTHORIZED'
  | 'TIMEOUT'
  | 'UPSTREAM_ERROR'
  | 'INVALID_PAYLOAD'
  | 'CONFIG_ERROR';

const FILE_URI = /^(file|content|ph|assets-library):/i;

let scanPhaseMs = { ocrMs: 0, reconcileMs: 0 };

export function consumeScanPhaseMs(): { ocrMs: number; reconcileMs: number } {
  const snapshot = scanPhaseMs;
  scanPhaseMs = { ocrMs: 0, reconcileMs: 0 };
  return snapshot;
}

export class ReceiptScanError extends Error {
  readonly code: ReceiptScanErrorCode;
  readonly retryAfterSeconds: number | null;

  constructor(code: ReceiptScanErrorCode, message: string, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'ReceiptScanError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type ScanPayload = {
  error?: unknown;
  code?: unknown;
  retryAfterSeconds?: unknown;
  receipt?: unknown;
};

export const VisionService = {
  async analyzeReceipt(base64: string, options?: { signal?: AbortSignal }): Promise<ScannedReceipt> {
    if (!supabase) {
      throw new ReceiptScanError('CONFIG_ERROR', 'Receipt scanning is temporarily unavailable.');
    }

    const image = prepareImage(base64);
    const signal = options?.signal;
    const ocrStarted = Date.now();
    const first = await invokeScan(image, null, signal);
    scanPhaseMs = { ocrMs: Date.now() - ocrStarted, reconcileMs: 0 };
    let receipt = normalizeReceipt(first?.receipt, extractionOf(first));
    if (!receipt) {
      throw new ReceiptScanError('UPSTREAM_ERROR', 'Could not read the line items. Please try again.');
    }
    if (receipt.variancePence !== 0) {
      try {
        const retryStarted = Date.now();
        const second = await invokeScan(image, receipt.variancePence, signal);
        scanPhaseMs = { ...scanPhaseMs, reconcileMs: Date.now() - retryStarted };
        const retried = normalizeReceipt(second?.receipt, extractionOf(second));
        if (retried) receipt = retried;
        else receipt = markNeedsHostReview(receipt);
      } catch (error) {
        logger.warn('scan', {
          stage: 'reconcile_retry',
          code: error instanceof ReceiptScanError ? error.code : 'RETRY_FAILED',
        });
        receipt = markNeedsHostReview(receipt);
      }
    }
    return receipt;
  },
};

async function invokeScan(
  image: { imageBase64: string; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' },
  retryDeltaPence: number | null,
  signal?: AbortSignal,
): Promise<ScanPayload | null> {
  if (!supabase) {
    throw new ReceiptScanError('CONFIG_ERROR', 'Receipt scanning is temporarily unavailable.');
  }
  if (signal?.aborted) {
    throw new ReceiptScanError('TIMEOUT', 'Receipt scan timed out. Please try again.');
  }
  const body: { imageBase64: string; mediaType: string; retryDeltaPence?: number } = {
    imageBase64: image.imageBase64,
    mediaType: image.mediaType,
  };
  if (retryDeltaPence != null) body.retryDeltaPence = retryDeltaPence;
  const { data, error, response } = await supabase.functions.invoke<ScanPayload>(SCAN_FUNCTION, {
    body,
    signal,
    timeout: SCAN_ATTEMPT_TIMEOUT_MS,
  });
  if (error) throw await scanError(error, response);
  return data;
}

function markNeedsHostReview(receipt: ScannedReceipt): ScannedReceipt {
  if (receipt.reconciliationStatus === 'NEEDS_HOST_REVIEW') return receipt;
  return { ...receipt, reconciliationStatus: 'NEEDS_HOST_REVIEW' };
}

export function formatScanLimitMessage(retryAfterSeconds: number): string {
  const seconds = Math.max(0, Math.round(retryAfterSeconds));
  if (seconds <= 1) {
    return "You've reached your scan limit. Please try again in a moment.";
  }
  if (seconds < 60) {
    return `You've reached your scan limit. Please try again in ${seconds} seconds.`;
  }

  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) {
    const unit = minutes === 1 ? 'minute' : 'minutes';
    return `You've reached your scan limit. Please try again in ${minutes} ${unit}.`;
  }

  const hours = Math.ceil(minutes / 60);
  const unit = hours === 1 ? 'hour' : 'hours';
  return `You've reached your scan limit. Please try again in ${hours} ${unit}.`;
}

function prepareImage(image: string): { imageBase64: string; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' } {
  const trimmed = image.trim();
  if (FILE_URI.test(trimmed)) {
    throw new ReceiptScanError('INVALID_PAYLOAD', "Couldn't read this photo. Try retaking it.");
  }

  const dataUrl = trimmed.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([\s\S]+)$/i);
  let mediaType: 'image/jpeg' | 'image/png' | 'image/webp' = 'image/jpeg';
  let payload = trimmed;
  if (dataUrl?.[1] && dataUrl[2]) {
    const type = dataUrl[1].toLowerCase();
    mediaType = type === 'image/png' ? 'image/png' : type === 'image/webp' ? 'image/webp' : 'image/jpeg';
    payload = dataUrl[2];
  } else {
    payload = trimmed.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  }

  const imageBase64 = payload.replace(/\s/g, '');
  if (!imageBase64) {
    throw new ReceiptScanError('INVALID_PAYLOAD', "Couldn't read this photo. Try retaking it.");
  }
  if (imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
    throw new ReceiptScanError('IMAGE_TOO_LARGE', 'This image is too large to scan. Try retaking the photo.');
  }
  return { imageBase64, mediaType };
}

async function scanError(error: unknown, response: Response | undefined): Promise<ReceiptScanError> {
  if (error instanceof FunctionsFetchError || error instanceof FunctionsRelayError) {
    return new ReceiptScanError('TIMEOUT', 'Receipt scan timed out. Please try again.');
  }

  const httpResponse = response ?? (error instanceof FunctionsHttpError ? asResponse(error.context) : undefined);
  const status = httpResponse?.status ?? 0;
  const body = await readBody(httpResponse);
  const code = typeof body?.code === 'string' ? body.code : '';

  if (status === 429 || code === 'RATE_LIMITED') {
    const retryAfterSeconds = nonNegativeNumber(body?.retryAfterSeconds);
    return new ReceiptScanError('RATE_LIMITED', formatScanLimitMessage(retryAfterSeconds), retryAfterSeconds);
  }
  if (status === 413 || code === 'IMAGE_TOO_LARGE') {
    return new ReceiptScanError('IMAGE_TOO_LARGE', 'This image is too large to scan. Try retaking the photo.');
  }
  if (status === 401 || code === 'UNAUTHORIZED') {
    return new ReceiptScanError('UNAUTHORIZED', 'Your session expired. Please sign in again.');
  }
  if (status === 504 || code === 'UPSTREAM_TIMEOUT') {
    return new ReceiptScanError('TIMEOUT', 'Receipt scan timed out. Please try again.');
  }
  if (status === 400 || code === 'INVALID_PAYLOAD') {
    return new ReceiptScanError('INVALID_PAYLOAD', "Couldn't read this photo. Try retaking it.");
  }
  return new ReceiptScanError('UPSTREAM_ERROR', 'Could not read the line items. Please try again.');
}

function asResponse(value: unknown): Response | undefined {
  return typeof Response !== 'undefined' && value instanceof Response ? value : undefined;
}

async function readBody(response: Response | undefined): Promise<ScanPayload | null> {
  if (!response) return null;
  try {
    const body = (await response.json()) as unknown;
    return body && typeof body === 'object' ? (body as ScanPayload) : null;
  } catch {
    return null;
  }
}

function normalizeReceipt(value: unknown, extractionValue?: unknown): ScannedReceipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as {
    merchant_name?: unknown;
    restaurantName?: unknown;
    restaurant_name?: unknown;
    website?: unknown;
    items?: unknown;
    subtotal?: unknown;
    tax?: unknown;
    service?: unknown;
    total?: unknown;
  };

  const nestedExtraction = prepareExtraction(extractionValue ?? (record as { extraction?: unknown }).extraction);
  const extracted = validateRawReceiptExtraction(nestedExtraction);
  const scanDate = readScanDate(nestedExtraction);
  if (extracted) {
    const solved = reconcileReceipt(extracted);
    const claimable = solved.items.filter((item) => item.split_mode !== 'complimentary' && item.line_total_pence > 0);
    const tax = detectTaxRegime({
      itemsSubtotalMinor: solved.claimable_subtotal_pence,
      serviceMinor: solved.service_charge_pence,
      discountMinor: solved.discount_pence,
      candidateTaxMinor: readCandidateTax(nestedExtraction),
      printedTotalMinor: solved.grand_total_pence,
    });
    const informationalVatPence = sumInformationalVat(nestedExtraction);
    const variancePence = tax.regime === 'UNBALANCED' ? tax.varianceMinor : solved.variance_pence;
    const reconciliationStatus: ReconciliationStatus = variancePence === 0
      ? solved.reconciliation_status
      : 'NEEDS_HOST_REVIEW';
    return {
      merchant_name: solved.merchant_name,
      website: typeof record.website === 'string' && record.website.trim() ? record.website.trim() : null,
      items: claimable.map((item) => ({
        name: item.item_name,
        price: storageUnitPricePounds(item.line_total_pence, item.quantity),
        quantity: Math.max(1, item.quantity),
        lineTotalMinor: item.line_total_pence,
      })),
      subtotal: solved.claimable_subtotal_pence / 100,
      tax: tax.additiveTaxMinor / 100,
      service: solved.service_charge_pence / 100,
      total: solved.grand_total_pence / 100,
      reconciliationStatus,
      variancePence,
      additiveTaxPence: tax.additiveTaxMinor,
      informationalVatPence,
      isoDate: scanDate.isoDate,
      dateConfidence: scanDate.dateConfidence,
      serviceChargePence: solved.service_charge_pence,
      discountPence: solved.discount_pence,
      claimableSubtotalPence: solved.claimable_subtotal_pence,
      grandTotalPence: solved.grand_total_pence,
    };
  }

  const items = Array.isArray(record.items)
    ? record.items.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const row = item as { name?: unknown; price?: unknown; quantity?: unknown };
        const name = typeof row.name === 'string' ? row.name.trim() : '';
        if (!name) return [];
        const quantity = typeof row.quantity === 'number' && Number.isFinite(row.quantity)
          ? Math.max(1, Math.round(row.quantity))
          : 1;
        const price = asMoney(row.price);
        return [{ name, price, quantity, lineTotalMinor: Math.round(price * 100) * quantity }];
      })
    : [];

  const quantityByName = new Map(items.map((item) => [item.name, item.quantity]));
  const lineTotalByName = new Map(items.map((item) => [item.name, item.lineTotalMinor]));
  const reconciled = reconcileScannedReceipt({
    items,
    subtotal: asMoney(record.subtotal),
    tax: asMoney(record.tax),
    service: asMoney(record.service),
    total: asMoney(record.total),
  });

  return {
    merchant_name: readMerchantName(record),
    website: typeof record.website === 'string' && record.website.trim() ? record.website.trim() : null,
    items: reconciled.items.map((item) => {
      const quantity = quantityByName.get(item.name) ?? 1;
      const lineTotalMinor = lineTotalByName.get(item.name) ?? Math.round(item.price * 100) * quantity;
      return {
        name: item.name,
        price: storageUnitPricePounds(lineTotalMinor, quantity),
        quantity,
        lineTotalMinor,
      };
    }),
    subtotal: reconciled.subtotal,
    tax: reconciled.tax,
    service: reconciled.service,
    total: reconciled.total,
    reconciliationStatus: 'HOST_VERIFIED',
    variancePence: 0,
    additiveTaxPence: Math.round(reconciled.tax * 100),
    informationalVatPence: 0,
    isoDate: scanDate.isoDate,
    dateConfidence: scanDate.dateConfidence,
    serviceChargePence: Math.round(reconciled.service * 100),
    discountPence: 0,
    claimableSubtotalPence: Math.round(reconciled.subtotal * 100),
    grandTotalPence: Math.round(reconciled.total * 100),
  };
}

function extractionOf(payload: ScanPayload | null): unknown {
  if (!payload || typeof payload !== 'object') return undefined;
  return (payload as { extraction?: unknown }).extraction;
}

function prepareExtraction(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as { line_items?: unknown };
  if (!Array.isArray(record.line_items)) return value;
  return {
    ...record,
    line_items: record.line_items.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const line = entry as {
        raw_line?: unknown;
        item_name?: unknown;
        printed_qty?: unknown;
        is_portion_number?: unknown;
      };
      const raw = typeof line.raw_line === 'string' ? line.raw_line : '';
      const name = typeof line.item_name === 'string' ? line.item_name : '';
      const printedQty = typeof line.printed_qty === 'number' ? line.printed_qty : 1;
      return {
        ...line,
        printed_qty: resolvePrintedQuantity({
          raw,
          name,
          printedQty,
          isPortion: line.is_portion_number === true,
        }),
      };
    }),
  };
}

function readCandidateTax(value: unknown): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
  const raw = (value as { printed_tax_pence?: unknown }).printed_tax_pence;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
}

function sumInformationalVat(value: unknown): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
  const lines = (value as { line_items?: unknown }).line_items;
  if (!Array.isArray(lines)) return 0;
  return lines.reduce((sum, entry) => {
    if (!entry || typeof entry !== 'object') return sum;
    const line = entry as { category?: unknown; printed_line_total_pence?: unknown };
    if (line.category !== 'vat_info') return sum;
    const minor = line.printed_line_total_pence;
    return typeof minor === 'number' && Number.isSafeInteger(minor) && minor > 0 ? sum + minor : sum;
  }, 0);
}

function readMerchantName(parsed: { merchant_name?: unknown; restaurantName?: unknown; restaurant_name?: unknown }) {
  const raw = parsed.merchant_name ?? parsed.restaurantName ?? parsed.restaurant_name;
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!name || name.toLowerCase() === 'null') return null;
  return name;
}

function asMoney(value: unknown) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number * 100) / 100;
}

function nonNegativeNumber(value: unknown) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, number);
}
