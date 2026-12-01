-- Build 15 ledger checks. Run in the Supabase SQL editor after the migration.
-- The allocator assertions always run. The claim race runs when auth.uid()
-- can be set and at least one auth user exists.

DO $$
DECLARE
  v_first bigint;
  v_second bigint;
  v_third bigint;
  v_sum bigint;
BEGIN
  v_first := public.ledger_allocate_claim_pence(2000, 2162160, 0, 0, 720720);
  v_second := public.ledger_allocate_claim_pence(2000, 2162160, 720720, v_first, 720720);
  v_third := public.ledger_allocate_claim_pence(2000, 2162160, 1441440, v_first + v_second, 720720);
  IF v_first <> 666 OR v_second <> 667 OR v_third <> 667 OR v_first + v_second + v_third <> 2000 THEN
    RAISE EXCEPTION '3 tapas waterfall failed: % % %', v_first, v_second, v_third;
  END IF;

  IF public.ledger_allocate_adjustment_pence(2500, 20000, 0, 0, 3000) <> 375 THEN
    RAISE EXCEPTION '12.5%% service on £30 of £200 was not 375p';
  END IF;
  IF public.ledger_allocate_adjustment_pence(2500, 20000, 3000, 375, 17000) <> 2125 THEN
    RAISE EXCEPTION 'remaining service was not 2125p';
  END IF;

  v_sum := 0;
  FOR v_first IN 0..6 LOOP
    v_second := public.ledger_allocate_adjustment_pence(-5250, 70000, v_first * 10000, v_sum, 10000);
    v_sum := v_sum + v_second;
  END LOOP;
  IF v_sum <> -5250 THEN
    RAISE EXCEPTION '7-guest negative adjustment drifted: %', v_sum;
  END IF;

  RAISE NOTICE 'Build 15 allocator checks passed';
END $$;

-- Sequential stand-in for two concurrent claim_bill_item calls on the final
-- 720720 ticks: the second call returns INSUFFICIENT_REMAINING, replaying the
-- winner's idempotency key returns idempotent_replay, and releasing a paid
-- claim returns ALREADY_PAID.
DO $$
DECLARE
  v_user uuid;
  v_receipt uuid;
  v_item uuid;
  v_key uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_claim uuid;
  v_first jsonb;
  v_second jsonb;
  v_replay jsonb;
  v_paid jsonb;
BEGIN
  SELECT id INTO v_user FROM auth.users ORDER BY created_at LIMIT 1;
  IF v_user IS NULL THEN
    RAISE NOTICE 'No auth user available; skipped claim race';
    RETURN;
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user)::text, true);
  IF auth.uid() IS NULL THEN
    RAISE NOTICE 'auth.uid() is null in this session; skipped claim race';
    RETURN;
  END IF;

  INSERT INTO public.receipts (
    host_id, currency_code, subtotal, tax_amount, service_charge, tip_amount, total_amount, status,
    claimable_subtotal_pence, service_charge_pence, discount_pence, grand_total_pence, variance_pence,
    reconciliation_status
  ) VALUES (
    v_user, 'GBP', 6.00, 0, 0, 0, 6.00, 'open',
    600, 0, 0, 600, 0, 'EXACT_MATCH'
  ) RETURNING id INTO v_receipt;

  INSERT INTO public.items (
    receipt_id, original_name, display_name, price, quantity, is_tax_exempt,
    line_total_pence, split_mode, total_ticks, claimed_ticks
  ) VALUES (
    v_receipt, 'Pint Guinness', 'Pint Guinness', 6.00, 1, false,
    600, 'single', 720720, 0
  ) RETURNING id INTO v_item;

  v_first := public.claim_bill_item(v_item, 720720, 'Ada', v_key, NULL);
  v_second := public.claim_bill_item(v_item, 720720, 'Bea', v_other, NULL);
  v_replay := public.claim_bill_item(v_item, 720720, 'Ada', v_key, NULL);

  IF COALESCE((v_first->>'ok')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'winning claim failed: %', v_first;
  END IF;
  IF v_second->>'code' IS DISTINCT FROM 'INSUFFICIENT_REMAINING' THEN
    RAISE EXCEPTION 'second claim was not INSUFFICIENT_REMAINING: %', v_second;
  END IF;
  IF COALESCE((v_replay->>'idempotent_replay')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'replay was not idempotent: %', v_replay;
  END IF;

  v_claim := (v_first->>'claim_id')::uuid;
  UPDATE public.bill_item_claims SET status = 'paid' WHERE id = v_claim;
  v_paid := public.release_bill_item_claim(v_claim);
  IF v_paid->>'code' IS DISTINCT FROM 'ALREADY_PAID' THEN
    RAISE EXCEPTION 'paid release was not ALREADY_PAID: %', v_paid;
  END IF;

  DELETE FROM public.receipts WHERE id = v_receipt;
  RAISE NOTICE 'Build 15 claim race checks passed';
END $$;
