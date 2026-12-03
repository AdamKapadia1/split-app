-- Partial claims must stay partial.
--
-- Confirm used to insert receipt_share_claims with a null fraction. A null
-- fraction, and a sole 12-twelfth claim, were then given the whole line_total
-- (3× £37.50 instead of 1× £12.50). Settlement rows copied that figure.
--
-- This migration:
--   * writes the host's existing ticks, or one unit, never the whole multi-unit line
--   * stops rebalance from expanding a null fraction to every remaining tick
--   * prices each participant from bill_item_claims.allocated_pence
--   * copies get_receipt_ledger_summary.total_pence onto amount_owed_pence
--
-- Run this file in the Supabase SQL editor (or supabase db push) before the
-- next build. It is idempotent: CREATE OR REPLACE, and the backfill only
-- fills fractions that are still null.

CREATE OR REPLACE FUNCTION public.host_preserved_twelfths(
  p_receipt_id uuid,
  p_item_id uuid,
  p_user_id uuid
) RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_quantity integer;
  v_capacity integer;
  v_ticks bigint;
  v_twelfths integer;
BEGIN
  SELECT GREATEST(COALESCE(i.quantity, 1), 1)
  INTO v_quantity
  FROM public.items i
  WHERE i.id = p_item_id
    AND i.receipt_id = p_receipt_id;
  IF v_quantity IS NULL THEN
    RETURN 12;
  END IF;
  v_capacity := v_quantity * 12;

  SELECT COALESCE(SUM(c.claimed_ticks), 0)
  INTO v_ticks
  FROM public.bill_item_claims c
  WHERE c.bill_id = p_receipt_id
    AND c.bill_item_id = p_item_id
    AND c.claimant_user_id = p_user_id
    AND nullif(btrim(c.guest_session_id), '') IS NULL
    AND c.status IN ('claimed', 'paid');

  -- 720720 ticks is one unit. 1 of 3 stays 12 twelfths; 2 of 2 stays 24.
  IF v_ticks > 0 THEN
    RETURN LEAST(v_capacity, GREATEST(1, ((v_ticks * 12) / 720720)::integer));
  END IF;

  SELECT c.claimed_twelfths
  INTO v_twelfths
  FROM public.receipt_share_claims c
  JOIN public.receipt_share_participants p ON p.id = c.participant_id
  WHERE c.receipt_id = p_receipt_id
    AND c.item_id = p_item_id
    AND p.user_id = p_user_id
    AND p.is_guest = false
  ORDER BY p.is_host DESC, p.created_at, p.id
  LIMIT 1;

  IF v_twelfths IS NOT NULL AND v_twelfths > 0 AND v_twelfths < v_capacity THEN
    RETURN v_twelfths;
  END IF;

  RETURN LEAST(12, v_capacity);
END;
$fn$;

