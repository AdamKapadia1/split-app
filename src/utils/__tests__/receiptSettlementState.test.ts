import { TICKS_PER_UNIT } from '../ledgerMath';
import { assignItemsFooterPence } from '../splitFooter';
import { emitSettlementChanged, subscribeSettlementChanged } from '../../services/settlementEvents';
import {
  applyConfirmFooter,
  buildHostSelectionFingerprint,
  cappedStoredTicks,
  confirmItemsButtonLabel,
  confirmItemsSuccessMessage,
  confirmPhaseFromFingerprint,
  deriveConfirmItemsPhase,
  deriveGroupSettlementState,
  deriveHistorySettlementSummary,
  deriveHomeSettlementHero,
  deriveHomeSettlementMetrics,
  deriveReceiptSettlementState,
  deriveWebGuestSettlementState,
  groupListStatusLabel,
  historyReceiptBadge,
  recentOpenSplits,
  resolveParticipantPaidStatus,
  summarizeGroupList,
  hostSelectedPenceFromFingerprint,
  receiptDetailSettlementInput,
  selectionMatchesFingerprint,
  settlementFromStoredReceipt,
  type SettlementClaimInput,
  type SettlementItemInput,
  type StoredSettlementLine,
  type WebGuestSettlementInput,
  type WebGuestSettlementItem,
} from '../receiptSettlementState';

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

const TICKS = 100;

function line(pence: number, claims: SettlementClaimInput[] = []): SettlementItemInput {
  return { lineTotalCents: pence, totalTicks: TICKS, claims };
}

function person(
  participantId: string,
  options: { isHost?: boolean; status?: SettlementClaimInput['status']; ticks?: number; cents?: number } = {},
): SettlementClaimInput {
  return {
    participantId,
    isHost: options.isHost ?? false,
    ticks: options.ticks ?? TICKS,
    status: options.status ?? (options.isHost ? 'paid' : 'claimed'),
    ...(options.cents != null ? { cents: options.cents } : {}),
  };
}

const adam = () => person('adam', { isHost: true, status: 'paid' });

it('reproduces the manual £49 receipt: £35 left, not All settled', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(1400, [adam()]),
      line(1000),
      line(1200),
      line(1300),
    ],
  });

  assertEqual(state.totalCents, 4900);
  assertEqual(state.hostClaimedCents, 1400);
  assertEqual(state.paidGuestCents, 0);
  assertEqual(state.unpaidGuestCents, 0);
  assertEqual(state.totalClaimedCents, 1400);
  assertEqual(state.unclaimedCents, 3500);
  assertEqual(state.amountLeftCents, 3500);
  assertEqual(state.claimedItemsCount, 1);
  assertEqual(state.totalItemsCount, 4);
  assertTrue(state.status !== 'all_settled', 'an open manual bill is not settled');
  assertEqual(state.status, 'unclaimed');
  assertEqual(state.heroLabel, '£35.00 left');
  assertEqual(state.subLabel, '£35.00 unclaimed');
  assertEqual(state.pillLabel, '3 items left');
  assertTrue(state.pillLabel !== 'All settled', 'the pill cannot say All settled');
});

it('keeps an untouched receipt fully unclaimed', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [line(1400), line(1200), line(1100), line(1200)],
  });

  assertEqual(state.amountLeftCents, 4900);
  assertEqual(state.unclaimedCents, 4900);
  assertEqual(state.hostClaimedCents, 0);
  assertEqual(state.claimedItemsCount, 0);
  assertEqual(state.status, 'unclaimed');
  assertTrue(state.status !== 'all_settled', 'nothing claimed is not settled');
  assertEqual(state.subLabel, '£49.00 unclaimed');
  assertEqual(state.pillLabel, '4 items left');
});

it('marks a host claim plus an unpaid guest with items still open as in progress', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(1400, [adam()]),
      line(1050, [person('jay', { status: 'unpaid' })]),
      line(1200),
      line(1250),
    ],
  });

  assertEqual(state.hostClaimedCents, 1400);
  assertEqual(state.unpaidGuestCents, 1050);
  assertEqual(state.unclaimedCents, 2450);
  assertEqual(state.amountLeftCents, 3500);
  assertEqual(state.status, 'in_progress');
  assertTrue(state.status !== 'all_settled', 'partial claims are not settled');
  assertEqual(state.subLabel, '£24.50 unclaimed · £10.50 owed to Adam');
  assertEqual(state.pillLabel, 'In progress');
});

it('waits on guests after every item is claimed', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(1400, [adam()]),
      line(1500, [person('jay', { status: 'unpaid' })]),
      line(1000, [person('jay', { status: 'claimed' })]),
      line(1000, [person('leila', { status: 'unpaid' })]),
    ],
  });

  assertEqual(state.hostClaimedCents, 1400);
  assertEqual(state.unpaidGuestCents, 3500);
  assertEqual(state.unclaimedCents, 0);
  assertEqual(state.amountLeftCents, 3500);
  assertEqual(state.claimedItemsCount, 4);
  assertEqual(state.status, 'awaiting_payment');
  assertTrue(state.status !== 'all_settled', 'unpaid guests are not settled');
  assertEqual(state.subLabel, '£35.00 owed to Adam');
  assertEqual(state.pillLabel, 'Awaiting payment');
});

it('leaves only the unpaid guest after another guest has paid', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(1400, [adam()]),
      line(1200, [person('leila', { status: 'paid' })]),
      line(1150, [person('jay', { status: 'unpaid' })]),
      line(1150, [person('jay', { status: 'claimed' })]),
    ],
  });

  assertEqual(state.hostClaimedCents, 1400);
  assertEqual(state.paidGuestCents, 1200);
  assertEqual(state.unpaidGuestCents, 2300);
  assertEqual(state.unclaimedCents, 0);
  assertEqual(state.amountLeftCents, 2300);
  assertEqual(state.status, 'awaiting_payment');
  assertEqual(state.subLabel, '£23.00 owed to Adam');
});

it('is All settled only when every item is claimed and every guest has paid', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(1400, [adam()]),
      line(1200, [person('leila', { status: 'settled' })]),
      line(1150, [person('jay', { status: 'paid' })]),
      line(1150, [person('jay', { status: 'paid' })]),
    ],
  });

  assertEqual(state.amountLeftCents, 0);
  assertEqual(state.unclaimedCents, 0);
  assertEqual(state.unpaidGuestCents, 0);
  assertEqual(state.claimedItemsCount, 4);
  assertEqual(state.totalItemsCount, 4);
  assertEqual(state.status, 'all_settled');
  assertEqual(state.pillLabel, 'All settled');
  assertEqual(state.subLabel, 'Everyone paid');
  assertEqual(state.heroLabel, '£0.00 left');
});

