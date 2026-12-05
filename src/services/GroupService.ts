import type { PostgrestError } from '@supabase/supabase-js';
import type { CountryCode } from 'libphonenumber-js';

import { supabase } from '@/lib/supabase';
import {
  inviteFailureMessage,
  isExpectedInviteFailure,
  isValidInviteEmail,
  normalizeInviteEmail,
  parseGroupInviteRpc,
  type InviteMemberPayload,
} from '@/utils/groupInvite';
import { logger } from '@/utils/logger';
import { toE164 } from '@/utils/phone';
import {
  deriveGroupSettlementState,
  parseStoredLine,
  settlementFromStoredReceipt,
  type GroupSettlementState,
  type StoredSettlementLine,
} from '@/utils/receiptSettlementState';
import {
  deriveGroupLedgerStatus,
  type GroupLedgerReceiptInput,
  type GroupLedgerStatus,
  type SettlementSplitInput,
  type WatermarkSettlementInput,
} from '@/utils/settlements';

export type GroupMemberProfile = {
  userId: string;
  email: string;
  phone: string | null;
  fullName: string;
  avatarUrl: string | null;
  paymentLink: string | null;
  role: 'owner' | 'member';
  joinedAt: string;
};

export type GroupMemberPreview = {
  id: string;
  display_name: string;
};

export type GroupBalanceSummary = {
  id: string;
  memberPreviews: GroupMemberPreview[];
  memberCount: number;
  /** Receipts linked to this group. Mirrors `status.receiptCount`. */
  receiptCount: number;
  userNetBalanceMinor: number;
  /** Cash-ledger classification. Hero copy uses `settlement`, not `status.kind === 'settled'`. */
  status: GroupLedgerStatus;
  settlement: GroupSettlementState;
};

export type AccountProfile = {
  id: string;
  displayName: string;
  /** Profile full name with no email-prefix fallback. */
  fullName: string | null;
  email: string | null;
  phone: string | null;
  paymentLink: string | null;
};

/** A group the signed-in member belongs to. History chips come from this list, not from loaded receipts. */
export type MemberGroup = {
  id: string;
  name: string;
};

export type GroupServiceCode = 'INVALID_PHONE' | 'INVALID_EMAIL' | 'NOT_FOUND' | 'ALREADY_MEMBER' | 'PERMISSION_DENIED' | 'NETWORK_ERROR';

type ProfileRow = {
  id?: string;
  email?: string | null;
  phone?: string | null;
  full_name?: string | null;
  fullName?: string | null;
  avatar_url?: string | null;
  avatarUrl?: string | null;
  payment_link?: string | null;
  paymentLink?: string | null;
};

type MemberRow = ProfileRow & {
  user_id?: string;
  userId?: string;
  role?: string | null;
  joined_at?: string | null;
  joinedAt?: string | null;
  profiles?: ProfileRow | ProfileRow[] | null;
  member?: unknown;
  profile?: unknown;
};

export class GroupServiceError extends Error {
  readonly code: GroupServiceCode;

  constructor(code: GroupServiceCode, message: string) {
    super(message);
    this.name = 'GroupServiceError';
    this.code = code;
  }
}

export function compareGroupMembers(a: GroupMemberProfile, b: GroupMemberProfile) {
  if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
  return a.joinedAt.localeCompare(b.joinedAt);
}

class GroupService {
  async getGroupMembers(groupId: string): Promise<GroupMemberProfile[]> {
    try {
      const client = requireClient();
      const { data, error } = await client
        .from('group_members')
        .select('user_id, role, joined_at, profiles(id, email, phone, full_name, avatar_url, payment_link)')
        .eq('group_id', groupId)
        .order('joined_at', { ascending: true });

      if (error) throw error;

      return ((data ?? []) as MemberRow[])
        .flatMap((row) => {
          const profile = firstProfile(row.profiles);
          const userId = row.user_id || profile?.id;
          if (!userId) return [];
          return [toMember(profile, userId, row.role, row.joined_at)];
        })
        .sort(compareGroupMembers);
    } catch (error) {
      throw asGroupError(error);
    }
  }

  async addMemberByPhone(groupId: string, rawPhone: string, country: CountryCode = 'GB'): Promise<GroupMemberProfile> {
    const e164 = toE164(rawPhone, country);
    if (!e164) {
      throw new GroupServiceError('INVALID_PHONE', 'Enter a valid phone number.');
    }

    try {
      const client = requireClient();
      const added = await client.rpc('add_group_member_by_phone', {
        p_group_id: groupId,
        p_phone: e164,
      });
      if (added.error) throw added.error;
      return memberFromRpc(added.data, e164);
    } catch (error) {
      throw asGroupError(error);
    }
  }

