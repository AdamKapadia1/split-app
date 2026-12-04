-- Unlimited N-way equal splits for any receipt item.
--
-- A guest could not tap Split on a line that was already fully claimed.
-- web_guest_claim_seat treated remaining ticks of 0 as a hard refusal
-- (P0001), and apply_participant_item_ticks refused to shrink a Paid
-- claimant below the ticks they already held. The row stayed locked at
-- 1/2, 1/3, and 1/4 even when more people needed to share it.
--
-- Equal-split joins ignore that full-line check and ignore whether other
-- claimants are Paid. The guest's own seat is inserted or deleted, then
-- every claimant on that item is resized to an equal share of
-- 720720 ticks (or quantity * 720720). Unit steppers still claim whole
-- units and do not enter this path. Anonymous callers still cannot change
-- who paid the bill. recalculate_shared_bill is called with sync disabled.
--
-- Idempotent. Run this file in the Supabase SQL editor if it is not applied yet.

ALTER TABLE public.receipt_share_claims
  ADD COLUMN IF NOT EXISTS equal_split boolean NOT NULL DEFAULT false;

ALTER TABLE public.receipt_share_claims
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION public.rebalance_equal_share_item_ticks(
  p_receipt_id uuid,
  p_item_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_token text;
  v_item public.items%ROWTYPE;
  v_qty integer;
  v_total bigint;
  v_line bigint;
  v_count bigint := 0;
  v_base bigint := 0;
  v_rem bigint := 0;
  v_index bigint := 0;
  v_target bigint := 0;
  v_row record;
  v_guest text;
  v_prev_ticks bigint := 0;
  v_prev_pence bigint := 0;
  v_alloc bigint := 0;
BEGIN
  IF p_receipt_id IS NULL OR p_item_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM set_config('split.skip_share_sync', 'on', true);
  PERFORM set_config('split.equal_rebalance', 'on', true);

  SELECT r.share_token
  INTO v_token
  FROM public.receipts r
  WHERE r.id = p_receipt_id
    AND r.share_enabled IS TRUE
    AND public.share_token_is_usable(r.share_token);
  IF v_token IS NULL THEN
    PERFORM set_config('split.equal_rebalance', 'off', true);
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RETURN;
  END IF;
  PERFORM set_config('velor.share_token', v_token, true);

  SELECT * INTO v_item
  FROM public.items
  WHERE id = p_item_id
    AND receipt_id = p_receipt_id
  FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('split.equal_rebalance', 'off', true);
    PERFORM set_config('split.skip_share_sync', 'off', true);
    PERFORM set_config('velor.share_token', '', true);
    PERFORM set_config('velor.force_guest', '', true);
    RETURN;
  END IF;

  v_qty := GREATEST(COALESCE(v_item.quantity, 1), 1);
  v_total := CASE
    WHEN v_qty > 1 THEN v_qty::bigint * 720720::bigint
    ELSE 720720::bigint
  END;
  v_line := GREATEST(COALESCE(
    v_item.line_total_pence,
    ROUND(COALESCE(v_item.price, 0) * 100)::bigint * v_qty::bigint
  ), 0);

  UPDATE public.items
  SET total_ticks = v_total
  WHERE id = p_item_id
    AND receipt_id = p_receipt_id;

  UPDATE public.receipt_share_claims
  SET equal_split = true,
      claimed_twelfths = NULL
  WHERE receipt_id = p_receipt_id
    AND item_id = p_item_id;

  SELECT COUNT(*)::bigint
  INTO v_count
  FROM public.receipt_share_claims c
  WHERE c.receipt_id = p_receipt_id
    AND c.item_id = p_item_id;

  IF v_count > 0 THEN
    v_base := (v_total / v_count)::bigint;
    v_rem := (v_total % v_count)::bigint;
    FOR v_row IN
      SELECT
        c.participant_id,
        p.user_id,
        p.guest_session_id,
        p.display_name,
        COALESCE(p.is_host, false) AS is_host
      FROM public.receipt_share_claims c
      JOIN public.receipt_share_participants p ON p.id = c.participant_id
      WHERE c.receipt_id = p_receipt_id
        AND c.item_id = p_item_id
      ORDER BY c.created_at ASC, c.participant_id ASC
    LOOP
      v_index := v_index + 1;
      v_target := (v_base + CASE
        WHEN v_index <= v_rem THEN 1::bigint
        ELSE 0::bigint
      END)::bigint;
      v_guest := nullif(btrim(v_row.guest_session_id), '');
      IF v_guest IS NULL AND v_row.is_host IS NOT TRUE AND v_row.user_id IS NULL THEN
        v_guest := v_row.participant_id::text;
        UPDATE public.receipt_share_participants
        SET guest_session_id = v_guest
        WHERE id = v_row.participant_id
          AND guest_session_id IS NULL;
      END IF;
      PERFORM public.apply_participant_item_ticks(
        p_item_id::uuid,
        v_row.user_id::uuid,
        v_guest::text,
        v_row.display_name::text,
        COALESCE(v_row.is_host, false)::boolean,
        v_target::bigint,
        v_token::text
      );
    END LOOP;
  END IF;

  FOR v_row IN
    SELECT
      p.id AS participant_id,
      p.user_id,
      p.guest_session_id,
      p.display_name,
      COALESCE(p.is_host, false) AS is_host
    FROM public.receipt_share_participants p
    WHERE p.receipt_id = p_receipt_id
      AND NOT EXISTS (
        SELECT 1
        FROM public.receipt_share_claims c
        WHERE c.receipt_id = p.receipt_id
          AND c.item_id = p_item_id
          AND c.participant_id = p.id
      )
      AND EXISTS (
        SELECT 1
        FROM public.bill_item_claims b
        WHERE b.bill_id = p.receipt_id
          AND b.bill_item_id = p_item_id
          AND b.status IN ('claimed', 'paid')
          AND (
            (p.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id)
            OR (
              p.guest_session_id IS NULL
              AND p.user_id IS NOT NULL
              AND b.claimant_user_id = p.user_id
              AND nullif(btrim(b.guest_session_id), '') IS NULL
            )
          )
      )
  LOOP
    v_guest := nullif(btrim(v_row.guest_session_id), '');
    IF v_guest IS NULL AND v_row.is_host IS NOT TRUE AND v_row.user_id IS NULL THEN
      v_guest := v_row.participant_id::text;
      UPDATE public.receipt_share_participants
      SET guest_session_id = v_guest
      WHERE id = v_row.participant_id
        AND guest_session_id IS NULL;
    END IF;
    PERFORM public.apply_participant_item_ticks(
      p_item_id::uuid,
      v_row.user_id::uuid,
      v_guest::text,
      v_row.display_name::text,
      COALESCE(v_row.is_host, false)::boolean,
      0::bigint,
      v_token::text
    );
  END LOOP;

  v_prev_ticks := 0;
  v_prev_pence := 0;
  FOR v_row IN
    SELECT b.id, b.claimed_ticks
    FROM public.receipt_share_claims c
    JOIN public.receipt_share_participants p ON p.id = c.participant_id
    JOIN public.bill_item_claims b
      ON b.bill_item_id = p_item_id
     AND b.bill_id = p_receipt_id
     AND b.status IN ('claimed', 'paid')
     AND (
       (
         p.guest_session_id IS NOT NULL
         AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id
         AND p.user_id IS NULL
       )
       OR (
         p.user_id IS NOT NULL
         AND b.claimant_user_id = p.user_id
         AND nullif(btrim(b.guest_session_id), '') IS NULL
       )
     )
    WHERE c.receipt_id = p_receipt_id
      AND c.item_id = p_item_id
    ORDER BY c.created_at ASC, c.participant_id ASC, b.created_at ASC, b.id ASC
  LOOP
    v_alloc := public.ledger_allocate_claim_pence(
      v_line,
      v_total,
      v_prev_ticks,
      v_prev_pence,
      v_row.claimed_ticks::bigint
    );
    UPDATE public.bill_item_claims
    SET allocated_pence = GREATEST(COALESCE(v_alloc, 0), 0)
    WHERE id = v_row.id;
    v_prev_ticks := v_prev_ticks + v_row.claimed_ticks::bigint;
    v_prev_pence := v_prev_pence + GREATEST(COALESCE(v_alloc, 0), 0);
  END LOOP;

  UPDATE public.items i
  SET
    total_ticks = v_total,
    claimed_ticks = LEAST(
      v_total,
      COALESCE((
        SELECT SUM(c.claimed_ticks)
        FROM public.bill_item_claims c
        WHERE c.bill_item_id = i.id
          AND c.status IN ('claimed', 'paid')
      ), 0)
    )
  WHERE i.id = p_item_id
    AND i.receipt_id = p_receipt_id;

  PERFORM set_config('split.equal_rebalance', 'off', true);
  PERFORM set_config('split.skip_share_sync', 'off', true);
  PERFORM set_config('velor.share_token', '', true);
  PERFORM set_config('velor.force_guest', '', true);
END;
$fn$;

REVOKE ALL ON FUNCTION public.rebalance_equal_share_item_ticks(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.web_guest_equal_split(
  p_share_token text,
  p_participant_id uuid,
  p_item_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_receipt uuid;
  v_host uuid;
  v_seat public.receipt_share_participants%ROWTYPE;
  v_guest text;
BEGIN
  IF p_participant_id IS NULL OR p_item_id IS NULL OR NOT public.share_token_is_usable(p_share_token) THEN
    RAISE EXCEPTION 'invalid share token' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('split.skip_share_sync', 'on', true);

  SELECT r.id, r.host_id
  INTO v_receipt, v_host
  FROM public.receipts r
  WHERE r.share_token = p_share_token
    AND r.share_enabled IS TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RAISE EXCEPTION 'invalid share token' USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_seat
  FROM public.receipt_share_participants p
  WHERE p.id = p_participant_id
    AND p.receipt_id = v_receipt
  FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RAISE EXCEPTION 'invalid participant' USING ERRCODE = 'P0001';
  END IF;

  IF (v_seat.is_host IS TRUE OR v_seat.user_id IS NOT DISTINCT FROM v_host)
     AND auth.uid() IS DISTINCT FROM v_host THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RAISE EXCEPTION 'host items are confirmed by the host' USING ERRCODE = '42501';
  END IF;
  IF v_seat.is_paid IS TRUE AND auth.uid() IS DISTINCT FROM v_host THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RAISE EXCEPTION 'This share is already marked paid.' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1
  FROM public.items i
  WHERE i.id = p_item_id
    AND i.receipt_id = v_receipt
  FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;

  IF v_seat.user_id IS NULL AND v_seat.is_host IS NOT TRUE THEN
    v_guest := nullif(btrim(v_seat.guest_session_id), '');
    IF v_guest IS NULL THEN
      IF EXISTS (
        SELECT 1
        FROM public.receipt_share_participants taken
        WHERE taken.receipt_id = v_receipt
          AND taken.id <> v_seat.id
          AND taken.guest_session_id = v_seat.id::text
      ) THEN
        v_guest := gen_random_uuid()::text;
      ELSE
        v_guest := v_seat.id::text;
      END IF;
      UPDATE public.receipt_share_participants
      SET guest_session_id = v_guest
      WHERE id = v_seat.id
        AND receipt_id = v_receipt
        AND guest_session_id IS NULL;
    END IF;
  END IF;

  -- Joining does not look at remaining ticks or at whether someone else is Paid.
  IF EXISTS (
    SELECT 1
    FROM public.receipt_share_claims c
    WHERE c.receipt_id = v_receipt
      AND c.item_id = p_item_id
      AND c.participant_id = v_seat.id
  ) THEN
    DELETE FROM public.receipt_share_claims
    WHERE receipt_id = v_receipt
      AND item_id = p_item_id
      AND participant_id = v_seat.id;
  ELSE
    INSERT INTO public.receipt_share_claims (
      receipt_id, item_id, participant_id, claimed_twelfths, equal_split, projected_from_ledger
    ) VALUES (
      v_receipt, p_item_id, v_seat.id, NULL, true, true
    )
    ON CONFLICT (item_id, participant_id)
    DO UPDATE SET
      equal_split = true,
      claimed_twelfths = NULL,
      projected_from_ledger = true
    WHERE public.receipt_share_claims.item_id = EXCLUDED.item_id
      AND public.receipt_share_claims.participant_id = EXCLUDED.participant_id;
  END IF;

  UPDATE public.receipt_share_claims
  SET equal_split = true,
      claimed_twelfths = NULL
  WHERE receipt_id = v_receipt
    AND item_id = p_item_id;

  PERFORM public.rebalance_equal_share_item_ticks(v_receipt, p_item_id);
  PERFORM set_config('split.skip_share_sync', 'off', true);
END;
$fn$;

REVOKE ALL ON FUNCTION public.web_guest_equal_split(text, uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.claim_bill_item(
  p_bill_item_id uuid,
  p_requested_ticks bigint,
  p_claimant_display_name text,
  p_idempotency_key uuid,
  p_guest_session_id text DEFAULT NULL,
  p_on_behalf_of uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_token text := nullif(btrim(coalesce(current_setting('velor.share_token', true), '')), '');
  v_force text := nullif(btrim(coalesce(current_setting('velor.force_guest', true), '')), '');
  v_item public.items%ROWTYPE;
  v_receipt public.receipts%ROWTYPE;
  v_existing public.bill_item_claims%ROWTYPE;
  v_prev_pence bigint;
  v_allocated bigint;
  v_last_name text;
  v_inserted public.bill_item_claims%ROWTYPE;
  v_remaining bigint;
  v_claimant uuid;
  v_guest text;
  v_share_ok boolean := false;
  v_rebalance boolean := current_setting('split.skip_share_sync', true) = 'on';
BEGIN
  IF v_actor IS NULL AND v_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;
  IF p_requested_ticks IS NULL OR p_requested_ticks <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_TICKS');
  END IF;
  IF p_bill_item_id IS NULL OR p_idempotency_key IS NULL OR nullif(btrim(coalesce(p_claimant_display_name, '')), '') IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_TICKS');
  END IF;

  SELECT * INTO v_existing
  FROM public.bill_item_claims
  WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_actor IS NULL AND NOT EXISTS (
      SELECT 1
      FROM public.receipts r
      WHERE r.id = v_existing.bill_id
        AND r.share_enabled IS TRUE
        AND r.share_token = v_token
        AND public.share_token_is_usable(v_token)
    ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'claim_id', v_existing.id,
      'allocated_pence', v_existing.allocated_pence,
      'claimed_ticks', v_existing.claimed_ticks,
      'remaining_ticks', 0
    );
  END IF;

  SELECT * INTO v_item
  FROM public.items
  WHERE id = p_bill_item_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ITEM_NOT_FOUND');
  END IF;

  SELECT * INTO v_receipt
  FROM public.receipts
  WHERE id = v_item.receipt_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ITEM_NOT_FOUND');
  END IF;

  v_share_ok := v_token IS NOT NULL
    AND public.share_token_is_usable(v_token)
    AND v_receipt.share_enabled IS TRUE
    AND v_receipt.share_token = v_token;

  IF v_actor IS NULL AND NOT v_share_ok THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;
  IF v_actor IS NOT NULL
     AND v_receipt.host_id IS DISTINCT FROM v_actor
     AND (v_receipt.group_id IS NULL OR NOT public.is_group_member(v_receipt.group_id))
     AND NOT v_share_ok THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;
  IF v_receipt.status = 'settled' OR v_receipt.settled_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_PAID');
  END IF;

  IF v_item.quantity IS NULL OR v_item.quantity < 1 THEN
    v_item.quantity := 1;
  END IF;
  IF v_item.line_total_pence IS NULL OR (v_item.line_total_pence = 0 AND COALESCE(v_item.price, 0) > 0) THEN
    v_item.line_total_pence := ROUND(COALESCE(v_item.price, 0) * 100)::bigint * v_item.quantity;
  END IF;
  IF v_item.line_total_pence < 0 THEN
    v_item.line_total_pence := 0;
  END IF;
  IF v_item.split_mode IS NULL OR v_item.split_mode NOT IN ('single', 'units', 'table_shared', 'complimentary') THEN
    IF v_item.line_total_pence = 0 THEN
      v_item.split_mode := 'complimentary';
    ELSIF v_item.quantity > 1 THEN
      v_item.split_mode := 'units';
    ELSE
      v_item.split_mode := 'single';
    END IF;
  END IF;
  IF v_item.total_ticks IS NULL OR v_item.total_ticks <= 0 THEN
    IF v_item.split_mode = 'table_shared' THEN
      v_item.total_ticks := 720720;
    ELSIF v_item.quantity > 1 THEN
      v_item.total_ticks := v_item.quantity::bigint * 720720;
    ELSE
      v_item.total_ticks := 720720;
    END IF;
  END IF;
  IF v_item.claimed_ticks IS NULL OR v_item.claimed_ticks < 0 THEN
    v_item.claimed_ticks := 0;
  END IF;
  IF v_item.claimed_ticks > v_item.total_ticks THEN
    v_item.claimed_ticks := v_item.total_ticks;
  END IF;

  UPDATE public.items
  SET
    quantity = v_item.quantity,
    line_total_pence = v_item.line_total_pence,
    split_mode = v_item.split_mode,
    total_ticks = v_item.total_ticks,
    claimed_ticks = v_item.claimed_ticks
  WHERE id = v_item.id;

  -- Rebalance of somebody else: keep their user id, never the caller's.
  IF v_share_ok AND v_rebalance AND p_on_behalf_of IS NOT NULL
     AND public.ledger_rebalance_target_user(v_receipt.id, p_on_behalf_of) THEN
    v_claimant := p_on_behalf_of;
    v_guest := NULL;
  ELSIF v_share_ok AND v_force IS NOT NULL THEN
    v_claimant := NULL;
    v_guest := v_force;
  ELSIF v_actor IS NULL THEN
    v_guest := COALESCE(nullif(btrim(coalesce(p_guest_session_id, '')), ''), v_force);
    IF v_guest IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
    END IF;
    v_claimant := NULL;
  ELSE
    v_claimant := v_actor;
    v_guest := nullif(btrim(coalesce(p_guest_session_id, '')), '');
    IF p_on_behalf_of IS NOT NULL AND p_on_behalf_of IS DISTINCT FROM v_actor THEN
      IF v_receipt.host_id IS DISTINCT FROM v_actor THEN
        RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
      END IF;
      IF v_receipt.group_id IS NULL
         OR to_regclass('public.group_members') IS NULL
         OR NOT EXISTS (
           SELECT 1
           FROM public.group_members gm
           WHERE gm.group_id = v_receipt.group_id
             AND gm.user_id = p_on_behalf_of
         ) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
      END IF;
      v_claimant := p_on_behalf_of;
      v_guest := NULL;
    ELSIF p_on_behalf_of IS NOT NULL THEN
      v_guest := NULL;
    END IF;
  END IF;

  IF v_item.split_mode = 'complimentary' OR v_item.line_total_pence = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'COMPLIMENTARY_ITEM');
  END IF;

  v_remaining := v_item.total_ticks - v_item.claimed_ticks;
  -- An equal-split join is allowed when the line is already fully claimed.
  IF current_setting('split.equal_rebalance', true) IS DISTINCT FROM 'on'
     AND v_item.claimed_ticks + p_requested_ticks > v_item.total_ticks THEN
    SELECT c.claimant_display_name INTO v_last_name
    FROM public.bill_item_claims AS c
    WHERE c.bill_item_id = v_item.id
    ORDER BY c.created_at DESC
    LIMIT 1;
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'INSUFFICIENT_REMAINING',
      'remaining_ticks', GREATEST(v_remaining, 0),
      'total_ticks', v_item.total_ticks,
      'last_claimant_name', v_last_name
    );
  END IF;

  SELECT COALESCE(SUM(c.allocated_pence), 0) INTO v_prev_pence
  FROM public.bill_item_claims AS c
  WHERE c.bill_item_id = v_item.id
    AND c.status IN ('claimed', 'paid');

  v_allocated := public.ledger_allocate_claim_pence(
    v_item.line_total_pence,
    v_item.total_ticks,
    v_item.claimed_ticks,
    v_prev_pence,
    p_requested_ticks
  );

  INSERT INTO public.bill_item_claims (
    bill_id,
    bill_item_id,
    claimant_user_id,
    guest_session_id,
    claimant_display_name,
    claimed_ticks,
    allocated_pence,
    status,
    idempotency_key
  ) VALUES (
    v_item.receipt_id,
    v_item.id,
    v_claimant,
    v_guest,
    left(btrim(p_claimant_display_name), 80),
    p_requested_ticks,
    v_allocated,
    'claimed',
    p_idempotency_key
  )
  RETURNING * INTO v_inserted;

  UPDATE public.items
  SET claimed_ticks = claimed_ticks + p_requested_ticks
  WHERE id = v_item.id;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'claim_id', v_inserted.id,
    'allocated_pence', v_allocated,
    'claimed_ticks', p_requested_ticks,
    'remaining_ticks', v_item.total_ticks - v_item.claimed_ticks - p_requested_ticks
  );
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_existing
    FROM public.bill_item_claims
    WHERE idempotency_key = p_idempotency_key;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'CONFLICT', 'sqlstate', SQLSTATE);
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'claim_id', v_existing.id,
      'allocated_pence', v_existing.allocated_pence,
      'claimed_ticks', v_existing.claimed_ticks,
      'remaining_ticks', 0
    );
  WHEN OTHERS THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SYSTEM', 'sqlstate', SQLSTATE);
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_participant_item_ticks(
  p_item_id uuid,
  p_user_id uuid,
  p_guest_session_id text,
  p_display_name text,
  p_is_host boolean,
  p_target_ticks bigint,
  p_share_token text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_guest text := nullif(btrim(coalesce(p_guest_session_id, '')), '');
  v_target bigint := GREATEST(COALESCE(p_target_ticks, 0), 0);
  v_current bigint := 0;
  v_paid bigint := 0;
  v_claim record;
  v_result jsonb;
  v_key uuid;
  v_name text := left(COALESCE(nullif(btrim(coalesce(p_display_name, '')), ''), 'Guest'), 80);
  v_behalf uuid := NULL;
  v_as_user boolean := false;
  v_guest_ticks bigint := 0;
  v_user_ticks bigint := 0;
  v_bill uuid;
  v_status text;
  v_keep uuid;
BEGIN
  PERFORM set_config('velor.share_token', coalesce(p_share_token, ''), true);

  IF v_guest IS NOT NULL THEN
    SELECT COALESCE(SUM(c.claimed_ticks), 0)
    INTO v_guest_ticks
    FROM public.bill_item_claims c
    WHERE c.bill_item_id = p_item_id
      AND c.status IN ('claimed', 'paid')
      AND nullif(btrim(c.guest_session_id), '') = v_guest;
  END IF;
  IF p_user_id IS NOT NULL THEN
    SELECT COALESCE(SUM(c.claimed_ticks), 0)
    INTO v_user_ticks
    FROM public.bill_item_claims c
    WHERE c.bill_item_id = p_item_id
      AND c.status IN ('claimed', 'paid')
      AND c.claimant_user_id = p_user_id
      AND nullif(btrim(c.guest_session_id), '') IS NULL;
  END IF;

  -- Keep the identity that already holds this participant's ticks.
  -- A host or registered user stays a user. An anonymous guest stays a guest.
  IF p_is_host IS TRUE AND p_user_id IS NOT NULL THEN
    v_as_user := true;
  ELSIF v_user_ticks > 0 AND v_guest_ticks = 0 THEN
    v_as_user := true;
  ELSIF v_guest_ticks > 0 AND v_user_ticks = 0 THEN
    v_as_user := false;
  ELSIF p_user_id IS NOT NULL AND v_guest IS NULL THEN
    v_as_user := true;
  ELSIF v_guest IS NOT NULL THEN
    v_as_user := false;
  ELSIF p_user_id IS NOT NULL THEN
    v_as_user := true;
  ELSE
    RETURN;
  END IF;

  IF v_as_user THEN
    PERFORM set_config('velor.force_guest', '', true);
    v_behalf := p_user_id;
    v_guest := NULL;
  ELSE
    PERFORM set_config('velor.force_guest', v_guest, true);
    v_behalf := NULL;
  END IF;

  SELECT
    COALESCE(SUM(c.claimed_ticks) FILTER (WHERE c.status IN ('claimed', 'paid')), 0),
    COALESCE(SUM(c.claimed_ticks) FILTER (WHERE c.status = 'paid'), 0)
  INTO v_current, v_paid
  FROM public.bill_item_claims c
  WHERE c.bill_item_id = p_item_id
    AND (
      (NOT v_as_user AND v_guest IS NOT NULL AND nullif(btrim(c.guest_session_id), '') = v_guest)
      OR (
        v_as_user
        AND p_user_id IS NOT NULL
        AND c.claimant_user_id = p_user_id
        AND nullif(btrim(c.guest_session_id), '') IS NULL
      )
    );


  -- Equal rebalance sets the exact tick count, including below a Paid row.
  -- The participant stays Paid. This does not run for ordinary unit claims.
  IF current_setting('split.equal_rebalance', true) = 'on' THEN
    SELECT i.receipt_id INTO v_bill FROM public.items i WHERE i.id = p_item_id;
    v_status := 'claimed';
    IF v_as_user THEN
      SELECT c.status INTO v_status
      FROM public.bill_item_claims c
      WHERE c.bill_item_id = p_item_id
        AND c.status = 'paid'
        AND c.claimant_user_id = p_user_id
        AND nullif(btrim(c.guest_session_id), '') IS NULL
      LIMIT 1;
      IF NOT FOUND OR v_status IS NULL THEN
        v_status := 'claimed';
      END IF;
      IF v_target <= 0 THEN
        DELETE FROM public.bill_item_claims c
        WHERE c.bill_item_id = p_item_id
          AND c.claimant_user_id = p_user_id
          AND nullif(btrim(c.guest_session_id), '') IS NULL;
      ELSE
        SELECT c.id INTO v_keep
        FROM public.bill_item_claims c
        WHERE c.bill_item_id = p_item_id
          AND c.claimant_user_id = p_user_id
          AND nullif(btrim(c.guest_session_id), '') IS NULL
        ORDER BY (c.status = 'paid') DESC, c.created_at, c.id
        LIMIT 1;
        IF v_keep IS NULL THEN
          INSERT INTO public.bill_item_claims (
            bill_id, bill_item_id, claimant_user_id, guest_session_id,
            claimant_display_name, claimed_ticks, allocated_pence, status, idempotency_key
          ) VALUES (
            v_bill, p_item_id, p_user_id, NULL,
            v_name, v_target::bigint, 0, v_status, gen_random_uuid()
          );
        ELSE
          UPDATE public.bill_item_claims
          SET claimed_ticks = v_target::bigint,
              status = v_status,
              claimant_display_name = v_name
          WHERE id = v_keep;
          DELETE FROM public.bill_item_claims c
          WHERE c.bill_item_id = p_item_id
            AND c.claimant_user_id = p_user_id
            AND nullif(btrim(c.guest_session_id), '') IS NULL
            AND c.id IS DISTINCT FROM v_keep;
        END IF;
      END IF;
    ELSE
      SELECT c.status INTO v_status
      FROM public.bill_item_claims c
      WHERE c.bill_item_id = p_item_id
        AND c.status = 'paid'
        AND nullif(btrim(c.guest_session_id), '') = v_guest
      LIMIT 1;
      IF NOT FOUND OR v_status IS NULL THEN
        v_status := 'claimed';
      END IF;
      IF v_target <= 0 THEN
        DELETE FROM public.bill_item_claims c
        WHERE c.bill_item_id = p_item_id
          AND nullif(btrim(c.guest_session_id), '') = v_guest;
      ELSE
        SELECT c.id INTO v_keep
        FROM public.bill_item_claims c
        WHERE c.bill_item_id = p_item_id
          AND nullif(btrim(c.guest_session_id), '') = v_guest
        ORDER BY (c.status = 'paid') DESC, c.created_at, c.id
        LIMIT 1;
        IF v_keep IS NULL THEN
          INSERT INTO public.bill_item_claims (
            bill_id, bill_item_id, claimant_user_id, guest_session_id,
            claimant_display_name, claimed_ticks, allocated_pence, status, idempotency_key
          ) VALUES (
            v_bill, p_item_id, NULL, v_guest,
            v_name, v_target::bigint, 0, v_status, gen_random_uuid()
          );
        ELSE
          UPDATE public.bill_item_claims
          SET claimed_ticks = v_target::bigint,
              status = v_status,
              claimant_display_name = v_name
          WHERE id = v_keep;
          DELETE FROM public.bill_item_claims c
          WHERE c.bill_item_id = p_item_id
            AND nullif(btrim(c.guest_session_id), '') = v_guest
            AND c.id IS DISTINCT FROM v_keep;
        END IF;
      END IF;
    END IF;

    UPDATE public.items i
    SET claimed_ticks = LEAST(
      GREATEST(COALESCE(i.total_ticks, 0), 0),
      COALESCE((
        SELECT SUM(c.claimed_ticks)
        FROM public.bill_item_claims c
        WHERE c.bill_item_id = i.id
          AND c.status IN ('claimed', 'paid')
      ), 0)
    )
    WHERE i.id = p_item_id;
    RETURN;
  END IF;

  IF v_target < v_paid THEN
    v_target := v_paid;
  END IF;
  IF v_target = v_current THEN
    RETURN;
  END IF;

  IF v_target < v_current THEN
    FOR v_claim IN
      SELECT c.id, c.claimed_ticks
      FROM public.bill_item_claims c
      WHERE c.bill_item_id = p_item_id
        AND c.status = 'claimed'
        AND (
          (NOT v_as_user AND v_guest IS NOT NULL AND nullif(btrim(c.guest_session_id), '') = v_guest)
          OR (
            v_as_user
            AND p_user_id IS NOT NULL
            AND c.claimant_user_id = p_user_id
            AND nullif(btrim(c.guest_session_id), '') IS NULL
          )
        )
      ORDER BY c.created_at DESC, c.id DESC
    LOOP
      EXIT WHEN v_current <= v_target;
      v_result := public.release_bill_item_claim(v_claim.id);
      IF COALESCE(v_result->>'ok', '') <> 'true' THEN
        RAISE EXCEPTION 'release failed' USING ERRCODE = '22023';
      END IF;
      v_current := GREATEST(0, v_current - v_claim.claimed_ticks);
    END LOOP;
  END IF;

  IF v_current < v_target THEN
    v_key := gen_random_uuid();
    v_result := public.claim_bill_item(
      p_item_id,
      v_target - v_current,
      v_name,
      v_key,
      CASE WHEN v_as_user THEN NULL ELSE v_guest END,
      v_behalf
    );
    IF COALESCE(v_result->>'ok', '') <> 'true' THEN
      RAISE EXCEPTION 'claim failed' USING ERRCODE = '22023';
    END IF;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.rebalance_share_item_ticks(
  p_receipt_id uuid,
  p_item_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_token text;
  v_item public.items%ROWTYPE;
  v_count integer := 0;
  v_legacy boolean := false;
  v_row record;
  v_guest text;
BEGIN
  IF p_receipt_id IS NULL OR p_item_id IS NULL OR to_regclass('public.receipt_share_claims') IS NULL THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.receipt_share_claims c
    WHERE c.receipt_id = p_receipt_id
      AND c.item_id = p_item_id
      AND c.equal_split IS TRUE
  ) THEN
    PERFORM public.rebalance_equal_share_item_ticks(p_receipt_id, p_item_id);
    RETURN;
  END IF;

  PERFORM set_config('split.skip_share_sync', 'on', true);

  SELECT r.share_token
  INTO v_token
  FROM public.receipts r
  WHERE r.id = p_receipt_id
    AND r.share_enabled IS TRUE
    AND public.share_token_is_usable(r.share_token);
  IF v_token IS NULL THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RETURN;
  END IF;
  PERFORM set_config('velor.share_token', v_token, true);

  SELECT * INTO v_item
  FROM public.items
  WHERE id = p_item_id
    AND receipt_id = p_receipt_id
  FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    PERFORM set_config('velor.share_token', '', true);
    PERFORM set_config('velor.force_guest', '', true);
    RETURN;
  END IF;

  IF v_item.total_ticks IS NULL OR v_item.total_ticks <= 0 THEN
    v_item.total_ticks := CASE
      WHEN COALESCE(v_item.quantity, 1) > 1 THEN v_item.quantity::bigint * 720720
      ELSE 720720
    END;
  END IF;

  SELECT COUNT(*)::integer, COALESCE(BOOL_AND(c.claimed_twelfths IS NULL), false)
  INTO v_count, v_legacy
  FROM public.receipt_share_claims c
  WHERE c.receipt_id = p_receipt_id
    AND c.item_id = p_item_id;

  FOR v_row IN
    WITH share_rows AS (
      SELECT
        c.participant_id,
        CASE
          WHEN c.claimed_twelfths IS NOT NULL THEN
            GREATEST(c.claimed_twelfths, 0)::bigint * 720720 / 12
          WHEN COALESCE(held.ticks, 0) > 0 THEN
            LEAST(v_item.total_ticks, held.ticks)
          ELSE LEAST(
            720720::bigint,
            (GREATEST(0, v_item.total_ticks - e.explicit_sum) / GREATEST(e.null_count, 1))
            + CASE
                WHEN ROW_NUMBER() OVER (
                  PARTITION BY (c.claimed_twelfths IS NULL)
                  ORDER BY c.participant_id
                ) <= (GREATEST(0, v_item.total_ticks - e.explicit_sum) % GREATEST(e.null_count, 1))
                THEN 1::bigint
                ELSE 0::bigint
              END
          )
        END::bigint AS target_ticks
      FROM public.receipt_share_claims c
      CROSS JOIN (
        SELECT
          COALESCE(SUM(GREATEST(claimed_twelfths, 0)) FILTER (WHERE claimed_twelfths IS NOT NULL), 0)::bigint * 720720 / 12 AS explicit_sum,
          COUNT(*) FILTER (WHERE claimed_twelfths IS NULL)::integer AS null_count
        FROM public.receipt_share_claims
        WHERE receipt_id = p_receipt_id
          AND item_id = p_item_id
      ) e
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(b.claimed_ticks), 0) AS ticks
        FROM public.bill_item_claims b
        JOIN public.receipt_share_participants hp ON hp.id = c.participant_id
        WHERE b.bill_item_id = p_item_id
          AND b.status IN ('claimed', 'paid')
          AND (
            (hp.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = hp.guest_session_id)
            OR (
              hp.guest_session_id IS NULL
              AND hp.user_id IS NOT NULL
              AND b.claimant_user_id = hp.user_id
              AND nullif(btrim(b.guest_session_id), '') IS NULL
            )
          )
      ) held ON true
      WHERE c.receipt_id = p_receipt_id
        AND c.item_id = p_item_id
    ),
    cleared AS (
      SELECT p.id AS participant_id, 0::bigint AS target_ticks
      FROM public.receipt_share_participants p
      WHERE p.receipt_id = p_receipt_id
        AND NOT EXISTS (
          SELECT 1
          FROM public.receipt_share_claims c
          WHERE c.receipt_id = p.receipt_id
            AND c.item_id = p_item_id
            AND c.participant_id = p.id
        )
        AND EXISTS (
          SELECT 1
          FROM public.bill_item_claims b
          WHERE b.bill_id = p.receipt_id
            AND b.bill_item_id = p_item_id
            AND b.status IN ('claimed', 'paid')
            AND (
              (p.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id)
              OR (
                p.guest_session_id IS NULL
                AND p.user_id IS NOT NULL
                AND b.claimant_user_id = p.user_id
                AND nullif(btrim(b.guest_session_id), '') IS NULL
              )
            )
        )
    ),
    planned AS (
      SELECT participant_id, target_ticks FROM share_rows
      UNION ALL
      SELECT participant_id, target_ticks FROM cleared
    )
    SELECT
      planned.participant_id,
      planned.target_ticks,
      p.user_id,
      COALESCE(p.guest_session_id, CASE WHEN p.is_guest IS TRUE THEN p.id::text ELSE NULL END) AS guest_session_id,
      p.display_name,
      COALESCE(p.is_host, false) AS is_host,
      COALESCE((
        SELECT SUM(b.claimed_ticks)
        FROM public.bill_item_claims b
        WHERE b.bill_item_id = p_item_id
          AND b.status IN ('claimed', 'paid')
          AND (
            (p.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id)
            OR (
              p.guest_session_id IS NULL
              AND p.user_id IS NOT NULL
              AND b.claimant_user_id = p.user_id
              AND nullif(btrim(b.guest_session_id), '') IS NULL
            )
          )
      ), 0) AS current_ticks
    FROM planned
    JOIN public.receipt_share_participants p ON p.id = planned.participant_id
    ORDER BY (planned.target_ticks - COALESCE((
      SELECT SUM(b.claimed_ticks)
      FROM public.bill_item_claims b
      WHERE b.bill_item_id = p_item_id
        AND b.status IN ('claimed', 'paid')
        AND (
          (p.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id)
          OR (
            p.guest_session_id IS NULL
            AND p.user_id IS NOT NULL
            AND b.claimant_user_id = p.user_id
            AND nullif(btrim(b.guest_session_id), '') IS NULL
          )
        )
    ), 0)), planned.participant_id
  LOOP
    v_guest := v_row.guest_session_id;
    IF v_guest IS NULL AND v_row.is_host IS NOT TRUE AND v_row.user_id IS NULL THEN
      v_guest := v_row.participant_id::text;
      UPDATE public.receipt_share_participants
      SET guest_session_id = v_guest
      WHERE id = v_row.participant_id
        AND guest_session_id IS NULL;
    END IF;
    PERFORM public.apply_participant_item_ticks(
      p_item_id::uuid,
      v_row.user_id::uuid,
      v_guest::text,
      v_row.display_name::text,
      COALESCE(v_row.is_host, false)::boolean,
      v_row.target_ticks::bigint,
      v_token::text
    );
  END LOOP;

  PERFORM set_config('split.skip_share_sync', 'off', true);
  PERFORM set_config('velor.share_token', '', true);
  PERFORM set_config('velor.force_guest', '', true);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.update_shared_bill_claim(
  p_share_token text,
  p_action text,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_id uuid;
  v_host uuid;
  v_payload jsonb;
  v_item uuid;
  v_participant uuid;
  v_name text;
  v_paid boolean;
  v_item_text text;
  v_participant_text text;
  v_session text;
  v_twelfths integer;
  v_requested integer;
  v_capacity integer;
  v_taken integer;
  v_party integer;
  v_mode text;
BEGIN
  IF NOT public.share_token_is_usable(p_share_token) THEN
    RAISE EXCEPTION 'invalid share token' USING ERRCODE = '22023';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('toggle_item_claim', 'set_paid_status', 'set_service_claim', 'set_service_table') THEN
    RAISE EXCEPTION 'unsupported action' USING ERRCODE = '22023';
  END IF;

  v_payload := COALESCE(p_payload, '{}'::jsonb);

  SELECT r.id, r.host_id
  INTO v_id, v_host
  FROM public.receipts r
  WHERE r.share_token = p_share_token
    AND r.share_enabled = true
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM public.seed_share_participants(v_id);

  IF p_action = 'set_service_table' THEN
    IF auth.uid() IS DISTINCT FROM v_host THEN
      RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
    END IF;
    IF jsonb_typeof(v_payload->'party_size') IS DISTINCT FROM 'number'
      OR (v_payload->>'party_size') !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'invalid party size' USING ERRCODE = '22023';
    END IF;
    v_party := (v_payload->>'party_size')::integer;
    IF v_party < 1 OR v_party > 50 THEN
      RAISE EXCEPTION 'invalid party size' USING ERRCODE = '22023';
    END IF;
    UPDATE public.receipts
    SET service_party_size = v_party,
        service_assignment = 'equal',
        service_split_mode = 'equal',
        service_claimed_by = NULL,
        service_claim_key = NULL
    WHERE id = v_id;
    PERFORM public.recalculate_shared_bill(v_id);
    RETURN public.get_shared_bill(p_share_token);
  END IF;

  IF p_action = 'set_service_claim' THEN
    SELECT COALESCE(r.service_assignment, 'proportional')
    INTO v_mode
    FROM public.receipts r
    WHERE r.id = v_id;
    IF v_mode IS DISTINCT FROM 'claim' THEN
      RAISE EXCEPTION 'service is not claimed individually' USING ERRCODE = '22023';
    END IF;
    v_participant_text := v_payload->>'participant_id';
    IF v_participant_text IS NULL OR v_participant_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      UPDATE public.receipts
      SET service_claimed_by = NULL,
          service_claim_key = NULL
      WHERE id = v_id;
      PERFORM public.recalculate_shared_bill(v_id);
      RETURN public.get_shared_bill(p_share_token);
    END IF;
    v_participant := v_participant_text::uuid;
    PERFORM 1
    FROM public.receipt_share_participants p
    WHERE p.id = v_participant
      AND p.receipt_id = v_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
    END IF;
    UPDATE public.receipts
    SET service_claimed_by = v_participant,
        service_claim_key = (
          SELECT CASE
            WHEN p.guest_session_id IS NOT NULL THEN 'guest:' || p.guest_session_id
            WHEN p.user_id IS NOT NULL THEN p.user_id::text
            ELSE p.id::text
          END
          FROM public.receipt_share_participants p
          WHERE p.id = v_participant
            AND p.receipt_id = v_id
        ),
        service_party_size = NULL
    WHERE id = v_id;
    PERFORM public.recalculate_shared_bill(v_id);
    RETURN public.get_shared_bill(p_share_token);
  END IF;

  IF p_action = 'set_paid_status' AND auth.uid() IS DISTINCT FROM v_host THEN
    v_participant_text := v_payload->>'participant_id';
    IF v_participant_text IS NULL OR v_participant_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
    END IF;
    v_participant := v_participant_text::uuid;
    IF jsonb_typeof(v_payload->'is_paid') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'is_paid must be true or false' USING ERRCODE = '22023';
    END IF;
    v_paid := (v_payload->>'is_paid')::boolean;

    IF EXISTS (
      SELECT 1
      FROM public.receipt_share_participants p
      WHERE p.id = v_participant
        AND p.receipt_id = v_id
        AND (p.is_host IS TRUE OR p.user_id IS NOT DISTINCT FROM v_host)
    ) THEN
      RAISE EXCEPTION 'host items are confirmed by the host' USING ERRCODE = '42501';
    END IF;

    UPDATE public.receipt_share_participants AS seat
    SET guest_session_id = CASE
      WHEN EXISTS (
        SELECT 1
        FROM public.receipt_share_participants AS taken
        WHERE taken.receipt_id = seat.receipt_id
          AND taken.id <> seat.id
          AND taken.guest_session_id = seat.id::text
      ) THEN gen_random_uuid()::text
      ELSE seat.id::text
    END
    WHERE seat.id = v_participant
      AND seat.receipt_id = v_id
      AND seat.is_guest IS TRUE
      AND seat.user_id IS NULL
      AND seat.is_host IS NOT TRUE
      AND seat.guest_session_id IS NULL;

    UPDATE public.receipt_share_participants
    SET is_paid = v_paid,
        paid_at = CASE WHEN v_paid THEN now() ELSE NULL END
    WHERE id = v_participant
      AND receipt_id = v_id
      AND is_host IS NOT TRUE
      AND user_id IS DISTINCT FROM v_host
      AND is_paid IS DISTINCT FROM v_paid;

    IF NOT FOUND THEN
      IF EXISTS (
        SELECT 1
        FROM public.receipt_share_participants p
        WHERE p.id = v_participant
          AND p.receipt_id = v_id
          AND p.is_host IS NOT TRUE
          AND p.user_id IS DISTINCT FROM v_host
          AND p.is_paid = v_paid
      ) THEN
        RETURN public.get_shared_bill(p_share_token);
      END IF;
      RAISE EXCEPTION 'invalid participant' USING ERRCODE = 'P0001';
    END IF;

    RETURN public.get_shared_bill(p_share_token);
  END IF;

  IF p_action = 'set_paid_status' THEN
    v_participant_text := v_payload->>'participant_id';
    IF v_participant_text IS NULL OR v_participant_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
    END IF;
    v_participant := v_participant_text::uuid;
    IF jsonb_typeof(v_payload->'is_paid') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'is_paid must be true or false' USING ERRCODE = '22023';
    END IF;
    v_paid := (v_payload->>'is_paid')::boolean;

    IF EXISTS (
      SELECT 1
      FROM public.receipt_share_participants p
      WHERE p.id = v_participant
        AND p.receipt_id = v_id
        AND (p.is_host OR p.user_id IS NOT DISTINCT FROM v_host)
    ) THEN
      RAISE EXCEPTION 'host share is already settled' USING ERRCODE = '22023';
    END IF;

    UPDATE public.receipt_share_participants
    SET is_paid = v_paid,
        paid_at = CASE WHEN v_paid THEN now() ELSE NULL END
    WHERE id = v_participant
      AND receipt_id = v_id
      AND is_host = false
      AND user_id IS DISTINCT FROM v_host
      AND is_paid IS DISTINCT FROM v_paid;

    IF NOT FOUND THEN
      IF EXISTS (
        SELECT 1
        FROM public.receipt_share_participants p
        WHERE p.id = v_participant
          AND p.receipt_id = v_id
          AND p.is_host = false
          AND p.user_id IS DISTINCT FROM v_host
          AND p.is_paid = v_paid
      ) THEN
        RETURN public.get_shared_bill(p_share_token);
      END IF;
      RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
    END IF;

    RETURN public.get_shared_bill(p_share_token);
  END IF;

  v_item_text := v_payload->>'item_id';
  v_participant_text := v_payload->>'participant_id';
  v_session := nullif(btrim(coalesce(v_payload->>'guest_session_id', '')), '');
  IF v_session IS NOT NULL AND v_session !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_session := NULL;
  END IF;

  IF v_item_text IS NOT NULL AND v_item_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;
  IF v_participant_text IS NOT NULL AND v_participant_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    IF v_session IS NULL THEN
      RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
    END IF;
    v_participant_text := NULL;
  END IF;

  v_item := CASE WHEN v_item_text IS NULL THEN NULL ELSE v_item_text::uuid END;
  v_participant := CASE WHEN v_participant_text IS NULL THEN NULL ELSE v_participant_text::uuid END;

  IF v_participant IS NULL AND v_session IS NOT NULL THEN
    SELECT p.id
    INTO v_participant
    FROM public.receipt_share_participants p
    WHERE p.receipt_id = v_id
      AND p.guest_session_id = v_session
    LIMIT 1;
  END IF;

  IF v_participant IS NULL THEN
    IF v_payload->>'display_name' IS NULL THEN
      RAISE EXCEPTION 'Choose who is claiming' USING ERRCODE = '22023';
    END IF;
    v_name := public.require_share_guest_name(v_payload->>'display_name');
    IF v_session IS NULL THEN
      SELECT p.id
      INTO v_participant
      FROM public.receipt_share_participants p
      WHERE p.receipt_id = v_id
        AND p.is_guest = true
        AND lower(p.display_name) = lower(v_name)
      ORDER BY p.created_at, p.id
      LIMIT 1;
    END IF;

    IF v_participant IS NULL THEN
      IF v_session IS NULL THEN
        INSERT INTO public.receipt_share_participants (receipt_id, user_id, display_name, is_guest, is_host)
        VALUES (v_id, NULL, v_name, true, false)
        RETURNING id INTO v_participant;
        UPDATE public.receipt_share_participants
        SET guest_session_id = id::text
        WHERE id = v_participant
          AND receipt_id = v_id
          AND guest_session_id IS NULL;
      ELSE
        INSERT INTO public.receipt_share_participants (
          receipt_id, user_id, display_name, is_guest, is_host, guest_session_id
        ) VALUES (
          v_id, NULL, v_name, true, false, v_session
        )
        ON CONFLICT (receipt_id, guest_session_id) WHERE guest_session_id IS NOT NULL
        DO UPDATE SET display_name = EXCLUDED.display_name
        WHERE public.receipt_share_participants.receipt_id = EXCLUDED.receipt_id
          AND public.receipt_share_participants.guest_session_id = EXCLUDED.guest_session_id
          AND public.receipt_share_participants.display_name IS DISTINCT FROM EXCLUDED.display_name
        RETURNING id INTO v_participant;
        IF v_participant IS NULL THEN
          SELECT p.id
          INTO v_participant
          FROM public.receipt_share_participants p
          WHERE p.receipt_id = v_id
            AND p.guest_session_id = v_session;
        END IF;
      END IF;
    END IF;
  ELSE
    PERFORM 1
    FROM public.receipt_share_participants p
    WHERE p.id = v_participant
      AND p.receipt_id = v_id;
    IF NOT FOUND THEN
      v_participant := NULL;
      IF v_session IS NOT NULL THEN
        SELECT p.id
        INTO v_participant
        FROM public.receipt_share_participants p
        WHERE p.receipt_id = v_id
          AND p.guest_session_id = v_session
        LIMIT 1;
      END IF;
      IF v_participant IS NULL THEN
        RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  IF v_item IS NULL THEN
    RETURN public.get_shared_bill(p_share_token);
  END IF;

  PERFORM 1
  FROM public.items i
  WHERE i.id = v_item
    AND i.receipt_id = v_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;

  -- Equal split joins a full line and a line another Paid person already holds.
  -- Sync stays off so an anonymous guest does not rewrite group balance rows.
  IF COALESCE(v_payload->>'equal_split', '') = 'true' THEN
    PERFORM public.web_guest_equal_split(p_share_token, v_participant, v_item);
    PERFORM public.recalculate_shared_bill(v_id, false);
    RETURN public.get_shared_bill(p_share_token);
  END IF;

  -- Anonymous and non-host callers claim only the selected unpaid seat.
  -- A missing or mismatched guest_session_id is not a 22023. The seat's own
  -- session is created here when localStorage never stored the backfill.
  IF auth.uid() IS DISTINCT FROM v_host THEN
    IF v_payload ? 'claimed_twelfths' THEN
      IF jsonb_typeof(v_payload->'claimed_twelfths') IS DISTINCT FROM 'number'
        OR (v_payload->>'claimed_twelfths') !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
      END IF;
      v_twelfths := (v_payload->>'claimed_twelfths')::integer;
      IF v_twelfths < 0 OR v_twelfths > 2400 THEN
        RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
      END IF;
    ELSIF EXISTS (
      SELECT 1
      FROM public.receipt_share_claims c
      WHERE c.item_id = v_item
        AND c.participant_id = v_participant
        AND c.receipt_id = v_id
    ) THEN
      v_twelfths := 0;
    ELSE
      v_twelfths := 12;
    END IF;
    PERFORM public.web_guest_claim_seat(p_share_token, v_participant, v_item, v_twelfths);
    PERFORM public.recalculate_shared_bill(v_id, false);
    RETURN public.get_shared_bill(p_share_token);
  END IF;

  IF v_payload ? 'claimed_twelfths' THEN
    IF jsonb_typeof(v_payload->'claimed_twelfths') IS DISTINCT FROM 'number'
      OR (v_payload->>'claimed_twelfths') !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
    END IF;
    v_twelfths := (v_payload->>'claimed_twelfths')::integer;
    v_requested := v_twelfths;
    SELECT GREATEST(COALESCE(i.quantity, 1), 1) * 12
    INTO v_capacity
    FROM public.items i
    WHERE i.id = v_item
      AND i.receipt_id = v_id;
    -- NULL is one unit. Counting it as the whole line rejected every new guest.
    SELECT COALESCE(SUM(
      CASE
        WHEN c.participant_id = v_participant THEN 0
        WHEN c.claimed_twelfths IS NULL THEN LEAST(12, v_capacity)
        ELSE LEAST(GREATEST(c.claimed_twelfths, 0), v_capacity)
      END
    ), 0)
    INTO v_taken
    FROM public.receipt_share_claims c
    WHERE c.item_id = v_item
      AND c.receipt_id = v_id;
    IF v_twelfths < 0 OR v_twelfths > 2400 THEN
      RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
    END IF;
    IF v_taken + v_twelfths > v_capacity THEN
      v_twelfths := GREATEST(0, v_capacity - v_taken);
    END IF;
    IF v_requested > 0 AND v_twelfths = 0 THEN
      RETURN public.get_shared_bill(p_share_token);
    END IF;
    IF v_twelfths = 0 THEN
      DELETE FROM public.receipt_share_claims
      WHERE item_id = v_item
        AND participant_id = v_participant
        AND receipt_id = v_id;
    ELSE
      INSERT INTO public.receipt_share_claims (
        receipt_id, item_id, participant_id, claimed_twelfths, projected_from_ledger
      ) VALUES (
        v_id, v_item, v_participant, v_twelfths, true
      )
      ON CONFLICT (item_id, participant_id)
      DO UPDATE SET
        claimed_twelfths = EXCLUDED.claimed_twelfths,
        projected_from_ledger = true
      WHERE public.receipt_share_claims.item_id = EXCLUDED.item_id
        AND public.receipt_share_claims.participant_id = EXCLUDED.participant_id;
    END IF;
    PERFORM public.mirror_share_twelfths_to_ledger(v_id, v_item, v_participant, v_twelfths);
    PERFORM public.recalculate_shared_bill(v_id);
    RETURN public.get_shared_bill(p_share_token);
  END IF;

  IF v_participant_text IS NULL THEN
    INSERT INTO public.receipt_share_claims (receipt_id, item_id, participant_id)
    VALUES (v_id, v_item, v_participant)
    ON CONFLICT (item_id, participant_id) DO NOTHING;
  ELSIF EXISTS (
    SELECT 1
    FROM public.receipt_share_claims c
    WHERE c.item_id = v_item
      AND c.participant_id = v_participant
  ) THEN
    DELETE FROM public.receipt_share_claims
    WHERE item_id = v_item
      AND participant_id = v_participant
      AND receipt_id = v_id;
  ELSE
    INSERT INTO public.receipt_share_claims (receipt_id, item_id, participant_id)
    VALUES (v_id, v_item, v_participant);
  END IF;

  PERFORM public.recalculate_shared_bill(v_id);
  RETURN public.get_shared_bill(p_share_token);
END;
$fn$;

REVOKE ALL ON FUNCTION public.rebalance_share_item_ticks(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_participant_item_ticks(uuid, uuid, text, text, boolean, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_bill_item(uuid, bigint, text, uuid, text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_shared_bill_claim(text, text, jsonb) TO anon, authenticated;
