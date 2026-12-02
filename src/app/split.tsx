import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewInstance, type TextInputInstance } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { NightScreen } from '@/components/night-screen';
import { theme } from '@/theme/theme';
import { mediumHaptic, successHaptic, tickHaptic } from '@/lib/haptics';
import { useSplitRealtime } from '@/hooks/useSplitRealtime';
import { billShareService } from '@/services/BillShareService';
import { groupService, type GroupMemberProfile } from '@/services/GroupService';
import { receiptService } from '@/services/ReceiptService';
import type { BillItemClaim, Item, Receipt } from '@/types/database.types';
import { claimScreenMessage, createClaimIdempotencyKey } from '@/utils/claimOutcome';
import { mapErrorToUserMessage } from '@/utils/errorMapper';
import { TICKS_PER_UNIT, ticksForFraction } from '@/utils/ledgerMath';
import { allocateByItems, extrasMinor, formatPence, toMinorUnits } from '@/utils/money';
import { canSettleBill, type ServiceAssignment } from '@/utils/receiptLedger';
import { participantShareLabel } from '@/utils/receiptViewModel';
import { footerCanSettle, participantSharePaid, splitFooterCta, splitParticipantTotals } from '@/utils/splitFooter';
import { itemLinePence, itemSplitMode, itemTotalTicks, remainingCapacityLabel, unitCountForTicks } from '@/utils/splitAssignment';
import { defaultServicePartySize, hamiltonSeatShares, resolveStoredServiceMode, type TableSeat } from '@/utils/tableService';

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

