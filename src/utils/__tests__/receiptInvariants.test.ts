import { allocateLargestRemainder } from '../sharedSplitMath';
import {
  allocateUnitMinor,
  canSettleBill,
  closedBillMatchesPrinted,
  detectTaxRegime,
  readScanDate,
  resolvePrintedQuantity,
  sharesMatchPrinted,
  storageUnitPricePounds,
  sumsToLine,
  vatIncludedCaption,
} from '../receiptLedger';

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

it('splits 3 Double Cheeseburgers at £37.50 into equal £12.50 units', () => {
  const units = allocateUnitMinor(3750, 3);
  assertEqual(units, [1250, 1250, 1250]);
  assertTrue(sumsToLine(units, 3750), 'INV-1');
  assertEqual(storageUnitPricePounds(3750, 3), 12.5);
  assertEqual(Math.round(storageUnitPricePounds(3750, 3) * 100) * 3, 3750);
});

it('gives leftover unit pennies to the earliest units and still sums to the line', () => {
  const units = allocateUnitMinor(1000, 3);
  assertEqual(units, [334, 333, 333]);
  assertTrue(sumsToLine(units, 1000), 'INV-1');
  assertEqual(storageUnitPricePounds(1000, 3), 3.34);
  assertTrue(storageUnitPricePounds(1000, 3) * 3 < 20, 'unit price is not the whole line');
});

it('keeps a leading quantity instead of leaving it at 1', () => {
  assertEqual(resolvePrintedQuantity({
    raw: '3 Double Cheeseburger  37.50',
    name: '3 Double Cheeseburger',
    printedQty: 1,
    isPortion: false,
  }), 3);
  assertEqual(resolvePrintedQuantity({
    raw: 'Guinness x2  12.00',
    name: 'Guinness',
    printedQty: 1,
    isPortion: false,
  }), 2);
  assertEqual(resolvePrintedQuantity({
    raw: '2x Pint  12.00',
    name: 'Pint',
    printedQty: 1,
    isPortion: false,
  }), 2);
  assertEqual(resolvePrintedQuantity({
    raw: '6 Chicken Wings  8.50',
    name: 'Chicken Wings',
    printedQty: 1,
    isPortion: true,
  }), 1);
});

it('treats a matching UK total as VAT-inclusive and a matching US tax line as exclusive', () => {
  const inclusive = detectTaxRegime({
    itemsSubtotalMinor: 1000,
    serviceMinor: 125,
    discountMinor: 0,
    candidateTaxMinor: 200,
    printedTotalMinor: 1125,
  });
  assertEqual(inclusive.regime, 'VAT_INCLUSIVE');
  assertEqual(inclusive.additiveTaxMinor, 0);

  const exclusive = detectTaxRegime({
    itemsSubtotalMinor: 1000,
    serviceMinor: 0,
    discountMinor: 0,
    candidateTaxMinor: 200,
    printedTotalMinor: 1200,
  });
  assertEqual(exclusive.regime, 'TAX_EXCLUSIVE');
  assertEqual(exclusive.additiveTaxMinor, 200);

  const broken = detectTaxRegime({
    itemsSubtotalMinor: 1000,
    serviceMinor: 0,
    discountMinor: 0,
    candidateTaxMinor: 0,
    printedTotalMinor: 1100,
  });
  assertEqual(broken.regime, 'UNBALANCED');
  assertEqual(broken.varianceMinor, 100);
  assertEqual(vatIncludedCaption(200, 0), 'Includes £2.00 VAT');
  assertEqual(vatIncludedCaption(200, 80), null);
});

it('closes participant pennies with largest remainder and enforces INV-3 and INV-4', () => {
  const shares = allocateLargestRemainder(100, { a: 1, b: 1, c: 1 });
  const amounts = ['a', 'b', 'c'].map((id) => shares[id] ?? 0);
  assertEqual(amounts.reduce((sum, share) => sum + share, 0), 100);
  assertTrue(sharesMatchPrinted(amounts, 0, 100), 'INV-3');
  assertTrue(closedBillMatchesPrinted(amounts, 0, 100), 'INV-4');
  assertTrue(sharesMatchPrinted([40, 40], 20, 100), 'open bill still balances');
  assertEqual(canSettleBill({
    printedTotalMinor: 1000,
    assignedMinor: 1000,
    participants: [{ owedMinor: 400, paidMinor: 400 }, { owedMinor: 600, paidMinor: 600 }],
  }).ok, true);
  assertEqual(canSettleBill({
    printedTotalMinor: 1000,
    assignedMinor: 800,
    participants: [],
  }).ok, false);
  assertEqual(canSettleBill({
    printedTotalMinor: 1000,
    assignedMinor: 1000,
    participants: [{ owedMinor: 400, paidMinor: 300 }],
  }).reason, 'Everyone needs to pay their exact share first.');
});

it('resets settlement navigation to the home stack', () => {
  const screen = fs.readFileSync(`${process.cwd()}/src/app/receipt/[id].tsx`, 'utf8');
  assertTrue(screen.includes('router.dismissAll()'), 'dismiss the stack');
  assertTrue(screen.includes("pathname: '/(tabs)'"), 'replace with home');
  assertTrue(!screen.includes('if (settled) router.back()'), 'back swipe must not return to the bill');
});

it('never turns a covered date into today', () => {
  assertEqual(readScanDate({ iso_date: '2026-12-01', date_confidence: 'PARTIAL_OCCLUDED' }), {
    isoDate: null,
    dateConfidence: 'PARTIAL_OCCLUDED',
  });
  assertEqual(readScanDate({ iso_date: null, date_confidence: 'PARTIAL_OCCLUDED' }).isoDate, null);
  assertEqual(readScanDate({ iso_date: '2026-12-01', date_confidence: 'FULL' }).isoDate, '2026-12-01');
  assertEqual(readScanDate({}).dateConfidence, null);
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
  throw new Error(`${failed} receipt invariant test${failed === 1 ? '' : 's'} failed`);
}