it('never treats an empty item list as All settled', () => {
  const open = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [],
  });
  assertEqual(open.totalItemsCount, 0);
  assertEqual(open.amountLeftCents, 4900);
  assertTrue(open.status !== 'all_settled', 'no items cannot be settled');
  assertEqual(open.status, 'unclaimed');

  const zero = deriveReceiptSettlementState({
    totalCents: 0,
    payerName: 'Adam',
    items: [],
  });
  assertEqual(zero.totalItemsCount, 0);
  assertTrue(zero.status !== 'all_settled', 'a zero-item bill is not settled');
});

it('settles when the host claims the whole bill', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(1400, [adam()]),
      line(1200, [adam()]),
      line(1100, [adam()]),
      line(1200, [adam()]),
    ],
  });

  assertEqual(state.hostClaimedCents, 4900);
  assertEqual(state.unclaimedCents, 0);
  assertEqual(state.unpaidGuestCents, 0);
  assertEqual(state.amountLeftCents, 0);
  assertEqual(state.claimedItemsCount, 4);
  assertEqual(state.status, 'all_settled');
});

it('folds a 1p rounding gap only after every item is fully ticked', () => {
  const dust = deriveReceiptSettlementState({
    totalCents: 300,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(100, [person('adam', { isHost: true, ticks: TICKS, cents: 99 })]),
      line(100, [person('adam', { isHost: true, ticks: TICKS, cents: 100 })]),
      line(100, [person('adam', { isHost: true, ticks: TICKS, cents: 100 })]),
    ],
  });
  assertEqual(dust.unclaimedCents, 0);
  assertEqual(dust.amountLeftCents, 0);
  assertEqual(dust.hostClaimedCents, 300);
  assertEqual(dust.status, 'all_settled');

  const realPenny = deriveReceiptSettlementState({
    totalCents: 101,
    payerName: 'Adam',
    payerId: 'adam',
    items: [
      line(1),
      line(100, [adam()]),
    ],
  });
  assertEqual(realPenny.unclaimedCents, 1);
  assertEqual(realPenny.claimedItemsCount, 1);
  assertEqual(realPenny.totalItemsCount, 2);
  assertEqual(realPenny.status, 'unclaimed');
  assertTrue(realPenny.status !== 'all_settled', 'a missing 1p item is not dust');
});

it('gives a fully claimed service gap to the people who claimed the items', () => {
  const state = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [line(1000, [adam()]), line(1000, [adam()]), line(1000, [adam()]), line(1000, [adam()])],
  });
  assertEqual(state.hostClaimedCents, 4900);
  assertEqual(state.unclaimedCents, 0);
  assertEqual(state.amountLeftCents, 0);
  assertEqual(state.status, 'all_settled');
});

it('builds the manual receipt from line prices when the pence mirror is zero', () => {
  const state = deriveReceiptSettlementState(receiptDetailSettlementInput({
    totalAmount: 49,
    grandTotalPence: 0,
    payerName: 'Adam',
    hostId: 'adam',
    payerId: 'adam',
    viewerIsHost: true,
    items: [
      { id: 'a', lineTotalCents: 1400, quantity: 1, totalTicks: null, claimedTicks: 0, splitMode: 'single' },
      { id: 'b', lineTotalCents: 1000, quantity: 1, totalTicks: null, claimedTicks: 0, splitMode: 'single' },
      { id: 'c', lineTotalCents: 1200, quantity: 1, totalTicks: null, claimedTicks: 0, splitMode: 'single' },
      { id: 'd', lineTotalCents: 1300, quantity: 1, totalTicks: null, claimedTicks: 0, splitMode: 'single' },
    ],
    hostSelectedIds: ['a'],
    assigneesByItemId: {},
    sharedItems: [],
    participants: [],
  }));

  assertEqual(state.totalCents, 4900);
  assertEqual(state.hostClaimedCents, 1400);
  assertEqual(state.unclaimedCents, 3500);
  assertEqual(state.amountLeftCents, 3500);
  assertEqual(state.status, 'unclaimed');
  assertEqual(state.subLabel, '£35.00 unclaimed');
  assertTrue(state.status !== 'all_settled', 'a zero claimable mirror cannot settle the bill');
});

it('uses the same settlement helper for a scanned share with paid and unpaid guests', () => {
  const state = deriveReceiptSettlementState(receiptDetailSettlementInput({
    totalAmount: 49,
    grandTotalPence: 4900,
    payerName: 'Adam',
    hostId: 'adam',
    payerId: 'adam',
    viewerIsHost: true,
    items: [
      { id: 'a', lineTotalCents: 1400, quantity: 1, totalTicks: null, claimedTicks: null, splitMode: 'single' },
      { id: 'b', lineTotalCents: 1200, quantity: 1, totalTicks: null, claimedTicks: null, splitMode: 'single' },
      { id: 'c', lineTotalCents: 1100, quantity: 1, totalTicks: null, claimedTicks: null, splitMode: 'single' },
      { id: 'd', lineTotalCents: 1200, quantity: 1, totalTicks: null, claimedTicks: null, splitMode: 'single' },
    ],
    hostSelectedIds: ['a'],
    assigneesByItemId: {},
    sharedItems: [
      { id: 'a', claimedBy: [{ id: 'host-seat', userId: 'adam', isHost: true, claimedTwelfths: null }] },
      { id: 'b', claimedBy: [{ id: 'leila-seat', userId: 'leila', isHost: false, claimedTwelfths: null }] },
      { id: 'c', claimedBy: [{ id: 'jay-seat', userId: 'jay', isHost: false, claimedTwelfths: null }] },
      { id: 'd', claimedBy: [] },
    ],
    participants: [
      { id: 'host-seat', userId: 'adam', isHost: true, isPaid: true },
      { id: 'leila-seat', userId: 'leila', isHost: false, isPaid: true },
      { id: 'jay-seat', userId: 'jay', isHost: false, isPaid: false },
    ],
  }));

  assertEqual(state.hostClaimedCents, 1400);
  assertEqual(state.paidGuestCents, 1200);
  assertEqual(state.unpaidGuestCents, 1100);
  assertEqual(state.unclaimedCents, 1200);
  assertEqual(state.amountLeftCents, 2300);
  assertEqual(state.status, 'in_progress');
  assertEqual(state.subLabel, '£12.00 unclaimed · £11.00 owed to Adam');
});

