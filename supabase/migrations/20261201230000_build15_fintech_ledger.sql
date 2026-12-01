-- Build 15 fintech ledger.
-- Additive on public.receipts (the bill) and public.items (the bill lines).
-- Group settlements stay on public.settlements. Per-bill guest totals live on
-- public.bill_settlements. Claim rows are written only by SECURITY DEFINER RPCs.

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

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_table_headcount_range') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_table_headcount_range
      CHECK (table_headcount IS NULL OR (table_headcount >= 1 AND table_headcount <= 50));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_service_split_mode_valid') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_service_split_mode_valid
      CHECK (service_split_mode IS NULL OR service_split_mode IN ('proportional', 'equal'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'receipts_reconciliation_status_valid') THEN
    ALTER TABLE public.receipts
      ADD CONSTRAINT receipts_reconciliation_status_valid
      CHECK (
        reconciliation_status IS NULL
        OR reconciliation_status IN ('EXACT_MATCH', 'AUTO_SOLVED', 'HOST_VERIFIED', 'NEEDS_HOST_REVIEW')
      );
  END IF;
END $$;

ALTER TABLE public.items
  ADD COLUMN IF NOT EXISTS raw_lines jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS line_total_pence bigint,
  ADD COLUMN IF NOT EXISTS split_mode text,
  ADD COLUMN IF NOT EXISTS total_ticks bigint,
  ADD COLUMN IF NOT EXISTS claimed_ticks bigint DEFAULT 0,
  ADD COLUMN IF NOT EXISTS needs_qty_check boolean DEFAULT false;

UPDATE public.items
SET quantity = 1
WHERE quantity IS NULL OR quantity < 1;

UPDATE public.items
SET line_total_pence = ROUND(COALESCE(price, 0) * 100)::bigint * GREATEST(quantity, 1)
WHERE line_total_pence IS NULL;

UPDATE public.items
SET split_mode = CASE
  WHEN line_total_pence = 0 THEN 'complimentary'
  WHEN quantity > 1 THEN 'units'
  ELSE 'single'
END
WHERE split_mode IS NULL;

UPDATE public.items
SET total_ticks = CASE
  WHEN quantity > 1 THEN quantity::bigint * 720720
  ELSE 720720
END
WHERE total_ticks IS NULL OR total_ticks <= 0;

UPDATE public.items
SET claimed_ticks = 0
WHERE claimed_ticks IS NULL OR claimed_ticks < 0;

UPDATE public.items
SET needs_qty_check = false
WHERE needs_qty_check IS NULL;

ALTER TABLE public.items
  ALTER COLUMN line_total_pence SET DEFAULT 0,
  ALTER COLUMN line_total_pence SET NOT NULL,
  ALTER COLUMN claimed_ticks SET DEFAULT 0,
  ALTER COLUMN claimed_ticks SET NOT NULL,
  ALTER COLUMN needs_qty_check SET DEFAULT false,
  ALTER COLUMN needs_qty_check SET NOT NULL,
  ALTER COLUMN total_ticks SET NOT NULL,
  ALTER COLUMN split_mode SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'items_quantity_positive') THEN
    ALTER TABLE public.items
      ADD CONSTRAINT items_quantity_positive CHECK (quantity >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'items_line_total_nonnegative') THEN
    ALTER TABLE public.items
      ADD CONSTRAINT items_line_total_nonnegative CHECK (line_total_pence >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'items_split_mode_valid') THEN
    ALTER TABLE public.items
      ADD CONSTRAINT items_split_mode_valid
      CHECK (split_mode IN ('single', 'units', 'table_shared', 'complimentary'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'items_total_ticks_positive') THEN
    ALTER TABLE public.items
      ADD CONSTRAINT items_total_ticks_positive CHECK (total_ticks > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bill_items_no_overclaim') THEN
    ALTER TABLE public.items
      ADD CONSTRAINT bill_items_no_overclaim
      CHECK (claimed_ticks >= 0 AND claimed_ticks <= total_ticks);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.items_fill_ledger_defaults()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.quantity IS NULL OR NEW.quantity < 1 THEN
    NEW.quantity := 1;
  END IF;
  IF NEW.line_total_pence IS NULL OR (NEW.line_total_pence = 0 AND COALESCE(NEW.price, 0) > 0) THEN
    NEW.line_total_pence := ROUND(COALESCE(NEW.price, 0) * 100)::bigint * NEW.quantity;
  END IF;
  IF NEW.line_total_pence < 0 THEN
    NEW.line_total_pence := 0;
  END IF;
  IF NEW.split_mode IS NULL THEN
    IF NEW.line_total_pence = 0 THEN
      NEW.split_mode := 'complimentary';
    ELSIF NEW.quantity > 1 THEN
      NEW.split_mode := 'units';
    ELSE
      NEW.split_mode := 'single';
    END IF;
  END IF;
  IF NEW.total_ticks IS NULL OR NEW.total_ticks <= 0 THEN
    IF NEW.split_mode = 'table_shared' THEN
      NEW.total_ticks := 720720;
    ELSIF NEW.quantity > 1 THEN
      NEW.total_ticks := NEW.quantity::bigint * 720720;
    ELSE
      NEW.total_ticks := 720720;
    END IF;
  END IF;
  IF NEW.claimed_ticks IS NULL OR NEW.claimed_ticks < 0 THEN
    NEW.claimed_ticks := 0;
  END IF;
  IF NEW.needs_qty_check IS NULL THEN
    NEW.needs_qty_check := false;
  END IF;
  IF NEW.raw_lines IS NULL THEN
    NEW.raw_lines := '[]'::jsonb;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS items_fill_ledger_defaults ON public.items;
CREATE TRIGGER items_fill_ledger_defaults
  BEFORE INSERT OR UPDATE ON public.items
  FOR EACH ROW
  EXECUTE FUNCTION public.items_fill_ledger_defaults();

CREATE TABLE IF NOT EXISTS public.bill_item_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id uuid NOT NULL REFERENCES public.receipts(id) ON DELETE CASCADE,
  bill_item_id uuid NOT NULL REFERENCES public.items(id) ON DELETE CASCADE,
  claimant_user_id uuid REFERENCES auth.users(id),
  guest_session_id text,
  claimant_display_name text NOT NULL,
  claimed_ticks bigint NOT NULL CHECK (claimed_ticks > 0),
  allocated_pence bigint NOT NULL CHECK (allocated_pence >= 0),
  status text NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'paid')),
  idempotency_key uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bill_item_claims_claimant_present CHECK (
    claimant_user_id IS NOT NULL OR nullif(btrim(guest_session_id), '') IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS bill_item_claims_bill_id_idx
  ON public.bill_item_claims (bill_id);

CREATE INDEX IF NOT EXISTS bill_item_claims_bill_item_id_idx
  ON public.bill_item_claims (bill_item_id);

CREATE TABLE IF NOT EXISTS public.bill_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id uuid NOT NULL REFERENCES public.receipts(id) ON DELETE CASCADE,
  claimant_user_id uuid REFERENCES auth.users(id),
  guest_session_id text,
  items_subtotal_pence bigint NOT NULL,
  adjustment_pence bigint NOT NULL,
  total_due_pence bigint NOT NULL,
  status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'paid')),
  idempotency_key uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bill_settlements_bill_id_idx
  ON public.bill_settlements (bill_id);