REVOKE ALL ON FUNCTION public.host_preserved_twelfths(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.confirm_host_items(p_receipt_id uuid, p_item_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_host uuid;
  v_participant uuid;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL OR p_receipt_id IS NULL THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;
  IF p_item_ids IS NULL OR cardinality(p_item_ids) > 400 THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;

  SELECT r.host_id
  INTO v_host
  FROM public.receipts r
  WHERE r.id = p_receipt_id
  FOR UPDATE;

  IF v_host IS NULL OR v_actor IS DISTINCT FROM v_host THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(p_item_ids) AS wanted(id)
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.items i
      WHERE i.id = wanted.id
        AND i.receipt_id = p_receipt_id
    )
  ) THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;

  PERFORM public.seed_share_participants(p_receipt_id);

  SELECT p.id
  INTO v_participant
  FROM public.receipt_share_participants p
  WHERE p.receipt_id = p_receipt_id
    AND p.user_id = v_host
    AND p.is_guest = false
  ORDER BY p.is_host DESC, p.created_at, p.id
  LIMIT 1;

  IF v_participant IS NULL THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;

  UPDATE public.receipt_share_participants
  SET is_host = true,
      host_confirmed_at = clock_timestamp(),
      display_name = public.share_public_host_name(v_host)
  WHERE id = v_participant
    AND receipt_id = p_receipt_id;

  DELETE FROM public.receipt_share_claims c
  WHERE c.participant_id = v_participant
    AND c.receipt_id = p_receipt_id
    AND NOT (c.item_id = ANY (p_item_ids));

  INSERT INTO public.receipt_share_claims (receipt_id, item_id, participant_id, claimed_twelfths)
  SELECT DISTINCT
    p_receipt_id,
    wanted.id,
    v_participant,
    public.host_preserved_twelfths(p_receipt_id, wanted.id, v_host)
  FROM unnest(p_item_ids) AS wanted(id)
  ON CONFLICT (item_id, participant_id) DO UPDATE
  SET claimed_twelfths = EXCLUDED.claimed_twelfths
  WHERE public.receipt_share_claims.claimed_twelfths IS DISTINCT FROM EXCLUDED.claimed_twelfths;

  PERFORM public.recalculate_shared_bill(p_receipt_id, false);
  RETURN public.get_host_claim_state(p_receipt_id);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.set_host_item_claims(p_receipt_id uuid, p_item_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_host uuid;
  v_participant uuid;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL OR p_receipt_id IS NULL THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;
  IF p_item_ids IS NULL OR cardinality(p_item_ids) > 400 THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;

  SELECT r.host_id
  INTO v_host
  FROM public.receipts r
  WHERE r.id = p_receipt_id
  FOR UPDATE;

  IF v_host IS NULL OR v_actor IS DISTINCT FROM v_host THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(p_item_ids) AS wanted(id)
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.items i
      WHERE i.id = wanted.id
        AND i.receipt_id = p_receipt_id
    )
  ) THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;

  PERFORM public.seed_share_participants(p_receipt_id);

  SELECT p.id
  INTO v_participant
  FROM public.receipt_share_participants p
  WHERE p.receipt_id = p_receipt_id
    AND p.user_id = v_host
    AND p.is_guest = false
  ORDER BY p.is_host DESC, p.created_at, p.id
  LIMIT 1;

  IF v_participant IS NULL THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;

  UPDATE public.receipt_share_participants
  SET is_host = true,
      display_name = public.share_public_host_name(v_host)
  WHERE id = v_participant
    AND receipt_id = p_receipt_id;

  DELETE FROM public.receipt_share_claims c
  WHERE c.participant_id = v_participant
    AND c.receipt_id = p_receipt_id
    AND NOT (c.item_id = ANY (p_item_ids));

  INSERT INTO public.receipt_share_claims (receipt_id, item_id, participant_id, claimed_twelfths)
  SELECT DISTINCT
    p_receipt_id,
    wanted.id,
    v_participant,
    public.host_preserved_twelfths(p_receipt_id, wanted.id, v_host)
  FROM unnest(p_item_ids) AS wanted(id)
  ON CONFLICT (item_id, participant_id) DO UPDATE
  SET claimed_twelfths = EXCLUDED.claimed_twelfths
  WHERE public.receipt_share_claims.claimed_twelfths IS DISTINCT FROM EXCLUDED.claimed_twelfths;

  PERFORM public.recalculate_shared_bill(p_receipt_id, false);
  RETURN public.get_host_claim_state(p_receipt_id);
END;
$fn$;

-- A null fraction keeps ticks the person already holds. With none yet, it is
-- one unit (720720), never every remaining tick on a 3× line.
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
            720720,
            (GREATEST(0, v_item.total_ticks - e.explicit_sum) / GREATEST(e.null_count, 1))
            + CASE
                WHEN ROW_NUMBER() OVER (
                  PARTITION BY (c.claimed_twelfths IS NULL)
                  ORDER BY c.participant_id
                ) <= (GREATEST(0, v_item.total_ticks - e.explicit_sum) % GREATEST(e.null_count, 1))
                THEN 1
                ELSE 0
              END
          )
        END AS target_ticks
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
$fn$;