it('walks Confirm my items through saving, confirmed, dirty, and error', () => {
  assertEqual(deriveConfirmItemsPhase({ saving: true, failed: true, confirmed: true, dirty: true }), 'saving');
  assertEqual(deriveConfirmItemsPhase({ saving: false, failed: false, confirmed: false, dirty: false }), 'unconfirmed');
  assertEqual(deriveConfirmItemsPhase({ saving: false, failed: false, confirmed: true, dirty: false }), 'confirmed');
  assertEqual(deriveConfirmItemsPhase({ saving: false, failed: false, confirmed: true, dirty: true }), 'dirty');
  assertEqual(deriveConfirmItemsPhase({ saving: false, failed: true, confirmed: false, dirty: false }), 'error');

  assertEqual(confirmItemsButtonLabel('unconfirmed', '£14.00', 1), 'Confirm my items (£14.00)');
  assertEqual(confirmItemsButtonLabel('saving', '£14.00', 1), 'Confirming…');
  assertEqual(confirmItemsButtonLabel('confirmed', '£14.00', 1), '✓ My items confirmed (£14.00)');
  assertEqual(confirmItemsButtonLabel('dirty', '£14.00', 1), 'Update my items (£14.00)');
  assertEqual(confirmItemsButtonLabel('error', '£14.00', 1), 'Confirm my items (£14.00)');
  assertEqual(
    confirmItemsSuccessMessage(1400, 3500),
    'Confirmed your £14.00 share — share the link for the remaining £35.00',
  );
  assertEqual(confirmItemsSuccessMessage(1400, 0), 'Confirmed your £14.00 share');

  const saving = applyConfirmFooter({
    buttons: [
      { id: 'confirm', label: 'Confirm my items (£14.00)', role: 'primary' },
      { id: 'assign', label: 'Assign for table', role: 'secondary' },
    ],
    phase: 'saving',
    amountLabel: '£14.00',
    amountLeftCents: 3500,
    viewerIsHost: true,
    archived: false,
    needsReview: false,
    selectedCount: 1,
  });
  assertEqual(saving[0]?.label, 'Confirming…');

  const confirmed = applyConfirmFooter({
    buttons: [{ id: 'assign', label: 'Assign Items', role: 'primary' }],
    phase: 'confirmed',
    amountLabel: '£14.00',
    amountLeftCents: 3500,
    viewerIsHost: true,
    archived: false,
    needsReview: false,
    selectedCount: 1,
  });
  assertEqual(confirmed.map((button) => button.label), ['Share Split Link', '✓ My items confirmed (£14.00)']);
  assertEqual(confirmed.map((button) => button.role), ['primary', 'secondary']);

  const dirty = applyConfirmFooter({
    buttons: [
      { id: 'confirm', label: 'Confirm my items (£14.00)', role: 'primary' },
      { id: 'assign', label: 'Assign for table', role: 'secondary' },
    ],
    phase: 'dirty',
    amountLabel: '£20.00',
    amountLeftCents: 2900,
    viewerIsHost: true,
    archived: false,
    needsReview: false,
    selectedCount: 2,
  });
  assertEqual(dirty[0]?.label, 'Update my items (£20.00)');

  const detail = fs.readFileSync(`${process.cwd()}/src/app/receipt/[id].tsx`, 'utf8');
  assertTrue(detail.includes('deriveReceiptSettlementState('), 'receipt detail derives settlement in one place');
  assertTrue(detail.includes('receiptDetailSettlementInput('), 'manual and scanned receipts share that input');
  assertTrue(!detail.includes('summary.isFullySettled'), 'the ledger settled flag is not the hero');
  assertTrue(!detail.includes('owedToHostPence'), 'the sub-label is not the ledger owed figure');
  assertTrue(!detail.includes('if (!state) return'), 'a null confirm response is not swallowed');
  assertTrue(detail.includes('confirmItemsSuccessMessage'), 'success copy comes from the state machine');
  assertTrue(detail.includes("setConfirmError(message)"), 'confirm failures stay visible');
});

function storedLine(id: string, pence: number, claimedTicks = 0): StoredSettlementLine {
  return {
    id,
    receiptId: 'brother',
    price: pence / 100,
    quantity: 1,
    lineTotalPence: pence,
    totalTicks: 100,
    claimedTicks,
    splitMode: 'single',
  };
}

it('keeps a partly claimed group bill out of history and group settled counts', () => {
  const receipt = settlementFromStoredReceipt({
    totalAmount: 49,
    grandTotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    payerName: 'Adam',
    items: [
      storedLine('a', 1400, 100),
      storedLine('b', 1250, 100),
      storedLine('c', 1100, 0),
      storedLine('d', 1150, 0),
    ],
    claims: [],
  });
  assertEqual(receipt.isSettled, false);
  assertEqual(receipt.amountLeftPence, 2250);
  assertEqual(receipt.unclaimedPence, 2250);
  assertEqual(receipt.status, 'unclaimed');
  assertEqual(historyReceiptBadge(receipt).label, '£22.50 unclaimed');

  const history = deriveHistorySettlementSummary([receipt]);
  assertEqual(history.settledCount, 0);
  assertEqual(history.unsettledCount, 1);
  assertEqual(history.settledCount + history.unsettledCount, history.totalBillsCount);

  const group = deriveGroupSettlementState([receipt]);
  assertEqual(group.groupStatus, 'unclaimed');
  assertTrue(group.groupStatus !== 'all_settled', 'unclaimed money cannot settle the group');
  assertEqual(group.totalAmountLeftPence, 2250);
  assertEqual(group.settledReceiptCount, 0);
  assertEqual(group.unsettledReceiptCount, 1);
});

it('mixes one settled bill with one unclaimed bill', () => {
  const settled = deriveReceiptSettlementState({
    totalCents: 3000,
    payerName: 'Adam',
    payerId: 'adam',
    items: [line(3000, [adam()])],
  });
  const open = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [line(2650, [adam()]), line(2250)],
  });
  const group = deriveGroupSettlementState([settled, open]);
  assertEqual(group.groupStatus, 'unclaimed');
  assertEqual(group.settledReceiptCount, 1);
  assertEqual(group.unsettledReceiptCount, 1);
  assertEqual(group.totalAmountLeftPence, 2250);
});

it('settles a group only when every bill is fully claimed and paid', () => {
  const first = deriveReceiptSettlementState({
    totalCents: 3000,
    payerName: 'Adam',
    payerId: 'adam',
    items: [line(3000, [adam()])],
  });
  const second = deriveReceiptSettlementState({
    totalCents: 4900,
    payerName: 'Adam',
    payerId: 'adam',
    items: [line(2650, [adam()]), line(2250, [adam()])],
  });
  const group = deriveGroupSettlementState([first, second]);
  assertEqual(group.groupStatus, 'all_settled');
  assertEqual(group.totalAmountLeftPence, 0);
  assertEqual(group.unsettledReceiptCount, 0);
  assertEqual(deriveGroupSettlementState([]).groupStatus, 'empty');
});