CREATE OR REPLACE FUNCTION public.ledger_allocate_claim_pence(
  p_line_total_pence bigint,
  p_total_ticks bigint,
  p_previously_claimed_ticks bigint,
  p_previously_allocated_pence bigint,
  p_new_claim_ticks bigint
) RETURNS bigint
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN p_total_ticks IS NULL OR p_total_ticks <= 0 THEN 0
    WHEN COALESCE(p_previously_claimed_ticks, 0) + COALESCE(p_new_claim_ticks, 0) = p_total_ticks
      THEN GREATEST(0, COALESCE(p_line_total_pence, 0) - COALESCE(p_previously_allocated_pence, 0))
    ELSE GREATEST(
      0,
      ((COALESCE(p_line_total_pence, 0) * (COALESCE(p_previously_claimed_ticks, 0) + COALESCE(p_new_claim_ticks, 0))) / p_total_ticks)
      - COALESCE(p_previously_allocated_pence, 0)
    )
  END;
$$;

CREATE OR REPLACE FUNCTION public.ledger_allocate_adjustment_pence(
  p_net_adjustment_pence bigint,
  p_total_weight bigint,
  p_previously_claimed_weight bigint,
  p_previously_allocated_pence bigint,
  p_new_weight bigint
) RETURNS bigint
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN p_total_weight IS NULL OR p_total_weight <= 0 OR COALESCE(p_net_adjustment_pence, 0) = 0 THEN 0
    WHEN COALESCE(p_previously_claimed_weight, 0) + COALESCE(p_new_weight, 0) = p_total_weight
      THEN COALESCE(p_net_adjustment_pence, 0) - COALESCE(p_previously_allocated_pence, 0)
    ELSE (
      (COALESCE(p_net_adjustment_pence, 0) * (COALESCE(p_previously_claimed_weight, 0) + COALESCE(p_new_weight, 0)))
      / p_total_weight
    ) - COALESCE(p_previously_allocated_pence, 0)
  END;
