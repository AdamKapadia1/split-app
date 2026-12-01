export type GroupInviteStatus = 'added' | 'invalid_email' | 'not_found' | 'already_member' | 'not_authorized';

export type InviteMemberPayload = {
  userId: string;
  email: string;
  phone: string | null;
  fullName: string;
  avatarUrl: string | null;
  paymentLink: string | null;
  role: 'owner' | 'member';
  joinedAt: string | null;
};

export type ParsedGroupInvite =
  | { ok: true; status: 'added'; member: InviteMemberPayload }
  | { ok: false; status: Exclude<GroupInviteStatus, 'added'> | 'unexpected' };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EXPECTED_FAILURES = new Set<ParsedGroupInvite['status']>([
  'invalid_email',
  'not_found',
  'already_member',
  'not_authorized',
]);

export function normalizeInviteEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidInviteEmail(value: string): boolean {
  const email = normalizeInviteEmail(value);
  return email.length <= 254 && EMAIL_PATTERN.test(email);
}

export function inviteFailureMessage(status: Exclude<GroupInviteStatus, 'added'>): string {
  if (status === 'not_found') return 'No Velor account found for that email. Ask them to sign up first.';
  if (status === 'already_member') return 'That person is already in this group.';
  if (status === 'invalid_email') return 'Please enter a valid email address.';
  return 'You do not have permission to add members.';
}

export function isExpectedInviteFailure(status: ParsedGroupInvite['status']): status is Exclude<GroupInviteStatus, 'added'> {
  return EXPECTED_FAILURES.has(status);
}

export function parseGroupInviteRpc(value: unknown): ParsedGroupInvite {
  const row = asRecord(value);
  const status = row && typeof row.status === 'string' ? row.status : '';
  if (status === 'added' && row?.ok === true) {
    const member = readMember(row.member);
    if (!member) return { ok: false, status: 'unexpected' };
    return { ok: true, status: 'added', member };
  }
  if (status === 'invalid_email' || status === 'not_found' || status === 'already_member' || status === 'not_authorized') {
    return { ok: false, status };
  }
  return { ok: false, status: 'unexpected' };
}

function readMember(value: unknown): InviteMemberPayload | null {
  const row = asRecord(value);
  const userId = text(row?.user_id, row?.userId, row?.id);
  if (!userId) return null;
  const role = text(row?.role) === 'owner' ? 'owner' : 'member';
  return {
    userId,
    email: text(row?.email),
    phone: text(row?.phone) || null,
    fullName: text(row?.full_name, row?.fullName),
    avatarUrl: text(row?.avatar_url, row?.avatarUrl) || null,
    paymentLink: text(row?.payment_link, row?.paymentLink) || null,
    role,
    joinedAt: text(row?.joined_at, row?.joinedAt) || null,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function text(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}