function markedShareTotal(
  marks: Record<string, number>,
  rows: readonly BillItemClaim[],
  key: string,
  totalMinor: number,
): number | null {
  if (Object.prototype.hasOwnProperty.call(marks, key)) return marks[key] ?? null;
  const mine = rows.filter((claim) => claimKey(claim) === key);
  if (mine.length === 0 || mine.some((claim) => claim.status !== 'paid') || totalMinor <= 0) return null;
  return totalMinor;
}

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
  const [footerHeight, setFooterHeight] = useState(240);
  const [serviceMode, setServiceMode] = useState<ServiceAssignment>('proportional');
  const [servicePartySize, setServicePartySize] = useState<number | null>(null);
  const [serviceClaimKey, setServiceClaimKey] = useState<string | null>(null);
  const [shareToken, setShareToken] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [paidAtTotal, setPaidAtTotal] = useState<Record<string, number>>({});
  const [settling, setSettling] = useState(false);
  const lock = useRef<string | null>(null);
  const settleLock = useRef(false);
  const listRef = useRef<ScrollViewInstance>(null);
  const nameInput = useRef<TextInputInstance>(null);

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
      const storedMode = resolveStoredServiceMode(data.receipt.service_assignment, data.receipt.service_party_size);
      const servicePence = data.receipt.service_charge_pence ?? toMinorUnits(Number(data.receipt.service_charge || 0));
      const guestCount = new Set(liveClaims.flatMap((claim) => claim.guest_session_id ? [claim.guest_session_id] : [])).size;
      const partyDefault = defaultServicePartySize(data.receipt.table_headcount, Math.max(1, 1 + guestCount));
      if (data.receipt.service_assignment == null && data.receipt.service_party_size == null && servicePence > 0) {
        setServiceMode('table');
        setServicePartySize(partyDefault);
        void receiptService.updateSplitSettings(data.receipt.id, {
          tableHeadcount: data.receipt.table_headcount ?? null,
          serviceSplitMode: 'table',
          servicePartySize: partyDefault,
          serviceClaimKey: null,
        }).then(() => {
          setReceipt((current) => current ? {
            ...current,
            service_assignment: 'equal',
            service_split_mode: 'equal',
            service_party_size: partyDefault,
            service_claim_key: null,
          } : current);
        }).catch(() => undefined);
      } else {
        setServiceMode(storedMode === 'equal' ? 'table' : storedMode);
        setServicePartySize(data.receipt.service_party_size ?? (storedMode === 'equal' ? partyDefault : null));
      }
      setServiceClaimKey(data.receipt.service_claim_key ?? null);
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
      const share = await billShareService.getShareStatus(receiptId).catch(() => null);
      setShareToken(share?.shareEnabled ? share.shareToken : null);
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

  useSplitRealtime(shareToken, () => {
    void load();
  }, receiptId);

  const people = useMemo(() => buildPeople(me, members, guests), [guests, me, members]);
  const selected = people.find((person) => person.key === selectedKey) ?? people[0] ?? null;
  const partySize = servicePartySize ?? defaultServicePartySize(receipt?.table_headcount, Math.max(1, people.length));
  const tableActive = serviceMode === 'table' || serviceMode === 'equal';
  const ledger = useMemo(() => {
    const serviceMinor = receipt
      ? (receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0)))
      : 0;
    const itemTotalMinor = items.reduce((sum, item) => (
      itemSplitMode(item) === 'complimentary' ? sum : sum + itemLinePence(item)
    ), 0);
    const mode = serviceMode === 'equal' ? 'table' : serviceMode;
    return splitParticipantTotals({
      participantKeys: people.map((person) => person.key),
      claims: claims.map((claim) => ({
        participantKey: claimKey(claim),
        allocatedPence: claim.allocated_pence,
      })),
      itemTotalMinor,
      serviceMinor,
      serviceMode: mode,
      serviceClaimKey,
      servicePartySize: partySize,
      serviceSeats: people.map((person) => serviceSeat(person)),
    });
  }, [claims, items, partySize, people, receipt, serviceClaimKey, serviceMode]);
  const settled = Boolean(receipt?.settled_at) || receipt?.status === 'settled';
  const cta = useMemo(() => splitFooterCta({
    unassignedMinor: ledger.unassignedMinor,
    settled,
    selectedKey: selected?.key ?? null,
    participants: people.map((person) => {
      const totalMinor = ledger.totals[person.key]?.totalMinor ?? 0;
      return {
        key: person.key,
        name: person.name,
        isYou: person.isYou,
        totalMinor,
        paid: participantSharePaid({
          totalMinor,
          markedTotalMinor: markedShareTotal(paidAtTotal, claims, person.key, totalMinor),
          isPayer: Boolean(paidById) && (person.userId === paidById || person.key === paidById),
        }),
      };
    }),
  }), [claims, ledger, paidAtTotal, paidById, people, selected?.key, settled]);

  useEffect(() => {
    if (!adding) return;
    const timer = setTimeout(() => nameInput.current?.focus(), 250);
    return () => clearTimeout(timer);
  }, [adding]);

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

  function cancelAdd() {
    Keyboard.dismiss();
    setDraftName('');
    setAdding(false);
  }

  function addGuest() {
    const name = draftName.trim();
    if (!name || !receipt) {
      nameInput.current?.focus();
      return;
    }
    const guest = { guestSessionId: createClaimIdempotencyKey(), name };
    Keyboard.dismiss();
    setGuests((current) => [...current, guest]);
    setSelectedKey(`guest:${guest.guestSessionId}`);
    setDraftName('');
    setAdding(false);
    tickHaptic();
    void receiptService.ensureShareGuest(receipt.id, guest.guestSessionId, name).catch(() => {
      setNotice(`${name} is on this phone. The shared link will update when you claim an item.`);
    });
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

  const bill = receipt;
  const printedMinor = bill.grand_total_pence ?? toMinorUnits(Number(bill.total_amount || 0));

  function saveService(next: ServiceAssignment, party: number | null, claimKey: string | null) {
    const resolved = next === 'equal' ? 'table' : next;
    setServiceMode(resolved);
    setServicePartySize(resolved === 'table' ? party : null);
    setServiceClaimKey(resolved === 'claim' ? claimKey : null);
    void receiptService.updateSplitSettings(bill.id, {
      tableHeadcount: bill.table_headcount ?? null,
      serviceSplitMode: resolved,
      servicePartySize: resolved === 'table' ? party : null,
      serviceClaimKey: resolved === 'claim' ? claimKey : null,
    }).then(() => {
      setReceipt((current) => current ? {
        ...current,
        service_assignment: resolved === 'table' ? 'equal' : resolved,
        service_split_mode: resolved === 'table' ? 'equal' : 'proportional',
        service_party_size: resolved === 'table' ? party : null,
        service_claim_key: resolved === 'claim' ? claimKey : null,
      } : current);
    }).catch(() => setNotice('Could not save the service split.'));
  }
  const serviceMinor = receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0));
  const selectedShare = selected ? ledger.totals[selected.key] : null;
  const selectedItemsMinor = selectedShare?.itemsMinor ?? 0;
  const selectedServiceMinor = selectedShare?.serviceMinor ?? 0;
  const selectedTotal = selectedShare?.totalMinor ?? 0;
  const unassignedMinor = ledger.unassignedMinor;
  const totalLabel = moneyLabel(Number(receipt.total_amount || 0), receipt.currency_code || 'GBP');
  const shareLabel = selected ? participantShareLabel({ isCurrentUser: selected.isYou, name: selected.fullName }) : 'YOUR SHARE';
  const isGroup = Boolean(receipt.group_id);

  function sharePaid(person: Participant, totalMinor: number) {
    return participantSharePaid({
      totalMinor,
      markedTotalMinor: markedShareTotal(paidAtTotal, claims, person.key, totalMinor),
      isPayer: Boolean(paidById) && (person.userId === paidById || person.key === paidById),
    });
  }

  function goHome() {
    try {
      router.dismissAll();
    } catch {
      // Already at the root of the stack.
    }
    router.replace('/(tabs)');
  }

  async function settleBill() {
    if (settleLock.current || settling) return;
    const assignedMinor = people.reduce((sum, person) => sum + (ledger.totals[person.key]?.totalMinor ?? 0), 0);
    const participants = people.map((person) => {
      const owed = ledger.totals[person.key]?.totalMinor ?? 0;
      const paid = sharePaid(person, owed);
      return { owedMinor: owed, paidMinor: paid ? owed : 0 };
    });
    const gate = canSettleBill({
      printedTotalMinor: assignedMinor + ledger.unassignedMinor,
      assignedMinor,
      participants,
    });
    if (ledger.unassignedMinor !== 0 || !gate.ok || !footerCanSettle(cta, ledger.unassignedMinor)) {
      setNotice(
        ledger.unassignedMinor !== 0
          ? `Assign the remaining ${formatPence(ledger.unassignedMinor)} before you can settle.`
          : (gate.reason ?? 'Everyone needs to pay their exact share first.'),
      );
      return;
    }
    settleLock.current = true;
    setSettling(true);
    try {
      const updated = await receiptService.setReceiptSettled(bill.id, true);
      setReceipt((current) => (
        current
          ? { ...current, settled_at: updated.settled_at, settled_by: updated.settled_by, status: updated.status }
          : current
      ));
      successHaptic();
      const merchant = bill.merchant_name?.trim() || 'Bill';
      try {
        router.dismissAll();
      } catch {
        // Already at the root of the stack.
      }
      router.replace({
        pathname: '/(tabs)',
        params: {
          settledNotice: '1',
          settledMerchant: merchant,
          settledMinor: String(printedMinor),
        },
      });
    } catch (error) {
      setNotice(mapErrorToUserMessage(error, 'Could not settle this bill.'));
    } finally {
      settleLock.current = false;
      setSettling(false);
    }
  }

  function onFooterPress() {
    if (settling) return;
    if (cta.action === 'home') {
      tickHaptic();
      goHome();
      return;
    }
    if (cta.action === 'assign') {
      tickHaptic();
      setNotice(cta.hint ?? `Assign the remaining ${formatPence(ledger.unassignedMinor)} before you can settle.`);
      if (ledger.itemUnassignedMinor > 0) listRef.current?.scrollTo({ y: 0, animated: true });
      else listRef.current?.scrollToEnd({ animated: true });
      return;
    }
    if (cta.action === 'mark-paid' && cta.participantKey) {
      const key = cta.participantKey;
      const total = ledger.totals[key]?.totalMinor ?? 0;
      if (total <= 0 || paidAtTotal[key] === total) return;
      setPaidAtTotal((current) => ({ ...current, [key]: total }));
      mediumHaptic();
      return;
    }
    if (cta.action === 'settle') {
      mediumHaptic();
      void settleBill();
    }
  }

  return (
    <NightScreen>
      <ScreenHeader insetsTop={insets.top} title="Assign Items" total={totalLabel} onBack={goBack} />
      {notice ? (
        <View style={styles.notice}>
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      ) : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.peopleScroll} contentContainerStyle={styles.peopleRow}>
        {people.map((person) => {
          const active = person.key === selected?.key;
          const personTotal = ledger.totals[person.key]?.totalMinor ?? 0;
          const personMarked = personTotal > 0 && markedShareTotal(paidAtTotal, claims, person.key, personTotal) === personTotal;
          return (
            <Pressable
              key={person.key}
            accessibilityRole="button"
            accessibilityLabel={personMarked ? `${person.name}, ${formatPence(ledger.totals[person.key]?.totalMinor ?? 0)}, paid` : `${person.name}, ${formatPence(ledger.totals[person.key]?.totalMinor ?? 0)}`}
            accessibilityState={{ selected: active, disabled: false }}
            disabled={false}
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
                <Text style={[styles.personAmount, personMarked && styles.personPaid]}>{formatPence(ledger.totals[person.key]?.totalMinor ?? 0)}</Text>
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

      <ScrollView
        ref={listRef}
        style={styles.listScroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.list, { paddingBottom: footerHeight + 36 }]}
      >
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
            <View style={[styles.tableSplit, tableActive && styles.tableSplitOn]}>
              <Text style={styles.tableSplitLabel}>Split between {partySize} people</Text>
              <View style={styles.tableStepper}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Fewer people"
                  accessibilityState={{ disabled: partySize <= 1 }}
                  disabled={partySize <= 1}
                  onPress={() => saveService('table', partySize - 1, null)}
                  style={[styles.step, partySize <= 1 && styles.controlOff]}
                >
                  <Text style={styles.stepText}>−</Text>
                </Pressable>
                <Text style={styles.tableCount}>{partySize}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="More people"
                  accessibilityState={{ disabled: partySize >= 50 }}
                  disabled={partySize >= 50}
                  onPress={() => saveService('table', partySize + 1, null)}
                  style={[styles.step, partySize >= 50 && styles.controlOff]}
                >
                  <Text style={styles.stepText}>+</Text>
                </Pressable>
              </View>
              <Text style={styles.tableHint}>{tableHint(serviceMinor, partySize)}</Text>
            </View>
            <View style={styles.modeRow}>
              {(['proportional', 'claim'] as const).map((mode) => {
                const selectedMode = serviceMode === mode;
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    accessibilityState={{ selected: selectedMode }}
                    onPress={() => {
                      const claimKey = mode === 'claim' ? (selected?.key ?? serviceClaimKey) : null;
                      saveService(mode, null, claimKey);
                    }}
                    style={[styles.modePill, selectedMode && styles.modePillOn]}
                  >
                    <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} style={[styles.modeText, selectedMode && styles.modeTextOn]}>
                      {mode === 'proportional' ? 'Proportional' : 'Claim'}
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
        <View style={styles.footerTotals}>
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
            <Text style={styles.footerValueAccent}>{formatPence(selectedTotal)}</Text>
          </Pressable>
        </View>
        {cta.hint ? <Text style={styles.footerHint}>{cta.hint}</Text> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={cta.label}
          accessibilityHint={cta.hint ?? undefined}
          accessibilityState={{ disabled: settling, busy: settling }}
          disabled={settling}
          onPress={onFooterPress}
          style={[styles.footerCta, settling && styles.footerCtaBusy]}
        >
          {settling ? (
            <ActivityIndicator color={theme.colors.accentText} />
          ) : (
            <Text style={styles.footerCtaText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{cta.label}</Text>
          )}
        </Pressable>
      </View>
      {shareOpen ? (
        <View style={styles.sheetScrim}>
          <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
            <Text style={styles.sheetTitle}>{shareLabel}</Text>
            <Text style={styles.breakdownLine}>{`Items ${formatPence(selectedItemsMinor)}`}</Text>
            <Text style={styles.breakdownLine}>{`Service ${formatPence(selectedServiceMinor)}`}</Text>
            <Text style={styles.breakdownTotal}>{`Total ${formatPence(selectedTotal)}`}</Text>
            <Pressable accessibilityRole="button" onPress={() => setShareOpen(false)} style={styles.sheetPrimary}>
              <Text style={styles.sheetPrimaryText}>Close</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <Modal visible={adding} animationType="fade" transparent statusBarTranslucent onRequestClose={cancelAdd}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top : 0}
          style={styles.addModalFill}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            bounces={false}
            style={styles.addModalFill}
            contentContainerStyle={[styles.addModalScroll, { paddingTop: insets.top + 24 }]}
          >
            <View style={styles.addCard}>
              <Text style={styles.sheetTitle}>Add person</Text>
              <TextInput
                ref={nameInput}
                accessibilityLabel="Guest name"
                autoFocus
                returnKeyType="done"
                blurOnSubmit
                placeholder="Name"
                placeholderTextColor={theme.colors.textMuted}
                value={draftName}
                onChangeText={setDraftName}
                onSubmitEditing={addGuest}
                style={styles.input}
              />
              <View style={styles.sheetActions}>
                <Pressable accessibilityRole="button" onPress={cancelAdd} style={styles.sheetSecondary}>
                  <Text style={styles.sheetSecondaryText}>Cancel</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={addGuest} style={styles.sheetPrimary}>
                  <Text style={styles.sheetPrimaryText}>Add</Text>
                </Pressable>
              </View>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Dismiss add person" onPress={cancelAdd} style={styles.addModalDismiss} />
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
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
  const releaseDisabled = busy || mineTicks <= 0;
  const claimOneDisabled = busy || remaining < TICKS_PER_UNIT;
  const claimDisabled = busy || (mineTicks === 0 && remaining <= 0);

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
        <View style={styles.singleRow}>
          <View style={styles.stepper}>
            <Pressable accessibilityRole="button" accessibilityLabel="Release one" accessibilityState={{ disabled: releaseDisabled }} disabled={releaseDisabled} onPress={onRelease} style={[styles.step, releaseDisabled && styles.controlOff]}>
              <Text style={styles.stepText}>−</Text>
            </Pressable>
            <Text style={styles.stepCount}>{unitCountForTicks(mineTicks)}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Claim one"
              accessibilityState={{ disabled: claimOneDisabled }}
              disabled={claimOneDisabled}
              onPress={() => onClaim(TICKS_PER_UNIT)}
              style={[styles.step, claimOneDisabled && styles.controlOff]}
            >
              <Text style={styles.stepText}>+</Text>
            </Pressable>
          </View>
          {([2, 3, 4] as const).map((parts) => {
            const ticks = ticksForFraction(1, parts);
            const splitDisabled = busy || remaining < ticks;
            return (
              <Pressable
                key={parts}
                accessibilityRole="button"
                accessibilityLabel={`Claim 1 of ${parts} of a unit`}
                accessibilityState={{ disabled: splitDisabled }}
                disabled={splitDisabled}
                onPress={() => onClaim(ticks)}
                style={[styles.splitChip, splitDisabled && styles.controlOff]}
              >
                <Text style={styles.splitChipText}>{`1/${parts}`}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {mode === 'single' && selected ? (
        <View style={styles.singleRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={mineTicks > 0 ? 'Release claim' : 'Claim item'}
            accessibilityState={{ disabled: claimDisabled }}
            disabled={claimDisabled}
            onPress={() => (mineTicks > 0 ? onRelease() : onClaim(Math.min(remaining, TICKS_PER_UNIT)))}
            style={[styles.claimButton, claimDisabled && styles.controlOff]}
          >
            <Text style={styles.claimButtonText}>{mineTicks > 0 ? 'Release' : 'Claim'}</Text>
          </Pressable>
          {([2, 3, 4] as const).map((parts) => {
            const ticks = ticksForFraction(1, parts);
            const splitDisabled = busy || remaining < ticks;
            return (
              <Pressable
                key={parts}
                accessibilityRole="button"
                accessibilityLabel={`Split 1 of ${parts}`}
                accessibilityState={{ disabled: splitDisabled }}
                disabled={splitDisabled}
                onPress={() => onClaim(ticks)}
                style={[styles.splitChip, splitDisabled && styles.controlOff]}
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

function hostPillName(fullName: string): string {
  const first = fullName.trim().split(/\s+/).filter(Boolean)[0];
  if (!first || first.toLowerCase() === 'you') return 'You';
  return first;
}

function serviceSeat(person: Participant): TableSeat {
  return {
    id: person.key,
    isHost: person.isYou,
    name: person.fullName,
    tieBreak: person.guestSessionId ?? person.userId ?? person.key,
  };
}

function tableHint(serviceMinor: number, partySize: number): string {
  const shares = hamiltonSeatShares(serviceMinor, partySize);
  const low = Math.min(...shares);
  const high = Math.max(...shares);
  const each = low === high ? formatPence(low) : `${formatPence(low)}–${formatPence(high)}`;
  return `1 of ${partySize} · ${each} each`;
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
      name: hostPillName(me.displayName),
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
  peopleScroll: { flexGrow: 0, flexShrink: 0 },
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
  personPaid: { color: theme.colors.positive },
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
  listScroll: { flex: 1 },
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
  controlOff: { opacity: 0.35 },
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
    zIndex: 2,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
    backgroundColor: theme.colors.canvas,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.08)',
  },
  footerTotals: { flexDirection: 'row', gap: 12 },
  footerCol: { flex: 1, gap: 2 },
  footerHint: { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 18 },
  footerCta: {
    minHeight: 48,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.accent,
    paddingHorizontal: 16,
  },
  footerCtaBusy: { opacity: 0.7 },
  footerCtaText: { color: theme.colors.accentText, fontSize: 16, fontWeight: '700' },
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
  tableSplit: {
    borderRadius: 14,
    padding: 12,
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  tableSplitOn: { borderColor: theme.colors.accent, backgroundColor: theme.colors.accentSubtle },
  tableSplitLabel: { color: theme.colors.textPrimary, fontSize: 14, fontWeight: '700' },
  tableStepper: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  tableCount: { minWidth: 28, textAlign: 'center', color: theme.colors.textPrimary, fontSize: 20, fontWeight: '700', fontVariant: ['tabular-nums'] },
  tableHint: { color: theme.colors.textSecondary, fontSize: 13, fontVariant: ['tabular-nums'] },
  breakdownLine: { color: theme.colors.textSecondary, fontSize: 15, fontVariant: ['tabular-nums'] },
  breakdownTotal: { color: theme.colors.textPrimary, fontSize: 17, fontWeight: '700', fontVariant: ['tabular-nums'] },
  footerValueAccent: { color: theme.colors.accent, fontSize: 18, fontWeight: '700', fontVariant: ['tabular-nums'] },
  footerMeta: { color: theme.colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] },
  sheetScrim: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: theme.colors.scrim, justifyContent: 'flex-end', zIndex: 3 },
  addModalFill: { flex: 1, backgroundColor: theme.colors.scrim },
  addModalScroll: { flexGrow: 1, paddingHorizontal: 20, paddingBottom: 24 },
  addModalDismiss: { flexGrow: 1, minHeight: 48 },
  addCard: {
    backgroundColor: theme.colors.surface,
    borderRadius: 20,
    padding: 16,
    gap: 12,
  },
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