$$;

CREATE OR REPLACE FUNCTION public.claim_bill_item(
  p_bill_item_id uuid,
  p_requested_ticks bigint,
  p_claimant_display_name text,
  p_idempotency_key uuid,
  p_guest_session_id text DEFAULT NULL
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
BEGIN
  IF v_actor IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;
  IF p_bill_item_id IS NULL OR p_idempotency_key IS NULL OR p_requested_ticks IS NULL OR p_requested_ticks <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_PAYLOAD');
  END IF;
  IF nullif(btrim(coalesce(p_claimant_display_name, '')), '') IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_PAYLOAD');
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
      'claimed_ticks', v_existing.claimed_ticks
    );
  END IF;

  SELECT * INTO v_item
  FROM public.items
  WHERE id = p_bill_item_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;

  SELECT * INTO v_receipt
  FROM public.receipts
  WHERE id = v_item.receipt_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;
  IF v_receipt.host_id IS DISTINCT FROM v_actor
     AND (v_receipt.group_id IS NULL OR NOT public.is_group_member(v_receipt.group_id)) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  IF v_item.split_mode = 'complimentary' OR v_item.line_total_pence = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_CLAIMABLE');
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
    v_actor,
    nullif(btrim(coalesce(p_guest_session_id, '')), ''),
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
      RETURN jsonb_build_object('ok', false, 'code', 'CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'claim_id', v_existing.id,
      'allocated_pence', v_existing.allocated_pence,
      'claimed_ticks', v_existing.claimed_ticks
    );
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
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  SELECT bill_item_id INTO v_item_id
  FROM public.bill_item_claims
  WHERE id = p_claim_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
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
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;

  SELECT host_id INTO v_host FROM public.receipts WHERE id = v_claim.bill_id;
  IF v_claim.claimant_user_id IS DISTINCT FROM v_actor AND v_host IS DISTINCT FROM v_actor THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;
  IF v_claim.status = 'paid' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_PAID');
  END IF;

  DELETE FROM public.bill_item_claims WHERE id = v_claim.id;
  UPDATE public.items
  SET claimed_ticks = GREATEST(0, claimed_ticks - v_claim.claimed_ticks)
  WHERE id = v_item.id;

  RETURN jsonb_build_object('ok', true, 'code', 'RELEASED', 'claim_id', v_claim.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_guest_settlement(
  p_bill_id uuid,
  p_idempotency_key uuid,
  p_guest_session_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_receipt public.receipts%ROWTYPE;
  v_existing public.bill_settlements%ROWTYPE;
  v_items bigint;
  v_service bigint;
  v_discount bigint;
  v_claimable bigint;
  v_prev_items bigint;
  v_prev_adjustment bigint;
  v_adjustment bigint;
  v_inserted public.bill_settlements%ROWTYPE;
  v_mode text;
  v_weight bigint;
  v_total_weight bigint;
BEGIN
  IF v_actor IS NULL OR p_bill_id IS NULL OR p_idempotency_key IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  SELECT * INTO v_existing
  FROM public.bill_settlements
  WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'items_subtotal_pence', v_existing.items_subtotal_pence,
      'adjustment_pence', v_existing.adjustment_pence,
      'total_due_pence', v_existing.total_due_pence
    );
  END IF;

  SELECT * INTO v_receipt
  FROM public.receipts
  WHERE id = p_bill_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;
  IF v_receipt.host_id IS DISTINCT FROM v_actor
     AND (v_receipt.group_id IS NULL OR NOT public.is_group_member(v_receipt.group_id)) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  SELECT COALESCE(SUM(c.allocated_pence), 0) INTO v_items
  FROM public.bill_item_claims AS c
  WHERE c.bill_id = p_bill_id
    AND c.claimant_user_id = v_actor
    AND c.status IN ('claimed', 'paid');

  v_service := COALESCE(v_receipt.service_charge_pence, ROUND(COALESCE(v_receipt.service_charge, 0) * 100)::bigint, 0);
  v_discount := COALESCE(v_receipt.discount_pence, 0);
  v_claimable := COALESCE(
    v_receipt.claimable_subtotal_pence,
    (
      SELECT COALESCE(SUM(i.line_total_pence), 0)
      FROM public.items AS i
      WHERE i.receipt_id = p_bill_id
        AND i.split_mode IS DISTINCT FROM 'complimentary'
        AND i.line_total_pence > 0
    )
  );
  v_mode := COALESCE(v_receipt.service_split_mode, 'proportional');

  SELECT COALESCE(SUM(s.items_subtotal_pence), 0), COALESCE(SUM(s.adjustment_pence), 0)
  INTO v_prev_items, v_prev_adjustment
  FROM public.bill_settlements AS s
  WHERE s.bill_id = p_bill_id;

  IF v_mode = 'equal' AND v_receipt.table_headcount IS NOT NULL THEN
    v_weight := 1;
    v_total_weight := v_receipt.table_headcount;
    v_prev_items := (
      SELECT COUNT(*) FROM public.bill_settlements AS s WHERE s.bill_id = p_bill_id
    );
  ELSE
    v_weight := v_items;
    v_total_weight := NULLIF(v_claimable, 0);
  END IF;

  v_adjustment := CASE
    WHEN v_total_weight IS NULL THEN 0
    ELSE public.ledger_allocate_adjustment_pence(
      v_service - v_discount,
      v_total_weight,
      v_prev_items,
      v_prev_adjustment,
      v_weight
    )
  END;

  INSERT INTO public.bill_settlements (
    bill_id,
    claimant_user_id,
    guest_session_id,
    items_subtotal_pence,
    adjustment_pence,
    total_due_pence,
    status,
    idempotency_key
  ) VALUES (
    p_bill_id,
    v_actor,
    nullif(btrim(coalesce(p_guest_session_id, '')), ''),
    v_items,
    v_adjustment,
    v_items + v_adjustment,
    'confirmed',
    p_idempotency_key
  )
  RETURNING * INTO v_inserted;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'items_subtotal_pence', v_inserted.items_subtotal_pence,
    'adjustment_pence', v_inserted.adjustment_pence,
    'total_due_pence', v_inserted.total_due_pence
  );
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_existing
    FROM public.bill_settlements
    WHERE idempotency_key = p_idempotency_key;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'items_subtotal_pence', v_existing.items_subtotal_pence,
      'adjustment_pence', v_existing.adjustment_pence,
      'total_due_pence', v_existing.total_due_pence
    );
