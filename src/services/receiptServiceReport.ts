import { logger } from '@/utils/logger';

type ReportedReceiptError = {
  code: string;
  message: string;
  name?: string;
  originalError?: unknown;
};

/** Sentry sees the method name and the Postgres SQLSTATE, never the query text. */
export function reportReceiptServiceFailure(method: string, error: ReportedReceiptError): void {
  logger.error('ReceiptService', { operation: method, code: error.code, error });
}
