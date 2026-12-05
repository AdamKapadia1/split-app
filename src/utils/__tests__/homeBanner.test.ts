import {
  awaitingFreshHomeFeed,
  bannerForHostAction,
  formatSettledHomeBanner,
  guardHomeBanner,
  homeBannerParams,
  planHomeBanner,
  type HomeBannerReceipt,
} from '../homeBanner';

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

const OPEN_TESCO: HomeBannerReceipt = {
  id: 'tesco',
  merchantName: 'Tesco',
  settled: false,
  isSettled: false,
  unclaimedPence: 1500,
  remainingPence: 1500,
  totalPence: 1500,
  settlement: {
    isSettled: false,
    status: 'unclaimed',
    unclaimedPence: 1500,
    amountLeftPence: 1500,
    unpaidGuestPence: 0,
    totalPence: 1500,
  },
};

const SETTLED_TESCO: HomeBannerReceipt = {
  id: 'tesco',
  merchantName: 'Tesco',
  settled: true,
  isSettled: true,
  unclaimedPence: 0,
  remainingPence: 0,
  totalPence: 1500,
  settlement: {
    isSettled: true,
    status: 'all_settled',
    unclaimedPence: 0,
    amountLeftPence: 0,
    unpaidGuestPence: 0,
    totalPence: 1500,
  },
};

it('blocks a £0.00 settled payload', () => {
  assertEqual(formatSettledHomeBanner('Tesco', 0), null);
  assertEqual(formatSettledHomeBanner('Tesco', -1), null);
  assertEqual(formatSettledHomeBanner('Tesco', Number.NaN), null);
  assertEqual(guardHomeBanner({
    kind: 'settled',
    merchant: 'Tesco',
    amountPence: 0,
    totalPence: 0,
    remainingPence: 0,
    isSettled: true,
    hostSharePence: 0,
  }), null);
  assertEqual(guardHomeBanner({
    settledNotice: '1',
    settledMerchant: 'Tesco',
    settledMinor: '0',
    bannerKind: 'settled',
    bannerSettled: '1',
    bannerTotal: '0',
    bannerRemaining: '0',
  }, [OPEN_TESCO]), null);
  const formatted = formatSettledHomeBanner('Tesco', 1500);
  assertEqual(formatted, '✓ Tesco (£15.00) settled');
  assertTrue(formatted != null && !formatted.includes('(£0.00) settled'), 'a real total never prints £0.00 settled');
});

it('blocks a settled banner while the receipt is still open', () => {
  assertEqual(guardHomeBanner({
    kind: 'settled',
    merchant: 'Tesco',
    amountPence: 1500,
    totalPence: 1500,
    remainingPence: 0,
    unclaimedPence: 0,
    isSettled: true,
    receiptId: 'tesco',
    hostSharePence: 0,
  }, [OPEN_TESCO]), null);

  const decided = planHomeBanner({
    settledNotice: '1',
    settledMerchant: 'Tesco',
    settledMinor: '1500',
    bannerKind: 'settled',
    bannerSettled: '1',
    bannerTotal: '1500',
    bannerRemaining: '0',
    bannerReceiptId: 'tesco',
  }, [{
    id: 'tesco',
    settled: true,
    settlement: {
      isSettled: false,
      status: 'unclaimed',
      unclaimedPence: 1500,
      amountLeftPence: 1500,
      totalPence: 1500,
    },
  }]);
  assertEqual(decided.banner, null);
  assertEqual(decided.clearParams, true);
});

it('does not call a £0 host share on an open £15 Tesco bill settled', () => {
  const confirmed = bannerForHostAction({
    action: 'confirm',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 1500,
    unclaimedPence: 1500,
    isSettled: false,
    hostSharePence: 0,
    receiptId: 'tesco',
    receipts: [OPEN_TESCO],
  });
  assertEqual(confirmed?.kind, 'saved');
  assertEqual(confirmed?.text, '✓ Tesco split saved · £15.00 left to claim');
  assertTrue(confirmed != null && confirmed.kind !== 'settled', 'confirm never emits settled');
  assertTrue(confirmed != null && !confirmed.text.includes('settled'), 'confirm copy is not a settled banner');
  assertTrue(confirmed != null && !confirmed.text.includes('(£0.00)'), 'the host share is not the banner amount');
  assertTrue(confirmed != null && !confirmed.text.includes('(£0.00) settled'), 'zero settled text is impossible');

  const saved = bannerForHostAction({
    action: 'save',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 1500,
    isSettled: true,
    hostSharePence: 0,
    receiptId: 'tesco',
  });
  assertEqual(saved?.kind, 'saved');
  assertTrue(saved != null && !saved.text.includes('settled'), 'saving a split does not say settled');

  const shared = bannerForHostAction({
    action: 'share',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 1500,
    isSettled: true,
    hostSharePence: 0,
  });
  assertEqual(shared?.kind, 'saved');
  assertTrue(shared != null && !shared.text.includes('settled'), 'sharing a link does not say settled');

  assertEqual(bannerForHostAction({
    action: 'settle',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 1500,
    unclaimedPence: 1500,
    isSettled: false,
    hostSharePence: 0,
    receiptId: 'tesco',
    receipts: [OPEN_TESCO],
  }), null);

  assertEqual(guardHomeBanner({
    action: 'confirm',
    merchant: 'Tesco',
    amountPence: 0,
    hostSharePence: 0,
    totalPence: 1500,
    remainingPence: 1500,
    isSettled: false,
    receiptId: 'tesco',
  }, [OPEN_TESCO])?.kind, 'saved');
});