END;
$$;

REVOKE ALL ON FUNCTION public.ledger_allocate_claim_pence(bigint, bigint, bigint, bigint, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ledger_allocate_adjustment_pence(bigint, bigint, bigint, bigint, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.claim_bill_item(uuid, bigint, text, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.release_bill_item_claim(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.confirm_guest_settlement(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_bill_item(uuid, bigint, text, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.release_bill_item_claim(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_guest_settlement(uuid, uuid, text) TO authenticated;

ALTER TABLE public.bill_item_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bill_settlements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS bill_item_claims_select ON public.bill_item_claims;
CREATE POLICY bill_item_claims_select
  ON public.bill_item_claims
  FOR SELECT
  TO authenticated
  USING (public.can_access_receipt(bill_id));

DROP POLICY IF EXISTS bill_settlements_select ON public.bill_settlements;
CREATE POLICY bill_settlements_select
  ON public.bill_settlements
  FOR SELECT
  TO authenticated
  USING (public.can_access_receipt(bill_id));

REVOKE ALL ON TABLE public.bill_item_claims FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.bill_settlements FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.bill_item_claims TO authenticated;
GRANT SELECT ON TABLE public.bill_settlements TO authenticated;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.items;
EXCEPTION
  WHEN duplicate_object THEN NULL;
  WHEN undefined_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.bill_item_claims;
EXCEPTION
  WHEN duplicate_object THEN NULL;
  WHEN undefined_object THEN NULL;
END $$;