it('marks a confirmed selection dirty as soon as another item is added', () => {
  const confirmed = buildHostSelectionFingerprint([{ itemId: 'itemA', ticks: 1, pence: 1400 }]);
  const added = buildHostSelectionFingerprint([
    { itemId: 'itemA', ticks: 1, pence: 1400 },
    { itemId: 'itemB', ticks: 1, pence: 1250 },
  ]);
  const confirmedMatch = selectionMatchesFingerprint(confirmed, confirmed);
  assertEqual(confirmedMatch.isConfirmed, true);
  assertEqual(confirmedMatch.isDirty, false);
  assertEqual(confirmPhaseFromFingerprint({
    saving: false,
    failed: false,
    confirmedFingerprint: confirmed,
    currentFingerprint: confirmed,
  }), 'confirmed');

  const dirty = selectionMatchesFingerprint(added, confirmed);
  assertEqual(dirty.isConfirmed, false);
  assertEqual(dirty.isDirty, true);
  assertEqual(hostSelectedPenceFromFingerprint(added), 2650);
  assertEqual(confirmPhaseFromFingerprint({
    saving: false,
    failed: false,
    confirmedFingerprint: confirmed,
    currentFingerprint: added,
  }), 'dirty');

  const restored = selectionMatchesFingerprint(confirmed, confirmed);
  assertEqual(restored.isConfirmed, true);
  assertEqual(restored.isDirty, false);

  const detail = fs.readFileSync(`${process.cwd()}/src/app/receipt/[id].tsx`, 'utf8');
  const history = fs.readFileSync(`${process.cwd()}/src/app/(tabs)/history.tsx`, 'utf8');
  const groups = fs.readFileSync(`${process.cwd()}/src/app/(tabs)/groups.tsx`, 'utf8');
  const groupDetail = fs.readFileSync(`${process.cwd()}/src/app/group/[id].tsx`, 'utf8');
  const home = fs.readFileSync(`${process.cwd()}/src/app/(tabs)/index.tsx`, 'utf8');
  assertTrue(detail.includes('buildHostSelectionFingerprint('), 'confirm compares a selection fingerprint');
  assertTrue(detail.includes('confirmPhaseFromFingerprint('), 'the button phase comes from that fingerprint');
  assertTrue(history.includes('deriveHistorySettlementSummary('), 'history counts come from the settlement engine');
  assertTrue(!history.includes('balance_settled'), 'history rows do not use the legacy settled flag');
  assertTrue(groups.includes('groupSettlementLabel('), 'group pills use the canonical label');
  assertTrue(!groups.includes("status.kind === 'settled'"), 'groups list does not treat the cash ledger as settled');
  assertTrue(groupDetail.includes('deriveGroupSettlementState('), 'group detail aggregates canonical receipts');
  assertTrue(!groupDetail.includes('All settled up'), 'the duplicate settled hero copy is gone');
  assertTrue(home.includes('historyReceiptBadge('), 'home badges use the same settlement badge');
  assertTrue(!home.includes('isReceiptBalanceSettled'), 'home no longer settles a bill from empty shares');
});

const ADAM = 'adam';
const JAY = 'jay';

function brotherItem(
  pence: number,
  claimedBy: WebGuestSettlementItem['claimedBy'] = [],
): WebGuestSettlementItem {
  return { lineTotalPence: pence, quantity: 1, claimedBy };
}

function brotherBill(overrides: Partial<WebGuestSettlementInput> = {}): WebGuestSettlementInput {
  return {
    totalPence: 0,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    totalAmount: 0,
    serviceChargePence: 0,
    taxPence: 0,
    tipPence: 0,
    payerName: 'Adam',
    payerId: ADAM,
    participants: [{ id: ADAM, isHost: true, isPaid: true }],
    items: [
      brotherItem(1050),
      brotherItem(1200),
      brotherItem(1250),
      brotherItem(1400, [{ id: ADAM, isHost: true, claimedTwelfths: null }]),
    ],
    ...overrides,
  };
}

it('rebuilds the manual guest bill when claimable and total mirrors are zero', () => {
  const state = deriveWebGuestSettlementState(brotherBill());
  assertEqual(state.billTotalPence, 4900);
  assertEqual(state.unclaimedPence, 3500);
  assertEqual(state.leftToClaimPence, 3500);
  assertEqual(state.leftToPayHostPence, 0);
  assertEqual(state.isSettled, false);
  assertEqual(state.status, 'unclaimed');
  assertEqual(state.statusLabel, '3 items left');
  assertEqual(state.claimedItemsCount, 1);
  assertEqual(state.totalItemsCount, 4);
  assertEqual(state.progressRatio, 0.25);
  assertEqual(state.progressFill, '25%');
  assertTrue(state.progressRatio !== 1, 'a zero header must not fill the progress bar');
  assertTrue(state.status !== 'all_settled', 'one claimed item is not All settled');
  assertEqual(state.subLabel, '£35.00 unclaimed');
  assertTrue(!state.subLabel.includes('left to pay'), 'open items are not a £0 payment to the host');
  assertTrue(!state.progressLabel.includes('£0.00'), 'the progress line does not show a zero balance');
});

it('drops left to claim and raises your share when a guest claims an open item', () => {
  const open = deriveWebGuestSettlementState(brotherBill({ activeParticipantId: JAY }));
  const claimed = deriveWebGuestSettlementState(brotherBill({
    activeParticipantId: JAY,
    participants: [
      { id: ADAM, isHost: true, isPaid: true },
      { id: JAY, isHost: false, isPaid: false },
    ],
    items: [
      brotherItem(1050, [{ id: JAY, isHost: false, claimedTwelfths: null }]),
      brotherItem(1200),
      brotherItem(1250),
      brotherItem(1400, [{ id: ADAM, isHost: true, claimedTwelfths: null }]),
    ],
  }));
  const byTwelfths = deriveWebGuestSettlementState(brotherBill({
    activeParticipantId: JAY,
    participants: [
      { id: ADAM, isHost: true, isPaid: true },
      { id: JAY, isHost: false, isPaid: false },
    ],
    items: [
      brotherItem(1050, [{ id: JAY, isHost: false, claimedTwelfths: 12 }]),
      brotherItem(1200),
      brotherItem(1250),
      brotherItem(1400, [{ id: ADAM, isHost: true, claimedTwelfths: 12 }]),
    ],
  }));
  assertEqual(open.unclaimedPence, 3500);
  assertEqual(open.yourSharePence, 0);
  assertEqual(open.progressRatio, 0.25);
  assertEqual(claimed.unclaimedPence, 2450);
  assertEqual(claimed.yourSharePence, 1050);
  assertEqual(claimed.activeGuestSharePence, 1050);
  assertEqual(claimed.isSettled, false);
  assertEqual(claimed.claimedItemsCount, 2);
  assertEqual(claimed.progressRatio, 0.5);
  assertEqual(open.leftToClaimPence - claimed.leftToClaimPence, 1050);
  assertEqual(byTwelfths.yourSharePence, claimed.yourSharePence);
  assertEqual(byTwelfths.unclaimedPence, claimed.unclaimedPence);
});

