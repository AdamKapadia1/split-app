import type { TableSeat } from '@/utils/tableService';

/** One row of `receipt_share_participants`. */
export type ShareSeat = {
  id: string;
  userId: string | null;
  guestSessionId: string | null;
  displayName: string;
  isGuest: boolean;
  isHost: boolean;
};

export type SplitPerson = {
  key: string;
  userId: string | null;
  guestSessionId: string | null;
  shareParticipantId: string | null;
  name: string;
  fullName: string;
  /** Name used to order service seats. Comes from the share row when one exists. */
  seatName: string;
  initial: string;
  color: string;
  isYou: boolean;
};

type NamedGuest = {
  guestSessionId: string;
  name: string;
};

const FALLBACK_COLOR = '#C084FC';

export function claimGuestsFromClaims(
  claims: readonly { guest_session_id: string | null; claimant_display_name: string }[],
): NamedGuest[] {
  const merged = new Map<string, NamedGuest>();
  for (const claim of claims) {
    const session = claim.guest_session_id?.trim();
    if (!session) continue;
    const name = claim.claimant_display_name.trim() || 'Guest';
    merged.set(session, { guestSessionId: session, name });
  }
  return [...merged.values()];
}

/**
 * You, group members, people who have claimed, and share-link guests.
 * Registered people collapse on `user_id`. Guests collapse on the share
 * participant id, and on `guest_session_id` when a claim is the same person.
 */
export function mergeSplitRoster(input: {
  me: { userId: string; displayName: string } | null;
  members: readonly { userId: string; fullName: string }[];
  claimGuests: readonly NamedGuest[];
  localGuests: readonly NamedGuest[];
  shareParticipants: readonly ShareSeat[];
  colors: readonly string[];
}): SplitPerson[] {
  const people: SplitPerson[] = [];
  const byUser = new Map<string, SplitPerson>();
  const bySession = new Map<string, SplitPerson>();
  const byShareId = new Map<string, SplitPerson>();

  function paint(person: Omit<SplitPerson, 'color'>, colorIndex: number): SplitPerson {
    const color = input.colors.length > 0 ? input.colors[colorIndex % input.colors.length] : FALLBACK_COLOR;
    return { ...person, color };
  }

  function track(person: SplitPerson) {
    people.push(person);
    if (person.userId) byUser.set(person.userId, person);
    if (person.guestSessionId) bySession.set(person.guestSessionId, person);
    if (person.shareParticipantId) byShareId.set(person.shareParticipantId, person);
  }

  if (input.me) {
    const name = input.me.displayName.trim() || 'You';
    track(paint({
      key: input.me.userId,
      userId: input.me.userId,
      guestSessionId: null,
      shareParticipantId: null,
      name: hostPillName(name),
      fullName: name,
      seatName: name,
      initial: initials(name === 'You' ? 'You' : name),
      isYou: true,
    }, 0));
  }

  input.members.forEach((member, index) => {
    if (byUser.has(member.userId)) return;
    const name = member.fullName.trim() || 'Member';
    track(paint({
      key: member.userId,
      userId: member.userId,
      guestSessionId: null,
      shareParticipantId: null,
      name,
      fullName: name,
      seatName: name,
      initial: initials(name),
      isYou: false,
    }, index + 1));
  });

  const guests = [...input.claimGuests, ...input.localGuests];
  for (const guest of guests) {
    const session = guest.guestSessionId.trim();
    if (!session || bySession.has(session)) continue;
    const name = guest.name.trim() || 'Guest';
    track(paint({
      key: `guest:${session}`,
      userId: null,
      guestSessionId: session,
      shareParticipantId: null,
      name,
      fullName: name,
      seatName: name,
      initial: initials(name),
      isYou: false,
    }, people.length));
  }

  for (const share of input.shareParticipants) {
    const shareId = share.id.trim();
    if (!shareId || byShareId.has(shareId)) continue;
    const seatName = share.displayName.trim() || 'Guest';
    if (share.userId && byUser.has(share.userId)) {
      const existing = byUser.get(share.userId);
      if (!existing) continue;
      if (!existing.shareParticipantId) {
        existing.shareParticipantId = shareId;
        existing.seatName = seatName;
      }
      byShareId.set(shareId, existing);
      continue;
    }
    const session = share.guestSessionId?.trim() || null;
    if (session && bySession.has(session)) {
      const existing = bySession.get(session);
      if (!existing) continue;
      if (!existing.shareParticipantId) {
        existing.shareParticipantId = shareId;
        existing.seatName = seatName;
      }
      byShareId.set(shareId, existing);
      continue;
    }
    if (share.userId) {
      track(paint({
        key: share.userId,
        userId: share.userId,
        guestSessionId: null,
        shareParticipantId: shareId,
        name: seatName,
        fullName: seatName,
        seatName,
        initial: initials(seatName),
        isYou: false,
      }, people.length));
      continue;
    }
    const guestKey = session ?? shareId;
    track(paint({
      key: `guest:${guestKey}`,
      userId: null,
      guestSessionId: session,
      shareParticipantId: shareId,
      name: seatName,
      fullName: seatName,
      seatName,
      initial: initials(seatName),
      isYou: false,
    }, people.length));
  }

  return people;
}

/** Seat 0 is the receipt host, whichever group member has the screen open. */
export function serviceSeatFor(person: SplitPerson, hostId: string | null): TableSeat {
  return {
    id: person.key,
    isHost: Boolean(hostId) && person.userId === hostId,
    name: person.seatName.trim() || person.fullName.trim(),
    tieBreak: person.shareParticipantId ?? person.key,
  };
}

function hostPillName(fullName: string): string {
  const first = fullName.trim().split(/\s+/).filter(Boolean)[0];
  if (!first || first.toLowerCase() === 'you') return 'You';
  return first;
}

function initials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}
