-- Web guest claims failed with SQLSTATE 42883.
--
-- public.apply_participant_item_ticks is
--   (uuid, uuid, text, text, boolean, bigint, text)
-- rebalance_share_item_ticks called it as
--   (uuid, uuid, text, text, boolean, numeric, text)
-- A CASE that mixes bigint tick math with bare integer literals (720720, 1, 0)
-- resolves to numeric. numeric is not an implicit cast to bigint, so Postgres
-- finds no matching function.
--
-- The call now casts every argument to the real signature. The tick expression
-- is bigint before it is passed. Security definer, search_path, and the rule
-- that only that participant's open ticks move are unchanged.
--
-- Idempotent. Run this file in the Supabase SQL editor if it is not applied yet.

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

REVOKE ALL ON FUNCTION public.rebalance_share_item_ticks(uuid, uuid) FROM PUBLIC, anon, authenticated;
