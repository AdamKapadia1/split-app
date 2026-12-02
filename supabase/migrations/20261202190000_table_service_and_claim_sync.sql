-- 1-of-N service and one claim ledger for the host app and the shared page.
--
-- Additive only. Build 14 still receives every key it already reads.
-- service_split_mode stays 'proportional' or 'equal'. A 1-of-N split is
-- service_split_mode = 'equal' plus service_party_size. Claim stays
-- 'proportional' on that legacy column and 'claim' on service_assignment.
-- A toggle that omits claimed_twelfths still claims or releases the whole item.
-- Null claimed_twelfths is never overwritten by the ledger projection.

ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS service_party_size integer,
  ADD COLUMN IF NOT EXISTS service_claim_key text;

ALTER TABLE public.receipt_share_claims
  ADD COLUMN IF NOT EXISTS projected_from_ledger boolean NOT NULL DEFAULT false;

ALTER TABLE public.receipt_share_participants
  ADD COLUMN IF NOT EXISTS guest_session_id text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_service_party_size_range') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_service_party_size_range
      CHECK (service_party_size IS NULL OR (service_party_size >= 1 AND service_party_size <= 50));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_service_claim_key_length') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_service_claim_key_length
      CHECK (service_claim_key IS NULL OR char_length(service_claim_key) BETWEEN 1 AND 80);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS receipt_share_participants_guest_session
  ON public.receipt_share_participants (receipt_id, guest_session_id)
  WHERE guest_session_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.guard_host_claim_writer()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_participant uuid;
  v_host uuid;
  v_is_host boolean;
  v_user uuid;
