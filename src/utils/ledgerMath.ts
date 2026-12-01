/**
 * Integer tick ledger. All currency math uses bigint division toward zero,
 * matching PostgreSQL BIGINT division. Presentation formatting stays outside.
 */

export const TICKS_PER_UNIT = 720_720;

const MIN_FRACTION_DENOMINATOR = 1;
const MAX_FRACTION_DENOMINATOR = 16;
const MAX_TABLE_HEADCOUNT = 50;

export type ServiceSplitMode = 'proportional' | 'equal';

export function ticksForUnits(units: number): number {
  const count = integerAtLeast(units, 1);
  return count * TICKS_PER_UNIT;
}

export function ticksForFraction(numerator: number, denominator: number): number {
  const num = integerAtLeast(numerator, 0);
  const den = integerAtLeast(denominator, 0);
  if (den < MIN_FRACTION_DENOMINATOR || den > MAX_FRACTION_DENOMINATOR) {
    throw new Error(`Fraction denominator must be ${MIN_FRACTION_DENOMINATOR}..${MAX_FRACTION_DENOMINATOR}.`);
  }
  if (num > den) {
    throw new Error('Fraction numerator cannot exceed the denominator.');
  }
  return (TICKS_PER_UNIT / den) * num;
}

/** One seat each. Up to 16 people share the unit tick; above that, one tick per seat. */
export function ticksForTable(headcount: number): { totalTicks: number; ticksPerSeat: number } {
  const seats = integerAtLeast(headcount, 1);
  if (seats > MAX_TABLE_HEADCOUNT) {
    throw new Error(`Table headcount must be 1..${MAX_TABLE_HEADCOUNT}.`);
  }
  if (seats <= MAX_FRACTION_DENOMINATOR) {
    return { totalTicks: TICKS_PER_UNIT, ticksPerSeat: TICKS_PER_UNIT / seats };
  }
  return { totalTicks: seats, ticksPerSeat: 1 };
}

/**
 * Release-safe item waterfall. The last active fill takes the residual penny
 * so active claims always sum to the line total.
 */
export function allocateClaimPence(
  lineTotalPence: number,
  totalTicks: number,
  previouslyClaimedTicks: number,
  previouslyAllocatedPence: number,
  newClaimTicks: number,
): number {
  const line = asInt(lineTotalPence);
  const total = integerAtLeast(totalTicks, 1);
  const previousTicks = asInt(previouslyClaimedTicks);
  const previousPence = asInt(previouslyAllocatedPence);
  const incoming = integerAtLeast(newClaimTicks, 0);
  const nextTicks = previousTicks + incoming;
  if (nextTicks === total) {
    return Math.max(0, line - previousPence);
  }
  const targetCumulative = truncDiv(BigInt(line) * BigInt(nextTicks), BigInt(total));
  return Math.max(0, targetCumulative - previousPence);
}

export function netAdjustmentPence(serviceChargePence: number, discountPence: number): number {
  return asInt(serviceChargePence) - asInt(discountPence);
}

/**
 * Same residual waterfall as item claims, including a negative net when the
 * discount is larger than the service charge. The final seat receives the
 * exact remainder so every settlement sums to the net adjustment.
 */
export function allocateBillAdjustmentPence(input: {
  serviceChargePence: number;
  discountPence: number;
  claimableSubtotalPence: number;
  previouslyClaimedSubtotalPence: number;
  previouslyAllocatedAdjustmentPence: number;
  newClaimSubtotalPence: number;
  serviceSplitMode?: ServiceSplitMode;
  tableHeadcount?: number | null;
}): number {
  const net = netAdjustmentPence(input.serviceChargePence, input.discountPence);
  const mode = input.serviceSplitMode ?? 'proportional';
  if (mode === 'equal' && input.tableHeadcount != null) {
    const seats = integerAtLeast(input.tableHeadcount, 1);
    return signedWaterfall(
      net,
      seats,
      asInt(input.previouslyClaimedSubtotalPence),
      asInt(input.previouslyAllocatedAdjustmentPence),
      asInt(input.newClaimSubtotalPence),
    );
  }
  const claimable = asInt(input.claimableSubtotalPence);
  if (claimable === 0 || net === 0) return 0;
  return signedWaterfall(
    net,
    claimable,
    asInt(input.previouslyClaimedSubtotalPence),
    asInt(input.previouslyAllocatedAdjustmentPence),
    asInt(input.newClaimSubtotalPence),
  );
}

