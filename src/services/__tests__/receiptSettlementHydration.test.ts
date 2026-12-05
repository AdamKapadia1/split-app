import { TICKS_PER_UNIT } from '../../utils/ledgerMath';
import { historyReceiptBadge } from '../../utils/receiptSettlementState';
import {
  hydrateReceiptsWithSettlementState,
  type SettlementHydrationClient,
  type SettlementHydrationQuery,
} from '../receiptSettlementHydration';

/**
 * Live mismatch this locks in:
 * Receipt Detail paints Paid from `get_shared_bill` `participants[].is_paid`,
 * joined on the seat id. `get_receipt_ledger_summary` reads that same flag
 * but its returned participants have no `paid` or `is_paid` — only
 * `paid_pence` and `owed_pence`. The seat `id` is not the claim key.
 * Web guests stay `bill_item_claims.status = 'claimed'` with a null
 * `claimant_user_id` and a `guest_session_id`. `bill_settlements` is empty.
 */

const ADAM = '11111111-1111-4111-8111-111111111111';
const BROTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const MOLLIES = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const FIVE = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const FULL = TICKS_PER_UNIT;
const HALF = TICKS_PER_UNIT / 2;

const EL_SEAT = '22222222-2222-4222-8222-222222222221';
const HO_SEAT = '22222222-2222-4222-8222-222222222222';
const LE_SEAT = '22222222-2222-4222-8222-222222222223';
const MOLLIE_SEAT = '22222222-2222-4222-8222-222222222224';
const EL_SESSION = '33333333-3333-4333-8333-333333333331';
const HO_SESSION = '33333333-3333-4333-8333-333333333332';
const LE_SESSION = '33333333-3333-4333-8333-333333333333';
const MOLLIE_SESSION = '33333333-3333-4333-8333-333333333334';

const tests: { name: string; run: () => Promise<void> | void }[] = [];