BEGIN
  -- Set only inside sync_share_claims_from_ledger, for the host's own projection.
  IF current_setting('split.project_claims', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  v_participant := COALESCE(NEW.participant_id, OLD.participant_id);
  SELECT p.is_host, p.user_id, r.host_id
  INTO v_is_host, v_user, v_host
  FROM public.receipt_share_participants p
  JOIN public.receipts r ON r.id = p.receipt_id
  WHERE p.id = v_participant;

  IF COALESCE(v_is_host, false) OR (v_host IS NOT NULL AND v_user IS NOT DISTINCT FROM v_host) THEN
    IF auth.uid() IS DISTINCT FROM v_host THEN
      RAISE EXCEPTION 'host items are confirmed by the host' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_share_claims_from_ledger(p_receipt_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_participant uuid;
  v_twelfths integer;
  v_name text;
  v_changed boolean := false;
  v_count integer := 0;
BEGIN
  IF p_receipt_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM set_config('split.project_claims', 'on', true);
  PERFORM public.seed_share_participants(p_receipt_id);

  FOR r IN
    SELECT
      c.bill_item_id AS item_id,
      c.claimant_user_id,
      nullif(btrim(c.guest_session_id), '') AS guest_session_id,
      left(btrim(max(c.claimant_display_name)), 80) AS display_name,
      SUM(c.claimed_ticks)::bigint AS ticks
    FROM public.bill_item_claims c
    WHERE c.bill_id = p_receipt_id
      AND c.status IN ('claimed', 'paid')
      AND c.claimed_ticks > 0
    GROUP BY c.bill_item_id, c.claimant_user_id, nullif(btrim(c.guest_session_id), '')
  LOOP
    v_twelfths := GREATEST(0, ((r.ticks * 12) / 720720)::integer);
    IF r.ticks > 0 AND v_twelfths = 0 THEN
      v_twelfths := 1;
    END IF;
    IF v_twelfths <= 0 THEN
      CONTINUE;
    END IF;

    v_participant := NULL;
    IF r.guest_session_id IS NOT NULL THEN
      SELECT p.id
      INTO v_participant
      FROM public.receipt_share_participants p
      WHERE p.receipt_id = p_receipt_id
        AND p.guest_session_id = r.guest_session_id
      LIMIT 1;
      IF v_participant IS NULL THEN
        v_name := COALESCE(public.sanitize_share_name(r.display_name), 'Guest');
        INSERT INTO public.receipt_share_participants (
          receipt_id, user_id, display_name, is_guest, is_host, guest_session_id
        ) VALUES (
          p_receipt_id, NULL, v_name, true, false, r.guest_session_id
        )
        RETURNING id INTO v_participant;
        v_changed := true;
      END IF;
    ELSE
      SELECT p.id
      INTO v_participant
      FROM public.receipt_share_participants p
      WHERE p.receipt_id = p_receipt_id
        AND p.user_id = r.claimant_user_id
        AND p.is_guest = false
      ORDER BY p.is_host DESC, p.created_at, p.id
      LIMIT 1;
    END IF;

    IF v_participant IS NULL THEN
      CONTINUE;
    END IF;

    INSERT INTO public.receipt_share_claims (
      receipt_id, item_id, participant_id, claimed_twelfths, projected_from_ledger
    ) VALUES (
      p_receipt_id, r.item_id, v_participant, v_twelfths, true
    )
    ON CONFLICT (item_id, participant_id)
    DO UPDATE SET
      claimed_twelfths = EXCLUDED.claimed_twelfths,
      projected_from_ledger = true
    WHERE public.receipt_share_claims.claimed_twelfths IS NOT NULL
      AND (
        public.receipt_share_claims.claimed_twelfths IS DISTINCT FROM EXCLUDED.claimed_twelfths
        OR public.receipt_share_claims.projected_from_ledger IS DISTINCT FROM true
      );
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count > 0 THEN
      v_changed := true;
    END IF;
  END LOOP;

  DELETE FROM public.receipt_share_claims c
  WHERE c.receipt_id = p_receipt_id
    AND c.projected_from_ledger IS TRUE
    AND NOT EXISTS (
      SELECT 1
      FROM public.bill_item_claims b
      JOIN public.receipt_share_participants p ON p.id = c.participant_id
      WHERE b.bill_id = p_receipt_id
        AND b.bill_item_id = c.item_id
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
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    v_changed := true;
  END IF;

  PERFORM set_config('split.project_claims', 'off', true);
  RETURN v_changed;
END;
$$;

CREATE OR REPLACE FUNCTION public.mirror_share_twelfths_to_ledger(
  p_receipt_id uuid,
  p_item_id uuid,
  p_participant_id uuid,
  p_twelfths integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_guest text;
  v_user uuid;
  v_name text;
  v_is_host boolean;
  v_line bigint;
  v_total bigint;
  v_prev_ticks bigint;
  v_prev_pence bigint;
  v_ticks bigint;
  v_allocated bigint;
BEGIN
  IF p_receipt_id IS NULL OR p_item_id IS NULL OR p_participant_id IS NULL THEN
    RETURN;
  END IF;

  SELECT p.guest_session_id, p.user_id, p.display_name, p.is_host
  INTO v_guest, v_user, v_name, v_is_host
  FROM public.receipt_share_participants p
  WHERE p.id = p_participant_id
    AND p.receipt_id = p_receipt_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_guest IS NULL AND v_is_host IS NOT TRUE AND v_user IS NULL THEN
    v_guest := p_participant_id::text;
    UPDATE public.receipt_share_participants
    SET guest_session_id = v_guest
    WHERE id = p_participant_id
      AND receipt_id = p_receipt_id
      AND guest_session_id IS NULL;
  END IF;

  PERFORM set_config('split.skip_share_sync', 'on', true);

  SELECT i.line_total_pence, i.total_ticks
  INTO v_line, v_total
  FROM public.items i
  WHERE i.id = p_item_id
    AND i.receipt_id = p_receipt_id
  FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RETURN;
  END IF;

  IF v_is_host IS TRUE OR v_guest IS NULL THEN
    DELETE FROM public.bill_item_claims
    WHERE bill_id = p_receipt_id
      AND bill_item_id = p_item_id
      AND claimant_user_id = v_user
      AND nullif(btrim(guest_session_id), '') IS NULL;
  ELSE
    DELETE FROM public.bill_item_claims
    WHERE bill_id = p_receipt_id
      AND bill_item_id = p_item_id
      AND nullif(btrim(guest_session_id), '') = v_guest;
  END IF;

  UPDATE public.items
  SET claimed_ticks = COALESCE((
    SELECT SUM(c.claimed_ticks)
    FROM public.bill_item_claims c
    WHERE c.bill_item_id = p_item_id
      AND c.status IN ('claimed', 'paid')
  ), 0)
  WHERE id = p_item_id
    AND receipt_id = p_receipt_id;

  IF COALESCE(p_twelfths, 0) <= 0 THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RETURN;
  END IF;

  v_ticks := p_twelfths::bigint * (720720 / 12);
  SELECT COALESCE(SUM(c.claimed_ticks), 0), COALESCE(SUM(c.allocated_pence), 0)
  INTO v_prev_ticks, v_prev_pence
  FROM public.bill_item_claims c
  WHERE c.bill_item_id = p_item_id
    AND c.status IN ('claimed', 'paid');

  IF v_total IS NULL OR v_total <= 0 THEN
    v_total := 720720;
  END IF;
  IF v_line IS NULL OR v_line < 0 THEN
    v_line := 0;
  END IF;
  IF v_prev_ticks + v_ticks > v_total THEN
    PERFORM set_config('split.skip_share_sync', 'off', true);
    RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
  END IF;

  v_allocated := public.ledger_allocate_claim_pence(v_line, v_total, v_prev_ticks, v_prev_pence, v_ticks);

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
    p_receipt_id,
    p_item_id,
    CASE WHEN v_is_host IS TRUE OR v_guest IS NULL THEN v_user ELSE NULL END,
    CASE WHEN v_is_host IS TRUE OR v_guest IS NULL THEN NULL ELSE v_guest END,
    left(COALESCE(v_name, 'Guest'), 80),
    v_ticks,
    v_allocated,
    'claimed',
    gen_random_uuid()
  );

  UPDATE public.items
  SET claimed_ticks = COALESCE((
    SELECT SUM(c.claimed_ticks)
    FROM public.bill_item_claims c
    WHERE c.bill_item_id = p_item_id
      AND c.status IN ('claimed', 'paid')
  ), 0)
  WHERE id = p_item_id
    AND receipt_id = p_receipt_id;

  PERFORM set_config('split.skip_share_sync', 'off', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.ensure_share_guest(
  p_receipt_id uuid,
  p_guest_session_id text,
  p_display_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor uuid;
  v_host uuid;
  v_name text;
  v_session text;
  v_id uuid;
BEGIN
  v_actor := auth.uid();
  IF v_actor IS NULL OR p_receipt_id IS NULL THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;

  SELECT r.host_id
  INTO v_host
  FROM public.receipts r
  WHERE r.id = p_receipt_id;
  IF v_host IS NULL OR v_actor IS DISTINCT FROM v_host THEN
    RAISE EXCEPTION 'Not authorised' USING ERRCODE = '42501';
  END IF;

  v_name := public.require_share_guest_name(p_display_name);
  v_session := nullif(btrim(p_guest_session_id), '');
  IF v_session IS NULL OR char_length(v_session) < 8 OR char_length(v_session) > 80 THEN
    RAISE EXCEPTION 'invalid guest' USING ERRCODE = '22023';
  END IF;

  PERFORM public.seed_share_participants(p_receipt_id);

  INSERT INTO public.receipt_share_participants (
    receipt_id, user_id, display_name, is_guest, is_host, guest_session_id
  ) VALUES (
    p_receipt_id, NULL, v_name, true, false, v_session
  )
  ON CONFLICT (receipt_id, guest_session_id) WHERE guest_session_id IS NOT NULL
  DO UPDATE SET display_name = EXCLUDED.display_name
  WHERE public.receipt_share_participants.receipt_id = EXCLUDED.receipt_id
    AND public.receipt_share_participants.guest_session_id = EXCLUDED.guest_session_id
    AND public.receipt_share_participants.display_name IS DISTINCT FROM EXCLUDED.display_name
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT p.id
    INTO v_id
    FROM public.receipt_share_participants p
    WHERE p.receipt_id = p_receipt_id
      AND p.guest_session_id = v_session;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.receipt_uses_explicit_share(p_receipt_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.receipts r
    WHERE r.id = p_receipt_id
      AND (
        r.service_party_size IS NOT NULL
        OR r.service_assignment = 'claim'
      )
  ) OR EXISTS (
    SELECT 1
    FROM public.receipt_share_claims c
    WHERE c.receipt_id = p_receipt_id
      AND c.claimed_twelfths IS NOT NULL
  );
$$;

-- Kept so a Build 14 bill (no party size, no fractional claims, not claim-mode)
-- still uses the shipped whole-item allocation.
CREATE OR REPLACE FUNCTION public.recalculate_shared_bill_legacy(p_receipt_id uuid, p_sync_splits boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_total bigint;
  v_weight bigint := 0;
  v_base_sum bigint := 0;
  v_leftover bigint := 0;
  v_item record;
  v_count int;
  v_base bigint;
  v_rem bigint;
  v_index int;
  v_ids uuid[];
BEGIN
  UPDATE public.receipt_share_participants
  SET items_subtotal_pence = 0,
      service_charge_pence = 0,
      amount_owed_pence = 0
  WHERE receipt_id = p_receipt_id;

  SELECT GREATEST(round(COALESCE(total_amount, 0) * 100)::bigint, 0)
  INTO v_total
  FROM public.receipts
  WHERE id = p_receipt_id;

  DROP TABLE IF EXISTS pg_temp.item_pence_alloc;
  CREATE TEMP TABLE item_pence_alloc (
    item_id uuid PRIMARY KEY,
    line_pence bigint NOT NULL,
    adjusted_pence bigint NOT NULL,
    fraction bigint NOT NULL
  ) ON COMMIT DROP;

  INSERT INTO item_pence_alloc (item_id, line_pence, adjusted_pence, fraction)
  SELECT
    i.id,
    GREATEST(round(COALESCE(i.price, 0) * 100)::bigint, 0) * GREATEST(COALESCE(i.quantity, 1), 1)::bigint,
    0,
    0
  FROM public.items i
  WHERE i.receipt_id = p_receipt_id;

  SELECT COALESCE(SUM(line_pence), 0) INTO v_weight FROM item_pence_alloc;

  IF v_weight = v_total THEN
    UPDATE item_pence_alloc SET adjusted_pence = line_pence
    WHERE item_id IS NOT NULL;
  ELSIF v_weight <= 0 THEN
    SELECT count(*) INTO v_count FROM item_pence_alloc;
    IF v_count > 0 THEN
      v_base := v_total / v_count;
      v_rem := v_total % v_count;
      UPDATE item_pence_alloc AS row
      SET adjusted_pence = v_base + CASE WHEN ranked.rank <= v_rem THEN 1 ELSE 0 END
      FROM (
        SELECT item_id, ROW_NUMBER() OVER (ORDER BY item_id) AS rank
        FROM item_pence_alloc
      ) ranked
      WHERE row.item_id = ranked.item_id;
    END IF;
  ELSE
    UPDATE item_pence_alloc
    SET
      adjusted_pence = (v_total * line_pence) / v_weight,
      fraction = (v_total * line_pence) % v_weight
    WHERE item_id IS NOT NULL;
    SELECT COALESCE(SUM(adjusted_pence), 0) INTO v_base_sum FROM item_pence_alloc;
    v_leftover := v_total - v_base_sum;
    IF v_leftover > 0 THEN
      UPDATE item_pence_alloc AS row
      SET adjusted_pence = row.adjusted_pence + 1
      FROM (
        SELECT item_id, ROW_NUMBER() OVER (ORDER BY fraction DESC, item_id ASC) AS rank
        FROM item_pence_alloc
      ) ranked
      WHERE row.item_id = ranked.item_id
        AND ranked.rank <= v_leftover;
    END IF;
  END IF;

  FOR v_item IN
    SELECT item_id, line_pence, adjusted_pence FROM item_pence_alloc
  LOOP
    SELECT COALESCE(array_agg(c.participant_id ORDER BY c.participant_id), ARRAY[]::uuid[])
    INTO v_ids
    FROM public.receipt_share_claims c
    WHERE c.item_id = v_item.item_id;

    v_count := COALESCE(array_length(v_ids, 1), 0);
    IF v_count = 0 THEN
      CONTINUE;
    END IF;

    v_base := v_item.line_pence / v_count;
    v_rem := v_item.line_pence % v_count;
    FOR v_index IN 1..v_count LOOP
      UPDATE public.receipt_share_participants
      SET items_subtotal_pence = items_subtotal_pence + v_base + CASE WHEN v_index <= v_rem THEN 1 ELSE 0 END
      WHERE id = v_ids[v_index]
        AND receipt_id = p_receipt_id;
    END LOOP;

    v_base := v_item.adjusted_pence / v_count;
    v_rem := v_item.adjusted_pence % v_count;
    FOR v_index IN 1..v_count LOOP
      UPDATE public.receipt_share_participants
      SET amount_owed_pence = amount_owed_pence + v_base + CASE WHEN v_index <= v_rem THEN 1 ELSE 0 END
      WHERE id = v_ids[v_index]
        AND receipt_id = p_receipt_id;
    END LOOP;
  END LOOP;

  UPDATE public.receipt_share_participants
  SET service_charge_pence = GREATEST(amount_owed_pence - items_subtotal_pence, 0)
  WHERE receipt_id = p_receipt_id;

  PERFORM public.sync_receipt_status_from_share(p_receipt_id);

  IF p_sync_splits THEN
    PERFORM public.sync_shared_receipt_splits(p_receipt_id);
  END IF;
END;
$$;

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
          CASE WHEN p.is_host THEN 0 ELSE 1 END,
          lower(p.display_name),
          COALESCE(p.guest_session_id, COALESCE(p.user_id::text, p.id::text))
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

CREATE OR REPLACE FUNCTION public.recalculate_shared_bill(p_receipt_id uuid, p_sync_splits boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF public.receipt_uses_explicit_share(p_receipt_id) THEN
    PERFORM public.apply_explicit_share_math(p_receipt_id, p_sync_splits);
    RETURN;
  END IF;
  PERFORM public.recalculate_shared_bill_legacy(p_receipt_id, p_sync_splits);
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
      UPDATE public.receipt_share_participants
      SET guest_session_id = id::text
      WHERE id = v_participant
        AND receipt_id = v_id
        AND guest_session_id IS NULL;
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
    INTO v_capacity
    FROM public.items i
    WHERE i.id = v_item
      AND i.receipt_id = v_id;
    SELECT COALESCE(SUM(
      CASE
        WHEN c.participant_id = v_participant THEN 0
        WHEN c.claimed_twelfths IS NULL THEN v_capacity
        ELSE c.claimed_twelfths
      END
    ), 0)
    INTO v_taken
    FROM public.receipt_share_claims c
    WHERE c.item_id = v_item
      AND c.receipt_id = v_id;
    IF v_twelfths < 0 OR v_twelfths > v_capacity OR v_taken + v_twelfths > v_capacity THEN
      RAISE EXCEPTION 'invalid share' USING ERRCODE = '22023';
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
$$;

CREATE OR REPLACE FUNCTION public.project_bill_claim_to_share()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_receipt uuid;
  v_changed boolean;
BEGIN
  IF current_setting('split.skip_share_sync', true) = 'on' THEN
    RETURN NULL;
  END IF;
  v_receipt := COALESCE(NEW.bill_id, OLD.bill_id);
  IF v_receipt IS NULL THEN
    RETURN NULL;
  END IF;
  v_changed := public.sync_share_claims_from_ledger(v_receipt);
  IF v_changed THEN
    PERFORM public.recalculate_shared_bill(v_receipt);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS bill_item_claims_project_share ON public.bill_item_claims;
CREATE TRIGGER bill_item_claims_project_share
  AFTER INSERT OR UPDATE OR DELETE ON public.bill_item_claims
  FOR EACH ROW
  EXECUTE FUNCTION public.project_bill_claim_to_share();

REVOKE ALL ON FUNCTION public.sync_share_claims_from_ledger(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mirror_share_twelfths_to_ledger(uuid, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ensure_share_guest(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.receipt_uses_explicit_share(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.recalculate_shared_bill_legacy(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_explicit_share_math(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.project_bill_claim_to_share() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_share_guest(uuid, text, text) TO authenticated;

DO $$
DECLARE
  v_receipt uuid;
  v_changed boolean;
BEGIN
  FOR v_receipt IN
    SELECT DISTINCT c.bill_id
    FROM public.bill_item_claims c
  LOOP
    v_changed := public.sync_share_claims_from_ledger(v_receipt);
    IF v_changed THEN
      PERFORM public.recalculate_shared_bill(v_receipt);
    END IF;
  END LOOP;
END $$;