  async inviteMemberByEmail(groupId: string, rawEmail: string): Promise<GroupMemberProfile> {
    const email = normalizeInviteEmail(rawEmail);
    if (!isValidInviteEmail(email)) {
      throw new GroupServiceError('INVALID_EMAIL', inviteFailureMessage('invalid_email'));
    }

    try {
      const client = requireClient();
      const added = await client.rpc('add_group_member_by_email', {
        p_group_id: groupId,
        p_email: email,
      });
      if (added.error) throw added.error;
      const parsed = parseGroupInviteRpc(added.data);
      if (!parsed.ok) {
        if (!isExpectedInviteFailure(parsed.status)) {
          throw new Error('Could not add this member.');
        }
        throw new GroupServiceError(inviteCode(parsed.status), inviteFailureMessage(parsed.status));
      }
      return memberFromInvite(parsed.member);
    } catch (error) {
      if (error instanceof GroupServiceError) throw error;
      throw asGroupError(error, 'inviteMemberByEmail');
    }
  }

  async createPendingInvite(groupId: string, e164Phone: string): Promise<void> {
    try {
      const client = requireClient();
      const invited = await client.rpc('create_group_invite', {
        p_group_id: groupId,
        p_phone: e164Phone,
      });
      if (invited.error) throw invited.error;
    } catch (error) {
      throw asGroupError(error);
    }
  }

  async deleteGroup(groupId: string): Promise<void> {
    try {
      const client = requireClient();
      const deleted = await client.rpc('delete_group', { p_group_id: groupId });
      if (deleted.error) throw deleted.error;
    } catch (error) {
      throw asGroupError(error);
    }
    notifyGroupList();
  }

  async leaveGroup(groupId: string): Promise<void> {
    try {
      const client = requireClient();
      const left = await client.rpc('leave_group', { p_group_id: groupId });
      if (left.error) throw left.error;
    } catch (error) {
      throw asGroupError(error);
    }
    notifyGroupList();
  }

  async getAccountProfile(userId: string): Promise<AccountProfile | null> {
    try {
      const client = requireClient();
      const row = await readAccountProfileRow(client, userId);
      if (!row) return null;

      const email = text(row.email) || null;
      const storedName = text(row.full_name, row.fullName);
      const fullName = storedName || (email ? email.split('@')[0] : '') || 'Account';
      return {
        id: userId,
        displayName: fullName,
        fullName: storedName || null,
        email,
        phone: text(row.phone) || null,
        paymentLink: text(row.payment_link, row.paymentLink) || null,
      };
    } catch (error) {
      if (error instanceof GroupServiceError) throw error;
      if (postgresCode(error) === '42501') {
        throw new GroupServiceError('PERMISSION_DENIED', 'You do not have permission to view this profile.');
      }
      throw asGroupError(error);
    }
  }

  async updatePaymentLink(userId: string, paymentLink: string | null): Promise<void> {
    try {
      const client = requireClient();
      const next = paymentLink?.trim() ? paymentLink.trim() : null;
      const { error } = await client.from('profiles').update({ payment_link: next }).eq('id', userId);
      if (error) throw error;
    } catch (error) {
      throw asGroupError(error);
    }
  }