it('prices a 2-way split of an already claimed £14 item at £7 without settling the bill', () => {
  const state = deriveWebGuestSettlementState(brotherBill({
    activeParticipantId: JAY,
    participants: [
      { id: ADAM, isHost: true, isPaid: true },
      { id: JAY, isHost: false, isPaid: false },
    ],
    items: [
      brotherItem(1050),
      brotherItem(1200),
      brotherItem(1250),
      brotherItem(1400, [
        { id: ADAM, isHost: true, claimedTwelfths: null, createdAt: '2026-01-01T00:00:00.000Z' },
        { id: JAY, isHost: false, claimedTwelfths: null, createdAt: '2026-01-01T00:00:01.000Z' },
      ]),
    ],
  }));
  assertEqual(state.yourSharePence, 700);
  assertEqual(state.unclaimedPence, 3500);
  assertEqual(state.unpaidGuestPence, 700);
  assertEqual(state.isSettled, false);
  assertEqual(state.status, 'in_progress');
  assertEqual(state.claimedItemsCount, 1);
  assertEqual(state.progressRatio, 0.25);
  assertEqual(state.subLabel, '£35.00 unclaimed · £7.00 left to pay Adam');
});

it('keeps a fully claimed unpaid guest bill out of All settled', () => {
  const state = deriveWebGuestSettlementState(brotherBill({
    activeParticipantId: JAY,
    participants: [
      { id: ADAM, isHost: true, isPaid: true },
      { id: JAY, isHost: false, isPaid: false },
    ],
    items: [
      brotherItem(1050, [{ id: JAY, claimedTwelfths: 12 }]),
      brotherItem(1200, [{ id: JAY, claimedTwelfths: 12 }]),
      brotherItem(1250, [{ id: JAY, claimedTwelfths: 12 }]),
      brotherItem(1400, [{ id: ADAM, isHost: true, claimedTwelfths: 12 }]),
    ],
  }));
  assertEqual(state.unclaimedPence, 0);
  assertTrue(state.unpaidGuestPence > 0, 'the guest still owes their items');
  assertEqual(state.unpaidGuestPence, 3500);
  assertEqual(state.isSettled, false);
  assertEqual(state.status, 'awaiting_payment');
  assertEqual(state.statusLabel, 'Awaiting payment');
  assertEqual(state.subLabel, '£35.00 left to pay Adam');
  assertEqual(state.yourSharePence, 3500);
  assertEqual(state.claimedItemsCount, 4);
});

it('settles the guest bill only when every item is claimed and every guest has paid', () => {
  const state = deriveWebGuestSettlementState(brotherBill({
    activeParticipantId: JAY,
    participants: [
      { id: ADAM, isHost: true, isPaid: true },
      { id: JAY, isHost: false, isPaid: true },
    ],
    items: [
      brotherItem(1050, [{ id: JAY, claimedTwelfths: 12 }]),
      brotherItem(1200, [{ id: JAY, claimedTwelfths: 12 }]),
      brotherItem(1250, [{ id: JAY, claimedTwelfths: 12 }]),
      brotherItem(1400, [{ id: ADAM, isHost: true, claimedTwelfths: 12 }]),
    ],
  }));
  assertEqual(state.unclaimedPence, 0);
  assertEqual(state.unpaidGuestPence, 0);
  assertEqual(state.claimedItemsCount, 4);
  assertEqual(state.totalItemsCount, 4);
  assertEqual(state.isSettled, true);
  assertEqual(state.status, 'all_settled');
  assertEqual(state.statusLabel, 'All settled');
  assertEqual(state.subLabel, 'Everyone paid');
  assertEqual(state.progressRatio, 1);
  assertEqual(state.progressFill, '100%');
});

it('adds service on a zero header and keeps a stored total that already includes it', () => {
  const items = [
    brotherItem(1400, [{ id: ADAM, isHost: true, claimedTwelfths: null }]),
    brotherItem(1050, [{ id: JAY, claimedTwelfths: 12 }]),
    brotherItem(1200),
    brotherItem(1250),
  ];
  const people = [
    { id: ADAM, isHost: true, isPaid: true },
    { id: JAY, isHost: false, isPaid: false },
  ];
  const fromLines = deriveWebGuestSettlementState({
    totalPence: 0,
    claimableSubtotalPence: 0,
    serviceChargePence: 490,
    payerName: 'Adam',
    payerId: ADAM,
    activeParticipantId: JAY,
    participants: people,
    items,
  });
  const fromHeader = deriveWebGuestSettlementState({
    totalPence: 5390,
    claimableSubtotalPence: 0,
    serviceChargePence: 490,
    payerName: 'Adam',
    payerId: ADAM,
    activeParticipantId: JAY,
    participants: people,
    items,
  });
  assertEqual(fromLines.billTotalPence, 5390);
  assertEqual(fromHeader.billTotalPence, 5390);
  assertEqual(fromLines.yourSharePence, 1155);
  assertEqual(fromHeader.yourSharePence, 1155);
  assertEqual(fromLines.unclaimedPence, 2695);
  assertEqual(fromLines.isSettled, false);
});

it('keeps a positive stored total that is lower than the line items', () => {
  const state = deriveWebGuestSettlementState(brotherBill({
    totalPence: 4500,
    discountPence: 400,
  }));
  assertEqual(state.billTotalPence, 4500);
  assertEqual(state.isSettled, false);
  assertTrue(state.unclaimedPence > 0, 'the unpaid items stay open');
});

