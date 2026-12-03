/**
 * Client-side scan plumbing. The scan-receipt Edge Function and the
 * reconciliation math stay untouched. This only sizes the photo and overlaps
 * the archival upload with the live read.
 */

export const SCAN_PHOTO_MAX_WIDTH = 1600;
export const SCAN_PHOTO_JPEG_QUALITY = 0.85;
/** Checking totals does not wait longer than this for the archival upload. */
export const SCAN_UPLOAD_GRACE_MS = 2_500;

export const SCAN_STAGE_LABEL = {
  preparing: 'Preparing photo…',
  reading: 'Reading receipt…',
  checking: 'Checking totals…',
} as const;

export type ScanStage = keyof typeof SCAN_STAGE_LABEL;

export type ScanMetrics = {
  prepare_ms: number;
  ocr_ms: number;
  reconcile_ms: number;
  db_save_ms: number;
  total_ms: number;
  payload_kb: number;
};

export function scanPhotoBounds(): { maxWidth: number; compress: number } {
  return { maxWidth: SCAN_PHOTO_MAX_WIDTH, compress: SCAN_PHOTO_JPEG_QUALITY };
}

export function payloadKb(base64: string): number {
  const chars = base64.replace(/\s/g, '').length;
  return Math.max(0, Math.round((chars * 3) / 4 / 1024));
}

/**
 * Downscale only when the manipulator succeeds. Any failure returns the
 * original capture so a resize bug cannot fail the scan.
 */
export async function prepareScanPhoto(input: {
  uri: string;
  base64: string | null;
  manipulate: (uri: string) => Promise<{ uri?: string; base64?: string | null }>;
}): Promise<{ uri: string; base64: string }> {
  const original = typeof input.base64 === 'string' ? input.base64.trim() : '';
  try {
    const saved = await input.manipulate(input.uri);
    const next = typeof saved.base64 === 'string' ? saved.base64.trim() : '';
    if (next) return { uri: saved.uri?.trim() || input.uri, base64: next };
  } catch {
    // Fall through to the original capture.
  }
  if (!original) throw new Error('Could not read the photo.');
  return { uri: input.uri, base64: original };
}

/**
 * Starts the archival upload and the OCR call together. Storage latency and
 * storage failure never reject the scan.
 */
export async function runAgileScan<T>(input: {
  prepare: () => Promise<{ base64: string; payloadKb: number }>;
  scan: (base64: string) => Promise<T>;
  upload: () => Promise<void>;
  save: (parsed: T) => Promise<void>;
  reconcileMs?: () => number;
  now?: () => number;
  uploadGraceMs?: number;
  onStage?: (stage: ScanStage) => void;
  log?: (metrics: ScanMetrics) => void;
}): Promise<T> {
  const now = input.now ?? Date.now;
  const started = now();
  input.onStage?.('preparing');
  const prepareStarted = now();
  const prepared = await input.prepare();
  const prepareMs = Math.max(0, now() - prepareStarted);

  input.onStage?.('reading');
  const ocrStarted = now();
  const uploadPromise = input.upload().then(() => undefined, () => undefined);
  let parsed: T;
  try {
    parsed = await input.scan(prepared.base64);
  } catch (error) {
    void uploadPromise;
    throw error;
  }
  const ocrMs = Math.max(0, now() - ocrStarted);

  input.onStage?.('checking');
  const saveStarted = now();
  await input.save(parsed);
  const dbSaveMs = Math.max(0, now() - saveStarted);
  await Promise.race([
    uploadPromise,
    delay(input.uploadGraceMs ?? SCAN_UPLOAD_GRACE_MS),
  ]);
  void uploadPromise;

  input.log?.({
    prepare_ms: prepareMs,
    ocr_ms: ocrMs,
    reconcile_ms: Math.max(0, input.reconcileMs?.() ?? 0),
    db_save_ms: dbSaveMs,
    total_ms: Math.max(0, now() - started),
    payload_kb: prepared.payloadKb,
  });
  return parsed;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

export function logScanMetrics(metrics: ScanMetrics): void {
  const payload = {
    prepare_ms: metrics.prepare_ms,
    ocr_ms: metrics.ocr_ms,
    reconcile_ms: metrics.reconcile_ms,
    db_save_ms: metrics.db_save_ms,
    total_ms: metrics.total_ms,
    payload_kb: metrics.payload_kb,
  };
  console.log('[scan]', payload);
  try {
    // Optional at runtime. A missing native SDK must not fail the scan log.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sentry = require('@sentry/react-native') as { addBreadcrumb?: (breadcrumb: unknown) => void };
    sentry.addBreadcrumb?.({ category: 'scan', level: 'info', data: payload });
  } catch {
    // Timing stays in the console when Sentry is not on this runtime.
  }
}
