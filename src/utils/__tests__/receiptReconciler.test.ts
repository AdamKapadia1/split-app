import { reconcileReceipt, type RawExtractedLine, type RawReceiptExtraction } from '../receiptReconciler';

const tests: { name: string; run: () => void }[] = [];

function it(name: string, run: () => void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right} but received ${left}`);
}

function line(partial: Partial<RawExtractedLine> & Pick<RawExtractedLine, 'raw_line' | 'item_name' | 'printed_line_total_pence'>): RawExtractedLine {
  return {
    printed_qty: 1,
    is_portion_number: false,
    printed_unit_price_pence: null,
    category: 'food_drink',
    ...partial,
  };
}

function receipt(partial: Partial<RawReceiptExtraction> & Pick<RawReceiptExtraction, 'line_items' | 'printed_grand_total_pence'>): RawReceiptExtraction {
  return {
    merchant_name: 'The Crown',
    currency: 'GBP',
    printed_subtotal_pence: null,
    printed_service_charge_pence: 0,
    printed_discount_pence: 0,
    ...partial,
  };
}

it('keeps 4 Guinness when the till printed the line total', () => {
  const solved = reconcileReceipt(receipt({
    printed_subtotal_pence: 2400,
    printed_grand_total_pence: 2400,
    line_items: [
      line({
        raw_line: '4 PINT GUINNESS  24.00',
        item_name: 'Pint Guinness',
        printed_qty: 4,
        printed_unit_price_pence: 600,
        printed_line_total_pence: 2400,
      }),
    ],
  }));
  const item = solved.items[0];
  assertEqual(item.quantity, 4);
  assertEqual(item.split_mode, 'units');
  assertEqual(item.line_total_pence, 2400);
  assertEqual(item.total_ticks, 2_882_880);
  assertEqual(solved.reconciliation_status, 'EXACT_MATCH');
  assertEqual(solved.variance_pence, 0);
});

it('auto-solves 4 Guinness when the till printed the unit price in the amount column', () => {
  const solved = reconcileReceipt(receipt({
    printed_subtotal_pence: 2400,
    printed_grand_total_pence: 2400,
    line_items: [
      line({
        raw_line: '4 PINT GUINNESS  6.00',
        item_name: 'Pint Guinness',
        printed_qty: 4,
        printed_unit_price_pence: 600,
        printed_line_total_pence: 600,
      }),
    ],
  }));
  const item = solved.items[0];
  assertEqual(solved.reconciliation_status, 'AUTO_SOLVED');
  assertEqual(item.quantity, 4);
  assertEqual(item.line_total_pence, 2400);
  assertEqual(item.split_mode, 'units');
  assertEqual(solved.variance_pence, 0);
});

it('consolidates four identical pint rows into one pooled line', () => {
  const rows = [1, 2, 3, 4].map((index) => line({
    raw_line: `${index} PINT GUINNESS  6.00`,
    item_name: 'Pint Guinness',
    printed_qty: 1,
    printed_unit_price_pence: 600,
    printed_line_total_pence: 600,
  }));
  const solved = reconcileReceipt(receipt({
    printed_subtotal_pence: 2400,
    printed_grand_total_pence: 2400,
    line_items: rows,
  }));
  assertEqual(solved.items.length, 1);
  assertEqual(solved.items[0].quantity, 4);
  assertEqual(solved.items[0].line_total_pence, 2400);
  assertEqual(solved.items[0].raw_lines.length, 4);
  assertEqual(solved.reconciliation_status, 'EXACT_MATCH');
});

it('keeps portion and size descriptors as a single item', () => {
  const solved = reconcileReceipt(receipt({
    printed_subtotal_pence: 5800,
    printed_grand_total_pence: 5800,
    line_items: [
      line({ raw_line: '6 Chicken Wings  8.50', item_name: 'Chicken Wings', printed_qty: 1, is_portion_number: true, printed_line_total_pence: 850 }),
      line({ raw_line: '8oz Sirloin  28.00', item_name: 'Sirloin', printed_qty: 1, is_portion_number: true, printed_line_total_pence: 2800 }),
      line({ raw_line: '175ml Merlot  7.50', item_name: 'Merlot', printed_qty: 1, is_portion_number: true, printed_line_total_pence: 750 }),
      line({ raw_line: '12" Margherita  14.00', item_name: 'Margherita', printed_qty: 1, is_portion_number: true, printed_line_total_pence: 1400 }),
    ],
  }));
  assertEqual(solved.items.map((item) => item.quantity), [1, 1, 1, 1]);
  assertEqual(solved.items.map((item) => item.split_mode), ['single', 'single', 'single', 'single']);
  assertEqual(solved.reconciliation_status, 'EXACT_MATCH');
});

it('drops complimentary rows and UK VAT summary lines from the claimable subtotal', () => {
  const solved = reconcileReceipt(receipt({
    printed_subtotal_pence: 600,
    printed_grand_total_pence: 600,
    line_items: [
      line({ raw_line: '1 PINT GUINNESS  6.00', item_name: 'Pint Guinness', printed_unit_price_pence: 600, printed_line_total_pence: 600 }),
      line({ raw_line: 'TAP WATER  0.00', item_name: 'Tap Water', printed_line_total_pence: 0, category: 'complimentary' }),
      line({ raw_line: 'NO ONIONS  0.00', item_name: 'No Onions', printed_line_total_pence: 0, category: 'complimentary' }),
      line({ raw_line: 'VAT 20%  1.00', item_name: 'VAT 20%', printed_line_total_pence: 100, category: 'vat_info' }),
    ],
  }));
  assertEqual(solved.claimable_subtotal_pence, 600);
  assertEqual(solved.items.filter((item) => item.split_mode === 'complimentary').map((item) => item.item_name), ['Tap Water', 'No Onions']);
  assertEqual(solved.excluded_lines.map((item) => item.category), ['vat_info']);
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
  throw new Error(`${failed} receipt reconciler test${failed === 1 ? '' : 's'} failed`);
}
