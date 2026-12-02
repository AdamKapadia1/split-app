/**
 * 1-of-N service shares in integer pence.
 * Equal seats use Hamilton's largest remainder: every seat gets the same
 * base, and the leftover pennies go to the first seats in table order.
 * The N shares always sum to the exact service charge.
 */

export const MAX_SERVICE_PARTY = 50;

export type TableSeat = {
  id: string;
  isHost: boolean;
  name: string;
  tieBreak: string;
};

export type TableServiceSplit = {
  shares: Record<string, number>;
  unassignedPence: number;
  seatShares: number[];
};

/** One share per seat. Index 0 receives the first leftover penny. */
export function hamiltonSeatShares(totalPence: number, partySize: number): number[] {
  const seats = clampPartySize(partySize);
  const total = nonNegativeInt(totalPence);
  const base = Math.floor(total / seats);
  const remainder = total - base * seats;
  return Array.from({ length: seats }, (_, index) => base + (index < remainder ? 1 : 0));
}

/**
 * Gives one Hamilton share to each person in table order, up to N.
 * Seats with nobody sitting in them stay unassigned, so one claimant
 * is only charged 1/N of the service.
 */
export function tableServiceShares(input: {
  totalPence: number;
  partySize: number;
  seats: readonly TableSeat[];
}): TableServiceSplit {
  const seatShares = hamiltonSeatShares(input.totalPence, input.partySize);
  const ordered = [...input.seats].sort(compareTableSeats);
  const shares: Record<string, number> = {};
  for (const seat of ordered) shares[seat.id] = 0;
  let assigned = 0;
  for (let index = 0; index < seatShares.length; index += 1) {
    const person = ordered[index];
    const share = seatShares[index] ?? 0;
    if (!person) continue;
    shares[person.id] = (shares[person.id] ?? 0) + share;
    assigned += share;
  }
  const total = seatShares.reduce((sum, share) => sum + share, 0);
  return {
    shares,
    unassignedPence: total - assigned,
    seatShares,
  };
}

export function defaultServicePartySize(tableHeadcount: number | null | undefined, people: number): number {
  if (typeof tableHeadcount === 'number' && tableHeadcount >= 1 && tableHeadcount <= MAX_SERVICE_PARTY) {
    return Math.trunc(tableHeadcount);
  }
  return clampPartySize(people);
}

/**
 * Build 14 stores only proportional / equal / claim. A saved party size on
 * top of `equal` is the 1-of-N table split. Missing fields stay proportional.
 */
export function resolveStoredServiceMode(
  assignment: unknown,
  partySize: unknown,
): 'proportional' | 'equal' | 'claim' | 'table' {
  const party = typeof partySize === 'number' && partySize >= 1 ? Math.trunc(partySize) : null;
  if (assignment === 'claim') return 'claim';
  if (assignment === 'proportional') return 'proportional';
  if (party != null && (assignment === 'equal' || assignment === 'table' || assignment == null)) return 'table';
  if (assignment === 'equal') return 'equal';
  if (assignment === 'table') return 'table';
  return 'proportional';
}

export function compareTableSeats(left: TableSeat, right: TableSeat): number {
  if (left.isHost !== right.isHost) return left.isHost ? -1 : 1;
  const name = compareText(left.name.toLowerCase(), right.name.toLowerCase());
  if (name !== 0) return name;
  return compareText(left.tieBreak, right.tieBreak);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function clampPartySize(value: number): number {
  const seats = Math.trunc(value);
  if (!Number.isFinite(seats) || seats < 1) return 1;
  return Math.min(MAX_SERVICE_PARTY, seats);
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}
