-- Build 19: one integer ledger for the app and the web guest link.
--
-- Additive. Existing claim_bill_item / release_bill_item_claim signatures stay.
-- A share token is read from the transaction (velor.share_token) so the guest
-- page can call those same RPCs without a new overload. get_receipt_ledger_summary
-- is the only total the app and the web guest page should display.

CREATE OR REPLACE FUNCTION public.ledger_walk_pot(
  p_pot bigint,
  p_weights jsonb,
  p_mode text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_total bigint := 0;
  v_prev_w bigint := 0;
  v_prev_a bigint := 0;
  v_part bigint;
  v_elem jsonb;
  v_rec record;
  v_out jsonb := '{}'::jsonb;
BEGIN
  IF COALESCE(p_pot, 0) = 0 THEN
    RETURN '{}'::jsonb;
  END IF;

  SELECT COALESCE(SUM((elem->>'weight')::bigint), 0)
  INTO v_total
  FROM jsonb_array_elements(COALESCE(p_weights, '[]'::jsonb)) elem;

  IF v_total <= 0 THEN
    RETURN jsonb_build_object('__unallocated', p_pot);
  END IF;

  FOR v_rec IN
    SELECT value FROM jsonb_array_elements(p_weights)
  LOOP
    v_elem := v_rec.value;
    v_part := public.ledger_allocate_adjustment_pence(
      p_pot,
      v_total,
      v_prev_w,
      v_prev_a,
      COALESCE((v_elem->>'weight')::bigint, 0)
    );
    v_out := v_out || jsonb_build_object(v_elem->>'id', v_part);
    v_prev_w := v_prev_w + COALESCE((v_elem->>'weight')::bigint, 0);
    v_prev_a := v_prev_a + COALESCE(v_part, 0);
  END LOOP;

  RETURN v_out;
END;
$$;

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

  IF v_share_ok AND v_force IS NOT NULL THEN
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
  IF v_item.claimed_ticks + p_requested_ticks > v_item.total_ticks THEN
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

CREATE OR REPLACE FUNCTION public.release_bill_item_claim(p_claim_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_token text := nullif(btrim(coalesce(current_setting('velor.share_token', true), '')), '');
  v_force text := nullif(btrim(coalesce(current_setting('velor.force_guest', true), '')), '');
  v_item_id uuid;
  v_item public.items%ROWTYPE;
  v_claim public.bill_item_claims%ROWTYPE;
  v_host uuid;
  v_share_ok boolean := false;
BEGIN
  IF p_claim_id IS NULL OR (v_actor IS NULL AND v_token IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;

  SELECT bill_item_id INTO v_item_id
  FROM public.bill_item_claims
  WHERE id = p_claim_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ITEM_NOT_FOUND');
  END IF;

  SELECT * INTO v_item
  FROM public.items
  WHERE id = v_item_id
  FOR UPDATE;

  SELECT * INTO v_claim
  FROM public.bill_item_claims
  WHERE id = p_claim_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ITEM_NOT_FOUND');
  END IF;

  SELECT host_id INTO v_host FROM public.receipts WHERE id = v_claim.bill_id;
  v_share_ok := v_token IS NOT NULL
    AND public.share_token_is_usable(v_token)
    AND EXISTS (
      SELECT 1
      FROM public.receipts r
      WHERE r.id = v_claim.bill_id
        AND r.share_enabled IS TRUE
        AND r.share_token = v_token
    );

  IF v_share_ok AND v_force IS NOT NULL AND v_force = nullif(btrim(v_claim.guest_session_id), '') THEN
    NULL;
  ELSIF v_actor IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  ELSIF v_claim.claimant_user_id IS DISTINCT FROM v_actor AND v_host IS DISTINCT FROM v_actor THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;
  IF v_claim.status = 'paid' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_PAID');
  END IF;

  DELETE FROM public.bill_item_claims WHERE id = v_claim.id;
  UPDATE public.items
  SET claimed_ticks = GREATEST(0, claimed_ticks - v_claim.claimed_ticks)
  WHERE id = v_item.id;

  RETURN jsonb_build_object('ok', true, 'code', 'RELEASED', 'claim_id', v_claim.id);
EXCEPTION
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
BEGIN
  PERFORM set_config('velor.share_token', coalesce(p_share_token, ''), true);
  IF v_guest IS NOT NULL AND p_is_host IS NOT TRUE THEN
    PERFORM set_config('velor.force_guest', v_guest, true);
  ELSE
    PERFORM set_config('velor.force_guest', '', true);
  END IF;

  SELECT
    COALESCE(SUM(c.claimed_ticks) FILTER (WHERE c.status IN ('claimed', 'paid')), 0),
    COALESCE(SUM(c.claimed_ticks) FILTER (WHERE c.status = 'paid'), 0)
  INTO v_current, v_paid
  FROM public.bill_item_claims c
  WHERE c.bill_item_id = p_item_id
    AND (
      (v_guest IS NOT NULL AND nullif(btrim(c.guest_session_id), '') = v_guest)
      OR (
        v_guest IS NULL
        AND p_user_id IS NOT NULL
        AND c.claimant_user_id = p_user_id
        AND nullif(btrim(c.guest_session_id), '') IS NULL
      )
    );

  IF v_target < v_paid THEN
    v_target := v_paid;
  END IF;
  IF v_target = v_current THEN
    RETURN;
  END IF;

  IF p_is_host IS NOT TRUE AND v_guest IS NULL AND p_user_id IS NOT NULL AND p_user_id IS DISTINCT FROM auth.uid() THEN
    v_behalf := p_user_id;
  END IF;

  IF v_target < v_current THEN
    FOR v_claim IN
      SELECT c.id, c.claimed_ticks
      FROM public.bill_item_claims c
      WHERE c.bill_item_id = p_item_id
        AND c.status = 'claimed'
        AND (
          (v_guest IS NOT NULL AND nullif(btrim(c.guest_session_id), '') = v_guest)
          OR (
            v_guest IS NULL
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
        IF v_result->>'code' IN ('UNAUTHORIZED', 'ALREADY_PAID') AND p_is_host IS TRUE THEN
          RETURN;
        END IF;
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
      CASE WHEN v_guest IS NOT NULL AND p_is_host IS NOT TRUE THEN v_guest ELSE NULL END,
      v_behalf
    );
    IF COALESCE(v_result->>'ok', '') <> 'true' THEN
      IF v_result->>'code' = 'UNAUTHORIZED' AND p_is_host IS TRUE THEN
        RETURN;
      END IF;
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
AS $$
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
          WHEN v_legacy IS TRUE AND v_count > 0 THEN
            (v_item.total_ticks / v_count)
            + CASE
                WHEN ROW_NUMBER() OVER (ORDER BY c.participant_id) <= (v_item.total_ticks % v_count) THEN 1
                ELSE 0
              END
          ELSE GREATEST(COALESCE(c.claimed_twelfths, 0), 0)::bigint * 720720 / 12
        END AS target_ticks
      FROM public.receipt_share_claims c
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
      p_item_id,
      v_row.user_id,
      v_guest,
      v_row.display_name,
      v_row.is_host,
      v_row.target_ticks,
      v_token
    );
  END LOOP;

  PERFORM set_config('split.skip_share_sync', 'off', true);
  PERFORM set_config('velor.share_token', '', true);
  PERFORM set_config('velor.force_guest', '', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.share_claim_apply_ledger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF current_setting('split.project_claims', true) = 'on'
     OR current_setting('split.skip_share_sync', true) = 'on' THEN
    RETURN NULL;
  END IF;
  PERFORM public.rebalance_share_item_ticks(
    COALESCE(NEW.receipt_id, OLD.receipt_id),
    COALESCE(NEW.item_id, OLD.item_id)
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS receipt_share_claims_apply_ledger ON public.receipt_share_claims;
CREATE TRIGGER receipt_share_claims_apply_ledger
  AFTER INSERT OR UPDATE OR DELETE ON public.receipt_share_claims
  FOR EACH ROW
  EXECUTE FUNCTION public.share_claim_apply_ledger();

CREATE OR REPLACE FUNCTION public.mirror_share_twelfths_to_ledger(
  p_receipt_id uuid,
  p_item_id uuid,
  p_participant_id uuid,
  p_twelfths integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- The share-claim trigger already calls the locked claim RPCs.
  -- Running it again is a no-op once ticks match, and covers callers that
  -- wrote the share row with projection flags set.
  IF current_setting('split.skip_share_sync', true) = 'on' THEN
    RETURN;
  END IF;
  PERFORM public.rebalance_share_item_ticks(p_receipt_id, p_item_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_receipt_ledger_summary(
  p_receipt_id uuid,
  p_share_token text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_receipt public.receipts%ROWTYPE;
  v_allowed boolean := false;
  v_grand bigint;
  v_claimable bigint;
  v_service bigint;
  v_discount bigint;
  v_net bigint;
  v_vat bigint;
  v_raw_claimed bigint;
  v_claimed bigint;
  v_unclaimed_items bigint;
  v_mode text;
  v_head integer;
  v_people jsonb := '[]'::jsonb;
  v_person jsonb;
  v_items bigint;
  v_claim_paid integer;
  v_claim_open integer;
  v_weights jsonb := '[]'::jsonb;
  v_service_shares jsonb;
  v_discount_shares jsonb;
  v_unallocated_service bigint;
  v_unallocated_discount bigint;
  v_unallocated bigint;
  v_allocated bigint;
  v_unclaimed_total bigint;
  v_participants jsonb := '[]'::jsonb;
  v_unpaid bigint := 0;
  v_explicit boolean;
  v_settled boolean;
  v_claimable_count integer := 0;
  v_full_count integer := 0;
  v_service_pence bigint;
  v_discount_pence bigint;
  v_total bigint;
  v_paid bigint;
  v_owed bigint;
  v_marked boolean;
  v_seat_ids jsonb := '[]'::jsonb;
  v_open_seats integer;
  v_rec record;
BEGIN
  IF p_receipt_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;

  SELECT * INTO v_receipt FROM public.receipts WHERE id = p_receipt_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;

  IF v_actor IS NOT NULL AND v_receipt.host_id = v_actor THEN
    v_allowed := true;
  ELSIF v_actor IS NOT NULL AND v_receipt.group_id IS NOT NULL AND public.is_group_member(v_receipt.group_id) THEN
    v_allowed := true;
  ELSIF p_share_token IS NOT NULL
    AND public.share_token_is_usable(p_share_token)
    AND v_receipt.share_enabled IS TRUE
    AND v_receipt.share_token = p_share_token THEN
    v_allowed := true;
  END IF;
  IF NOT v_allowed THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHORIZED');
  END IF;

  v_grand := GREATEST(COALESCE(v_receipt.grand_total_pence, ROUND(COALESCE(v_receipt.total_amount, 0) * 100)::bigint, 0), 0);
  v_service := GREATEST(COALESCE(v_receipt.service_charge_pence, ROUND(COALESCE(v_receipt.service_charge, 0) * 100)::bigint, 0), 0);
  v_discount := GREATEST(COALESCE(v_receipt.discount_pence, 0), 0);
  v_net := v_service - v_discount;
  v_vat := v_receipt.informational_vat_pence;
  IF v_vat IS NULL OR v_vat <= 0 OR v_vat >= v_grand THEN
    v_vat := NULL;
  END IF;

  SELECT COALESCE(SUM(
    COALESCE(
      i.line_total_pence,
      ROUND(COALESCE(i.price, 0) * 100)::bigint * GREATEST(COALESCE(i.quantity, 1), 1)
    )
  ), 0)
  INTO v_claimable
  FROM public.items i
  WHERE i.receipt_id = p_receipt_id
    AND COALESCE(i.split_mode, '') IS DISTINCT FROM 'complimentary';
  IF v_receipt.claimable_subtotal_pence IS NOT NULL AND v_receipt.claimable_subtotal_pence >= 0 THEN
    v_claimable := v_receipt.claimable_subtotal_pence;
  END IF;

  SELECT COALESCE(SUM(c.allocated_pence), 0)
  INTO v_raw_claimed
  FROM public.bill_item_claims c
  WHERE c.bill_id = p_receipt_id
    AND c.status IN ('claimed', 'paid');
  v_claimed := LEAST(GREATEST(v_raw_claimed, 0), GREATEST(v_claimable, 0));
  v_unclaimed_items := GREATEST(v_claimable, 0) - v_claimed;
  v_mode := CASE WHEN v_receipt.service_split_mode = 'equal' THEN 'equal' ELSE 'proportional' END;

  IF to_regclass('public.receipt_share_participants') IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', p.id::text,
      'user_id', p.user_id,
      'guest_session_id', p.guest_session_id,
      'display_name', CASE
        WHEN p.is_host IS TRUE OR p.user_id = v_receipt.host_id THEN public.share_public_host_name(v_receipt.host_id)
        ELSE p.display_name
      END,
      'is_host', (p.is_host IS TRUE OR p.user_id = v_receipt.host_id),
      'paid', (p.is_host IS TRUE OR p.user_id = v_receipt.host_id OR p.is_paid IS TRUE)
    ) ORDER BY (p.is_host IS TRUE OR p.user_id = v_receipt.host_id) DESC, p.id), '[]'::jsonb)
    INTO v_people
    FROM public.receipt_share_participants p
    WHERE p.receipt_id = p_receipt_id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_people) elem
    WHERE (elem->>'is_host')::boolean IS TRUE
  ) THEN
    v_people := v_people || jsonb_build_array(jsonb_build_object(
      'id', v_receipt.host_id::text,
      'user_id', v_receipt.host_id,
      'guest_session_id', NULL,
      'display_name', public.share_public_host_name(v_receipt.host_id),
      'is_host', true,
      'paid', true
    ));
  END IF;

  IF v_receipt.group_id IS NOT NULL AND to_regclass('public.group_members') IS NOT NULL THEN
    v_people := v_people || COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', gm.user_id::text,
        'user_id', gm.user_id,
        'guest_session_id', NULL,
        'display_name', public.share_person_name(gm.user_id, 'Member'),
        'is_host', false,
        'paid', false
      ))
      FROM public.group_members gm
      WHERE gm.group_id = v_receipt.group_id
        AND gm.user_id IS DISTINCT FROM v_receipt.host_id
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_people) elem
          WHERE elem->>'user_id' = gm.user_id::text
        )
    ), '[]'::jsonb);
  END IF;

  FOR v_rec IN
    SELECT value FROM jsonb_array_elements(v_people)
  LOOP
    v_person := v_rec.value;
    SELECT
      COALESCE(SUM(c.allocated_pence), 0),
      COUNT(*) FILTER (WHERE c.status = 'paid')::integer,
      COUNT(*) FILTER (WHERE c.status IS DISTINCT FROM 'paid')::integer
    INTO v_items, v_claim_paid, v_claim_open
    FROM public.bill_item_claims c
    WHERE c.bill_id = p_receipt_id
      AND c.status IN ('claimed', 'paid')
      AND (
        (nullif(v_person->>'guest_session_id', '') IS NOT NULL AND nullif(btrim(c.guest_session_id), '') = v_person->>'guest_session_id')
        OR (
          nullif(v_person->>'guest_session_id', '') IS NULL
          AND nullif(v_person->>'user_id', '') IS NOT NULL
          AND c.claimant_user_id::text = v_person->>'user_id'
          AND nullif(btrim(c.guest_session_id), '') IS NULL
        )
      );

    v_marked := COALESCE((v_person->>'paid')::boolean, false) OR ((v_person->>'is_host')::boolean IS TRUE) OR (v_claim_paid > 0 AND v_claim_open = 0);
    v_person := v_person || jsonb_build_object('items_pence', COALESCE(v_items, 0), 'paid', v_marked);
    v_participants := v_participants || jsonb_build_array(v_person);
    IF COALESCE(v_items, 0) > 0 THEN
      v_seat_ids := v_seat_ids || jsonb_build_array(v_person->>'id');
    END IF;
  END LOOP;
  v_people := v_participants;

  IF v_mode = 'equal' THEN
    v_head := COALESCE(NULLIF(v_receipt.table_headcount, 0), NULLIF(v_receipt.service_party_size, 0), GREATEST(jsonb_array_length(v_people), 1));
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', seated.elem->>'id', 'weight', 1) ORDER BY (seated.elem->>'is_host')::boolean DESC, seated.elem->>'id'), '[]'::jsonb)
    INTO v_weights
    FROM (
      SELECT elem
      FROM jsonb_array_elements(v_people) elem
      WHERE COALESCE((elem->>'items_pence')::bigint, 0) > 0
      ORDER BY (elem->>'is_host')::boolean DESC, elem->>'id'
      LIMIT v_head
    ) seated;
    v_open_seats := GREATEST(0, v_head - COALESCE(jsonb_array_length(v_weights), 0));
    IF v_open_seats > 0 THEN
      v_weights := COALESCE(v_weights, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('id', '__unallocated', 'weight', v_open_seats));
    END IF;
  ELSE
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', elem->>'id', 'weight', (elem->>'items_pence')::bigint) ORDER BY (elem->>'is_host')::boolean DESC, elem->>'id'), '[]'::jsonb)
    INTO v_weights
    FROM jsonb_array_elements(v_people) elem
    WHERE COALESCE((elem->>'items_pence')::bigint, 0) > 0;
    IF v_unclaimed_items > 0 THEN
      v_weights := COALESCE(v_weights, '[]'::jsonb) || jsonb_build_array(jsonb_build_object('id', '__unallocated', 'weight', v_unclaimed_items));
    ELSIF COALESCE(jsonb_array_length(v_weights), 0) = 0 AND v_claimable > 0 THEN
      v_weights := jsonb_build_array(jsonb_build_object('id', '__unallocated', 'weight', v_claimable));
    END IF;
  END IF;

  v_service_shares := public.ledger_walk_pot(v_service, v_weights, v_mode);
  v_discount_shares := public.ledger_walk_pot(v_discount, v_weights, v_mode);
  v_unallocated_service := COALESCE((v_service_shares->>'__unallocated')::bigint, 0);
  v_unallocated_discount := COALESCE((v_discount_shares->>'__unallocated')::bigint, 0);
  v_unallocated := v_unallocated_service - v_unallocated_discount;
  v_allocated := v_net - v_unallocated;
  v_unclaimed_total := v_unclaimed_items + v_unallocated;

  v_participants := '[]'::jsonb;
  FOR v_rec IN
    SELECT value FROM jsonb_array_elements(v_people)
  LOOP
    v_person := v_rec.value;
    v_items := COALESCE((v_person->>'items_pence')::bigint, 0);
    v_service_pence := COALESCE((v_service_shares->>(v_person->>'id'))::bigint, 0);
    v_discount_pence := COALESCE((v_discount_shares->>(v_person->>'id'))::bigint, 0);
    v_total := v_items + v_service_pence - v_discount_pence;
    v_marked := COALESCE((v_person->>'paid')::boolean, false) OR COALESCE((v_person->>'is_host')::boolean, false);
    v_paid := CASE WHEN v_marked THEN v_total ELSE 0 END;
    v_owed := CASE
      WHEN COALESCE((v_person->>'is_host')::boolean, false) THEN 0
      ELSE GREATEST(0, v_total - v_paid)
    END;
    IF COALESCE((v_person->>'is_host')::boolean, false) IS NOT TRUE THEN
      v_unpaid := v_unpaid + v_owed;
    END IF;
    v_participants := v_participants || jsonb_build_array(jsonb_build_object(
      'id', v_person->>'id',
      'user_id', v_person->'user_id',
      'guest_session_id', v_person->'guest_session_id',
      'display_name', COALESCE(v_person->>'display_name', 'Guest'),
      'is_host', COALESCE((v_person->>'is_host')::boolean, false),
      'items_pence', v_items,
      'service_pence', v_service_pence,
      'discount_pence', v_discount_pence,
      'total_pence', v_total,
      'paid_pence', v_paid,
      'owed_pence', v_owed
    ));
  END LOOP;

  SELECT
    COUNT(*) FILTER (WHERE COALESCE(i.split_mode, '') IS DISTINCT FROM 'complimentary'),
    COUNT(*) FILTER (
      WHERE COALESCE(i.split_mode, '') IS DISTINCT FROM 'complimentary'
        AND COALESCE(i.total_ticks, 0) > 0
        AND COALESCE(i.claimed_ticks, 0) >= i.total_ticks
    )
  INTO v_claimable_count, v_full_count
  FROM public.items i
  WHERE i.receipt_id = p_receipt_id;

  v_explicit := v_receipt.settled_at IS NOT NULL OR v_receipt.status = 'settled';
  v_settled := v_explicit OR (v_unclaimed_total = 0 AND v_unpaid = 0);

  RETURN jsonb_build_object(
    'ok', true,
    'grand_total_pence', v_grand,
    'claimable_subtotal_pence', v_claimable,
    'service_charge_pence', v_service,
    'discount_pence', v_discount,
    'net_adjustment_pence', v_net,
    'vat_pence', v_vat,
    'claimed_items_pence', v_claimed,
    'unclaimed_items_pence', v_unclaimed_items,
    'allocated_adjustment_pence', v_allocated,
    'unallocated_adjustment_pence', v_unallocated,
    'unclaimed_total_pence', v_unclaimed_total,
    'claimable_items_count', v_claimable_count,
    'fully_claimed_items_count', v_full_count,
    'participants', v_participants,
    'unpaid_by_guests_pence', v_unpaid,
    'owed_to_host_pence', CASE WHEN v_settled THEN 0 ELSE v_unpaid + v_unclaimed_total END,
    'is_fully_claimed', (v_unclaimed_total = 0),
    'is_fully_settled', v_settled
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ledger_walk_pot(bigint, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_participant_item_ticks(uuid, uuid, text, text, boolean, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rebalance_share_item_ticks(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.share_claim_apply_ledger() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_receipt_ledger_summary(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_receipt_ledger_summary(uuid, text) TO authenticated, anon;

-- Realtime: items, claims, settlements, and receipts. Skip tables already published.
DO $pub$
DECLARE
  v_table text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    RETURN;
  END IF;
  FOREACH v_table IN ARRAY ARRAY['receipts', 'items', 'bill_item_claims', 'bill_settlements']
  LOOP
    IF to_regclass('public.' || v_table) IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = v_table
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_table);
    END IF;
  END LOOP;
END
$pub$;

-- Repair legacy splits and share rows that never landed in bill_item_claims.
-- Existing claim rows are kept. Missing ones are inserted only while ticks remain.
DO $heal$
DECLARE
  v_split record;
  v_share record;
  v_remaining bigint;
  v_ticks bigint;
  v_count integer;
  v_index integer;
  v_prev_ticks bigint;
  v_prev_pence bigint;
  v_alloc bigint;
  v_name text;
  v_guest text;
BEGIN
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
  WHERE i.claimed_ticks IS DISTINCT FROM LEAST(
    GREATEST(COALESCE(i.total_ticks, 0), 0),
    COALESCE((
      SELECT SUM(c.claimed_ticks)
      FROM public.bill_item_claims c
      WHERE c.bill_item_id = i.id
        AND c.status IN ('claimed', 'paid')
    ), 0)
  );

  IF to_regclass('public.splits') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'splits' AND column_name = 'item_id'
     ) THEN
    FOR v_split IN
      SELECT s.id, s.receipt_id, s.item_id, s.user_id, i.total_ticks, i.line_total_pence, i.claimed_ticks
      FROM public.splits s
      JOIN public.items i ON i.id = s.item_id AND i.receipt_id = s.receipt_id
      WHERE s.user_id IS NOT NULL
        AND COALESCE(i.split_mode, '') IS DISTINCT FROM 'complimentary'
        AND COALESCE(i.line_total_pence, 0) > 0
        AND COALESCE(i.total_ticks, 0) > COALESCE(i.claimed_ticks, 0)
        AND NOT EXISTS (
          SELECT 1
          FROM public.bill_item_claims c
          WHERE c.bill_item_id = s.item_id
            AND c.claimant_user_id = s.user_id
            AND c.status IN ('claimed', 'paid')
        )
        AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = s.user_id)
      ORDER BY s.item_id, s.user_id, s.id
    LOOP
      SELECT COUNT(*)::integer INTO v_count
      FROM public.splits s2
      WHERE s2.item_id = v_split.item_id;
      v_remaining := GREATEST(COALESCE(v_split.total_ticks, 0) - COALESCE(v_split.claimed_ticks, 0), 0);
      v_ticks := CASE
        WHEN v_count > 0 THEN LEAST(v_remaining, GREATEST(v_split.total_ticks / v_count, 1))
        ELSE LEAST(v_remaining, 720720)
      END;
      IF v_ticks <= 0 OR v_remaining <= 0 THEN
        CONTINUE;
      END IF;
      SELECT COALESCE(SUM(c.claimed_ticks), 0), COALESCE(SUM(c.allocated_pence), 0)
      INTO v_prev_ticks, v_prev_pence
      FROM public.bill_item_claims c
      WHERE c.bill_item_id = v_split.item_id
        AND c.status IN ('claimed', 'paid');
      v_alloc := public.ledger_allocate_claim_pence(
        GREATEST(COALESCE(v_split.line_total_pence, 0), 0),
        GREATEST(COALESCE(v_split.total_ticks, 1), 1),
        v_prev_ticks,
        v_prev_pence,
        v_ticks
      );
      SELECT COALESCE(NULLIF(btrim(p.full_name), ''), 'Guest')
      INTO v_name
      FROM public.profiles p
      WHERE p.id = v_split.user_id;
      INSERT INTO public.bill_item_claims (
        bill_id, bill_item_id, claimant_user_id, guest_session_id, claimant_display_name,
        claimed_ticks, allocated_pence, status, idempotency_key
      ) VALUES (
        v_split.receipt_id,
        v_split.item_id,
        v_split.user_id,
        NULL,
        left(COALESCE(v_name, 'Guest'), 80),
        v_ticks,
        GREATEST(COALESCE(v_alloc, 0), 0),
        'claimed',
        md5('build19-split:' || v_split.id::text)::uuid
      )
      ON CONFLICT (idempotency_key) DO NOTHING;
      UPDATE public.items
      SET claimed_ticks = LEAST(total_ticks, COALESCE(claimed_ticks, 0) + v_ticks)
      WHERE id = v_split.item_id
        AND EXISTS (
          SELECT 1 FROM public.bill_item_claims c
          WHERE c.idempotency_key = md5('build19-split:' || v_split.id::text)::uuid
        );
    END LOOP;
  END IF;

  IF to_regclass('public.receipt_share_claims') IS NOT NULL THEN
    FOR v_share IN
      SELECT
        c.receipt_id,
        c.item_id,
        c.participant_id,
        c.claimed_twelfths,
        p.user_id,
        p.guest_session_id,
        p.display_name,
        p.is_host,
        p.is_guest,
        i.total_ticks,
        i.line_total_pence,
        i.claimed_ticks
      FROM public.receipt_share_claims c
      JOIN public.receipt_share_participants p ON p.id = c.participant_id
      JOIN public.items i ON i.id = c.item_id AND i.receipt_id = c.receipt_id
      WHERE COALESCE(i.split_mode, '') IS DISTINCT FROM 'complimentary'
        AND COALESCE(i.total_ticks, 0) > COALESCE(i.claimed_ticks, 0)
        AND NOT EXISTS (
          SELECT 1
          FROM public.bill_item_claims b
          WHERE b.bill_item_id = c.item_id
            AND b.status IN ('claimed', 'paid')
            AND (
              (p.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id)
              OR (
                p.user_id IS NOT NULL
                AND b.claimant_user_id = p.user_id
                AND nullif(btrim(b.guest_session_id), '') IS NULL
              )
            )
        )
      ORDER BY c.item_id, c.participant_id
    LOOP
      v_remaining := GREATEST(COALESCE(v_share.total_ticks, 0) - COALESCE(v_share.claimed_ticks, 0), 0);
      v_ticks := CASE
        WHEN v_share.claimed_twelfths IS NULL THEN LEAST(v_remaining, 720720)
        ELSE LEAST(v_remaining, GREATEST(v_share.claimed_twelfths, 0)::bigint * 720720 / 12)
      END;
      IF v_ticks <= 0 THEN
        CONTINUE;
      END IF;
      v_guest := COALESCE(v_share.guest_session_id, CASE WHEN v_share.is_guest IS TRUE OR v_share.user_id IS NULL THEN v_share.participant_id::text ELSE NULL END);
      IF v_share.is_host IS TRUE AND v_share.user_id IS NOT NULL THEN
        v_guest := NULL;
      END IF;
      IF v_guest IS NULL AND v_share.user_id IS NULL THEN
        CONTINUE;
      END IF;
      SELECT COALESCE(SUM(b.claimed_ticks), 0), COALESCE(SUM(b.allocated_pence), 0)
      INTO v_prev_ticks, v_prev_pence
      FROM public.bill_item_claims b
      WHERE b.bill_item_id = v_share.item_id
        AND b.status IN ('claimed', 'paid');
      v_alloc := public.ledger_allocate_claim_pence(
        GREATEST(COALESCE(v_share.line_total_pence, 0), 0),
        GREATEST(COALESCE(v_share.total_ticks, 1), 1),
        v_prev_ticks,
        v_prev_pence,
        v_ticks
      );
      INSERT INTO public.bill_item_claims (
        bill_id, bill_item_id, claimant_user_id, guest_session_id, claimant_display_name,
        claimed_ticks, allocated_pence, status, idempotency_key
      ) VALUES (
        v_share.receipt_id,
        v_share.item_id,
        CASE WHEN v_guest IS NULL THEN v_share.user_id ELSE NULL END,
        v_guest,
        left(COALESCE(nullif(btrim(v_share.display_name), ''), 'Guest'), 80),
        v_ticks,
        GREATEST(COALESCE(v_alloc, 0), 0),
        'claimed',
        md5('build19-share:' || v_share.item_id::text || ':' || v_share.participant_id::text)::uuid
      )
      ON CONFLICT (idempotency_key) DO NOTHING;
      UPDATE public.items
      SET claimed_ticks = LEAST(GREATEST(COALESCE(total_ticks, 0), 0), COALESCE(claimed_ticks, 0) + v_ticks)
      WHERE id = v_share.item_id
        AND EXISTS (
          SELECT 1 FROM public.bill_item_claims c
          WHERE c.idempotency_key = md5('build19-share:' || v_share.item_id::text || ':' || v_share.participant_id::text)::uuid
        );
    END LOOP;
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
  WHERE i.claimed_ticks IS DISTINCT FROM LEAST(
    GREATEST(COALESCE(i.total_ticks, 0), 0),
    COALESCE((
      SELECT SUM(c.claimed_ticks)
      FROM public.bill_item_claims c
      WHERE c.bill_item_id = i.id
        AND c.status IN ('claimed', 'paid')
    ), 0)
  );
END
$heal$;