it('prices one unit of a 3× line instead of the whole line', () => {
  const state = deriveWebGuestSettlementState({
    totalPence: 0,
    claimableSubtotalPence: 0,
    payerName: 'Adam',
    payerId: ADAM,
    activeParticipantId: JAY,
    participants: [
      { id: ADAM, isHost: true, isPaid: true },
      { id: JAY, isHost: false, isPaid: false },
    ],
    items: [{
      lineTotalPence: 3750,
      quantity: 3,
      claimedBy: [{ id: JAY, claimedTwelfths: 12 }],
    }],
  });
  assertEqual(state.billTotalPence, 3750);
  assertEqual(state.yourSharePence, 1250);
  assertEqual(state.unclaimedPence, 2500);
  assertEqual(state.claimedItemsCount, 0);
  assertEqual(state.isSettled, false);
});

function openLine(id: string, pence: number, claimedTicks = 0): StoredSettlementLine {
  return {
    id,
    receiptId: id,
    price: pence / 100,
    quantity: 1,
    lineTotalPence: pence,
    totalTicks: 100,
    claimedTicks,
    splitMode: 'single',
  };
}

it('reproduces TestFlight build 23: zero mirrors and a host-only group are not settled', () => {
  const molliesItems = [openLine('m1', 1800), openLine('m2', 2006)];
  const brotherItems = [
    openLine('b1', 1400, 100),
    openLine('b2', 1200),
    openLine('b3', 1250),
    openLine('b4', 1050),
  ];
  const mollies = settlementFromStoredReceipt({
    totalAmount: 0,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    serviceChargePence: 0,
    taxPence: 0,
    tipPence: 0,
    discountPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    payerName: 'Adam',
    items: molliesItems,
    claims: [],
    shareClaims: [],
  });
  const brother = settlementFromStoredReceipt({
    totalAmount: 0,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    payerName: 'Adam',
    items: brotherItems,
    claims: [],
  });
  const hostRowOnly = settlementFromStoredReceipt({
    totalAmount: 0,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    items: molliesItems,
    claims: [{ userId: 'adam', itemIds: ['m1', 'm2'], paid: true }],
  });

  assertEqual(mollies.isSettled, false);
  assertEqual(mollies.totalPence, 3806);
  assertTrue(mollies.unclaimedPence > 0, 'Mollie unclaimed pence collapsed');
  assertEqual(mollies.unclaimedPence, 3806);
  assertEqual(historyReceiptBadge(mollies).label, '£38.06 unclaimed');
  assertEqual(brother.isSettled, false);
  assertEqual(brother.totalPence, 4900);
  assertEqual(brother.unclaimedPence, 3500);
  assertEqual(brother.claimedItemsCount, 1);
  assertEqual(historyReceiptBadge(brother).label, '£35.00 unclaimed');
  assertEqual(hostRowOnly.isSettled, false);
  assertEqual(hostRowOnly.unclaimedPence, 3806);

  const history = deriveHistorySettlementSummary([mollies, brother]);
  assertEqual(history.totalBillsCount, 2);
  assertEqual(history.settledCount, 0);
  assertEqual(history.unsettledCount, 2);

  const manchester = deriveGroupSettlementState([mollies]);
  const brunch = deriveGroupSettlementState([brother]);
  assertTrue(manchester.groupStatus !== 'all_settled', 'Manchester was marked settled');
  assertTrue(brunch.groupStatus !== 'all_settled', 'Brunch was marked settled');
  const list = summarizeGroupList([manchester, brunch]);
  assertEqual(list.allSettled, false);
  assertTrue(list.totalAmountLeftPence > 0, 'group list left nothing to settle');
  const banner = groupListStatusLabel(list, 2);
  assertTrue(!banner.startsWith('All settled'), banner);

  const home = deriveHomeSettlementHero([mollies, brother]);
  assertEqual(home.allSettled, false);
  assertEqual(home.openSplitCount, 2);
  assertEqual(home.statusLabel, '2 OPEN SPLITS');
  assertTrue(home.unclaimedPence > 0, 'home hero hid the unclaimed amount');
  assertTrue(!home.caption.includes('All settled'), home.caption);
  const recent = recentOpenSplits([
    { id: 'mollies', settlement: mollies },
    { id: 'brother', settlement: brother },
  ], 3);
  assertEqual(recent.map((row) => row.id), ['mollies', 'brother']);
});

it('never settles a receipt whose line items failed to load', () => {
  const missing = settlementFromStoredReceipt({
    totalAmount: 38.06,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    items: [],
    claims: [],
    shareClaims: [],
  });
  const zero = deriveReceiptSettlementState({
    totalCents: 0,
    claimableSubtotalPence: 0,
    payerName: 'Adam',
    payerId: 'adam',
    items: [],
  });
  assertEqual(missing.isSettled, false);
  assertEqual(missing.totalItemsCount, 0);
  assertEqual(missing.unclaimedPence, 3806);
  assertEqual(zero.isSettled, false);
  assertEqual(zero.totalItemsCount, 0);
  assertTrue(historyReceiptBadge(missing).tone !== 'settled', 'an unloaded bill was badged settled');
  assertEqual(deriveHomeSettlementHero([missing]).allSettled, false);
});

it('settles only a fully claimed paid bill and drops it from open home splits', () => {
  const settled = settlementFromStoredReceipt({
    totalAmount: 0,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    items: [openLine('a', 1400, 100), openLine('b', 1200, 100)],
    claims: [],
  });
  const guestStillOwes = settlementFromStoredReceipt({
    totalAmount: 0,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    items: [openLine('a', 1400, 100), openLine('b', 1200, 100)],
    shareClaims: [
      { itemId: 'a', participantId: 'adam', ticks: 100, isHost: true, paid: true },
      { itemId: 'b', participantId: 'jay', ticks: 100, paid: false },
    ],
  });
  assertEqual(settled.isSettled, true);
  assertEqual(settled.unclaimedPence, 0);
  assertEqual(settled.unpaidGuestPence, 0);
  assertEqual(settled.amountLeftPence, 0);
  assertEqual(historyReceiptBadge(settled).label, 'Settled');
  assertEqual(guestStillOwes.isSettled, false);
  assertEqual(guestStillOwes.unpaidGuestPence, 1200);
  assertEqual(deriveHistorySettlementSummary([settled]).settledCount, 1);
  assertEqual(deriveHistorySettlementSummary([settled]).unsettledCount, 0);
  assertEqual(deriveGroupSettlementState([settled]).groupStatus, 'all_settled');
  assertEqual(deriveHomeSettlementHero([settled]).allSettled, true);
  assertEqual(recentOpenSplits([{ id: 'settled', settlement: settled }, { id: 'open', settlement: guestStillOwes }]).map((row) => row.id), ['open']);

  const services = [
    'src/services/HomeFeedService.ts',
    'src/services/ReceiptService.ts',
    'src/services/GroupService.ts',
    'src/services/SettlementService.ts',
  ];
  const itemColumns = 'id, receipt_id, price, quantity, line_total_pence, total_ticks, claimed_ticks, split_mode';
  const hydration = fs.readFileSync(`${process.cwd()}/src/services/receiptSettlementHydration.ts`, 'utf8');
  assertTrue(hydration.includes('hydrateReceiptsWithSettlementState'), 'shared hydration helper is missing');
  assertTrue(hydration.includes(itemColumns), 'item columns drifted out of the shared query');
  assertTrue(hydration.includes('bill_item_claims'), 'share claims are not loaded');
  assertTrue(hydration.includes('receipt_id, user_id, amount_minor, item_ids'), 'split columns drifted out of the shared query');
  for (const file of services) {
    const source = fs.readFileSync(`${process.cwd()}/${file}`, 'utf8');
    assertTrue(source.includes('hydrateReceiptsWithSettlementState'), `${file} does not use the shared hydration`);
    assertTrue(!source.includes(itemColumns), `${file} still selects settlement items itself`);
  }
  const groupDetail = fs.readFileSync(`${process.cwd()}/src/app/group/[id].tsx`, 'utf8');
  assertTrue(groupDetail.includes('settlementByReceiptId'), 'group detail does not consume hydrated settlement');
  assertTrue(!groupDetail.includes('settlementFromStoredReceipt'), 'group detail maps settlement on its own');
  assertTrue(!groupDetail.includes("receipt.status === 'settled'"), 'group detail still treats status settled as paid');
});

