-- Guest share ledger fields. Additive only.
-- Every key get_shared_bill already returned is unchanged, including
-- vat_pence (still tax_amount), unit_price_pence, and total_price_pence.
-- Build 14 ignores the new keys. A toggle without claimed_twelfths still
-- claims or releases the whole item.

ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS informational_vat_pence bigint,
  ADD COLUMN IF NOT EXISTS service_assignment text,
  ADD COLUMN IF NOT EXISTS service_claimed_by uuid;

ALTER TABLE public.receipt_share_claims
  ADD COLUMN IF NOT EXISTS claimed_twelfths integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_service_assignment_valid') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_service_assignment_valid
      CHECK (service_assignment IS NULL OR service_assignment IN ('proportional', 'equal', 'claim'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipt_share_claims_twelfths_valid') THEN
    ALTER TABLE public.receipt_share_claims
      ADD CONSTRAINT receipt_share_claims_twelfths_valid
      CHECK (claimed_twelfths IS NULL OR (claimed_twelfths >= 0 AND claimed_twelfths <= 2400));
  END IF;
END $$;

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
    r.service_claimed_by
  INTO
    v_items_pence, v_line_pence, v_service_pence, v_tip_pence, v_total_pence,
    v_tax_pence, v_discount_pence, v_info, v_assignment, v_service_claim
  FROM public.receipts r
  LEFT JOIN public.items i ON i.receipt_id = r.id
  WHERE r.id = v_id
  GROUP BY r.id, r.informational_vat_pence, r.service_assignment, r.service_split_mode, r.service_claimed_by,
           r.service_charge, r.tip_amount, r.total_amount, r.tax_amount, r.discount_pence;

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
          'is_host', (p.is_host OR p.user_id = v_host),
          'amount_owed', to_char(p.amount_owed_pence / 100.0, 'FM999999990.00'),
          'amount_owed_pence', p.amount_owed_pence,
          'items_subtotal_pence', p.items_subtotal_pence,
          'service_charge_pence', p.service_charge_pence,
          'is_paid', CASE WHEN p.is_host OR p.user_id = v_host THEN true ELSE p.is_paid END,
          'paid_at', p.paid_at,
          'is_guest', p.is_guest
        )
        ORDER BY p.created_at, p.id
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

CREATE OR REPLACE FUNCTION public.update_shared_bill_claim(
  p_share_token text,
  p_action text,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
  v_twelfths integer;
  v_quantity integer;
  v_mode text;
BEGIN
  IF NOT public.share_token_is_usable(p_share_token) THEN
    RAISE EXCEPTION 'invalid share token' USING ERRCODE = '22023';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('toggle_item_claim', 'set_paid_status', 'set_service_claim') THEN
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
      SET service_claimed_by = NULL
      WHERE id = v_id;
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
    SET service_claimed_by = v_participant
    WHERE id = v_id;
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

  IF v_item_text IS NOT NULL AND v_item_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;
  IF v_participant_text IS NOT NULL AND v_participant_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
  END IF;

  v_item := CASE WHEN v_item_text IS NULL THEN NULL ELSE v_item_text::uuid END;
  v_participant := CASE WHEN v_participant_text IS NULL THEN NULL ELSE v_participant_text::uuid END;

  IF v_participant IS NULL THEN
    IF v_payload->>'display_name' IS NULL THEN
      RAISE EXCEPTION 'Choose who is claiming' USING ERRCODE = '22023';
    END IF;
    v_name := public.require_share_guest_name(v_payload->>'display_name');
    SELECT p.id
    INTO v_participant
    FROM public.receipt_share_participants p
    WHERE p.receipt_id = v_id
      AND p.is_guest = true
      AND lower(p.display_name) = lower(v_name)
    ORDER BY p.created_at, p.id
    LIMIT 1;

    IF v_participant IS NULL THEN
      INSERT INTO public.receipt_share_participants (receipt_id, user_id, display_name, is_guest, is_host)
      VALUES (v_id, NULL, v_name, true, false)
      RETURNING id INTO v_participant;
    END IF;
  ELSE
    PERFORM 1
    FROM public.receipt_share_participants p
    WHERE p.id = v_participant
      AND p.receipt_id = v_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid participant' USING ERRCODE = '22023';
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

  -- New clients send claimed_twelfths. Build 14 omits it and keeps the toggle below.
  IF v_payload ? 'claimed_twelfths' THEN
    IF jsonb_typeof(v_payload->'claimed_twelfths') IS DISTINCT FROM 'number'
      OR (v_payload->>'claimed_twelfths') !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
    END IF;
    v_twelfths := (v_payload->>'claimed_twelfths')::integer;
    SELECT GREATEST(COALESCE(i.quantity, 1), 1) * 12
    INTO v_quantity
    FROM public.items i
    WHERE i.id = v_item;
    IF v_twelfths < 0 OR v_twelfths > v_quantity THEN
      RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
    END IF;
    IF v_twelfths = 0 THEN
      DELETE FROM public.receipt_share_claims
      WHERE item_id = v_item
        AND participant_id = v_participant;
    ELSE
      INSERT INTO public.receipt_share_claims (receipt_id, item_id, participant_id, claimed_twelfths)
      VALUES (v_id, v_item, v_participant, v_twelfths)
      ON CONFLICT (item_id, participant_id)
      DO UPDATE SET claimed_twelfths = EXCLUDED.claimed_twelfths
      WHERE public.receipt_share_claims.item_id = EXCLUDED.item_id
        AND public.receipt_share_claims.participant_id = EXCLUDED.participant_id;
    END IF;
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
      AND participant_id = v_participant;
  ELSE
    INSERT INTO public.receipt_share_claims (receipt_id, item_id, participant_id)
    VALUES (v_id, v_item, v_participant);
  END IF;

  PERFORM public.recalculate_shared_bill(v_id);
  RETURN public.get_shared_bill(p_share_token);
END;
$$;
