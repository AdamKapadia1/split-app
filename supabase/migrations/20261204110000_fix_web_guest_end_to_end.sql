-- Web guests could select a name and open Split, then every item tap failed.
--
-- An existing unpaid guest (opened on another device, or created before the
-- session backfill) has no guest_session_id in localStorage. The claim path
-- treated that as an anonymous user with no identity, and claim_bill_item
-- turned the refusal into 22023. A mismatched stored session must not be
-- required. A valid share token plus that unpaid participant id is enough.
-- The seat's guest_session_id is filled in when it is missing.
--
-- Taps on the host's paid pill cannot change the host's claims. This path
-- does not change who paid the bill and does not rewrite group balance rows.
-- recalculate_shared_bill is called with sync disabled for these callers.
--
-- Idempotent. Run this file in the Supabase SQL editor if it is not applied yet.

UPDATE public.receipt_share_participants AS dup
SET guest_session_id = gen_random_uuid()::text
WHERE dup.guest_session_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM public.receipt_share_participants AS earlier
    WHERE earlier.receipt_id = dup.receipt_id
      AND earlier.guest_session_id = dup.guest_session_id
      AND earlier.id <> dup.id
      AND (earlier.created_at, earlier.id) < (dup.created_at, dup.id)
  );

CREATE UNIQUE INDEX IF NOT EXISTS receipt_share_participants_guest_session
  ON public.receipt_share_participants (receipt_id, guest_session_id)
  WHERE guest_session_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.web_guest_claim_seat(
  p_share_token text,
  p_participant_id uuid,
  p_item_id uuid,
  p_twelfths integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_receipt uuid;
  v_host uuid;
  v_seat public.receipt_share_participants%ROWTYPE;
  v_quantity integer;
  v_line bigint;
  v_total bigint;
  v_as_guest boolean := false;
  v_guest text;
  v_user uuid;
  v_name text;
  v_others bigint := 0;
  v_share_ticks bigint := 0;
  v_paid bigint := 0;
  v_current bigint := 0;
  v_locked_pence bigint := 0;
  v_blocked bigint := 0;
  v_room bigint := 0;
  v_target bigint := 0;
  v_need bigint := 0;
  v_alloc bigint := 0;
  v_twelfths integer := 0;
BEGIN
  IF p_participant_id IS NULL OR p_item_id IS NULL OR NOT public.share_token_is_usable(p_share_token) THEN
    RAISE EXCEPTION 'invalid share token' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('split.skip_share_sync', 'on', true);
  PERFORM set_config('split.project_claims', 'on', true);

  SELECT r.id, r.host_id
  INTO v_receipt, v_host
  FROM public.receipts r
  WHERE r.share_token = p_share_token
    AND r.share_enabled IS TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid share token' USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_seat
  FROM public.receipt_share_participants p
  WHERE p.id = p_participant_id
    AND p.receipt_id = v_receipt
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid participant' USING ERRCODE = 'P0001';
  END IF;

  IF v_seat.is_host IS TRUE OR v_seat.user_id IS NOT DISTINCT FROM v_host THEN
    RAISE EXCEPTION 'host items are confirmed by the host' USING ERRCODE = '42501';
  END IF;
  IF v_seat.is_paid IS TRUE THEN
    RAISE EXCEPTION 'This share is already marked paid.' USING ERRCODE = 'P0001';
  END IF;

  SELECT
    GREATEST(COALESCE(i.quantity, 1), 1),
    GREATEST(COALESCE(
      i.line_total_pence,
      ROUND(COALESCE(i.price, 0) * 100)::bigint * GREATEST(COALESCE(i.quantity, 1), 1)
    ), 0)
  INTO v_quantity, v_line
  FROM public.items i
  WHERE i.id = p_item_id
    AND i.receipt_id = v_receipt
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid item' USING ERRCODE = '22023';
  END IF;

  v_total := v_quantity::bigint * 720720;
  v_name := left(COALESCE(nullif(btrim(v_seat.display_name), ''), 'Guest'), 80);

  IF v_seat.user_id IS NULL THEN
    v_as_guest := true;
    v_user := NULL;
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
  ELSE
    v_as_guest := false;
    v_guest := NULL;
    v_user := v_seat.user_id;
  END IF;

  SELECT
    COALESCE(SUM(c.claimed_ticks) FILTER (WHERE NOT (
      (v_as_guest AND nullif(btrim(c.guest_session_id), '') = v_guest)
      OR (
        NOT v_as_guest
        AND v_user IS NOT NULL
        AND c.claimant_user_id = v_user
        AND nullif(btrim(c.guest_session_id), '') IS NULL
      )
    )), 0),
    COALESCE(SUM(c.allocated_pence) FILTER (WHERE
      NOT (
        (v_as_guest AND nullif(btrim(c.guest_session_id), '') = v_guest)
        OR (
          NOT v_as_guest
          AND v_user IS NOT NULL
          AND c.claimant_user_id = v_user
          AND nullif(btrim(c.guest_session_id), '') IS NULL
        )
      )
      OR (
        c.status = 'paid'
        AND (
          (v_as_guest AND nullif(btrim(c.guest_session_id), '') = v_guest)
          OR (
            NOT v_as_guest
            AND v_user IS NOT NULL
            AND c.claimant_user_id = v_user
            AND nullif(btrim(c.guest_session_id), '') IS NULL
          )
        )
      )
    ), 0),
    COALESCE(SUM(c.claimed_ticks) FILTER (WHERE
      c.status = 'paid'
      AND (
        (v_as_guest AND nullif(btrim(c.guest_session_id), '') = v_guest)
        OR (
          NOT v_as_guest
          AND v_user IS NOT NULL
          AND c.claimant_user_id = v_user
          AND nullif(btrim(c.guest_session_id), '') IS NULL
        )
      )
    ), 0),
    COALESCE(SUM(c.claimed_ticks) FILTER (WHERE
      (v_as_guest AND nullif(btrim(c.guest_session_id), '') = v_guest)
      OR (
        NOT v_as_guest
        AND v_user IS NOT NULL
        AND c.claimant_user_id = v_user
        AND nullif(btrim(c.guest_session_id), '') IS NULL
      )
    ), 0)
  INTO v_others, v_locked_pence, v_paid, v_current
  FROM public.bill_item_claims c
  WHERE c.bill_item_id = p_item_id
    AND c.bill_id = v_receipt
    AND c.status IN ('claimed', 'paid');

  SELECT COALESCE(SUM(
    CASE
      WHEN c.participant_id = v_seat.id THEN 0
      WHEN c.claimed_twelfths IS NULL THEN LEAST(12, v_quantity * 12)
      ELSE LEAST(GREATEST(c.claimed_twelfths, 0), v_quantity * 12)
    END
  ), 0)::bigint * 720720 / 12
  INTO v_share_ticks
  FROM public.receipt_share_claims c
  WHERE c.item_id = p_item_id
    AND c.receipt_id = v_receipt;

  v_blocked := GREATEST(v_others, v_share_ticks);
  v_room := GREATEST(0, v_total - v_blocked - v_paid);
  v_target := LEAST(GREATEST(COALESCE(p_twelfths, 0), 0)::bigint * 720720 / 12, v_paid + v_room);
  IF v_target < v_paid THEN
    v_target := v_paid;
  END IF;
  v_twelfths := ((v_target * 12) / 720720)::integer;

  IF COALESCE(p_twelfths, 0) > 0 AND v_twelfths = 0 AND v_current = 0 THEN
    RAISE EXCEPTION 'That item is already claimed.' USING ERRCODE = 'P0001';
  END IF;

  IF v_twelfths = 0 THEN
    DELETE FROM public.receipt_share_claims
    WHERE item_id = p_item_id
      AND participant_id = v_seat.id
      AND receipt_id = v_receipt;
  ELSE
    INSERT INTO public.receipt_share_claims (
      receipt_id, item_id, participant_id, claimed_twelfths, projected_from_ledger
    ) VALUES (
      v_receipt, p_item_id, v_seat.id, v_twelfths, true
    )
    ON CONFLICT (item_id, participant_id)
    DO UPDATE SET
      claimed_twelfths = EXCLUDED.claimed_twelfths,
      projected_from_ledger = true
    WHERE public.receipt_share_claims.item_id = EXCLUDED.item_id
      AND public.receipt_share_claims.participant_id = EXCLUDED.participant_id;
  END IF;

  IF v_target IS DISTINCT FROM v_current THEN
    DELETE FROM public.bill_item_claims c
    WHERE c.bill_item_id = p_item_id
      AND c.bill_id = v_receipt
      AND c.status = 'claimed'
      AND (
        (v_as_guest AND nullif(btrim(c.guest_session_id), '') = v_guest)
        OR (
          NOT v_as_guest
          AND v_user IS NOT NULL
          AND c.claimant_user_id = v_user
          AND nullif(btrim(c.guest_session_id), '') IS NULL
        )
      );

    v_need := v_target - v_paid;
    IF v_need > 0 THEN
      v_alloc := public.ledger_allocate_claim_pence(
        v_line,
        v_total,
        v_others + v_paid,
        v_locked_pence,
        v_need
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
        v_receipt,
        p_item_id,
        CASE WHEN v_as_guest THEN NULL ELSE v_user END,
        CASE WHEN v_as_guest THEN v_guest ELSE NULL END,
        v_name,
        v_need,
        GREATEST(COALESCE(v_alloc, 0), 0),
        'claimed',
        gen_random_uuid()
      );
    END IF;
  END IF;

  UPDATE public.items i
  SET
    total_ticks = CASE
      WHEN i.total_ticks IS NULL OR i.total_ticks < v_total THEN v_total
      ELSE i.total_ticks
    END,
    claimed_ticks = LEAST(
      CASE
        WHEN i.total_ticks IS NULL OR i.total_ticks < v_total THEN v_total
        ELSE i.total_ticks
      END,
      COALESCE((
        SELECT SUM(c.claimed_ticks)
        FROM public.bill_item_claims c
        WHERE c.bill_item_id = i.id
          AND c.status IN ('claimed', 'paid')
      ), 0)
    )
  WHERE i.id = p_item_id
    AND i.receipt_id = v_receipt;

  PERFORM set_config('split.project_claims', 'off', true);
  PERFORM set_config('split.skip_share_sync', 'off', true);
END;
$fn$;

REVOKE ALL ON FUNCTION public.web_guest_claim_seat(text, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;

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


UPDATE public.receipt_share_participants AS p
SET guest_session_id = CASE
  WHEN EXISTS (
    SELECT 1
    FROM public.receipt_share_participants AS taken
    WHERE taken.receipt_id = p.receipt_id
      AND taken.id <> p.id
      AND taken.guest_session_id = p.id::text
  ) THEN gen_random_uuid()::text
  ELSE p.id::text
END
WHERE p.is_guest IS TRUE
  AND p.user_id IS NULL
  AND p.is_host IS NOT TRUE
  AND p.guest_session_id IS NULL;