it('keeps a 1/2 claim on £6.35 chips when claimable_subtotal_pence is 0', () => {
  const half = TICKS_PER_UNIT / 2;
  const detailInput = {
    totalAmount: 0,
    grandTotalPence: 0,
    payerName: 'Adam',
    hostId: 'adam',
    payerId: 'adam',
    viewerIsHost: true,
    items: [{
      id: 'chips',
      lineTotalCents: 635,
      quantity: 1,
      totalTicks: TICKS_PER_UNIT,
      claimedTicks: half,
      splitMode: 'single' as const,
    }],
    hostSelectedIds: ['chips'],
    assigneesByItemId: { chips: ['adam'] },
    sharedItems: [{
      id: 'chips',
      claimedBy: [{ id: 'seat', userId: 'adam', isHost: true, claimedTwelfths: null }],
    }],
    participants: [],
  };
  const detail = deriveReceiptSettlementState(receiptDetailSettlementInput(detailInput));
  assertEqual({
    billTotalPence: detail.totalPence,
    yourSharePence: detail.hostClaimedCents,
    unassignedPence: detail.unclaimedPence,
    isSettled: detail.isSettled,
    amountLeftPence: detail.amountLeftPence,
  }, {
    billTotalPence: 635,
    yourSharePence: 317,
    unassignedPence: 318,
    isSettled: false,
    amountLeftPence: 318,
  });
  assertEqual(detail.heroLabel, '£3.18 left');
  assertTrue(detail.pillLabel !== 'All settled', 'half a line is not settled');
  assertEqual(cappedStoredTicks(half, TICKS_PER_UNIT, TICKS_PER_UNIT), half);

  const footer = assignItemsFooterPence({
    totalAmount: 0,
    grandTotalPence: 0,
    claimableSubtotalPence: 0,
    payerId: 'adam',
    serverUnclaimedPence: 0,
    localUnassignedPence: 0,
    items: [{
      lineTotalCents: 635,
      totalTicks: TICKS_PER_UNIT,
      claims: [{ participantId: 'adam', isHost: true, ticks: half, status: 'paid' }],
    }],
  });
  assertEqual(footer.billTotalPence, 635);
  assertEqual(footer.unassignedPence, 318);
});

it('settles £6.35 chips only after both paid halves are claimed', () => {
  const half = TICKS_PER_UNIT / 2;
  const state = deriveReceiptSettlementState({
    totalCents: 0,
    claimableSubtotalPence: 0,
    payerName: 'Adam',
    payerId: 'adam',
    items: [{
      id: 'chips',
      lineTotalCents: 635,
      totalTicks: TICKS_PER_UNIT,
      claims: [
        { participantId: 'adam', isHost: true, ticks: half, status: 'paid' },
        { participantId: 'jay', isHost: false, ticks: half, status: 'paid' },
      ],
    }],
  });
  assertEqual(state.totalPence, 635);
  assertEqual(state.unclaimedPence, 0);
  assertEqual(state.isSettled, true);
  assertEqual(state.amountLeftPence, 0);
});

it('keeps a full chips claim at 100% when the line is fully ticked', () => {
  const state = deriveReceiptSettlementState(receiptDetailSettlementInput({
    totalAmount: 6.35,
    grandTotalPence: 0,
    payerName: 'Adam',
    hostId: 'adam',
    payerId: 'adam',
    viewerIsHost: true,
    items: [{
      id: 'chips',
      lineTotalCents: 635,
      quantity: 1,
      totalTicks: TICKS_PER_UNIT,
      claimedTicks: TICKS_PER_UNIT,
      splitMode: 'single',
    }],
    hostSelectedIds: ['chips'],
    assigneesByItemId: { chips: ['adam'] },
    sharedItems: [{
      id: 'chips',
      claimedBy: [{ id: 'seat', userId: 'adam', isHost: true, claimedTwelfths: null }],
    }],
    participants: [],
  }));
  assertEqual(state.totalPence, 635);
  assertEqual(state.hostClaimedCents, 635);
  assertEqual(state.unclaimedPence, 0);
  assertEqual(state.isSettled, true);
  assertEqual(cappedStoredTicks(null, TICKS_PER_UNIT, TICKS_PER_UNIT), TICKS_PER_UNIT);
  assertEqual(cappedStoredTicks(TICKS_PER_UNIT, TICKS_PER_UNIT, TICKS_PER_UNIT), TICKS_PER_UNIT);
  assertEqual(cappedStoredTicks(0, TICKS_PER_UNIT, TICKS_PER_UNIT), TICKS_PER_UNIT);

  const footer = assignItemsFooterPence({
    totalAmount: 57.31,
    grandTotalPence: 5731,
    claimableSubtotalPence: 5210,
    serverUnclaimedPence: 5868,
    localUnassignedPence: 5867,
    items: [{ lineTotalCents: 5210, totalTicks: TICKS_PER_UNIT, claims: [] }],
  });
  assertEqual(footer.billTotalPence, 5731);
  assertEqual(footer.unassignedPence, 5868);
});