CREATE OR REPLACE FUNCTION public.apply_explicit_share_math(p_receipt_id uuid, p_sync_splits boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_item record;
  v_person record;
  v_weight record;
  v_count integer;
  v_legacy boolean;
  v_line bigint;
  v_base bigint;
  v_rem bigint;
  v_index integer;
  v_share bigint;
  v_service bigint;
  v_mode text;
  v_party integer;
  v_claim uuid;
  v_claim_key text;
  v_weight_sum bigint;
  v_left bigint;
  v_prev_ticks bigint;
  v_prev_pence bigint;
  v_ticks bigint;
  v_summary jsonb;
  v_share_token text;
BEGIN
  UPDATE public.receipt_share_participants
  SET items_subtotal_pence = 0,
      service_charge_pence = 0,
      amount_owed_pence = 0
  WHERE receipt_id = p_receipt_id;

  DROP TABLE IF EXISTS pg_temp.share_weight_rows;
  CREATE TEMP TABLE share_weight_rows (
    participant_id uuid PRIMARY KEY,
    weight bigint NOT NULL,
    base_pence bigint NOT NULL DEFAULT 0,
    fraction bigint NOT NULL DEFAULT 0
  ) ON COMMIT DROP;

  FOR v_item IN
    SELECT
      i.id,
      GREATEST(COALESCE(i.quantity, 1), 1) AS quantity,
      COALESCE(
        i.line_total_pence,
        GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0) * GREATEST(COALESCE(i.quantity, 1), 1)
      ) AS line_pence,
      GREATEST(
        COALESCE(NULLIF(i.total_ticks, 0), GREATEST(COALESCE(i.quantity, 1), 1)::bigint * 720720),
        1
      ) AS total_ticks
    FROM public.items i
    WHERE i.receipt_id = p_receipt_id
  LOOP
    SELECT COUNT(*)::integer, COALESCE(BOOL_AND(c.claimed_twelfths IS NULL), false)
    INTO v_count, v_legacy
    FROM public.receipt_share_claims c
    WHERE c.item_id = v_item.id;

    IF COALESCE(v_count, 0) = 0 THEN
      CONTINUE;
    END IF;

    v_line := GREATEST(COALESCE(v_item.line_pence, 0), 0);
    IF v_line = 0 THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.bill_item_claims b
      WHERE b.bill_item_id = v_item.id
        AND b.status IN ('claimed', 'paid')
        AND b.claimed_ticks > 0
    ) THEN
      -- The claim row already holds the tick-weighted slice. Do not price the line again.
      FOR v_person IN
        SELECT
          p.id AS participant_id,
          COALESCE(SUM(b.allocated_pence), 0) AS slice_pence
        FROM public.receipt_share_participants p
        JOIN public.bill_item_claims b
          ON b.bill_item_id = v_item.id
         AND b.bill_id = p_receipt_id
         AND b.status IN ('claimed', 'paid')
         AND b.claimed_ticks > 0
         AND (
           (p.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id)
           OR (
             p.guest_session_id IS NULL
             AND p.user_id IS NOT NULL
             AND b.claimant_user_id = p.user_id
             AND nullif(btrim(b.guest_session_id), '') IS NULL
           )
         )
        WHERE p.receipt_id = p_receipt_id
        GROUP BY p.id
      LOOP
        UPDATE public.receipt_share_participants
        SET items_subtotal_pence = items_subtotal_pence + GREATEST(v_person.slice_pence, 0)
        WHERE id = v_person.participant_id
          AND receipt_id = p_receipt_id;
      END LOOP;
    ELSIF v_legacy IS TRUE AND v_item.quantity <= 1 THEN
      v_base := v_line / v_count;
      v_rem := v_line % v_count;
      v_index := 0;
      FOR v_person IN
        SELECT c.participant_id
        FROM public.receipt_share_claims c
        WHERE c.item_id = v_item.id
        ORDER BY c.participant_id
      LOOP
        v_index := v_index + 1;
        v_share := v_base + CASE WHEN v_index <= v_rem THEN 1 ELSE 0 END;
        UPDATE public.receipt_share_participants
        SET items_subtotal_pence = items_subtotal_pence + v_share
        WHERE id = v_person.participant_id
          AND receipt_id = p_receipt_id;
      END LOOP;
    ELSE
      -- Twelfths over the line capacity. A missing fraction on 3× is 12, not 36.
      v_prev_ticks := 0;
      v_prev_pence := 0;
      v_left := v_item.total_ticks;
      FOR v_person IN
        SELECT
          c.participant_id,
          LEAST(
            v_item.quantity * 12,
            CASE
              WHEN c.claimed_twelfths IS NOT NULL THEN GREATEST(c.claimed_twelfths, 0)
              ELSE 12
            END
          ) AS twelfths
        FROM public.receipt_share_claims c
        WHERE c.item_id = v_item.id
          AND c.receipt_id = p_receipt_id
        ORDER BY c.participant_id
      LOOP
        v_ticks := LEAST(v_left, GREATEST(v_person.twelfths, 0)::bigint * 720720 / 12);
        IF v_ticks <= 0 THEN
          CONTINUE;
        END IF;
        v_share := public.ledger_allocate_claim_pence(
          v_line,
          v_item.total_ticks,
          v_prev_ticks,
          v_prev_pence,
          v_ticks
        );
        UPDATE public.receipt_share_participants
        SET items_subtotal_pence = items_subtotal_pence + GREATEST(COALESCE(v_share, 0), 0)
        WHERE id = v_person.participant_id
          AND receipt_id = p_receipt_id;
        v_prev_ticks := v_prev_ticks + v_ticks;
        v_prev_pence := v_prev_pence + GREATEST(COALESCE(v_share, 0), 0);
        v_left := v_left - v_ticks;
      END LOOP;
    END IF;
  END LOOP;

  SELECT
    GREATEST(COALESCE(r.service_charge_pence, round(COALESCE(r.service_charge, 0) * 100)::bigint), 0),
    COALESCE(NULLIF(r.service_assignment, ''), 'proportional'),
    r.service_party_size,
    r.service_claimed_by,
    r.service_claim_key
  INTO v_service, v_mode, v_party, v_claim, v_claim_key
  FROM public.receipts r
  WHERE r.id = p_receipt_id;

  IF v_claim IS NULL AND v_claim_key IS NOT NULL THEN
    SELECT p.id
    INTO v_claim
    FROM public.receipt_share_participants p
    WHERE p.receipt_id = p_receipt_id
      AND (
        p.user_id::text = v_claim_key
        OR p.guest_session_id = v_claim_key
        OR ('guest:' || COALESCE(p.guest_session_id, '')) = v_claim_key
        OR p.id::text = v_claim_key
      )
    ORDER BY p.created_at, p.id
    LIMIT 1;
  END IF;

  IF v_service > 0 AND v_party IS NOT NULL AND v_party BETWEEN 1 AND 50
     AND v_mode IN ('equal', 'table', 'proportional') AND v_mode IS DISTINCT FROM 'claim' THEN
    IF v_mode = 'proportional' THEN
      NULL;
    ELSE
      v_base := v_service / v_party;
      v_rem := v_service % v_party;
      v_index := 0;
      FOR v_person IN
        SELECT p.id
        FROM public.receipt_share_participants p
        WHERE p.receipt_id = p_receipt_id
        ORDER BY
          CASE WHEN p.is_host OR p.user_id IS NOT DISTINCT FROM (
            SELECT r.host_id FROM public.receipts r WHERE r.id = p_receipt_id
          ) THEN 0 ELSE 1 END,
          lower(btrim(p.display_name)),
          p.id
      LOOP
        EXIT WHEN v_index >= v_party;
        v_share := v_base + CASE WHEN v_index < v_rem THEN 1 ELSE 0 END;
        UPDATE public.receipt_share_participants
        SET service_charge_pence = v_share
        WHERE id = v_person.id
          AND receipt_id = p_receipt_id;
        v_index := v_index + 1;
      END LOOP;
    END IF;
  END IF;

  IF v_service > 0 AND v_mode = 'claim' AND v_claim IS NOT NULL THEN
    UPDATE public.receipt_share_participants
    SET service_charge_pence = v_service
    WHERE id = v_claim
      AND receipt_id = p_receipt_id;
  ELSIF v_service > 0 AND v_mode = 'equal' AND v_party IS NULL THEN
    SELECT COUNT(*)::integer INTO v_count
    FROM public.receipt_share_participants
    WHERE receipt_id = p_receipt_id;
    IF v_count > 0 THEN
      v_base := v_service / v_count;
      v_rem := v_service % v_count;
      v_index := 0;
      FOR v_person IN
        SELECT p.id
        FROM public.receipt_share_participants p
        WHERE p.receipt_id = p_receipt_id
        ORDER BY p.id
      LOOP
        v_index := v_index + 1;
        v_share := v_base + CASE WHEN v_index <= v_rem THEN 1 ELSE 0 END;
        UPDATE public.receipt_share_participants
        SET service_charge_pence = v_share
        WHERE id = v_person.id
          AND receipt_id = p_receipt_id;
      END LOOP;
    END IF;
  ELSIF v_service > 0 AND (v_party IS NULL OR v_mode = 'proportional') AND v_mode IS DISTINCT FROM 'claim' THEN
    SELECT COALESCE(SUM(items_subtotal_pence), 0)
    INTO v_weight_sum
    FROM public.receipt_share_participants
    WHERE receipt_id = p_receipt_id;
    IF v_weight_sum > 0 THEN
      DELETE FROM share_weight_rows WHERE participant_id IS NOT NULL;
      INSERT INTO share_weight_rows (participant_id, weight)
      SELECT p.id, p.items_subtotal_pence
      FROM public.receipt_share_participants p
      WHERE p.receipt_id = p_receipt_id
        AND p.items_subtotal_pence > 0;
      UPDATE share_weight_rows
      SET
        base_pence = (v_service * weight) / v_weight_sum,
        fraction = (v_service * weight) % v_weight_sum
      WHERE participant_id IS NOT NULL;
      SELECT v_service - COALESCE(SUM(base_pence), 0) INTO v_left FROM share_weight_rows;
      FOR v_weight IN
        SELECT participant_id
        FROM share_weight_rows
        ORDER BY fraction DESC, participant_id ASC
      LOOP
        EXIT WHEN v_left <= 0;
        UPDATE share_weight_rows
        SET base_pence = base_pence + 1
        WHERE participant_id = v_weight.participant_id;
        v_left := v_left - 1;
      END LOOP;
      UPDATE public.receipt_share_participants p
      SET service_charge_pence = w.base_pence
      FROM share_weight_rows w
      WHERE p.id = w.participant_id
        AND p.receipt_id = p_receipt_id;
    END IF;
  END IF;

  UPDATE public.receipt_share_participants
  SET amount_owed_pence = items_subtotal_pence + service_charge_pence
  WHERE receipt_id = p_receipt_id;

  -- Canonical total wins whenever the ledger summary can be read.
  v_summary := NULL;
  BEGIN
    SELECT r.share_token
    INTO v_share_token
    FROM public.receipts r
    WHERE r.id = p_receipt_id
      AND r.share_enabled IS TRUE
      AND public.share_token_is_usable(r.share_token);
    v_summary := public.get_receipt_ledger_summary(p_receipt_id, v_share_token);
  EXCEPTION
    WHEN OTHERS THEN
      v_summary := NULL;
  END;

  IF COALESCE(v_summary->>'ok', '') = 'true' THEN
    UPDATE public.receipt_share_participants p
    SET
      items_subtotal_pence = GREATEST(COALESCE((match.elem->>'items_pence')::bigint, 0), 0),
      service_charge_pence = GREATEST(COALESCE((match.elem->>'service_pence')::bigint, 0), 0),
      amount_owed_pence = GREATEST(COALESCE((match.elem->>'total_pence')::bigint, 0), 0)
    FROM (
      SELECT DISTINCT ON (p2.id)
        p2.id,
        elem.value AS elem
      FROM public.receipt_share_participants p2
      JOIN jsonb_array_elements(v_summary->'participants') AS elem(value) ON (
        p2.id::text = elem.value->>'id'
        OR (
          p2.user_id IS NOT NULL
          AND nullif(elem.value->>'user_id', '') = p2.user_id::text
          AND (
            nullif(elem.value->>'guest_session_id', '') IS NULL
            OR nullif(elem.value->>'guest_session_id', '') IS NOT DISTINCT FROM p2.guest_session_id
          )
        )
        OR (
          p2.guest_session_id IS NOT NULL
          AND elem.value->>'guest_session_id' = p2.guest_session_id
        )
      )
      WHERE p2.receipt_id = p_receipt_id
      ORDER BY p2.id, CASE WHEN p2.id::text = elem.value->>'id' THEN 0 ELSE 1 END
    ) match
    WHERE p.id = match.id
      AND p.receipt_id = p_receipt_id;
  END IF;

  PERFORM public.sync_receipt_status_from_share(p_receipt_id);
  IF p_sync_splits THEN
    PERFORM public.sync_shared_receipt_splits(p_receipt_id);
  END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.recalculate_shared_bill(p_receipt_id uuid, p_sync_splits boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  -- Multi-unit lines must not fall through to the whole-item splitter.
  IF public.receipt_uses_explicit_share(p_receipt_id)
     OR EXISTS (
       SELECT 1
       FROM public.items i
       WHERE i.receipt_id = p_receipt_id
         AND COALESCE(i.quantity, 1) > 1
     )
  THEN
    PERFORM public.apply_explicit_share_math(p_receipt_id, p_sync_splits);
    RETURN;
  END IF;
  PERFORM public.recalculate_shared_bill_legacy(p_receipt_id, p_sync_splits);
END;
$fn$;

REVOKE ALL ON FUNCTION public.confirm_host_items(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_host_items(uuid, uuid[]) TO authenticated;
REVOKE ALL ON FUNCTION public.set_host_item_claims(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_host_item_claims(uuid, uuid[]) TO authenticated;
REVOKE ALL ON FUNCTION public.rebalance_share_item_ticks(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_explicit_share_math(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.recalculate_shared_bill(uuid, boolean) FROM PUBLIC, anon, authenticated;

-- Fill null fractions from the ticks already stored, else one unit on multi-unit lines.
-- Then reprice those bills. A second run finds no nulls left to fill.
DO $repair$
DECLARE
  v_receipt uuid;
BEGIN
  PERFORM set_config('split.skip_share_sync', 'on', true);
  PERFORM set_config('split.project_claims', 'on', true);

  UPDATE public.receipt_share_claims c
  SET claimed_twelfths = LEAST(
    GREATEST(COALESCE(i.quantity, 1), 1) * 12,
    GREATEST(1, (
      SELECT COALESCE(SUM(b.claimed_ticks), 0)
      FROM public.bill_item_claims b
      JOIN public.receipt_share_participants p ON p.id = c.participant_id
      WHERE b.bill_item_id = c.item_id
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
    ) * 12 / 720720)::integer
  )
  FROM public.items i
  WHERE i.id = c.item_id
    AND c.claimed_twelfths IS NULL
    AND EXISTS (
      SELECT 1
      FROM public.bill_item_claims b
      JOIN public.receipt_share_participants p ON p.id = c.participant_id
      WHERE b.bill_item_id = c.item_id
        AND b.status IN ('claimed', 'paid')
        AND b.claimed_ticks > 0
        AND (
          (p.guest_session_id IS NOT NULL AND nullif(btrim(b.guest_session_id), '') = p.guest_session_id)
          OR (
            p.guest_session_id IS NULL
            AND p.user_id IS NOT NULL
            AND b.claimant_user_id = p.user_id
            AND nullif(btrim(b.guest_session_id), '') IS NULL
          )
        )
    );

  UPDATE public.receipt_share_claims c
  SET claimed_twelfths = 12
  FROM public.items i
  WHERE i.id = c.item_id
    AND c.claimed_twelfths IS NULL
    AND COALESCE(i.quantity, 1) > 1;

  PERFORM set_config('split.skip_share_sync', 'off', true);
  PERFORM set_config('split.project_claims', 'off', true);

  FOR v_receipt IN
    SELECT DISTINCT i.receipt_id
    FROM public.items i
    WHERE COALESCE(i.quantity, 1) > 1
  LOOP
    BEGIN
      PERFORM public.recalculate_shared_bill(v_receipt, true);
    EXCEPTION
      WHEN OTHERS THEN
        RAISE WARNING 'partial claim repair skipped receipt %: %', v_receipt, SQLERRM;
    END;
  END LOOP;
END
$repair$;
