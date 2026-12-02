-- Stop the get_shared_bill read loop, and seat 1-of-N the same way the clients do.
--
-- Additive. Build 14 still calls get_shared_bill(text) and update_shared_bill_claim
-- with the same arguments and the same response keys. This migration does not
-- drop public tables, columns, or functions.
--
-- seed_share_participants used to UPDATE the host row on every read. That write
-- fired receipt_share_participants_broadcast, the client reloaded, and
-- get_shared_bill seeded again. Updates that would store the same values now
-- match zero rows. The broadcast trigger also ignores an UPDATE whose row did
-- not change.

CREATE OR REPLACE FUNCTION public.refresh_share_participant_names(p_receipt_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- The host label is owned by the update below. Refreshing it here would
  -- write a different name and the host update would write it back.
  UPDATE public.receipt_share_participants p
  SET display_name = public.share_person_name(p.user_id, p.display_name)
  WHERE p.receipt_id = p_receipt_id
    AND p.user_id IS NOT NULL
    AND p.is_guest = false
    AND p.is_host IS NOT TRUE
    AND p.user_id IS DISTINCT FROM (
      SELECT r.host_id FROM public.receipts r WHERE r.id = p_receipt_id
    )
    AND p.display_name IS DISTINCT FROM public.share_person_name(p.user_id, p.display_name);
END;
$$;

CREATE OR REPLACE FUNCTION public.seed_share_participants(p_receipt_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_host uuid;
  v_group uuid;
  v_member uuid;
BEGIN
  SELECT host_id, group_id
  INTO v_host, v_group
  FROM public.receipts
  WHERE id = p_receipt_id;

  IF v_host IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO public.receipt_share_participants (receipt_id, user_id, display_name, is_guest, is_host)
  VALUES (p_receipt_id, v_host, public.share_public_host_name(v_host), false, true)
  ON CONFLICT (receipt_id, user_id) WHERE user_id IS NOT NULL DO NOTHING;

  IF v_group IS NOT NULL AND to_regclass('public.group_members') IS NOT NULL THEN
    FOR v_member IN
      SELECT gm.user_id
      FROM public.group_members gm
      WHERE gm.group_id = v_group
        AND gm.user_id IS DISTINCT FROM v_host
    LOOP
      INSERT INTO public.receipt_share_participants (receipt_id, user_id, display_name, is_guest, is_host)
      VALUES (p_receipt_id, v_member, public.share_person_name(v_member, 'Member'), false, false)
      ON CONFLICT (receipt_id, user_id) WHERE user_id IS NOT NULL DO NOTHING;
    END LOOP;
  END IF;

  PERFORM public.refresh_share_participant_names(p_receipt_id);

  UPDATE public.receipt_share_participants
  SET is_host = true,
      display_name = public.share_public_host_name(v_host)
  WHERE receipt_id = p_receipt_id
    AND user_id = v_host
    AND is_guest = false
    AND (
      is_host IS DISTINCT FROM true
      OR display_name IS DISTINCT FROM public.share_public_host_name(v_host)
    );
END;
$$;

DROP TRIGGER IF EXISTS receipt_share_participants_broadcast ON public.receipt_share_participants;
DROP TRIGGER IF EXISTS receipt_share_participants_broadcast_update ON public.receipt_share_participants;

CREATE TRIGGER receipt_share_participants_broadcast
  AFTER INSERT OR DELETE ON public.receipt_share_participants
  FOR EACH ROW
  EXECUTE FUNCTION public.broadcast_split_sync();

CREATE TRIGGER receipt_share_participants_broadcast_update
  AFTER UPDATE ON public.receipt_share_participants
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION public.broadcast_split_sync();

CREATE OR REPLACE FUNCTION public.list_receipt_share_participants(p_receipt_id uuid)
RETURNS TABLE (
  id uuid,
  user_id uuid,
  guest_session_id text,
  display_name text,
  is_guest boolean,
  is_host boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.can_access_receipt(p_receipt_id) THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;

  PERFORM public.seed_share_participants(p_receipt_id);

  RETURN QUERY
  SELECT
    p.id,
    p.user_id,
    p.guest_session_id,
    p.display_name,
    p.is_guest,
    p.is_host
  FROM public.receipt_share_participants p
  WHERE p.receipt_id = p_receipt_id
  ORDER BY
    CASE WHEN p.is_host OR p.user_id IS NOT DISTINCT FROM (
      SELECT r.host_id FROM public.receipts r WHERE r.id = p_receipt_id
    ) THEN 0 ELSE 1 END,
    lower(btrim(p.display_name)),
    p.id;
END;
$$;

REVOKE ALL ON FUNCTION public.list_receipt_share_participants(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_receipt_share_participants(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.apply_explicit_share_math(p_receipt_id uuid, p_sync_splits boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
      COALESCE(
        i.line_total_pence,
        GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0) * GREATEST(COALESCE(i.quantity, 1), 1)
      ) AS line_pence
    FROM public.items i
    WHERE i.receipt_id = p_receipt_id
  LOOP
    SELECT COUNT(*)::integer, BOOL_AND(c.claimed_twelfths IS NULL)
    INTO v_count, v_legacy
    FROM public.receipt_share_claims c
    WHERE c.item_id = v_item.id;

    IF COALESCE(v_count, 0) = 0 THEN
      CONTINUE;
    END IF;

    v_line := GREATEST(COALESCE(v_item.line_pence, 0), 0);
    IF v_legacy IS TRUE THEN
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
      DELETE FROM share_weight_rows WHERE participant_id IS NOT NULL;
      INSERT INTO share_weight_rows (participant_id, weight)
      SELECT c.participant_id, GREATEST(COALESCE(c.claimed_twelfths, 12), 0)
      FROM public.receipt_share_claims c
      WHERE c.item_id = v_item.id
        AND GREATEST(COALESCE(c.claimed_twelfths, 12), 0) > 0;
      SELECT COALESCE(SUM(weight), 0) INTO v_weight_sum FROM share_weight_rows;
      IF v_weight_sum <= 0 OR v_line = 0 THEN
        CONTINUE;
      END IF;
      UPDATE share_weight_rows
      SET
        base_pence = (v_line * weight) / v_weight_sum,
        fraction = (v_line * weight) % v_weight_sum
      WHERE participant_id IS NOT NULL;
      SELECT v_line - COALESCE(SUM(base_pence), 0) INTO v_left FROM share_weight_rows;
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
      SET items_subtotal_pence = p.items_subtotal_pence + w.base_pence
      FROM share_weight_rows w
      WHERE p.id = w.participant_id
        AND p.receipt_id = p_receipt_id;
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
    -- 1 of N. Host first, then name, then the same tie-break the clients use.
    -- Only runs for an explicit party size. Proportional without one stays below.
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

  PERFORM public.sync_receipt_status_from_share(p_receipt_id);
  IF p_sync_splits THEN
    PERFORM public.sync_shared_receipt_splits(p_receipt_id);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_shared_bill(p_share_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
  v_host uuid;
  v_items_pence bigint;
  v_line_pence bigint;
  v_service_pence bigint;
  v_tip_pence bigint;
  v_total_pence bigint;
  v_tax_pence bigint;
  v_discount_pence bigint;
  v_info bigint;
  v_assignment text;
  v_service_claim uuid;
  v_party integer;
  v_claim_key text;
  v_changed boolean;
  v_payout jsonb;
  v_link text;
  v_owner_name text;
  v_payload jsonb;
BEGIN
  IF NOT public.share_token_is_usable(p_share_token) THEN
    RAISE EXCEPTION 'invalid share token' USING ERRCODE = '22023';
  END IF;

  SELECT r.id, r.host_id
  INTO v_id, v_host
  FROM public.receipts r
  WHERE r.share_token = p_share_token
    AND r.share_enabled = true;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM public.seed_share_participants(v_id);
  v_changed := public.sync_share_claims_from_ledger(v_id);
  IF v_changed THEN
    PERFORM public.recalculate_shared_bill(v_id);
  END IF;

  SELECT
    COALESCE(SUM(GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0) * GREATEST(COALESCE(i.quantity, 1), 1)::bigint), 0),
    COALESCE(SUM(
      COALESCE(
        i.line_total_pence,
        GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0) * GREATEST(COALESCE(i.quantity, 1), 1)
      )
    ), 0),
    GREATEST(round(COALESCE(r.service_charge, 0) * 100)::bigint, 0),
    GREATEST(round(COALESCE(r.tip_amount, 0) * 100)::bigint, 0),
    GREATEST(round(COALESCE(r.total_amount, 0) * 100)::bigint, 0),
    GREATEST(round(COALESCE(r.tax_amount, 0) * 100)::bigint, 0),
    GREATEST(COALESCE(r.discount_pence, 0), 0),
    r.informational_vat_pence,
    COALESCE(NULLIF(r.service_assignment, ''), CASE WHEN r.service_split_mode = 'equal' THEN 'equal' ELSE 'proportional' END),
    r.service_claimed_by,
    r.service_party_size,
    r.service_claim_key
  INTO
    v_items_pence, v_line_pence, v_service_pence, v_tip_pence, v_total_pence,
    v_tax_pence, v_discount_pence, v_info, v_assignment, v_service_claim, v_party, v_claim_key
  FROM public.receipts r
  LEFT JOIN public.items i ON i.receipt_id = r.id
  WHERE r.id = v_id
  GROUP BY r.id, r.informational_vat_pence, r.service_assignment, r.service_split_mode, r.service_claimed_by,
           r.service_charge, r.tip_amount, r.total_amount, r.tax_amount, r.discount_pence,
           r.service_party_size, r.service_claim_key;

  IF v_service_claim IS NULL AND v_claim_key IS NOT NULL THEN
    SELECT p.id
    INTO v_service_claim
    FROM public.receipt_share_participants p
    WHERE p.receipt_id = v_id
      AND (
        p.user_id::text = v_claim_key
        OR p.guest_session_id = v_claim_key
        OR ('guest:' || COALESCE(p.guest_session_id, '')) = v_claim_key
        OR p.id::text = v_claim_key
      )
    ORDER BY p.created_at, p.id
    LIMIT 1;
  END IF;

  IF v_info IS NULL THEN
    IF v_tax_pence > 0
      AND abs((v_line_pence + v_service_pence + v_tax_pence - v_discount_pence) - v_total_pence) <= 1
      AND abs((v_line_pence + v_service_pence - v_discount_pence) - v_total_pence) > 1 THEN
      v_info := v_tax_pence;
    ELSE
      v_info := 0;
    END IF;
  END IF;

  v_owner_name := public.share_public_host_name(v_host);
  v_payout := NULL;

  IF to_regclass('public.user_payout_methods') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'preferred_method', m.preferred_method,
      'monzo_handle', m.monzo_handle,
      'revolut_handle', m.revolut_handle,
      'paypal_handle', m.paypal_handle,
      'bank_account_name', m.bank_account_name,
      'bank_sort_code', m.bank_sort_code,
      'bank_account_number', m.bank_account_number
    )
    INTO v_payout
    FROM public.user_payout_methods m
    WHERE m.user_id = v_host;
  END IF;

  IF to_regclass('public.profiles') IS NOT NULL AND EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'profiles'
      AND column_name = 'payment_link'
  ) THEN
    EXECUTE 'SELECT payment_link FROM public.profiles WHERE id = $1'
      INTO v_link
      USING v_host;
    IF v_link ~ '^https://(monzo|revolut|paypal)\.me/[A-Za-z0-9._-]{2,64}/?$' THEN
      v_payout := COALESCE(v_payout, '{}'::jsonb) || jsonb_build_object('payment_link', v_link);
    END IF;
  END IF;

  SELECT jsonb_build_object(
    'bill', jsonb_build_object(
      'id', r.id,
      'merchant_name', COALESCE(NULLIF(btrim(r.merchant_name), ''), NULLIF(btrim(r.restaurant_name), ''), 'Receipt'),
      'bill_date', r.created_at,
      'currency', COALESCE(NULLIF(btrim(r.currency_code), ''), 'GBP'),
      'subtotal_pence', GREATEST(round(COALESCE(r.subtotal, 0) * 100)::bigint, 0),
      'vat_amount', COALESCE(r.tax_amount, 0),
      'vat_pence', GREATEST(round(COALESCE(r.tax_amount, 0) * 100)::bigint, 0),
      'service_charge_amount', COALESCE(r.service_charge, 0),
      'service_charge_pence', v_service_pence,
      'service_charge_rate', CASE
        WHEN COALESCE(r.subtotal, 0) > 0 THEN round(COALESCE(r.service_charge, 0) / r.subtotal, 4)
        ELSE NULL
      END,
      'tip_amount', COALESCE(r.tip_amount, 0),
      'tip_pence', v_tip_pence,
      'total_amount', COALESCE(r.total_amount, 0),
      'total_pence', v_total_pence,
      'is_reconciled', (
        abs(v_items_pence - v_total_pence) <= 1
        OR abs(v_items_pence + v_service_pence + v_tip_pence - v_total_pence) <= 1
      ),
      'created_at', r.created_at,
      'host_confirmed_at', (
        SELECT p.host_confirmed_at
        FROM public.receipt_share_participants p
        WHERE p.receipt_id = r.id
          AND p.is_host
        ORDER BY p.created_at, p.id
        LIMIT 1
      ),
      'viewer_is_host', (auth.uid() IS NOT DISTINCT FROM v_host),
      'informational_vat_pence', GREATEST(v_info, 0),
      'service_assignment', v_assignment,
      'service_party_size', CASE WHEN v_party BETWEEN 1 AND 50 THEN v_party ELSE NULL END,
      'service_claimed_by', v_service_claim
    ),
    'owner', jsonb_build_object(
      'display_name', v_owner_name,
      'host_display_name', v_owner_name,
      'payout_details', v_payout
    ),
    'items', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', i.id,
          'name', COALESCE(NULLIF(btrim(i.display_name), ''), i.original_name),
          'quantity', GREATEST(COALESCE(i.quantity, 1), 1),
          'unit_price', COALESCE(i.price, 0),
          'unit_price_pence', GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0),
          'total_price', round(COALESCE(i.price, 0) * GREATEST(COALESCE(i.quantity, 1), 1), 2),
          'total_price_pence', GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0) * GREATEST(COALESCE(i.quantity, 1), 1),
          'line_total_pence', COALESCE(
            i.line_total_pence,
            GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0) * GREATEST(COALESCE(i.quantity, 1), 1)
          ),
          'claimed_by', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'id', p.id,
                'display_name', CASE
                  WHEN p.is_host OR p.user_id = v_host THEN v_owner_name
                  ELSE p.display_name
                END,
                'user_id', p.user_id,
                'is_host', (p.is_host OR p.user_id = v_host),
                'claimed_twelfths', c.claimed_twelfths
              )
              ORDER BY p.id
            )
            FROM public.receipt_share_claims c
            JOIN public.receipt_share_participants p ON p.id = c.participant_id
            WHERE c.item_id = i.id
          ), '[]'::jsonb)
        )
        ORDER BY i.line_index NULLS LAST, i.id
      )
      FROM public.items i
      WHERE i.receipt_id = r.id
    ), '[]'::jsonb),
    'participants', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'display_name', CASE
            WHEN p.is_host OR p.user_id = v_host THEN v_owner_name
            ELSE p.display_name
          END,
          'user_id', p.user_id,
          'guest_session_id', p.guest_session_id,
          'is_host', (p.is_host OR p.user_id = v_host),
          'amount_owed', to_char(p.amount_owed_pence / 100.0, 'FM999999990.00'),
          'amount_owed_pence', p.amount_owed_pence,
          'items_subtotal_pence', p.items_subtotal_pence,
          'service_charge_pence', p.service_charge_pence,
          'is_paid', CASE WHEN p.is_host OR p.user_id = v_host THEN true ELSE p.is_paid END,
          'paid_at', p.paid_at,
          'is_guest', p.is_guest
        )
        ORDER BY
          CASE WHEN p.is_host OR p.user_id IS NOT DISTINCT FROM v_host THEN 0 ELSE 1 END,
          lower(btrim(p.display_name)),
          p.id
      )
      FROM public.receipt_share_participants p
      WHERE p.receipt_id = r.id
    ), '[]'::jsonb)
  )
  INTO v_payload
  FROM public.receipts r
  WHERE r.id = v_id;

  RETURN v_payload;
END;
$$;
