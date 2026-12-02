import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { NightScreen } from '@/components/night-screen';
import { theme } from '@/theme/theme';
import { mediumHaptic, tickHaptic } from '@/lib/haptics';
import { groupService, type GroupMemberProfile } from '@/services/GroupService';
import { receiptService } from '@/services/ReceiptService';
import type { BillItemClaim, Item, Receipt } from '@/types/database.types';
import { claimScreenMessage, createClaimIdempotencyKey } from '@/utils/claimOutcome';
import { TICKS_PER_UNIT, ticksForFraction } from '@/utils/ledgerMath';
import { allocateByItems, extrasMinor, formatPence, toMinorUnits } from '@/utils/money';
import type { ServiceAssignment } from '@/utils/receiptLedger';
import { participantShareLabel } from '@/utils/receiptViewModel';
import { allocateLargestRemainder } from '@/utils/sharedSplitMath';
import { itemLinePence, itemSplitMode, itemTotalTicks, remainingCapacityLabel, unitCountForTicks } from '@/utils/splitAssignment';

const COLORS = [theme.colors.accent, '#C084FC', '#22D3EE', theme.colors.positive, '#F472B6', theme.colors.warning];

type Participant = {
  key: string;
  userId: string | null;
  guestSessionId: string | null;
  name: string;
  fullName: string;
  initial: string;
  color: string;
  isYou: boolean;
};

type GuestDraft = {
  guestSessionId: string;
  name: string;
};

function firstParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function initials(fullName: string) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function claimKey(claim: BillItemClaim): string {
  if (claim.guest_session_id) return `guest:${claim.guest_session_id}`;
  return claim.claimant_user_id ?? claim.id;
}

function moneyLabel(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(amount);
  } catch {
    return formatPence(toMinorUnits(amount));
  }
}

