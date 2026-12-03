-- save_receipt_splits was failing immediately after a group receipt scan.
-- Assign Items sends one row per member. Anyone who has not claimed yet is
-- £0.00 with no items. Two things then aborted the RPC as SAVE_FAILED:
--   * public.splits INSERT policy only allows user_id = auth.uid(), so the
--     host could not write the rest of the table, and a mirror trigger copied
--     those rows into bill_item_claims.
--   * bill_item_claims.claimed_ticks CHECK (claimed_ticks > 0) rejects the
--     empty share. That write also double-counts ticks that
--     get_receipt_ledger_summary already reads from bill_item_claims.
-- This function only replaces the group balance in receipt_splits. It does
-- not insert claims, and it skips non-positive amounts.

DO $drop_mirrors$
DECLARE
  v_relname text;
  v_trig record;
  v_def text;
BEGIN
  FOREACH v_relname IN ARRAY ARRAY['splits', 'receipt_splits']
  LOOP
    IF to_regclass('public.' || v_relname) IS NULL THEN
      CONTINUE;
    END IF;
    FOR v_trig IN
      SELECT t.tgname, t.tgfoid
      FROM pg_trigger t
      WHERE t.tgrelid = ('public.' || v_relname)::regclass
        AND NOT t.tgisinternal
    LOOP
      v_def := '';
      BEGIN
        v_def := pg_get_functiondef(v_trig.tgfoid);
      EXCEPTION
        WHEN OTHERS THEN
          v_def := '';
      END;
      IF position('bill_item_claims' IN lower(v_def)) > 0 THEN
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', v_trig.tgname, v_relname);
      END IF;
    END LOOP;
  END LOOP;
END
$drop_mirrors$;

DO $drop_old$
DECLARE
  v_sig text;
BEGIN
  FOR v_sig IN
    SELECT p.oid::regprocedure::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'save_receipt_splits'
  LOOP
    EXECUTE 'DROP FUNCTION IF EXISTS ' || v_sig;
  END LOOP;
END
$drop_old$;

CREATE OR REPLACE FUNCTION public.save_receipt_splits(
  p_receipt_id uuid,
  p_paid_by uuid,
  p_splits jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor uuid := auth.uid();
  v_host uuid;
  v_group uuid;
  v_paid uuid;
  v_item_udt text;
  v_row record;
  v_user uuid;
  v_amount bigint;
  v_items jsonb;
  v_seen uuid[] := ARRAY[]::uuid[];
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;
  IF p_receipt_id IS NULL THEN
    RAISE EXCEPTION 'receipt is required' USING ERRCODE = '22023';
  END IF;

  SELECT r.host_id, r.group_id, r.paid_by
  INTO v_host, v_group, v_paid
  FROM public.receipts r
  WHERE r.id = p_receipt_id;

  IF v_host IS NULL THEN
    RAISE EXCEPTION 'not allowed to save this split' USING ERRCODE = '42501';
  END IF;

  IF v_actor IS DISTINCT FROM v_host
     AND v_actor IS DISTINCT FROM v_paid
     AND NOT (v_group IS NOT NULL AND public.is_group_member(v_group)) THEN
    RAISE EXCEPTION 'not allowed to save this split' USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.receipt_splits') IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'receipt_splits'
      AND column_name = 'amount_minor'
  ) THEN
    RETURN;
  END IF;

  IF p_paid_by IS NOT NULL AND (
    p_paid_by = v_host
    OR (
      v_group IS NOT NULL
      AND to_regclass('public.group_members') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public.group_members gm
        WHERE gm.group_id = v_group
          AND gm.user_id = p_paid_by
      )
    )
  ) THEN
    UPDATE public.receipts
    SET paid_by = p_paid_by
    WHERE id = p_receipt_id
      AND paid_by IS DISTINCT FROM p_paid_by;
  END IF;

  DELETE FROM public.receipt_splits
  WHERE receipt_id = p_receipt_id;

  SELECT c.udt_name
  INTO v_item_udt
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'receipt_splits'
    AND c.column_name = 'item_ids';

  IF p_splits IS NULL OR jsonb_typeof(p_splits) IS DISTINCT FROM 'array' THEN
    RETURN;
  END IF;

  FOR v_row IN
    SELECT elem AS row_value
    FROM jsonb_array_elements(p_splits) AS elem
  LOOP
    IF COALESCE(v_row.row_value->>'user_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      CONTINUE;
    END IF;
    v_user := (v_row.row_value->>'user_id')::uuid;
    IF v_user = ANY (v_seen) THEN
      CONTINUE;
    END IF;
    IF COALESCE(v_row.row_value->>'amount_minor', '') !~ '^[0-9]+$' THEN
      CONTINUE;
    END IF;
    v_amount := (v_row.row_value->>'amount_minor')::bigint;
    -- A zero member is not stored. Inserting one used to fail the amount
    -- check, or a claim mirror inserted claimed_ticks = 0.
    IF v_amount <= 0 THEN
      CONTINUE;
    END IF;
    v_seen := v_seen || v_user;
    v_items := CASE
      WHEN jsonb_typeof(v_row.row_value->'item_ids') = 'array' THEN v_row.row_value->'item_ids'
      ELSE '[]'::jsonb
    END;

    IF v_item_udt = '_uuid' THEN
      INSERT INTO public.receipt_splits (receipt_id, user_id, amount_minor, item_ids, updated_at)
      VALUES (
        p_receipt_id,
        v_user,
        v_amount,
        COALESCE(
          (
            SELECT array_agg(parsed.item_id)
            FROM (
              SELECT (item.value #>> '{}')::uuid AS item_id
              FROM jsonb_array_elements(v_items) AS item(value)
              WHERE (item.value #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) parsed
          ),
          ARRAY[]::uuid[]
        ),
        now()
      );
    ELSIF v_item_udt = '_text' THEN
      INSERT INTO public.receipt_splits (receipt_id, user_id, amount_minor, item_ids, updated_at)
      VALUES (
        p_receipt_id,
        v_user,
        v_amount,
        COALESCE(
          (
            SELECT array_agg(item.value #>> '{}')
            FROM jsonb_array_elements(v_items) AS item(value)
            WHERE COALESCE(item.value #>> '{}', '') <> ''
          ),
          ARRAY[]::text[]
        ),
        now()
      );
    ELSIF v_item_udt = 'jsonb' THEN
      INSERT INTO public.receipt_splits (receipt_id, user_id, amount_minor, item_ids, updated_at)
      VALUES (p_receipt_id, v_user, v_amount, v_items, now());
    ELSE
      INSERT INTO public.receipt_splits (receipt_id, user_id, amount_minor, updated_at)
      VALUES (p_receipt_id, v_user, v_amount, now());
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'receipt_splits'
      AND column_name = 'amount'
      AND data_type IN ('numeric', 'decimal')
  ) THEN
    EXECUTE
      'UPDATE public.receipt_splits
       SET amount = round(amount_minor / 100.0, 2)
       WHERE receipt_id = $1'
    USING p_receipt_id;
  END IF;
END;
$fn$;

REVOKE ALL ON FUNCTION public.save_receipt_splits(uuid, uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_receipt_splits(uuid, uuid, jsonb) TO authenticated;