function paidShare(itemId: string, participantId: string, ticks: number, paid: boolean, host = false) {
  return {
    itemId,
    participantId,
    ticks,
    isHost: host,
    paid: resolveParticipantPaidStatus({
      participantId,
      userId: host ? participantId : null,
      isHost: host,
      isPaid: paid,
      status: paid ? 'paid' : 'claimed',
      payerId: 'adam',
      hostId: 'adam',
    }),
  };
}

it('keeps ANOTHER BROTHER and Mollie owed until every guest is paid, then settles both tabs', () => {
  const ticks = 100;
  const brotherItems = [
    openLine('adam-item', 1400, ticks),
    openLine('el', 1050, ticks),
    openLine('ho', 1200, ticks),
    openLine('le', 1250, ticks),
  ];
  const brother = (paid: readonly string[]) => settlementFromStoredReceipt({
    totalAmount: 49,
    grandTotalPence: 4900,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    payerName: 'Adam',
    items: brotherItems,
    shareClaims: [
      paidShare('adam-item', 'adam', ticks, true, true),
      paidShare('el', 'el', ticks, paid.includes('el')),
      paidShare('ho', 'ho', ticks, paid.includes('ho')),
      paidShare('le', 'le', ticks, paid.includes('le')),
    ],
  });
  const molliesOpen = settlementFromStoredReceipt({
    totalAmount: 38.06,
    grandTotalPence: 3806,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    items: [openLine('m-host', 1518, ticks), openLine('m-guest', 2288, ticks)],
    shareClaims: [
      paidShare('m-host', 'adam', ticks, true, true),
      paidShare('m-guest', 'guest', ticks, false),
    ],
  });

  const openBrother = brother([]);
  assertEqual(openBrother.unclaimedPence, 0);
  assertEqual(openBrother.unpaidGuestPence, 3500);
  assertEqual(openBrother.isSettled, false);
  assertEqual(historyReceiptBadge(openBrother).label, '£35.00 owed');

  const partial = brother(['el']);
  assertEqual(partial.unpaidGuestPence, 2450);
  assertEqual(partial.isSettled, false);
  const partialHome = deriveHomeSettlementMetrics([
    { hostId: 'adam', paidBy: 'adam', settlement: partial },
  ], 'adam');
  assertEqual(partialHome.owedToYouPence, 2450);
  assertEqual(partialHome.youOwePence, 0);
  assertEqual(partialHome.headlinePence, 2450);

  const openHome = deriveHomeSettlementMetrics([
    { hostId: 'adam', paidBy: 'adam', settlement: openBrother },
    { hostId: 'adam', paidBy: 'adam', settlement: molliesOpen },
  ], 'adam');
  assertEqual(openHome.owedToYouPence, 5788);
  assertEqual(openHome.youOwePence, 0);
  assertEqual(openHome.unclaimedPence, 0);
  assertEqual(openHome.headlinePence, 5788);
  assertEqual(openHome.openSplitCount, 2);
  assertEqual(openHome.headlinePence, openHome.owedToYouPence + openHome.youOwePence + openHome.unclaimedPence);

  const settledBrother = brother(['el', 'ho', 'le']);
  assertEqual(settledBrother.unclaimedPence, 0);
  assertEqual(settledBrother.unpaidGuestPence, 0);
  assertEqual(settledBrother.isSettled, true);
  const settledMollies = settlementFromStoredReceipt({
    totalAmount: 38.06,
    grandTotalPence: 3806,
    claimableSubtotalPence: 0,
    hostId: 'adam',
    payerId: 'adam',
    items: [openLine('m-host', 1518, ticks), openLine('m-guest', 2288, ticks)],
    shareClaims: [
      paidShare('m-host', 'adam', ticks, true, true),
      paidShare('m-guest', 'guest', ticks, true),
    ],
  });
  assertEqual(settledMollies.isSettled, true);
  const settledHome = deriveHomeSettlementMetrics([
    { hostId: 'adam', paidBy: 'adam', settlement: settledBrother },
    { hostId: 'adam', paidBy: 'adam', settlement: settledMollies },
  ], 'adam');
  assertEqual(settledHome.allSettled, true);
  assertEqual(settledHome.openSplitCount, 0);
  assertEqual(settledHome.owedToYouPence, 0);
  assertEqual(settledHome.youOwePence, 0);
  assertEqual(settledHome.headlinePence, 0);
  assertEqual(settledHome.statusLabel, 'ALL SETTLED UP');
  assertEqual(deriveHistorySettlementSummary([settledBrother, settledMollies]).settledCount, 2);
  assertEqual(deriveGroupSettlementState([settledBrother]).groupStatus, 'all_settled');
  assertTrue(deriveGroupSettlementState([openBrother]).groupStatus !== 'all_settled', 'Brunch settled while guests still owe');

  const seen: (string | undefined)[] = [];
  const stop = subscribeSettlementChanged((id) => {
    seen.push(id);
  });
  emitSettlementChanged('brother');
  stop();
  emitSettlementChanged('mollies');
  assertEqual(seen, ['brother']);
});

it('wires the guest page hero to the web settlement adapter', () => {
  const screen = fs.readFileSync(`${process.cwd()}/src/app/s/[token].tsx`, 'utf8');
  assertTrue(screen.includes('deriveWebGuestSettlementState('), 'the guest page derives settlement in one place');
  assertTrue(screen.includes('billTotalPence'), 'bill total comes from the adapter');
  assertTrue(screen.includes('leftToClaimPence'), 'left to claim comes from the adapter');
  assertTrue(screen.includes('leftToPayHostPence'), 'left to pay the host comes from the adapter');
  assertTrue(screen.includes('yourSharePence'), 'your share comes from the adapter');
  assertTrue(screen.includes('progressFill'), 'the progress bar fill comes from the adapter');
  assertTrue(screen.includes('formatWebGuestProgressLabel('), 'the status line is a pure helper');
  assertTrue(!screen.includes('summary?.isFullySettled'), 'a zero ledger mirror cannot mark the bill settled');
  assertTrue(!screen.includes('summary?.grandTotalPence'), 'a zero grand total mirror is not the bill total');
  assertTrue(!screen.includes('summary?.unclaimedTotalPence'), 'left to claim is not the ledger mirror');
  assertTrue(!screen.includes('owedToHostPence'), 'the sub-label is not the ledger owed figure');
  assertTrue(!screen.includes('claimedPct'), 'the bar is not an inline percent');
  assertTrue(screen.includes('splitButtonLabel'), 'equal-split controls stay on the row');
  assertTrue(screen.includes('webGuestEqualSplitPayload'), 'Split still sends an equal-split join');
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
  throw new Error(`${failed} receipt settlement test${failed === 1 ? '' : 's'} failed`);
}