export default function SplitScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { id: idParam } = useLocalSearchParams<{ id?: string | string[] }>();
  const receiptId = firstParam(idParam);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [claims, setClaims] = useState<BillItemClaim[]>([]);
  const [members, setMembers] = useState<GroupMemberProfile[]>([]);
  const [guests, setGuests] = useState<GuestDraft[]>([]);
  const [me, setMe] = useState<{ userId: string; displayName: string } | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [paidById, setPaidById] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingItemId, setPendingItemId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [footerHeight, setFooterHeight] = useState(128);
  const [serviceMode, setServiceMode] = useState<ServiceAssignment>('proportional');
  const [serviceClaimKey, setServiceClaimKey] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const lock = useRef<string | null>(null);

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const applyClaims = useCallback((next: BillItemClaim[], source: Item[]) => {
    const sums = new Map<string, number>();
    for (const claim of next) sums.set(claim.bill_item_id, (sums.get(claim.bill_item_id) ?? 0) + claim.claimed_ticks);
    setClaims(next);
    setItems(source.map((item) => ({ ...item, claimed_ticks: sums.get(item.id) ?? 0 })));
    setGuests((current) => {
      const merged = new Map(current.map((guest) => [guest.guestSessionId, guest]));
      for (const claim of next) {
        if (!claim.guest_session_id) continue;
        merged.set(claim.guest_session_id, { guestSessionId: claim.guest_session_id, name: claim.claimant_display_name });
      }
      return [...merged.values()];
    });
  }, []);

  const load = useCallback(async () => {
    if (!receiptId) {
      setLoading(false);
      return;
    }
    try {
      const [data, meResult] = await Promise.all([
        receiptService.getReceiptWithItems(receiptId),
        receiptService.getSignedInClaimant(),
      ]);
      const liveClaims = await receiptService.listBillItemClaims(receiptId).catch(() => {
        setNotice('Could not load existing claims.');
        return [] as BillItemClaim[];
      });
      if (!data) {
        setReceipt(null);
        setItems([]);
        return;
      }
      setReceipt(data.receipt);
      setServiceMode(data.receipt.service_assignment ?? (data.receipt.service_split_mode === 'equal' ? 'equal' : 'proportional'));
      setMe(meResult);
      setPaidById(data.receipt.paid_by ?? data.receipt.host_id);
      applyClaims(liveClaims, data.items);
      if (data.receipt.group_id) {
        try {
          setMembers(await groupService.getGroupMembers(data.receipt.group_id));
        } catch {
          setMembers([]);
          setNotice('Could not load this group.');
        }
      } else {
        setMembers([]);
      }
      setSelectedKey((current) => current ?? meResult?.userId ?? null);
    } catch {
      setNotice('Could not load this bill.');
    } finally {
      setLoading(false);
    }
  }, [applyClaims, receiptId]);

  useFocusEffect(useCallback(() => {
    void load();
  }, [load]));

  const people = useMemo(() => buildPeople(me, members, guests), [guests, me, members]);
  const selected = people.find((person) => person.key === selectedKey) ?? people[0] ?? null;

  async function refreshClaims(source = items) {
    if (!receiptId || !receipt) return;
    const liveClaims = await receiptService.listBillItemClaims(receiptId);
    applyClaims(liveClaims, source);
    if (!receipt.group_id || !paidById) return;
    const memberIds = people.flatMap((person) => (person.userId ? [person.userId] : []));
    if (memberIds.length === 0) return;
    const shares = allocateByItems(
      source.map((item) => ({
        id: item.id,
        priceMinor: itemLinePence(item),
        assignedUserIds: [...new Set(liveClaims.flatMap((claim) => (
          claim.bill_item_id === item.id && claim.claimant_user_id && !claim.guest_session_id
            ? [claim.claimant_user_id]
            : []
        )))],
      })),
      extrasMinor(source.reduce((sum, item) => sum + itemLinePence(item), 0), toMinorUnits(Number(receipt.total_amount || 0))),
      memberIds,
    );
    try {
      await receiptService.saveReceiptSplits(
        receipt.id,
        paidById,
        memberIds.map((userId) => ({
          user_id: userId,
          amount_minor: shares[userId] ?? 0,
          item_ids: [...new Set(liveClaims.flatMap((claim) => (
            claim.claimant_user_id === userId && !claim.guest_session_id ? [claim.bill_item_id] : []
          )))],
        })),
      );
    } catch {
      setNotice('The claim was saved, but the group split could not be updated.');
    }
  }

  async function claimTicks(item: Item, ticks: number) {
    if (!receipt || !selected || !me || lock.current) return;
    if (receipt.settled_at || receipt.status === 'settled') {
      setNotice('This bill is already settled.');
      return;
    }
    if (itemSplitMode(item) === 'complimentary') {
      setNotice('This item is complimentary, so there is nothing to claim.');
      return;
    }
    const remaining = itemTotalTicks(item) - Math.max(0, item.claimed_ticks ?? 0);
    if (remaining <= 0 || ticks > remaining) {
      const name = latestClaimant(claims, item.id);
      setNotice(name ? `Claimed by ${name}.` : 'Nothing left on this item.');
      return;
    }
    if (selected.userId && selected.userId !== me.userId && receipt.host_id !== me.userId) {
      setNotice('Only the host can assign an item to someone else.');
      return;
    }
    lock.current = item.id;
    setPendingItemId(item.id);
    setNotice(null);
    const outcome = await receiptService.claimBillItem({
      billItemId: item.id,
      requestedTicks: ticks,
      claimantDisplayName: selected.isYou ? me.displayName : selected.fullName,
      idempotencyKey: createClaimIdempotencyKey(),
      guestSessionId: selected.guestSessionId,
      onBehalfOfUserId: selected.userId,
    });
    const message = claimScreenMessage(outcome);
    if (message) setNotice(message);
    try {
      await refreshClaims();
    } catch {
      setNotice((current) => current ?? 'Could not refresh this bill.');
    } finally {
      lock.current = null;
      setPendingItemId(null);
    }
  }

  async function releaseLatest(item: Item) {
    if (!selected || lock.current) return;
    const mine = claims.filter((claim) => claim.bill_item_id === item.id && claimKey(claim) === selected.key);
    const open = mine.filter((claim) => claim.status !== 'paid');
    if (open.length === 0) {
      setNotice(mine.length > 0 ? 'This item is already settled.' : 'Nothing to release.');
      return;
    }
    lock.current = item.id;
    setPendingItemId(item.id);
    setNotice(null);
    const outcome = await receiptService.releaseBillItemClaim(open[open.length - 1].id);
    const message = claimScreenMessage(outcome);
    if (message) setNotice(message);
    try {
      await refreshClaims();
    } catch {
      setNotice((current) => current ?? 'Could not refresh this bill.');
    } finally {
      lock.current = null;
      setPendingItemId(null);
    }
  }

  function addGuest() {
    const name = draftName.trim();
    if (!name) return;
    const guest = { guestSessionId: createClaimIdempotencyKey(), name };
    setGuests((current) => [...current, guest]);
    setSelectedKey(`guest:${guest.guestSessionId}`);
    setDraftName('');
    setAdding(false);
    tickHaptic();
  }

  if (loading) {
    return (
      <NightScreen>
        <ScreenHeader insetsTop={insets.top} title="Assign Items" total="" onBack={goBack} />
        <View style={styles.center}>
          <ActivityIndicator size="large" color={theme.colors.accent} />
        </View>
      </NightScreen>
    );
  }

  if (!receipt) {
    return (
      <NightScreen>
        <ScreenHeader insetsTop={insets.top} title="Assign Items" total="" onBack={goBack} />
        <View style={styles.center}>
          <Text style={styles.emptyTitle}>No receipt selected</Text>
          <Text style={styles.emptyBody}>Go back and open a bill to assign items.</Text>
        </View>
      </NightScreen>
    );
  }

  const printedMinor = receipt.grand_total_pence ?? toMinorUnits(Number(receipt.total_amount || 0));
  const serviceMinor = receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0));
  const itemTotalMinor = items.reduce((sum, item) => (itemSplitMode(item) === 'complimentary' ? sum : sum + itemLinePence(item)), 0);
  const assignedByKey: Record<string, number> = {};
  for (const claim of claims) {
    const key = claimKey(claim);
    assignedByKey[key] = (assignedByKey[key] ?? 0) + claim.allocated_pence;
  }
  const itemsAssignedMinor = Object.values(assignedByKey).reduce((sum, amount) => sum + amount, 0);
  const serviceWeights: Record<string, number> = {};
  for (const person of people) {
    serviceWeights[person.key] = serviceMode === 'equal' ? 1 : (assignedByKey[person.key] ?? 0);
  }
  const proportionalService = serviceMinor > 0 && serviceMode !== 'claim'
    ? allocateLargestRemainder(serviceMinor, serviceWeights)
    : {};
  function serviceFor(key: string): number {
    if (serviceMinor <= 0) return 0;
    if (serviceMode === 'claim') return key === serviceClaimKey ? serviceMinor : 0;
    return proportionalService[key] ?? 0;
  }
  const serviceAssignedMinor = people.reduce((sum, person) => sum + serviceFor(person.key), 0);
  const unassignedMinor = Math.max(0, itemTotalMinor - itemsAssignedMinor) + Math.max(0, serviceMinor - serviceAssignedMinor);
  const selectedItemsMinor = selected ? (assignedByKey[selected.key] ?? 0) : 0;
  const selectedServiceMinor = selected ? serviceFor(selected.key) : 0;
  const totalLabel = moneyLabel(Number(receipt.total_amount || 0), receipt.currency_code || 'GBP');
  const shareLabel = selected ? participantShareLabel({ isCurrentUser: selected.isYou, name: selected.fullName }) : 'YOUR SHARE';
  const isGroup = Boolean(receipt.group_id);

  return (
    <NightScreen>
      <ScreenHeader insetsTop={insets.top} title="Assign Items" total={totalLabel} onBack={goBack} />
      {notice ? (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      ) : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.peopleRow}>
        {people.map((person) => {
          const active = person.key === selected?.key;
          const owed = claims.filter((claim) => claimKey(claim) === person.key).reduce((sum, claim) => sum + claim.allocated_pence, 0);
          return (
            <Pressable
              key={person.key}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => {
                setSelectedKey(person.key);
                tickHaptic();
              }}
              style={[styles.person, active && styles.personOn]}
            >
              <View style={[styles.initial, { borderColor: person.color }]}>
                <Text style={[styles.initialText, { color: person.color }]}>{person.initial}</Text>
              </View>
              <View style={styles.personCopy}>
                <Text style={styles.personName} numberOfLines={1}>{person.name}</Text>
                <Text style={styles.personAmount}>{formatPence(owed)}</Text>
              </View>
            </Pressable>
          );
        })}
        {!isGroup && me ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Add person" onPress={() => setAdding(true)} style={styles.addPerson}>
            <Text style={styles.addPersonText}>+ Add person</Text>
          </Pressable>
        ) : null}
      </ScrollView>

      <ScrollView contentContainerStyle={[styles.list, { paddingBottom: footerHeight + 24 }]}>
        <View style={styles.card}>
          {items.map((item, index) => (
            <ItemRow
              key={item.id}
              item={item}
              claims={claims}
              selected={selected}
              pending={pendingItemId === item.id}
              showDivider={index > 0}
              onClaim={(ticks) => {
                mediumHaptic();
                void claimTicks(item, ticks);
              }}
              onRelease={() => {
                mediumHaptic();
                void releaseLatest(item);
              }}
            />
          ))}
        </View>
        {serviceMinor > 0 ? (
          <View style={styles.serviceCard}>
            <View style={styles.serviceTop}>
              <Text style={styles.itemName}>Service charge</Text>
              <Text style={styles.itemPrice}>{formatPence(serviceMinor)}</Text>
            </View>
            <View style={styles.modeRow}>
              {(['proportional', 'even', 'claim'] as const).map((mode) => {
                const selectedMode = (mode === 'even' ? serviceMode === 'equal' : serviceMode === mode);
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    accessibilityState={{ selected: selectedMode }}
                    onPress={() => {
                      const next: ServiceAssignment = mode === 'even' ? 'equal' : mode;
                      setServiceMode(next);
                      if (next === 'claim' && selected) setServiceClaimKey(selected.key);
                      if (next !== 'claim') setServiceClaimKey(null);
                      void receiptService.updateSplitSettings(receipt.id, {
                        tableHeadcount: receipt.table_headcount ?? null,
                        serviceSplitMode: next,
                      }).catch(() => setNotice('Could not save the service split.'));
                    }}
                    style={[styles.modePill, selectedMode && styles.modePillOn]}
                  >
                    <Text style={[styles.modeText, selectedMode && styles.modeTextOn]}>
                      {mode === 'proportional' ? 'Proportional' : mode === 'even' ? 'Even' : 'Claim'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </ScrollView>

      <View
        onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
        style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 12) }]}
      >
        <View style={styles.footerCol}>
          <Text style={styles.footerLabel}>Bill total</Text>
          <Text style={styles.footerValue}>{formatPence(printedMinor)}</Text>
        </View>
        <View style={styles.footerCol}>
          <Text style={styles.footerLabel}>Unassigned</Text>
          <Text style={[styles.footerValue, unassignedMinor === 0 && styles.footerClear]}>{formatPence(unassignedMinor)}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Your share breakdown" onPress={() => setShareOpen(true)} style={styles.footerCol}>
          <Text style={styles.footerLabelAccent}>{shareLabel}</Text>
          <Text style={styles.footerValueAccent}>{formatPence(selectedItemsMinor + selectedServiceMinor)}</Text>
        </Pressable>
      </View>
      {shareOpen ? (
        <View style={styles.sheetScrim}>
          <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
            <Text style={styles.sheetTitle}>{shareLabel}</Text>
            <Text style={styles.breakdownLine}>{`Items ${formatPence(selectedItemsMinor)}`}</Text>
            <Text style={styles.breakdownLine}>{`Service ${formatPence(selectedServiceMinor)}`}</Text>
            <Text style={styles.breakdownTotal}>{`Total ${formatPence(selectedItemsMinor + selectedServiceMinor)}`}</Text>
            <Pressable accessibilityRole="button" onPress={() => setShareOpen(false)} style={styles.sheetPrimary}>
              <Text style={styles.sheetPrimaryText}>Close</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {adding ? (
        <View style={styles.sheetScrim}>
          <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
            <Text style={styles.sheetTitle}>Add person</Text>
            <TextInput
              accessibilityLabel="Guest name"
              autoFocus
              placeholder="Name"
              placeholderTextColor={theme.colors.textMuted}
              value={draftName}
              onChangeText={setDraftName}
              style={styles.input}
            />
            <View style={styles.sheetActions}>
              <Pressable accessibilityRole="button" onPress={() => { setAdding(false); setDraftName(''); }} style={styles.sheetSecondary}>
                <Text style={styles.sheetSecondaryText}>Cancel</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={addGuest} style={styles.sheetPrimary}>
                <Text style={styles.sheetPrimaryText}>Add</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </NightScreen>
  );
}

function ScreenHeader({ insetsTop, title, total, onBack }: { insetsTop: number; title: string; total: string; onBack: () => void }) {
  return (
    <View style={[styles.header, { paddingTop: insetsTop + 8 }]}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={12} onPress={onBack} style={styles.back}>
        <Ionicons name="chevron-back" size={22} color={theme.colors.textPrimary} />
      </Pressable>
      <Text style={styles.headerTitle}>{title}</Text>
      <Text style={styles.headerTotal}>{total}</Text>
    </View>
  );
}

function ItemRow({
  item,
  claims,
  selected,
  pending,
  showDivider,
  onClaim,
  onRelease,
}: {
  item: Item;
  claims: BillItemClaim[];
  selected: Participant | null;
  pending: boolean;
  showDivider: boolean;
  onClaim: (ticks: number) => void;
  onRelease: () => void;
}) {
  const mode = itemSplitMode(item);
  const totalTicks = itemTotalTicks(item);
  const claimedTicks = Math.max(0, item.claimed_ticks ?? 0);
  const mine = selected ? claims.filter((claim) => claim.bill_item_id === item.id && claimKey(claim) === selected.key) : [];
  const mineTicks = mine.reduce((sum, claim) => sum + claim.claimed_ticks, 0);
  const remaining = Math.max(0, totalTicks - claimedTicks);
  const capacity = remainingCapacityLabel({
    mode,
    totalTicks,
    claimedTicks,
    quantity: item.quantity,
    claimantName: remaining === 0 ? latestClaimant(claims, item.id) : null,
  });
  const busy = pending;

  return (
    <View style={[styles.row, showDivider && styles.rowDivider]}>
      <View style={styles.rowTop}>
        <Text style={styles.itemName}>
          <Text style={styles.itemQty}>{item.quantity}× </Text>
          {item.display_name || item.original_name}
        </Text>
        <Text style={styles.itemPrice}>{formatPence(itemLinePence(item))}</Text>
      </View>
      {capacity ? <Text style={styles.capacity}>{capacity}</Text> : null}
      {mode === 'units' && selected ? (
        <View style={styles.stepper}>
          <Pressable accessibilityRole="button" accessibilityLabel="Release one" disabled={busy || mineTicks <= 0} onPress={onRelease} style={styles.step}>
            <Text style={styles.stepText}>−</Text>
          </Pressable>
          <Text style={styles.stepCount}>{unitCountForTicks(mineTicks)}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Claim one"
            disabled={busy || remaining < TICKS_PER_UNIT}
            onPress={() => onClaim(TICKS_PER_UNIT)}
            style={styles.step}
          >
            <Text style={styles.stepText}>+</Text>
          </Pressable>
        </View>
      ) : null}
      {mode === 'single' && selected ? (
        <View style={styles.singleRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={mineTicks > 0 ? 'Release claim' : 'Claim item'}
            disabled={busy || (mineTicks === 0 && remaining <= 0)}
            onPress={() => (mineTicks > 0 ? onRelease() : onClaim(Math.min(remaining, TICKS_PER_UNIT)))}
            style={styles.claimButton}
          >
            <Text style={styles.claimButtonText}>{mineTicks > 0 ? 'Release' : 'Claim'}</Text>
          </Pressable>
          {([2, 3, 4] as const).map((parts) => {
            const ticks = ticksForFraction(1, parts);
            return (
              <Pressable
                key={parts}
                accessibilityRole="button"
                accessibilityLabel={`Split 1 of ${parts}`}
                disabled={busy || remaining < ticks}
                onPress={() => onClaim(ticks)}
                style={styles.splitChip}
              >
                <Text style={styles.splitChipText}>{`1/${parts}`}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

function latestClaimant(claims: BillItemClaim[], itemId: string): string | null {
  const rows = claims.filter((claim) => claim.bill_item_id === itemId);
  return rows.length > 0 ? rows[rows.length - 1].claimant_display_name : null;
}

function buildPeople(
  me: { userId: string; displayName: string } | null,
  members: GroupMemberProfile[],
  guests: GuestDraft[],
): Participant[] {
  const people: Participant[] = [];
  if (me) {
    people.push({
      key: me.userId,
      userId: me.userId,
      guestSessionId: null,
      name: 'You',
      fullName: me.displayName,
      initial: initials(me.displayName === 'You' ? 'You' : me.displayName),
      color: COLORS[0],
      isYou: true,
    });
  }
  members.forEach((member, index) => {
    if (me && member.userId === me.userId) return;
    people.push({
      key: member.userId,
      userId: member.userId,
      guestSessionId: null,
      name: member.fullName,
      fullName: member.fullName,
      initial: initials(member.fullName),
      color: COLORS[(index + 1) % COLORS.length],
      isYou: false,
    });
  });
  guests.forEach((guest, index) => {
    people.push({
      key: `guest:${guest.guestSessionId}`,
      userId: null,
      guestSessionId: guest.guestSessionId,
      name: guest.name,
      fullName: guest.name,
      initial: initials(guest.name),
      color: COLORS[(people.length + index) % COLORS.length],
      isYou: false,
    });
  });
  return people;
}

const styles = StyleSheet.create({
  header: {
    minHeight: 52,
    paddingHorizontal: 16,
    paddingBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  back: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { flex: 1, color: theme.colors.textPrimary, fontSize: 17, fontWeight: '700', letterSpacing: -0.3 },
  headerTotal: { color: theme.colors.textPrimary, fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 8 },
  emptyTitle: { color: theme.colors.textPrimary, fontSize: 18, fontWeight: '700', textAlign: 'center' },
  emptyBody: { color: theme.colors.textSecondary, fontSize: 15, textAlign: 'center' },
  notice: {
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: theme.colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  noticeText: { color: theme.colors.textPrimary, fontSize: 14, lineHeight: 18 },
  peopleRow: { paddingHorizontal: 16, paddingVertical: 8, gap: 8, alignItems: 'center' },
  person: {
    width: 148,
    minHeight: 56,
    borderRadius: 16,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
    backgroundColor: theme.colors.surface,
  },
  personOn: { borderColor: theme.colors.accent, backgroundColor: theme.colors.accentSubtle },
  initial: { width: 32, height: 32, borderRadius: 16, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  initialText: { fontSize: 12, fontWeight: '700' },
  personCopy: { flex: 1, minWidth: 0 },
  personName: { color: theme.colors.textPrimary, fontSize: 14, fontWeight: '700' },
  personAmount: { color: theme.colors.textSecondary, fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  addPerson: {
    minHeight: 56,
    paddingHorizontal: 16,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  addPersonText: { color: theme.colors.accent, fontSize: 14, fontWeight: '700' },
  list: { paddingHorizontal: 16, paddingTop: 8 },
  card: { borderRadius: 16, backgroundColor: theme.colors.surface, overflow: 'hidden' },
  row: { paddingHorizontal: 16, paddingVertical: 14, gap: 8 },
  rowDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.08)' },
  rowTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  itemName: { flex: 1, color: theme.colors.textPrimary, fontSize: 16, fontWeight: '600' },
  itemQty: { color: theme.colors.textSecondary, fontWeight: '600' },
  itemPrice: { color: theme.colors.textPrimary, fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  capacity: { color: theme.colors.textSecondary, fontSize: 13 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  step: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  stepText: { color: theme.colors.textPrimary, fontSize: 20, fontWeight: '600' },
  stepCount: { minWidth: 24, textAlign: 'center', color: theme.colors.textPrimary, fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  singleRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  claimButton: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.accent,
  },
  claimButtonText: { color: theme.colors.accentText, fontSize: 14, fontWeight: '700' },
  splitChip: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  splitChipText: { color: theme.colors.textPrimary, fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 12,
    flexDirection: 'row',
    gap: 12,
    backgroundColor: theme.colors.canvas,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.08)',
  },
  footerCol: { flex: 1, gap: 2 },
  footerLabel: { color: theme.colors.textMuted, fontSize: 11, fontWeight: '700', letterSpacing: 0.8, textTransform: 'uppercase' },
  footerLabelAccent: { color: theme.colors.accent, fontSize: 11, fontWeight: '700', letterSpacing: 0.6 },
  footerValue: { color: theme.colors.textPrimary, fontSize: 18, fontWeight: '700', fontVariant: ['tabular-nums'] },
  footerClear: { color: theme.colors.positive },
  serviceCard: { marginTop: 12, borderRadius: 16, backgroundColor: theme.colors.surface, padding: 16, gap: 12 },
  serviceTop: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  modeRow: { flexDirection: 'row', gap: 8 },
  modePill: { flex: 1, minHeight: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.08)' },
  modePillOn: { borderColor: theme.colors.accent, backgroundColor: theme.colors.accentSubtle },
  modeText: { color: theme.colors.textPrimary, fontSize: 12, fontWeight: '700' },
  modeTextOn: { color: theme.colors.accent },
  breakdownLine: { color: theme.colors.textSecondary, fontSize: 15, fontVariant: ['tabular-nums'] },
  breakdownTotal: { color: theme.colors.textPrimary, fontSize: 17, fontWeight: '700', fontVariant: ['tabular-nums'] },
  footerValueAccent: { color: theme.colors.accent, fontSize: 18, fontWeight: '700', fontVariant: ['tabular-nums'] },
  footerMeta: { color: theme.colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] },
  sheetScrim: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: theme.colors.scrim, justifyContent: 'flex-end' },
  sheet: { backgroundColor: theme.colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 16, gap: 12 },
  sheetTitle: { color: theme.colors.textPrimary, fontSize: 18, fontWeight: '700' },
  input: {
    minHeight: 48,
    borderRadius: 12,
    paddingHorizontal: 12,
    color: theme.colors.textPrimary,
    backgroundColor: theme.colors.surfaceElevated,
    fontSize: 16,
  },
  sheetActions: { flexDirection: 'row', gap: 12 },
  sheetSecondary: { flex: 1, minHeight: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.08)' },
  sheetSecondaryText: { color: theme.colors.textPrimary, fontSize: 16, fontWeight: '600' },
  sheetPrimary: { flex: 1, minHeight: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.accent },
  sheetPrimaryText: { color: theme.colors.accentText, fontSize: 16, fontWeight: '700' },
});
