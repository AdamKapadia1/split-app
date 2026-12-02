-- Additive scan metadata for the v2 client.
-- Every new column is nullable. Existing rows and Build 14 queries are unchanged.
-- This does not rewrite data, drop columns, or replace live functions.

ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS scanned_on date,
  ADD COLUMN IF NOT EXISTS date_confidence text,
  ADD COLUMN IF NOT EXISTS informational_vat_pence bigint,
  ADD COLUMN IF NOT EXISTS service_assignment text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_date_confidence_valid') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_date_confidence_valid
      CHECK (date_confidence IS NULL OR date_confidence IN ('FULL', 'PARTIAL_OCCLUDED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_service_assignment_valid') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_service_assignment_valid
      CHECK (service_assignment IS NULL OR service_assignment IN ('proportional', 'equal', 'claim'));
  END IF;
END $$;