function it(name: string, run: () => Promise<void> | void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right} but received ${left}`);
}

type Guest = {
  seatId: string;
  sessionId: string;
  name: string;
  itemId: string;
  pence: number;
};

function item(receiptId: string, id: string, pence: number, claimedTicks: number) {
  return {
    id,
    receipt_id: receiptId,
    price: pence / 100,
    quantity: 1,
    line_total_pence: pence,
    total_ticks: FULL,
    claimed_ticks: claimedTicks,
    split_mode: 'single',
  };
}

function guestClaim(receiptId: string, guest: Guest) {
  return {
    bill_id: receiptId,
    bill_item_id: guest.itemId,
    claimant_user_id: null,
    guest_session_id: guest.sessionId,
    claimed_ticks: FULL,
    allocated_pence: guest.pence,
    status: 'claimed',
  };
}

function ledgerGuest(guest: Guest, paid: boolean) {
  return {
    id: guest.seatId,
    user_id: null,
    guest_session_id: guest.sessionId,
    display_name: guest.name,
    is_host: false,
    items_pence: guest.pence,
    service_pence: 0,
    discount_pence: 0,
    total_pence: guest.pence,
    paid_pence: paid ? guest.pence : 0,
    owed_pence: paid ? 0 : guest.pence,
  };
}

function ledgerSummary(input: {
  grand: number;
  unclaimed: number;
  unpaid: number;
  settled: boolean;
  participants: readonly Record<string, unknown>[];
}) {
  return {
    ok: true,
    grand_total_pence: input.grand,
    claimable_subtotal_pence: input.grand,
    service_charge_pence: 0,
    discount_pence: 0,
    net_adjustment_pence: 0,
    vat_pence: null,
    claimed_items_pence: input.grand - input.unclaimed,
    unclaimed_items_pence: input.unclaimed,
    allocated_adjustment_pence: 0,
    unallocated_adjustment_pence: 0,
    unclaimed_total_pence: input.unclaimed,
    claimable_items_count: 1,
    fully_claimed_items_count: input.unclaimed === 0 ? 1 : 0,
    participants: input.participants,
    unpaid_by_guests_pence: input.unpaid,
    owed_to_host_pence: input.settled ? 0 : input.unpaid + input.unclaimed,
    is_fully_claimed: input.unclaimed === 0,
    is_fully_settled: input.settled,
  };
}

function hostSeat(pence: number) {
  return {
    id: ADAM,
    user_id: ADAM,
    guest_session_id: null,
    display_name: 'Adam',
    is_host: true,
    items_pence: pence,
    service_pence: 0,
    discount_pence: 0,
    total_pence: pence,
    paid_pence: pence,
    owed_pence: 0,
  };
}

function receipt(id: string, totalAmount: number, grand: number) {
  return {
    id,
    host_id: ADAM,
    paid_by: ADAM,
    total_amount: totalAmount,
    grand_total_pence: grand,
    claimable_subtotal_pence: 0,
    service_charge_pence: 0,
    service_charge: 0,
    tax_amount: 0,
    tip_amount: 0,
    discount_pence: 0,
  };
}

function client(input: {
  items: unknown[];
  claims: unknown[];
  summaries: Record<string, unknown>;
  calls: { fn: string; args: Record<string, unknown> }[];
}): SettlementHydrationClient {
  return {
    from(table: string) {
      const data = table === 'items' ? input.items : table === 'bill_item_claims' ? input.claims : [];
      const query = Promise.resolve({ data, error: null }) as unknown as SettlementHydrationQuery;
      query.in = () => query;
      return { select: () => query };
    },
    rpc(fn: string, args?: Record<string, unknown>) {
      const id = typeof args?.p_receipt_id === 'string' ? args.p_receipt_id : '';
      input.calls.push({ fn, args: args ?? {} });
      return Promise.resolve({ data: input.summaries[id] ?? null, error: null });
    },
  };
}

const EL: Guest = { seatId: EL_SEAT, sessionId: EL_SESSION, name: 'EL', itemId: 'item-el', pence: 1050 };
const HO: Guest = { seatId: HO_SEAT, sessionId: HO_SESSION, name: 'HO', itemId: 'item-ho', pence: 1200 };
const LE: Guest = { seatId: LE_SEAT, sessionId: LE_SESSION, name: 'LE', itemId: 'item-le', pence: 1250 };
const MOLLIE: Guest = { seatId: MOLLIE_SEAT, sessionId: MOLLIE_SESSION, name: 'Mollie', itemId: 'item-mollie', pence: 2288 };

it('settles ANOTHER BROTHER and Mollie from ledger paid_pence and leaves Five guys £3.18 unclaimed', async () => {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const hydrated = await hydrateReceiptsWithSettlementState(client({
    calls,
    items: [
      item(BROTHER, 'item-adam', 1400, FULL),
      item(BROTHER, EL.itemId, EL.pence, FULL),
      item(BROTHER, HO.itemId, HO.pence, FULL),
      item(BROTHER, LE.itemId, LE.pence, FULL),
      item(MOLLIES, 'item-mollie-host', 1518, FULL),
      item(MOLLIES, MOLLIE.itemId, MOLLIE.pence, FULL),
      item(FIVE, 'item-chips', 635, HALF),
    ],
    claims: [EL, HO, LE].map((guest) => guestClaim(BROTHER, guest)).concat(guestClaim(MOLLIES, MOLLIE)),
    summaries: {
      [BROTHER]: ledgerSummary({
        grand: 4900,
        unclaimed: 0,
        unpaid: 0,
        settled: true,
        participants: [hostSeat(1400), ledgerGuest(EL, true), ledgerGuest(HO, true), ledgerGuest(LE, true)],
      }),
      [MOLLIES]: ledgerSummary({
        grand: 3806,
        unclaimed: 0,
        unpaid: 0,
        settled: true,
        participants: [hostSeat(1518), ledgerGuest(MOLLIE, true)],
      }),
      [FIVE]: ledgerSummary({
        grand: 635,
        unclaimed: 318,
        unpaid: 0,
        settled: false,
        participants: [hostSeat(317)],
      }),
    },
  }), [
    receipt(BROTHER, 49, 4900),
    receipt(MOLLIES, 38.06, 3806),
    receipt(FIVE, 6.35, 635),
  ]);

  const brother = hydrated.get(BROTHER)?.settlement;
  const mollies = hydrated.get(MOLLIES)?.settlement;
  const five = hydrated.get(FIVE)?.settlement;
  assertEqual({
    brotherOwed: brother?.unpaidGuestPence,
    brotherUnclaimed: brother?.unclaimedPence,
    brotherSettled: brother?.isSettled,
    brotherBadge: historyReceiptBadge(brother!).label,
    molliesOwed: mollies?.unpaidGuestPence,
    molliesUnclaimed: mollies?.unclaimedPence,
    molliesSettled: mollies?.isSettled,
    molliesBadge: historyReceiptBadge(mollies!).label,
    fiveOwed: five?.unpaidGuestPence,
    fiveUnclaimed: five?.unclaimedPence,
    fiveSettled: five?.isSettled,
    fiveBadge: historyReceiptBadge(five!).label,
  }, {
    brotherOwed: 0,
    brotherUnclaimed: 0,
    brotherSettled: true,
    brotherBadge: 'Settled',
    molliesOwed: 0,
    molliesUnclaimed: 0,
    molliesSettled: true,
    molliesBadge: 'Settled',
    fiveOwed: 0,
    fiveUnclaimed: 318,
    fiveSettled: false,
    fiveBadge: '£3.18 unclaimed',
  });
  assertEqual(calls.map((call) => call.fn), [
    'get_receipt_ledger_summary',
    'get_receipt_ledger_summary',
    'get_receipt_ledger_summary',
  ]);
  assertEqual(calls.every((call) => call.args.p_share_token === null && typeof call.args.p_receipt_id === 'string'), true);
});

it('keeps a web guest unpaid when the ledger still reports owed_pence', async () => {
  const hydrated = await hydrateReceiptsWithSettlementState(client({
    calls: [],
    items: [
      item(BROTHER, 'item-adam', 1400, FULL),
      item(BROTHER, EL.itemId, EL.pence, FULL),
      item(BROTHER, HO.itemId, HO.pence, FULL),
      item(BROTHER, LE.itemId, LE.pence, FULL),
    ],
    claims: [EL, HO, LE].map((guest) => guestClaim(BROTHER, guest)),
    summaries: {
      [BROTHER]: ledgerSummary({
        grand: 4900,
        unclaimed: 0,
        unpaid: 3500,
        settled: false,
        participants: [hostSeat(1400), ledgerGuest(EL, false), ledgerGuest(HO, false), ledgerGuest(LE, false)],
      }),
    },
  }), [receipt(BROTHER, 49, 4900)]);

  const brother = hydrated.get(BROTHER)?.settlement;
  assertEqual(brother?.unpaidGuestPence, 3500);
  assertEqual(brother?.unclaimedPence, 0);
  assertEqual(brother?.isSettled, false);
  assertEqual(historyReceiptBadge(brother!).label, '£35.00 owed');
});

async function runAll() {
  let failed = 0;
  for (const test of tests) {
    try {
      await test.run();
      process.stdout.write(`ok ${test.name}\n`);
    } catch (error) {
      failed += 1;
      process.stderr.write(`not ok ${test.name}\n`);
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : 'unknown test failure'}\n`);
    }
  }
  if (failed > 0) {
    throw new Error(`${failed} receipt settlement hydration test${failed === 1 ? '' : 's'} failed`);
  }
}

runAll().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : 'receipt settlement hydration tests failed'}\n`);
  process.exit(1);
});