export type AdjustmentShare = {
  id: string;
  /** Item pence for proportional mode, or 1 seat for equal mode. */
  weightPence: number;
};

/** Walk shares in the given order. Returned adjustment pence sum to the net. */
export function settleAdjustmentWaterfall(input: {
  serviceChargePence: number;
  discountPence: number;
  claimableSubtotalPence: number;
  shares: readonly AdjustmentShare[];
  serviceSplitMode?: ServiceSplitMode;
  tableHeadcount?: number | null;
}): Record<string, { itemsPence: number; adjustmentPence: number; totalDuePence: number }> {
  const mode = input.serviceSplitMode ?? 'proportional';
  const result: Record<string, { itemsPence: number; adjustmentPence: number; totalDuePence: number }> = {};
  let previousWeight = 0;
  let previousAdjustment = 0;
  for (const share of input.shares) {
    const weight = asInt(share.weightPence);
    const adjustment = allocateBillAdjustmentPence({
      serviceChargePence: input.serviceChargePence,
      discountPence: input.discountPence,
      claimableSubtotalPence: input.claimableSubtotalPence,
      previouslyClaimedSubtotalPence: mode === 'equal' ? previousWeight : previousWeight,
      previouslyAllocatedAdjustmentPence: previousAdjustment,
      newClaimSubtotalPence: mode === 'equal' ? weight : weight,
      serviceSplitMode: mode,
      tableHeadcount: input.tableHeadcount,
    });
    const itemsPence = mode === 'equal' ? 0 : weight;
    result[share.id] = {
      itemsPence,
      adjustmentPence: adjustment,
      totalDuePence: itemsPence + adjustment,
    };
    previousWeight += mode === 'equal' ? weight : weight;
    previousAdjustment += adjustment;
  }
  return result;
}

/** Active claims in `order`, replaying releases by omitting dropped claim ids. */
export function activeClaimPence(input: {
  lineTotalPence: number;
  totalTicks: number;
  claims: readonly { id: string; ticks: number }[];
}): { claims: { id: string; allocatedPence: number }[]; totalAllocatedPence: number } {
  let previousTicks = 0;
  let previousPence = 0;
  const claims = input.claims.map((claim) => {
    const allocatedPence = allocateClaimPence(
      input.lineTotalPence,
      input.totalTicks,
      previousTicks,
      previousPence,
      claim.ticks,
    );
    previousTicks += claim.ticks;
    previousPence += allocatedPence;
    return { id: claim.id, allocatedPence };
  });
  return {
    claims,
    totalAllocatedPence: claims.reduce((sum, claim) => sum + claim.allocatedPence, 0),
  };
}

export function whatsAppUnclaimedSummary(merchant: string, itemNames: readonly string[]): string {
  const place = merchant.trim() || 'this bill';
  if (itemNames.length === 0) return `${place} is fully claimed.`;
  const lines = itemNames.map((name) => `• ${name}`);
  return `Still open at ${place}:\n${lines.join('\n')}`;
}

function signedWaterfall(
  netPence: number,
  totalWeight: number,
  previouslyClaimedWeight: number,
  previouslyAllocatedPence: number,
  newWeight: number,
): number {
  const total = integerAtLeast(totalWeight, 1);
  const next = previouslyClaimedWeight + newWeight;
  if (next === total) return netPence - previouslyAllocatedPence;
  const target = truncDiv(BigInt(netPence) * BigInt(next), BigInt(total));
  return target - previouslyAllocatedPence;
}

function truncDiv(numerator: bigint, denominator: bigint): number {
  return Number(numerator / denominator);
}

function asInt(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error('Ledger amounts must be safe integers.');
  }
  return value;
}

function integerAtLeast(value: number, min: number): number {
  const integer = asInt(value);
  if (integer < min) throw new Error(`Expected an integer >= ${min}.`);
  return integer;
}