  /**
   * Loads member previews and the signed-in user's integer-pence net
   * for every group in one parallel batch. Does not change settlement math.
   */
  async getGroupBalanceSummaries(groupIds: string[], userId: string): Promise<GroupBalanceSummary[]> {
    const ids = [...new Set(groupIds.filter((id) => id.trim().length > 0 && !id.startsWith('temp-')))];
    if (ids.length === 0 || !userId) return [];

    try {
      const client = requireClient();
      const [membersResult, receiptsResult, settlementsResult, splitsResult] = await Promise.all([
        client
          .from('group_members')
          .select('group_id, user_id, role, joined_at, profiles(id, email, full_name)')
          .in('group_id', ids),
        client.from('receipts').select('id, group_id, host_id, paid_by, total_amount, grand_total_pence, created_at, settled_at, status').in('group_id', ids),
        client.from('settlements').select('group_id, from_user_id, to_user_id, amount_minor, voided_at, created_at').in('group_id', ids),
        client
          .from('receipt_splits')
          .select('receipt_id, user_id, amount_minor, item_ids, receipts!inner(group_id)')
          .in('receipts.group_id', ids),
      ]);

      if (membersResult.error) throw membersResult.error;
      if (receiptsResult.error) throw receiptsResult.error;
      if (settlementsResult.error) throw settlementsResult.error;

      const receipts = (receiptsResult.data ?? []) as unknown[];
      let splitRows = splitsResult.error ? null : ((splitsResult.data ?? []) as unknown[]);
      if (!splitRows) {
        const receiptIds = receipts.flatMap((row) => {
          const id = row && typeof row === 'object' ? text((row as { id?: unknown }).id) : '';
          return id ? [id] : [];
        });
        if (receiptIds.length === 0) {
          splitRows = [];
        } else {
          const fallback = await client.from('receipt_splits').select('receipt_id, user_id, amount_minor, item_ids').in('receipt_id', receiptIds);
          if (fallback.error) throw fallback.error;
          splitRows = (fallback.data ?? []) as unknown[];
        }
      }

      const receiptIds = receipts.flatMap((row) => {
        const id = row && typeof row === 'object' ? text((row as { id?: unknown }).id) : '';
        return id ? [id] : [];
      });
      const lineItems = await loadGroupLines(client, receiptIds);
      return buildBalanceSummaries(
        ids,
        userId,
        (membersResult.data ?? []) as unknown[],
        receipts,
        (settlementsResult.data ?? []) as unknown[],
        splitRows,
        lineItems,
      );
    } catch (error) {
      throw asGroupError(error);
    }
  }

  /**
   * Every group this member belongs to, including groups with no recent receipts.
   * History uses this for filter chips so a six-month-old group is still selectable.
   */
  async listMemberGroups(userId: string): Promise<MemberGroup[]> {
    const viewerId = userId.trim();
    if (!viewerId) return [];

    try {
      const client = requireClient();
      const { data, error } = await client
        .from('groups')
        .select('id, name, group_members!inner(user_id)')
        .eq('group_members.user_id', viewerId)
        .order('name', { ascending: true });
      if (error) throw error;

      const groups: MemberGroup[] = [];
      for (const row of data ?? []) {
        if (!row || typeof row !== 'object') continue;
        const record = row as { id?: unknown; name?: unknown };
        if (typeof record.id !== 'string' || typeof record.name !== 'string') continue;
        const id = record.id.trim();
        const name = record.name.trim();
        if (!id || !name) continue;
        groups.push({ id, name });
      }
      return groups;
    } catch (error) {
      throw asGroupError(error);
    }
  }

  async removeMember(groupId: string, userId: string): Promise<void> {
    try {
      const client = requireClient();
      const removed = await client.from('group_members').delete().eq('group_id', groupId).eq('user_id', userId).select('user_id');
      if (removed.error) throw removed.error;
      if (!removed.data || removed.data.length === 0) {
        throw new GroupServiceError('PERMISSION_DENIED', 'You do not have permission to remove this member.');
      }
    } catch (error) {
      throw asGroupError(error);
    }
  }
}

export const groupService = new GroupService();

type GroupListListener = () => void;

const groupListListeners = new Set<GroupListListener>();

/** Groups tab subscribes so a delete or leave removes the row immediately. */
export function subscribeGroupList(listener: GroupListListener) {
  groupListListeners.add(listener);
  return () => {
    groupListListeners.delete(listener);
  };
}

function notifyGroupList() {
  groupListListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      logger.error('GroupService listener', { code: 'LISTENER_FAILED' });
    }
  });
}

const PROFILE_COLUMNS = 'id, email, phone, full_name, payment_link';

function requireClient() {
  if (!supabase) {
    throw new GroupServiceError('NETWORK_ERROR', 'Supabase is not configured.');
  }
  return supabase;
}

