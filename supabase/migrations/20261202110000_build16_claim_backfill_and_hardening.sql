-- Build 16: heal legacy ledger rows and stop claim_bill_item from raising
-- on states the client already knows how to show.
--
-- Root causes this closes:
-- 1. Receipts inserted after Build 15 left integer pence columns NULL (no receipt trigger).
-- 2. Legacy public.splits rows never moved into claimed_ticks / bill_item_claims,
--    so a later claim_bill_item treated an already-assigned line as free, then
--    the check constraint raised instead of returning JSON.
-- 3. Expected business states used ad-hoc codes and any other SQLSTATE escaped
--    as an unhandled Postgres exception (opaque CLAIM_FAILED in the client).

ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS claimable_subtotal_pence bigint,
  ADD COLUMN IF NOT EXISTS service_charge_pence bigint,
  ADD COLUMN IF NOT EXISTS discount_pence bigint,
  ADD COLUMN IF NOT EXISTS grand_total_pence bigint,
  ADD COLUMN IF NOT EXISTS variance_pence bigint,
  ADD COLUMN IF NOT EXISTS table_headcount integer,
  ADD COLUMN IF NOT EXISTS service_split_mode text,
  ADD COLUMN IF NOT EXISTS reconciliation_status text;

UPDATE public.receipts
SET
  claimable_subtotal_pence = COALESCE(claimable_subtotal_pence, ROUND(COALESCE(subtotal, 0) * 100)::bigint),
  service_charge_pence = COALESCE(service_charge_pence, ROUND(COALESCE(service_charge, 0) * 100)::bigint),
  discount_pence = COALESCE(discount_pence, 0),
  grand_total_pence = COALESCE(grand_total_pence, ROUND(COALESCE(total_amount, 0) * 100)::bigint),
  variance_pence = COALESCE(variance_pence, 0),
  service_split_mode = COALESCE(service_split_mode, 'proportional'),
  reconciliation_status = COALESCE(reconciliation_status, 'HOST_VERIFIED')
WHERE claimable_subtotal_pence IS NULL
   OR service_charge_pence IS NULL
   OR discount_pence IS NULL
   OR grand_total_pence IS NULL
   OR variance_pence IS NULL
   OR service_split_mode IS NULL
   OR reconciliation_status IS NULL;

ALTER TABLE public.receipts
  ALTER COLUMN discount_pence SET DEFAULT 0,
  ALTER COLUMN variance_pence SET DEFAULT 0,
  ALTER COLUMN service_split_mode SET DEFAULT 'proportional';

CREATE OR REPLACE FUNCTION public.receipts_fill_ledger_defaults()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.claimable_subtotal_pence IS NULL THEN
    NEW.claimable_subtotal_pence := ROUND(COALESCE(NEW.subtotal, 0) * 100)::bigint;
  END IF;
  IF NEW.service_charge_pence IS NULL THEN
    NEW.service_charge_pence := ROUND(COALESCE(NEW.service_charge, 0) * 100)::bigint;
  END IF;
  IF NEW.discount_pence IS NULL THEN
    NEW.discount_pence := 0;
  END IF;
  IF NEW.grand_total_pence IS NULL THEN
    NEW.grand_total_pence := ROUND(COALESCE(NEW.total_amount, 0) * 100)::bigint;
  END IF;
  IF NEW.variance_pence IS NULL THEN
    NEW.variance_pence := 0;
  END IF;
  IF NEW.service_split_mode IS NULL OR NEW.service_split_mode NOT IN ('proportional', 'equal') THEN
    NEW.service_split_mode := 'proportional';
  END IF;
  IF NEW.reconciliation_status IS NULL THEN
    NEW.reconciliation_status := 'HOST_VERIFIED';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS receipts_fill_ledger_defaults ON public.receipts;
CREATE TRIGGER receipts_fill_ledger_defaults
  BEFORE INSERT OR UPDATE ON public.receipts
  FOR EACH ROW
  EXECUTE FUNCTION public.receipts_fill_ledger_defaults();

ALTER TABLE public.items
  ADD COLUMN IF NOT EXISTS line_total_pence bigint,
  ADD COLUMN IF NOT EXISTS split_mode text,
  ADD COLUMN IF NOT EXISTS total_ticks bigint,
  ADD COLUMN IF NOT EXISTS claimed_ticks bigint DEFAULT 0;

UPDATE public.items
SET quantity = 1
WHERE quantity IS NULL OR quantity < 1;

UPDATE public.items
SET line_total_pence = ROUND(COALESCE(price, 0) * 100)::bigint * GREATEST(COALESCE(quantity, 1), 1)
WHERE line_total_pence IS NULL
   OR (line_total_pence = 0 AND COALESCE(price, 0) > 0);

UPDATE public.items
SET split_mode = CASE
  WHEN COALESCE(line_total_pence, 0) = 0 THEN 'complimentary'
  WHEN COALESCE(quantity, 1) > 1 THEN 'units'
  ELSE 'single'
END
WHERE split_mode IS NULL
   OR split_mode NOT IN ('single', 'units', 'table_shared', 'complimentary');

