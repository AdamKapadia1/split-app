-- Lock down save_receipt_splits. The previous body let any group member
-- replace receipt_splits and set paid_by. Those rows feed group balances,
-- settlements, the home feed, and payouts.
--
-- receipts stores the owner in host_id. is_group_member(uuid) takes the
-- group id and compares it with auth.uid(), which is the same signature
-- the previous migration calls.
-- A regular member who leaves paid_by unchanged returns without writing.
-- Older clients that still call this after a claim do not raise SAVE_FAILED.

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
  v_caller_id uuid;
  v_receipt record;
  v_is_host boolean;
  v_current_payer uuid;
  v_is_payer boolean;
  v_is_member boolean;
  v_item_udt text;
  v_row record;
  v_user uuid;
  v_amount bigint;
  v_items jsonb;
  v_seen uuid[] := ARRAY[]::uuid[];
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT r.id, r.host_id AS user_id, r.paid_by, r.group_id
  INTO v_receipt
  FROM public.receipts r
  WHERE r.id = p_receipt_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Receipt not found' USING ERRCODE = 'P0002';
  END IF;

  v_is_host := COALESCE(v_receipt.user_id = v_caller_id, false);
  v_current_payer := COALESCE(v_receipt.paid_by, v_receipt.user_id);
  v_is_payer := COALESCE(v_current_payer = v_caller_id, false);
  v_is_member := (
    v_receipt.group_id IS NOT NULL
    AND public.is_group_member(v_receipt.group_id)
  );

  IF NOT v_is_host AND NOT v_is_payer AND NOT v_is_member THEN
    RAISE EXCEPTION 'Not authorized to access this receipt' USING ERRCODE = '42501';
  END IF;

  IF p_paid_by IS NOT NULL AND p_paid_by IS DISTINCT FROM v_current_payer THEN
    IF NOT v_is_host THEN
      RAISE EXCEPTION 'Only the receipt host can change who paid' USING ERRCODE = '42501';
    END IF;
    IF p_paid_by IS DISTINCT FROM v_receipt.user_id
       AND NOT (
         v_receipt.group_id IS NOT NULL
         AND to_regclass('public.group_members') IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM public.group_members gm
           WHERE gm.group_id = v_receipt.group_id
             AND gm.user_id = p_paid_by
         )
       ) THEN
      RAISE EXCEPTION 'Invalid payer for receipt' USING ERRCODE = '22023';
    END IF;
    UPDATE public.receipts
    SET paid_by = p_paid_by
    WHERE id = p_receipt_id;
    v_current_payer := p_paid_by;
    v_is_payer := COALESCE(v_current_payer = v_caller_id, false);
  END IF;

  -- A member who is neither host nor payer must not rewrite balances.
  -- Returning here leaves receipts and receipt_splits untouched.
  IF NOT v_is_host AND NOT v_is_payer THEN
    RETURN;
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