it('renders a genuinely settled receipt', () => {
  const banner = guardHomeBanner({
    kind: 'settled',
    merchant: 'Tesco',
    totalPence: 1500,
    amountPence: 0,
    hostSharePence: 0,
    remainingPence: 0,
    unclaimedPence: 0,
    isSettled: true,
    receiptId: 'tesco',
  }, [SETTLED_TESCO]);
  assertEqual(banner?.text, '✓ Tesco (£15.00) settled');
  assertEqual(banner?.amountPence, 1500);
  assertTrue(banner != null && !banner.text.includes('(£0.00) settled'), 'settled copy uses the receipt total');

  const fromSettle = bannerForHostAction({
    action: 'settle',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 0,
    unclaimedPence: 0,
    isSettled: true,
    hostSharePence: 0,
    receiptId: 'tesco',
    receipts: [SETTLED_TESCO],
  });
  assertEqual(fromSettle?.text, '✓ Tesco (£15.00) settled');
  assertEqual(guardHomeBanner(homeBannerParams(fromSettle), [SETTLED_TESCO])?.text, '✓ Tesco (£15.00) settled');

  const zeroTotal = bannerForHostAction({
    action: 'settle',
    merchant: 'Tesco',
    totalPence: 0,
    remainingPence: 0,
    isSettled: true,
    hostSharePence: 0,
    receiptId: 'tesco',
  });
  assertEqual(zeroTotal, null);
});

it('waits for the home feed before showing a settled banner for a known receipt', () => {
  const waiting = planHomeBanner({
    kind: 'settled',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 0,
    isSettled: true,
    receiptId: 'tesco',
  }, null, { pending: true });
  assertEqual(waiting.banner, null);
  assertEqual(waiting.clearParams, false);
  assertTrue(waiting.token.startsWith('wait:'), waiting.token);
});

it('keeps settled banner emission behind the guard on Home, assign, and receipt detail', () => {
  const home = fs.readFileSync(`${process.cwd()}/src/app/(tabs)/index.tsx`, 'utf8');
  const split = fs.readFileSync(`${process.cwd()}/src/app/split.tsx`, 'utf8');
  const detail = fs.readFileSync(`${process.cwd()}/src/app/receipt/[id].tsx`, 'utf8');
  assertTrue(home.includes('planHomeBanner'), 'home passes the banner through the guard');
  assertTrue(home.includes('EMPTY_HOME_BANNER_PARAMS'), 'home clears banner params');
  assertTrue(!home.includes('formatPence(Number(settledMinor)'), 'home does not format an unguarded settled amount');
  assertTrue(home.includes('historyReceiptBadge('), 'home badges stay on the settlement engine');
  assertTrue(!home.includes('isReceiptBalanceSettled'), 'home no longer settles a bill from empty shares');
  assertTrue(split.includes('bannerForHostAction'), 'assign screen asks the banner guard');
  assertTrue(!split.includes("settledNotice: '1'"), 'assign screen does not hard-code a settled banner');
  assertTrue(detail.includes('bannerForHostAction'), 'receipt detail asks the banner guard');
  assertTrue(!detail.includes("settledNotice: '1'"), 'receipt detail does not hard-code a settled banner');
  assertTrue(detail.includes('confirmItemsSuccessMessage'), 'confirm keeps its own success copy');
  assertTrue(!detail.includes('summary.isFullySettled'), 'the ledger settled flag is not the hero');
});

it('a mounted Home waits for a fresh feed before checking a settled banner', () => {
  // Home kept the feed from before the settle, where Tesco is still open.
  assertTrue(
    awaitingFreshHomeFeed({ bannerReceiptId: 'tesco', feedVersion: 3, arrivalFeedVersion: 3 }),
    'the pre-settle feed is not used to judge the banner',
  );
  const held = planHomeBanner({
    kind: 'settled',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 0,
    isSettled: true,
    receiptId: 'tesco',
  }, null, { pending: true });
  assertEqual(held.banner, null);
  assertEqual(held.clearParams, false);

  // The refresh lands: a settled feed shows the banner, an open feed still blocks it.
  assertTrue(
    !awaitingFreshHomeFeed({ bannerReceiptId: 'tesco', feedVersion: 4, arrivalFeedVersion: 3 }),
    'the next feed is checked',
  );
  const payload = {
    kind: 'settled',
    merchant: 'Tesco',
    totalPence: 1500,
    remainingPence: 0,
    isSettled: true,
    receiptId: 'tesco',
  };
  const settledFeed: HomeBannerReceipt[] = [{ id: 'tesco', merchantName: 'Tesco', settled: true, settlement: { isSettled: true, status: 'all_settled', unclaimedPence: 0, remainingPence: 0 } }];
  assertEqual(planHomeBanner(payload, settledFeed).banner?.text ?? null, '✓ Tesco (£15.00) settled');
  assertEqual(planHomeBanner(payload, [OPEN_TESCO]).banner, null);

  // Banners without a receipt id, and an empty param set, never wait.
  assertTrue(!awaitingFreshHomeFeed({ bannerReceiptId: '', feedVersion: 2, arrivalFeedVersion: 2 }), 'no id, no wait');
  assertTrue(!awaitingFreshHomeFeed({ bannerReceiptId: undefined, feedVersion: 0, arrivalFeedVersion: 0 }), 'no params, no wait');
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
  throw new Error(`${failed} home banner test${failed === 1 ? '' : 's'} failed`);
}