async function readAccountProfileRow(
  client: NonNullable<typeof supabase>,
  userId: string,
): Promise<ProfileRow | null> {
  const loaded = await client.from('profiles').select(PROFILE_COLUMNS).eq('id', userId).maybeSingle();
  if (loaded.error) throw loaded.error;
  if (loaded.data) return loaded.data as ProfileRow;

  const { data: sessionData, error: sessionError } = await client.auth.getSession();
  if (sessionError) throw sessionError;
  const sessionUser = sessionData.session?.user;
  if (!sessionUser || sessionUser.id !== userId) return null;

  const email = text(sessionUser.email) || null;
  const metadata = sessionUser.user_metadata;
  const fullName = text(
    metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).full_name : null,
    metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).name : null,
  ) || null;
  const payload: { id: string; email?: string; full_name?: string } = { id: userId };
  if (email) payload.email = email;
  if (fullName) payload.full_name = fullName;

  const inserted = await client.from('profiles').upsert(payload, { onConflict: 'id' });
  if (inserted.error && isMissingColumn(inserted.error)) {
    const minimal = await client.from('profiles').upsert({ id: userId }, { onConflict: 'id' });
    if (minimal.error) throw minimal.error;
  } else if (inserted.error) {
    throw inserted.error;
  }

  const created = await client.from('profiles').select(PROFILE_COLUMNS).eq('id', userId).maybeSingle();
  if (created.error) throw created.error;
  return (created.data as ProfileRow | null) ?? null;
}

function isMissingColumn(error: unknown) {
  const code = postgresCode(error);
  return code === '42703' || code === 'PGRST204';
}

function asGroupError(error: unknown, operation = 'unspecified'): GroupServiceError {
  if (error instanceof GroupServiceError) return error;

  logger.error('GroupService', {
    operation,
    code: postgresCode(error) || 'REQUEST_FAILED',
    error,
  });

  const code = postgresCode(error);
  if (code === 'P0002') return new GroupServiceError('NOT_FOUND', 'No account found for that phone number.');
  if (code === '23505') return new GroupServiceError('ALREADY_MEMBER', 'Already in this group.');
  if (code === '22023') return new GroupServiceError('INVALID_PHONE', 'Enter a valid phone number.');
  if (code === '42501') return new GroupServiceError('PERMISSION_DENIED', 'You do not have permission to change this group.');
  if (code === 'PGRST116') return new GroupServiceError('NOT_FOUND', 'That group could not be found.');
  return new GroupServiceError('NETWORK_ERROR', 'Could not update group members.');
}

function postgresCode(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error)) return '';
  return String((error as PostgrestError).code ?? '');
}

function firstProfile(value: unknown): ProfileRow | null {
  if (Array.isArray(value)) return firstProfile(value[0]);
  if (!value || typeof value !== 'object') return null;
  return value as ProfileRow;
}

function firstRecord(value: unknown): MemberRow | null {
  if (Array.isArray(value)) return firstRecord(value[0]);
  if (!value || typeof value !== 'object') return null;

  const record = value as MemberRow;
  if (text(record.userId, record.user_id, record.id)) return record;
  if (record.member && record.member !== record) {
    const member = firstRecord(record.member);
    if (member) return member;
  }
  if (record.profile && record.profile !== record) {
    const profile = firstRecord(record.profile);
    if (profile) return profile;
  }
  return record;
}

function inviteCode(status: 'invalid_email' | 'not_found' | 'already_member' | 'not_authorized'): GroupServiceCode {
  if (status === 'invalid_email') return 'INVALID_EMAIL';
  if (status === 'not_found') return 'NOT_FOUND';
  if (status === 'already_member') return 'ALREADY_MEMBER';
  return 'PERMISSION_DENIED';
}

function memberFromInvite(member: InviteMemberPayload): GroupMemberProfile {
  return toMember(
    {
      email: member.email,
      phone: member.phone,
      full_name: member.fullName,
      avatar_url: member.avatarUrl,
      payment_link: member.paymentLink,
    },
    member.userId,
    member.role,
    member.joinedAt,
  );
}

function memberFromRpc(data: unknown, phone: string): GroupMemberProfile {
  const row = firstRecord(data);
  if (!row) {
    throw new GroupServiceError('NETWORK_ERROR', 'Could not add this member.');
  }

  const profile = firstProfile(row.profiles) ?? row;
  const userId = text(row.userId, row.user_id, profile.id);
  if (!userId) {
    throw new GroupServiceError('NETWORK_ERROR', 'Could not add this member.');
  }

  return toMember(
    {
      email: profile.email,
      phone: text(profile.phone) || phone,
      full_name: profile.full_name,
      fullName: profile.fullName,
      avatar_url: profile.avatar_url,
      avatarUrl: profile.avatarUrl,
      payment_link: profile.payment_link,
      paymentLink: profile.paymentLink,
    },
    userId,
    text(row.role) || null,
    text(row.joinedAt, row.joined_at) || null,
  );
}

