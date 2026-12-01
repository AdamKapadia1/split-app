import {
  TICKS_PER_UNIT,
  activeClaimPence,
  allocateBillAdjustmentPence,
  allocateClaimPence,
  settleAdjustmentWaterfall,
  ticksForFraction,
  ticksForTable,
  ticksForUnits,
} from '../ledgerMath';

const tests: { name: string; run: () => void }[] = [];

function it(name: string, run: () => void) {
  tests.push({ name, run });
}

function assertEqual(actual: unknown, expected: unknown) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`expected ${right} but received ${left}`);
}

const TAPAS_TICKS = ticksForUnits(3);

it('splits 3 tapas at £20.00 into 666 + 667 + 667', () => {
  const first = allocateClaimPence(2000, TAPAS_TICKS, 0, 0, TICKS_PER_UNIT);
  const second = allocateClaimPence(2000, TAPAS_TICKS, TICKS_PER_UNIT, first, TICKS_PER_UNIT);
  const third = allocateClaimPence(2000, TAPAS_TICKS, TICKS_PER_UNIT * 2, first + second, TICKS_PER_UNIT);
  assertEqual([first, second, third], [666, 667, 667]);
  assertEqual(first + second + third, 2000);
});

it('conserves £20.00 when a guest releases and the remainder is re-claimed', () => {
  const active: { id: string; ticks: number; pence: number }[] = [];
  const claim = (id: string) => {
    const previousTicks = active.reduce((sum, row) => sum + row.ticks, 0);
    const previousPence = active.reduce((sum, row) => sum + row.pence, 0);
    const pence = allocateClaimPence(2000, TAPAS_TICKS, previousTicks, previousPence, TICKS_PER_UNIT);
    active.push({ id, ticks: TICKS_PER_UNIT, pence });
  };
  const release = (id: string) => {
    const index = active.findIndex((row) => row.id === id);
    active.splice(index, 1);
  };
  claim('A');
  claim('B');
  release('A');
  claim('C');
  claim('D');
  assertEqual(active.map((row) => row.pence), [667, 666, 667]);
  assertEqual(active.reduce((sum, row) => sum + row.pence, 0), 2000);
  const replay = activeClaimPence({
    lineTotalPence: 2000,
    totalTicks: TAPAS_TICKS,
    claims: [
      { id: 'B', ticks: TICKS_PER_UNIT },
      { id: 'C', ticks: TICKS_PER_UNIT },
      { id: 'D', ticks: TICKS_PER_UNIT },
    ],
  });
  assertEqual(replay.totalAllocatedPence, 2000);
});

it('splits one £27.00 bottle into three exact thirds', () => {
  const third = ticksForFraction(1, 3);
  const total = TICKS_PER_UNIT;
  const first = allocateClaimPence(2700, total, 0, 0, third);
  const second = allocateClaimPence(2700, total, third, first, third);
  const thirdPence = allocateClaimPence(2700, total, third * 2, first + second, third);
  assertEqual([first, second, thirdPence], [900, 900, 900]);
  assertEqual(first + second + thirdPence, 2700);
});

it('charges the first £30.00 claim its 12.5% service immediately and leaves a conserved remainder', () => {
  const service = allocateBillAdjustmentPence({
    serviceChargePence: 2500,
    discountPence: 0,
    claimableSubtotalPence: 20000,
    previouslyClaimedSubtotalPence: 0,
    previouslyAllocatedAdjustmentPence: 0,
    newClaimSubtotalPence: 3000,
  });
  assertEqual(service, 375);
  assertEqual(3000 + service, 3375);
  const rest = allocateBillAdjustmentPence({
    serviceChargePence: 2500,
    discountPence: 0,
    claimableSubtotalPence: 20000,
    previouslyClaimedSubtotalPence: 3000,
    previouslyAllocatedAdjustmentPence: service,
    newClaimSubtotalPence: 17000,
  });
  assertEqual(rest, 2125);
  assertEqual(service + rest, 2500);
  assertEqual(20000 + service + rest, 22500);
});

it('conserves a negative net adjustment across 7 guests', () => {
  const shares = [1, 2, 3, 4, 5, 6, 7].map((index) => ({ id: `g${index}`, weightPence: 10000 }));
  const settled = settleAdjustmentWaterfall({
    serviceChargePence: 8750,
    discountPence: 14000,
    claimableSubtotalPence: 70000,
    shares,
  });
  const adjustments = Object.values(settled).map((row) => row.adjustmentPence);
  const totals = Object.values(settled).map((row) => row.totalDuePence);
  assertEqual(adjustments.reduce((sum, value) => sum + value, 0), 8750 - 14000);
  assertEqual(totals.reduce((sum, value) => sum + value, 0), 70000 + 8750 - 14000);
});

it('collects exactly £14.00 of table bread from 7 people and from 20 people', () => {
  const seven = ticksForTable(7);
  let previousTicks = 0;
  let previousPence = 0;
  const seats: number[] = [];
  for (let seat = 0; seat < 7; seat += 1) {
    const pence = allocateClaimPence(1400, seven.totalTicks, previousTicks, previousPence, seven.ticksPerSeat);
    seats.push(pence);
    previousTicks += seven.ticksPerSeat;
    previousPence += pence;
  }
  assertEqual(seats.reduce((sum, value) => sum + value, 0), 1400);

  const twenty = ticksForTable(20);
  assertEqual(twenty.totalTicks, 20);
  assertEqual(twenty.ticksPerSeat, 1);
  previousTicks = 0;
  previousPence = 0;
  let collected = 0;
  for (let seat = 0; seat < 20; seat += 1) {
    const pence = allocateClaimPence(1400, twenty.totalTicks, previousTicks, previousPence, twenty.ticksPerSeat);
    collected += pence;
    previousTicks += 1;
    previousPence += pence;
  }
  assertEqual(collected, 1400);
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
  throw new Error(`${failed} ledger math test${failed === 1 ? '' : 's'} failed`);
}
