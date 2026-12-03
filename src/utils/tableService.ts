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

/**
 * Equal-split subtitle. An exact split is one figure. A remainder shows the
 * integer penny range, low then high.
 */
export function equalServiceEachLabel(totalPence: number, partySize: number): string {
  const seats = clampPartySize(partySize);
  const total = nonNegativeInt(totalPence);
  const low = Math.floor(total / seats);
  const high = low + (total % seats === 0 ? 0 : 1);
  const lowLabel = formatMinor(low);
  if (low === high) return `${lowLabel} ea`;
  return `${lowLabel}–${formatMinor(high)} ea`;
}

function formatMinor(pence: number): string {
  const abs = Math.abs(Math.trunc(pence));
  return `£${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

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

export type ServiceSelection = {
  mode: 'proportional' | 'equal' | 'claim' | 'table';
  partySize: number | null;
  /** Opening a bill never writes a service mode. */
  persist: false;
};

/**
 * How Assign Items should open a saved bill.
 * A service charge with no explicit 1-of-N party size stays proportional.
 * `equal` without `service_party_size` is an even split across everyone,
 * including when `table_headcount` was never set.
 */
export function initialServiceSelection(input: {
  serviceAssignment?: string | null;
  servicePartySize?: number | null;
  serviceSplitMode?: string | null;
  tableHeadcount?: number | null;
}): ServiceSelection {
  const assignment = input.serviceAssignment ?? null;
  const splitMode = input.serviceSplitMode ?? null;
  const party = savedPartySize(input.servicePartySize);

  if (assignment === 'claim') return { mode: 'claim', partySize: null, persist: false };
  if (assignment === 'proportional') return { mode: 'proportional', partySize: null, persist: false };

  if (party != null && (assignment === 'equal' || assignment === 'table' || assignment == null)) {
    return { mode: 'table', partySize: party, persist: false };
  }

  const legacyEqual = assignment === 'equal' || (assignment == null && splitMode === 'equal');
  if (legacyEqual) {
    // `table_headcount` is the receipt-screen chip. It is not a 1-of-N party size,
    // so a missing headcount cannot become N = 1, and a saved headcount stays an even split.
    return { mode: 'equal', partySize: null, persist: false };
  }

  return { mode: 'proportional', partySize: null, persist: false };
}

/**
 * Party size used the moment someone turns on 1 of N.
 * The floor of 2 matches the receipt screen when headcount is unset.
 */
export function tablePartySizeOnSelect(totalParticipants: number): number {
  const count = Number.isFinite(totalParticipants) ? Math.max(0, Math.trunc(totalParticipants)) : 0;
  return Math.min(MAX_SERVICE_PARTY, Math.max(2, count));
}

/**
 * People in an even service split.
 * A saved 1-of-N size wins, then the table headcount, then everyone on the
 * bill and never fewer than two. Matches SQL
 * `COALESCE(service_party_size, table_headcount, ...)`.
 */
export function equalSplitWayCount(
  servicePartySize: number | null | undefined,
  tableHeadcount: number | null | undefined,
  peopleCount: number,
): number {
  const party = savedPartySize(servicePartySize);
  if (party != null) return party;
  const headcount = savedPartySize(tableHeadcount);
  if (headcount != null) return headcount;
  return tablePartySizeOnSelect(peopleCount);
}

/** Seats in `partySize` that nobody is sitting in. */
export function unassignedSeatCount(partySize: number, seatedCount: number): number {
  const seats = clampPartySize(partySize);
  const seated = Number.isFinite(seatedCount) ? Math.max(0, Math.trunc(seatedCount)) : 0;
  return Math.max(0, seats - seated);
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

/**
 * Seat 0 is the host. Everyone else is `lower(trim(name))`, then `tieBreak`
 * (the share-participant id) so two guests with the same name stay stable.
 */
export function compareTableSeats(left: TableSeat, right: TableSeat): number {
  if (left.isHost !== right.isHost) return left.isHost ? -1 : 1;
  const name = compareText(normalizeSeatName(left.name), normalizeSeatName(right.name));
  if (name !== 0) return name;
  return compareText(left.tieBreak.trim().toLowerCase(), right.tieBreak.trim().toLowerCase());
}

function normalizeSeatName(value: string): string {
  return value.trim().toLowerCase();
}

function savedPartySize(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_SERVICE_PARTY) return null;
  return value;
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