function toMember(
  profile: ProfileRow | null,
  userId: string,
  role: string | null | undefined,
  joinedAt: string | null | undefined,
): GroupMemberProfile {
  const email = text(profile?.email);
  const fullName = text(profile?.full_name, profile?.fullName) || email.split('@')[0] || 'Member';
  const avatarUrl = text(profile?.avatar_url, profile?.avatarUrl) || null;
  const paymentLink = text(profile?.payment_link, profile?.paymentLink) || null;

  return {
    userId,
    email,
    phone: text(profile?.phone) || null,
    fullName,
    avatarUrl,
    paymentLink,
    role: role === 'owner' ? 'owner' : 'member',
    joinedAt: joinedAt || new Date().toISOString(),
  };
}

type RankedSummaryMember = {
  userId: string;
  displayName: string;
  role: 'owner' | 'member';
  joinedAt: string;
};

function buildBalanceSummaries(
  groupIds: string[],
  viewerId: string,
  memberRows: unknown[],
  receiptRows: unknown[],
  settlementRows: unknown[],
  splitRows: unknown[],
  lineItems: readonly StoredSettlementLine[],
): GroupBalanceSummary[] {
  const membersByGroup = new Map<string, RankedSummaryMember[]>();
  for (const raw of memberRows) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as MemberRow & { group_id?: unknown };
    const groupId = text(row.group_id);
    const profile = firstProfile(row.profiles);
    const userId = text(row.user_id, profile?.id);
    if (!groupId || !userId) continue;
    const email = text(profile?.email);
    const bucket = membersByGroup.get(groupId) ?? [];
    bucket.push({
      userId,
      displayName: text(profile?.full_name, profile?.fullName) || email.split('@')[0] || 'Member',
      role: row.role === 'owner' ? 'owner' : 'member',
      joinedAt: text(row.joined_at, row.joinedAt) || '',
    });
    membersByGroup.set(groupId, bucket);
  }

  const receiptGroup = new Map<string, string>();
  const receiptsByGroup = new Map<string, GroupLedgerReceiptInput[]>();
  const receiptFacts = new Map<string, { hostId: string | null; payerId: string | null; totalAmount: number; grandTotalPence: number | null }>();
  for (const raw of receiptRows) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as {
      id?: unknown;
      group_id?: unknown;
      host_id?: unknown;
      paid_by?: unknown;
      total_amount?: unknown;
      grand_total_pence?: unknown;
      created_at?: unknown;
      settled_at?: unknown;
      status?: unknown;
    };
    const id = text(row.id);
    const groupId = text(row.group_id);
    if (!id || !groupId) continue;
    receiptGroup.set(id, groupId);
    const bucket = receiptsByGroup.get(groupId) ?? [];
    bucket.push({
      id,
      paid_by: text(row.paid_by) || null,
      created_at: text(row.created_at),
      settled_at: text(row.settled_at) || null,
      status: text(row.status) || null,
    });
    receiptsByGroup.set(groupId, bucket);
    const grand = typeof row.grand_total_pence === 'number' && Number.isFinite(row.grand_total_pence)
      ? Math.trunc(row.grand_total_pence)
      : null;
    const totalAmount = typeof row.total_amount === 'number'
      ? row.total_amount
      : typeof row.total_amount === 'string'
        ? Number(row.total_amount)
        : 0;
    receiptFacts.set(id, {
      hostId: text(row.host_id) || null,
      payerId: text(row.paid_by) || text(row.host_id) || null,
      totalAmount: Number.isFinite(totalAmount) ? totalAmount : 0,
      grandTotalPence: grand,
    });
  }

  const settlementsByGroup = new Map<string, WatermarkSettlementInput[]>();
  for (const raw of settlementRows) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as { group_id?: unknown; from_user_id?: unknown; to_user_id?: unknown; amount_minor?: unknown; voided_at?: unknown; created_at?: unknown };
    const groupId = text(row.group_id);
    const fromUserId = text(row.from_user_id);
    const toUserId = text(row.to_user_id);
    const amountMinor = integerMinor(row.amount_minor);
    if (!groupId || !fromUserId || !toUserId || amountMinor === null) continue;
    const bucket = settlementsByGroup.get(groupId) ?? [];
    bucket.push({
      from_user_id: fromUserId,
      to_user_id: toUserId,
      amount_minor: amountMinor,
      voided_at: text(row.voided_at) || null,
      created_at: text(row.created_at),
    });
    settlementsByGroup.set(groupId, bucket);
  }

  const splitsByGroup = new Map<string, SettlementSplitInput[]>();
  const claimsByReceipt = new Map<string, { userId: string; itemIds: string[] }[]>();
  for (const raw of splitRows) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as { receipt_id?: unknown; user_id?: unknown; amount_minor?: unknown; item_ids?: unknown };
    const receiptId = text(row.receipt_id);
    const splitUserId = text(row.user_id);
    const amountMinor = integerMinor(row.amount_minor);
    const groupId = receiptGroup.get(receiptId);
    if (!receiptId || !splitUserId || amountMinor === null || !groupId) continue;
    const bucket = splitsByGroup.get(groupId) ?? [];
    bucket.push({ receipt_id: receiptId, user_id: splitUserId, amount_minor: amountMinor });
    splitsByGroup.set(groupId, bucket);
    const itemIds = Array.isArray(row.item_ids)
      ? row.item_ids.filter((itemId): itemId is string => typeof itemId === 'string' && itemId.length > 0)
      : [];
    const claims = claimsByReceipt.get(receiptId) ?? [];
    claims.push({ userId: splitUserId, itemIds });
    claimsByReceipt.set(receiptId, claims);
  }

  return groupIds.map((groupId) => {
    const members = (membersByGroup.get(groupId) ?? []).sort(compareSummaryMembers);
    const groupReceipts = receiptsByGroup.get(groupId) ?? [];
    const status = ledgerStatusForGroup(
      groupId,
      groupReceipts,
      splitsByGroup.get(groupId) ?? [],
      settlementsByGroup.get(groupId) ?? [],
      members.map((member) => member.userId),
      viewerId,
    );

    const settlement = deriveGroupSettlementState((receiptsByGroup.get(groupId) ?? []).map((receipt) => {
      const facts = receiptFacts.get(receipt.id);
      return settlementFromStoredReceipt({
        totalAmount: facts?.totalAmount ?? 0,
        grandTotalPence: facts?.grandTotalPence,
        hostId: facts?.hostId ?? null,
        payerId: facts?.payerId,
        items: lineItems.filter((line) => line.receiptId === receipt.id),
        claims: claimsByReceipt.get(receipt.id) ?? [],
      });
    }));

    return {
      id: groupId,
      memberPreviews: members.slice(0, 3).map((member) => ({ id: member.userId, display_name: member.displayName })),
      memberCount: members.length,
      receiptCount: status.receiptCount,
      userNetBalanceMinor: status.userNetBalanceMinor,
      status,
      settlement,
    };
  });
}