UPDATE public.items
SET total_ticks = CASE
  WHEN split_mode = 'table_shared' THEN 720720
  WHEN COALESCE(quantity, 1) > 1 THEN quantity::bigint * 720720
  ELSE 720720
END
WHERE total_ticks IS NULL OR total_ticks <= 0;

UPDATE public.items
SET claimed_ticks = 0
WHERE claimed_ticks IS NULL OR claimed_ticks < 0;

UPDATE public.items
SET claimed_ticks = total_ticks
WHERE claimed_ticks > total_ticks;

ALTER TABLE public.items
  ALTER COLUMN line_total_pence SET DEFAULT 0,
  ALTER COLUMN claimed_ticks SET DEFAULT 0;

-- Mirror pre-ledger splits into bill_item_claims once per line.
-- Idempotency keys are deterministic, so running this twice inserts nothing.
DO $legacy$
BEGIN
  IF to_regclass('public.splits') IS NULL OR to_regclass('public.bill_item_claims') IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'splits'
      AND column_name = 'item_id'
  ) THEN
    RETURN;
  END IF;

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
  )
  SELECT
    ranked.receipt_id,
    ranked.item_id,
    ranked.user_id,
    NULL,
    ranked.display_name,
    ranked.ticks,
    GREATEST(0, ranked.cumulative_pence - ranked.previous_pence),
    'claimed',
    ranked.idempotency_key
  FROM (
    SELECT
      base.receipt_id,
      base.item_id,
      base.user_id,
      base.display_name,
      base.idempotency_key,
      CASE
        WHEN base.rn = base.n THEN base.total_ticks - (base.total_ticks / base.n) * (base.n - 1)
        ELSE base.total_ticks / base.n
      END AS ticks,
      CASE
        WHEN base.rn = base.n THEN base.line_total_pence
        ELSE (base.line_total_pence * (base.rn * (base.total_ticks / base.n))) / base.total_ticks
      END AS cumulative_pence,
      CASE
        WHEN base.rn = 1 THEN 0
        ELSE (base.line_total_pence * ((base.rn - 1) * (base.total_ticks / base.n))) / base.total_ticks
      END AS previous_pence
    FROM (
      SELECT
        s.receipt_id,
        s.item_id,
        s.user_id,
        i.total_ticks,
        i.line_total_pence,
        COALESCE(
          (
            SELECT NULLIF(btrim(p.full_name), '')
            FROM public.profiles p
            WHERE p.id = s.user_id
          ),
          'Guest'
        ) AS display_name,
        md5('build16-legacy-split:' || s.id::text)::uuid AS idempotency_key,
        ROW_NUMBER() OVER (PARTITION BY s.item_id ORDER BY s.user_id, s.id) AS rn,
        COUNT(*) OVER (PARTITION BY s.item_id) AS n
      FROM public.splits s
      JOIN public.items i ON i.id = s.item_id AND i.receipt_id = s.receipt_id
      WHERE s.user_id IS NOT NULL
        AND s.receipt_id IS NOT NULL
        AND i.split_mode IS DISTINCT FROM 'complimentary'
        AND COALESCE(i.line_total_pence, 0) > 0
        AND COALESCE(i.total_ticks, 0) > 0
        AND NOT EXISTS (
          SELECT 1 FROM public.bill_item_claims c WHERE c.bill_item_id = i.id
        )
        AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = s.user_id)
    ) base
  ) ranked
  WHERE ranked.ticks > 0
  ON CONFLICT (idempotency_key) DO NOTHING;

  UPDATE public.items i
  SET claimed_ticks = LEAST(i.total_ticks, summed.ticks)
  FROM (
    SELECT bill_item_id, COALESCE(SUM(claimed_ticks), 0) AS ticks
    FROM public.bill_item_claims
    WHERE status IN ('claimed', 'paid')
    GROUP BY bill_item_id
  ) summed
  WHERE i.id = summed.bill_item_id
    AND i.claimed_ticks IS DISTINCT FROM LEAST(i.total_ticks, summed.ticks);
END
$legacy$;

DROP FUNCTION IF EXISTS public.claim_bill_item(uuid, bigint, text, uuid, text);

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
BEGIN
  IF v_actor IS NULL THEN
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
  IF v_receipt.host_id IS DISTINCT FROM v_actor
     AND (v_receipt.group_id IS NULL OR NOT public.is_group_member(v_receipt.group_id)) THEN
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
  v_item_id uuid;
  v_item public.items%ROWTYPE;
  v_claim public.bill_item_claims%ROWTYPE;
  v_host uuid;
BEGIN
  IF v_actor IS NULL OR p_claim_id IS NULL THEN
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
  IF v_claim.claimant_user_id IS DISTINCT FROM v_actor AND v_host IS DISTINCT FROM v_actor THEN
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

REVOKE ALL ON FUNCTION public.claim_bill_item(uuid, bigint, text, uuid, text, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.release_bill_item_claim(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_bill_item(uuid, bigint, text, uuid, text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.release_bill_item_claim(uuid) TO authenticated;
