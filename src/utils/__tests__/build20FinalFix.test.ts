import { buildCanonicalLedgerSummary } from '../canonicalLedger';
import { TICKS_PER_UNIT } from '../ledgerMath';
import { formatPence } from '../money';
import {
  getReceiptFooterState,
  resolveReceiptConfirmShare,
  selectionAdjustmentPreview,
} from '../receiptViewModel';
import { reportReceiptServiceFailure } from '../../services/receiptServiceReport';
import { canPersistReceiptSplits, groupSplitSaveRows } from '../receiptSplitSave';
import { resetTelemetryForTests, setTelemetrySinkForTests } from '../sentry';
import { assignItemsBalanceCopy, canonicalUnassignedPence } from '../splitFooter';

// The app tsconfig has no Node types; a typed require keeps tsc happy.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require('fs') as { readFileSync: (path: string, encoding: 'utf8') => string };

const tests: { name: string; run: () => void }[] = [];

function it(name: string, run: () => void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right} but received ${left}`);
}

function assertTrue(value: boolean, message: string) {
  if (!value) throw new Error(message);
}

const TICK = TICKS_PER_UNIT;
const HOST = 'host';

function partialEqualBill() {
  return buildCanonicalLedgerSummary({
    grandTotalPence: 5731,
    claimableSubtotalPence: 5210,
    serviceChargePence: 521,
    discountPence: 0,
    serviceSplitMode: 'equal',
    servicePartySize: 4,
    items: [
      { id: 'burger', lineTotalPence: 3750, splitMode: 'units', totalTicks: TICK * 3, claimedTicks: TICK },
      { id: 'sides', lineTotalPence: 991, splitMode: 'single', totalTicks: TICK, claimedTicks: TICK },
      { id: 'drink', lineTotalPence: 469, splitMode: 'single', totalTicks: TICK, claimedTicks: 0 },
    ],
    participants: [
      { id: HOST, displayName: 'Adam', isHost: true, paid: true },
      { id: 'bea', displayName: 'Bea', isHost: false, paid: false },
      { id: 'cleo', displayName: 'Cleo', isHost: false, paid: false },
      { id: 'dee', displayName: 'Dee', isHost: false, paid: false },
    ],
    claims: [
      { itemId: 'burger', participantId: HOST, allocatedPence: 1250, status: 'paid' },
      { itemId: 'sides', participantId: HOST, allocatedPence: 991, status: 'paid' },
    ],
  });
}

const partialItems = [
  { lineTotalPence: 3750, totalTicks: TICK * 3, claimedTicks: TICK },
  { lineTotalPence: 991, totalTicks: TICK, claimedTicks: TICK },
  { lineTotalPence: 469, totalTicks: TICK, claimedTicks: 0 },
];

it('confirms the partial burger plus equal service from the ledger, not the full lines', () => {
  const summary = partialEqualBill();
  const host = summary.participants.find((person) => person.id === HOST);
  assertEqual(host?.itemsPence, 2241);
  assertEqual(host?.servicePence, 130);
  assertEqual(host?.totalPence, 2371);

  const wrongService = selectionAdjustmentPreview({
    servicePence: 521,
    discountPence: 0,
    claimablePence: 5210,
    selectedPence: 5210,
  });
  assertEqual(wrongService, 'Service £5.21');
  assertEqual(5210 + 521, 5731);

  const share = resolveReceiptConfirmShare({
    ledgerSummary: summary,
    currentUserId: HOST,
    viewerIsHost: true,
    serviceSplitMode: 'equal',
    servicePence: 521,
    discountPence: 0,
    claimablePence: 5210,
    equalPartySize: 4,
    items: partialItems.map((item) => ({ ...item, claimedTicks: item.totalTicks })),
  });
  assertEqual(share.totalPence, 2371);
  assertEqual(share.servicePence, 130);
  assertEqual(share.subtitle, 'Service £1.30');
  assertTrue(share.totalPence !== 5731, 'full line totals plus proportional service must not win');

  const footer = getReceiptFooterState({
    settled: false,
    selectedCount: 2,
    hasUnconfirmedChanges: true,
    shareLinkShared: true,
    confirmAmountLabel: formatPence(share.totalPence),
    adjustmentPreview: share.subtitle,
    viewerIsHost: true,
  });
  assertEqual(footer.buttons[0]?.label, 'Confirm my items (£23.71)');
  assertEqual(footer.adjustmentPreview, 'Service £1.30');

  const optimistic = resolveReceiptConfirmShare({
    ledgerSummary: null,
    currentUserId: HOST,
    viewerIsHost: true,
    serviceSplitMode: 'equal',
    servicePence: 521,
    discountPence: 0,
    claimablePence: 5210,
    equalPartySize: 4,
    items: partialItems,
  });
  assertEqual(optimistic.totalPence, 2371);
  assertEqual(optimistic.subtitle, 'Service £1.30');

  const fullLineProportional = resolveReceiptConfirmShare({
    ledgerSummary: null,
    currentUserId: HOST,
    viewerIsHost: true,
    serviceSplitMode: 'proportional',
    servicePence: 521,
    discountPence: 0,
    claimablePence: 5210,
    equalPartySize: null,
    items: partialItems.map((item) => ({ ...item, claimedTicks: item.totalTicks })),
  });
  assertEqual(fullLineProportional.totalPence, 5731);
  assertEqual(fullLineProportional.subtitle, 'Service £5.21');
});

it('keeps the assign banner, UNASSIGNED label, and button on one ledger penny', () => {
  const pence = canonicalUnassignedPence(5868, 5867);
  assertEqual(pence, 5868);
  const copy = assignItemsBalanceCopy(pence);
  assertEqual(copy.banner, 'Assign the remaining £58.68 before you can settle.');
  assertEqual(copy.unassignedLabel, '£58.68');
  assertEqual(copy.ctaLabel, 'Assign remaining £58.68');
  assertTrue(!copy.banner.includes('58.67') && !copy.ctaLabel.includes('58.67'), 'local penny leaked');

  const local = assignItemsBalanceCopy(canonicalUnassignedPence(null, 5867));
  assertEqual(local.unassignedLabel, '£58.67');
  assertTrue(local.banner.includes(local.unassignedLabel), 'banner matches the label');
  assertTrue(local.ctaLabel.includes(local.unassignedLabel), 'button matches the label');

  const screen = fs.readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8');
  assertTrue(screen.includes('canonicalUnassignedPence(serverSummary?.unclaimedTotalPence, ledger.unassignedMinor)'), 'screen reads one canonical figure');
  assertTrue(!screen.includes('unassignedMinor: ledger.unassignedMinor'), 'cta no longer uses the local remainder');
  assertTrue(screen.includes('balanceCopy.unassignedLabel') && screen.includes('balanceCopy.banner') && screen.includes('balanceCopy.ctaLabel'), 'all three labels share the copy');

  const detail = fs.readFileSync(`${process.cwd()}/src/app/receipt/[id].tsx`, 'utf8');
  assertTrue(detail.includes('resolveReceiptConfirmShare'), 'detail footer uses the ledger share');
  assertTrue(detail.includes('confirmShare.totalPence') && detail.includes('confirmShare.subtitle'), 'button and service subtitle come from that share');
  assertTrue(!detail.includes('splitLedger.hostConfirmedPence'), 'full line ledger is not the confirm amount');
});

it('saves a post-scan group split without zero shares and names the Sentry operation', () => {
  const host = '11111111-1111-4111-8111-111111111111';
  const bea = '22222222-2222-4222-8222-222222222222';
  const cleo = '33333333-3333-4333-8333-333333333333';
  const dee = '44444444-4444-4444-8444-444444444444';
  const rows = groupSplitSaveRows({
    memberIds: [host, bea, cleo, dee],
    shares: { [host]: 2371, [bea]: 0, [cleo]: 0, [dee]: 0 },
    claims: [
      { claimant_user_id: host, guest_session_id: null, bill_item_id: 'burger' },
      { claimant_user_id: host, guest_session_id: null, bill_item_id: 'sides' },
      { claimant_user_id: 'guest-session', guest_session_id: 'guest-session', bill_item_id: 'drink' },
    ],
  });
  assertEqual(rows, [{
    user_id: host,
    amount_minor: 2371,
    item_ids: ['burger', 'sides'],
  }]);
  assertTrue(rows.every((row) => row.amount_minor > 0 && row.user_id.length > 0), 'every saved row has a user and a positive amount');
  assertTrue(!rows.some((row) => 'guest_session_id' in row), 'guest claims are not written as split rows');

  const recorded = { captures: [] as { message: string; tags: Record<string, string> }[] };
  let frame: { tags: Record<string, string> } | null = null;
  resetTelemetryForTests();
  setTelemetrySinkForTests({
    addBreadcrumb() {},
    withScope(callback) {
      const tags: Record<string, string> = {};
      frame = { tags };
      callback({
        setTag(key, value) {
          tags[key] = value;
        },
        setFingerprint() {},
      });
      frame = null;
    },
    captureException(error) {
      recorded.captures.push({ message: error.message, tags: { ...(frame?.tags ?? {}) } });
    },
  });
  const postgres = new Error('new row violates check constraint claimed_ticks') as Error & { code: string };
  postgres.code = '23514';
  const failure = new Error('Could not save the split.') as Error & { code: string; originalError: Error };
  failure.name = 'ReceiptServiceError';
  failure.code = 'SAVE_FAILED';
  failure.originalError = postgres;
  reportReceiptServiceFailure('saveReceiptSplits', failure);
  assertEqual(recorded.captures[0]?.tags.operation, 'saveReceiptSplits');
  assertEqual(recorded.captures[0]?.tags.error_code, 'SAVE_FAILED');
  assertEqual(recorded.captures[0]?.tags.pgCode, '23514');
  assertEqual(recorded.captures[0]?.message, '[receiptservice:saveReceiptSplits] ReceiptServiceError (SAVE_FAILED)');
  assertTrue(!recorded.captures[0]?.message.includes('unspecified'), 'operation is no longer unspecified');
  resetTelemetryForTests();

  const migration = fs.readFileSync(`${process.cwd()}/supabase/migrations/20261203150000_fix_save_receipt_splits.sql`, 'utf8');
  assertTrue(migration.includes('SECURITY DEFINER'), 'the save runs with definer rights so other members are not rejected by splits RLS');
  assertTrue(migration.includes('IF v_amount <= 0'), 'zero shares are skipped');
  assertTrue(!/INSERT\s+INTO\s+public\.bill_item_claims/i.test(migration), 'claims are not rewritten');
  assertTrue(!/INSERT\s+INTO\s+public\.splits\b/i.test(migration), 'legacy splits are not rewritten');
  assertTrue(migration.includes('bill_item_claims'), 'claim-mirror triggers are removed');
  assertTrue(!/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.get_receipt_ledger_summary/i.test(migration), 'the ledger summary function stays untouched');
  assertTrue(migration.includes('GRANT EXECUTE ON FUNCTION public.save_receipt_splits(uuid, uuid, jsonb) TO authenticated'), 'authenticated can call the save');
  const service = fs.readFileSync(`${process.cwd()}/src/services/ReceiptService.ts`, 'utf8');
  assertTrue(service.includes('prepareReceiptSplitRows(splits)'), 'saveReceiptSplits drops zero shares before the RPC');
  assertTrue(service.includes('reportReceiptServiceFailure(method, reported)'), 'logged() reports the method name');
});

it('lets only the host or current payer rewrite receipt splits', () => {
  const host = '11111111-1111-4111-8111-111111111111';
  const payer = '22222222-2222-4222-8222-222222222222';
  const member = '33333333-3333-4333-8333-333333333333';
  assertEqual(canPersistReceiptSplits({ callerUserId: host, receiptHostId: host, receiptPaidBy: payer }), true);
  assertEqual(canPersistReceiptSplits({ callerUserId: payer, receiptHostId: host, receiptPaidBy: payer }), true);
  assertEqual(canPersistReceiptSplits({ callerUserId: host, receiptHostId: host, receiptPaidBy: null }), true);
  assertEqual(canPersistReceiptSplits({ callerUserId: member, receiptHostId: host, receiptPaidBy: payer }), false);
  assertEqual(canPersistReceiptSplits({ callerUserId: member, receiptHostId: host, receiptPaidBy: null }), false);
  assertEqual(canPersistReceiptSplits({ callerUserId: null, receiptHostId: host, receiptPaidBy: null }), false);

  const screen = fs.readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8');
  const refresh = screen.slice(screen.indexOf('async function refreshClaims'), screen.indexOf('async function claimTicks'));
  assertTrue(refresh.includes('canPersistReceiptSplits'), 'a member claim does not call the balance RPC');
  assertTrue(refresh.indexOf('canPersistReceiptSplits') < refresh.indexOf('saveReceiptSplits'), 'the role check runs before the save');

  const migration = fs.readFileSync(`${process.cwd()}/supabase/migrations/20261203160000_lockdown_save_receipt_splits.sql`, 'utf8');
  assertTrue(migration.includes('CREATE OR REPLACE FUNCTION public.save_receipt_splits('), 'same function name');
  assertTrue(migration.includes('p_receipt_id uuid'), 'same receipt argument');
  assertTrue(migration.includes('p_paid_by uuid'), 'same payer argument');
  assertTrue(migration.includes('p_splits jsonb'), 'same splits argument');
  assertTrue(migration.includes(') RETURNS void'), 'same return type');
  assertTrue(migration.includes("RAISE EXCEPTION 'Authentication required'"), 'anonymous callers are rejected');
  assertTrue(migration.includes("RAISE EXCEPTION 'Receipt not found'"), 'a missing receipt is not a silent write');
  assertTrue(migration.includes("RAISE EXCEPTION 'Not authorized to access this receipt'"), 'strangers are rejected');
  assertTrue(migration.includes("RAISE EXCEPTION 'Only the receipt host can change who paid'"), 'members cannot change paid_by');
  assertTrue(migration.includes("RAISE EXCEPTION 'Invalid payer for receipt'"), 'the host cannot name an outsider as payer');
  assertTrue(migration.includes('IF NOT v_is_host AND NOT v_is_payer THEN'), 'other members leave the balances alone');
  assertTrue(migration.indexOf('IF NOT v_is_host AND NOT v_is_payer THEN') < migration.indexOf('DELETE FROM public.receipt_splits'), 'the no-op returns before any delete');
  assertTrue(migration.includes('public.is_group_member(v_receipt.group_id)'), 'membership uses the one-argument helper');
  assertTrue(!migration.includes('is_group_member(v_receipt.group_id, v_caller_id)'), 'there is no two-argument membership helper');
  assertTrue(migration.includes('r.host_id AS user_id'), 'the receipt owner is host_id');
  assertTrue(migration.includes('IF v_amount <= 0'), 'zero shares are still skipped');
  assertTrue(!/INSERT\s+INTO\s+public\.bill_item_claims/i.test(migration), 'claims stay untouched');
  assertTrue(!/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.get_receipt_ledger_summary/i.test(migration), 'the ledger summary stays untouched');
  assertTrue(migration.includes('REVOKE ALL ON FUNCTION public.save_receipt_splits(uuid, uuid, jsonb) FROM PUBLIC, anon;'), 'anon cannot execute the save');
  assertTrue(migration.includes('GRANT EXECUTE ON FUNCTION public.save_receipt_splits(uuid, uuid, jsonb) TO authenticated;'), 'signed-in clients can still call it');
});

let failed = 0;
for (const test of tests) {
  try {
    test.run();
    process.stdout.write(`ok ${test.name}\n`);
  } catch (error) {
    failed += 1;
    process.stderr.write(`not ok ${test.name}\n`);
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : 'unknown test failure'}\n`);
  }
}

if (failed > 0) {
  throw new Error(`${failed} build 20 test${failed === 1 ? '' : 's'} failed`);
}