async function loadGroupLines(client: NonNullable<typeof supabase>, receiptIds: readonly string[]): Promise<StoredSettlementLine[]> {
  if (receiptIds.length === 0 || !supabase) return [];
  const lines: StoredSettlementLine[] = [];
  try {
    for (let index = 0; index < receiptIds.length; index += 80) {
      const chunk = receiptIds.slice(index, index + 80);
      const { data, error } = await client
        .from('items')
        .select('id, receipt_id, price, quantity, line_total_pence, total_ticks, claimed_ticks, split_mode')
        .in('receipt_id', chunk);
      if (error) throw error;
      for (const row of data ?? []) {
        const line = parseStoredLine(row);
        if (line) lines.push(line);
      }
    }
  } catch {
    logger.error('GroupService balance', { code: 'ITEMS_FAILED' });
  }
  return lines;
}

function ledgerStatusForGroup(
  groupId: string,
  receipts: GroupLedgerReceiptInput[],
  splits: SettlementSplitInput[],
  settlements: WatermarkSettlementInput[],
  memberIds: string[],
  viewerId: string,
): GroupLedgerStatus {
  try {
    return deriveGroupLedgerStatus({
      receipts,
      splits,
      settlements,
      memberIds,
      currentUserId: viewerId,
    });
  } catch {
    logger.error('GroupService balance', { code: 'BALANCE_FAILED' });
    const receiptCount = Array.isArray(receipts) ? receipts.length : 0;
    return {
      kind: receiptCount === 0 ? 'empty' : 'needs_split',
      receiptCount,
      activeReceiptCount: receiptCount,
      settledReceiptCount: 0,
      unsplitActiveCount: receiptCount,
      transferCount: 0,
      userNetBalanceMinor: 0,
    };
  }
}

function compareSummaryMembers(a: RankedSummaryMember, b: RankedSummaryMember) {
  if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
  return a.joinedAt.localeCompare(b.joinedAt);
}

function integerMinor(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function text(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}
