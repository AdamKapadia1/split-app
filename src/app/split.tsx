import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewInstance, type TextInputInstance } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { NightScreen } from '@/components/night-screen';
import { theme } from '@/theme/theme';
import { mediumHaptic, pulseHaptic, successHaptic, tickHaptic } from '@/lib/haptics';
import { useSplitRealtime } from '@/hooks/useSplitRealtime';
import { billShareService } from '@/services/BillShareService';
import { groupService, type GroupMemberProfile } from '@/services/GroupService';
import { receiptService } from '@/services/ReceiptService';
import type { BillItemClaim, Item, Receipt } from '@/types/database.types';
import { claimScreenMessage, createClaimIdempotencyKey } from '@/utils/claimOutcome';
import { mapErrorToUserMessage } from '@/utils/errorMapper';
import { itemControlModel, nextExpandedSplitItem, serviceControlModel } from '@/utils/compactSplitControls';
import { TICKS_PER_UNIT, ticksForFraction } from '@/utils/ledgerMath';
import { formatPence, toMinorUnits } from '@/utils/money';
import { canSettleBill, type ServiceAssignment } from '@/utils/receiptLedger';
import { canPersistReceiptSplits, groupSplitSaveRows, sharesFromCanonicalLedger } from '@/utils/receiptSplitSave';
import { participantShareLabel } from '@/utils/receiptViewModel';
import { resolvedLineTotalCents } from '@/utils/receiptSettlementState';
import { bannerForHostAction, homeBannerParams } from '@/utils/homeBanner';
import { assignItemsBalanceCopy, assignItemsFooterPence, canonicalUnassignedPence, footerCanSettle, participantSharePaid, splitFooterCta, splitParticipantTotals } from '@/utils/splitFooter';
import { itemLinePence, itemSplitMode, itemTotalTicks, remainingCapacityLabel, unitStepperLabel } from '@/utils/splitAssignment';
import { claimGuestsFromClaims, mergeSplitRoster, serviceSeatFor, type ShareSeat, type SplitPerson } from '@/utils/splitRoster';
import { equalServiceEachLabel, equalSplitWayCount, initialServiceSelection, tablePartySizeOnSelect } from '@/utils/tableService';
import { takeFreshLedgerSummary, type CanonicalLedgerSummary } from '@/utils/canonicalLedger';

const COLORS = [theme.colors.accent, '#C084FC', '#22D3EE', theme.colors.positive, '#F472B6', theme.colors.warning];

type Participant = SplitPerson;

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

function moneyLabel(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(amount);
  } catch {
    return formatPence(toMinorUnits(amount));
  }
}

function claimKey(claim: BillItemClaim): string {
  if (claim.guest_session_id) return `guest:${claim.guest_session_id}`;
  return claim.claimant_user_id ?? claim.id;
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
  const [sharePeople, setSharePeople] = useState<ShareSeat[]>([]);
  const [me, setMe] = useState<{ userId: string; displayName: string } | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [paidById, setPaidById] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingItemId, setPendingItemId] = useState<string | null>(null);
  const [expandedSplitItemId, setExpandedSplitItemId] = useState<string | null>(null);
  const [serverSummary, setServerSummary] = useState<CanonicalLedgerSummary | null>(null);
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
  const summaryRequestSeqRef = useRef(0);
  const listRef = useRef<ScrollViewInstance>(null);
  const nameInput = useRef<TextInputInstance>(null);

  const refreshServerSummary = useCallback(async () => {
    if (!receiptId) return null;
    const requestSeq = summaryRequestSeqRef.current + 1;
    summaryRequestSeqRef.current = requestSeq;
    const summary = await receiptService.fetchLedgerSummary(receiptId);
    setServerSummary((previous) => takeFreshLedgerSummary(
      previous,
      summary,
      requestSeq,
      summaryRequestSeqRef.current,
    ));
    return summary;
  }, [receiptId]);

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const applyClaims = useCallback((next: BillItemClaim[], source: Item[]) => {
    const sums = new Map<string, number>();
    for (const claim of next) sums.set(claim.bill_item_id, (sums.get(claim.bill_item_id) ?? 0) + claim.claimed_ticks);
    setClaims(next);
    setItems(source.map((item) => ({ ...item, claimed_ticks: sums.get(item.id) ?? 0 })));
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
        setSharePeople([]);
        return;
      }
      setReceipt(data.receipt);
      const selection = initialServiceSelection({
        serviceAssignment: data.receipt.service_assignment ?? null,
        servicePartySize: data.receipt.service_party_size ?? null,
        serviceSplitMode: data.receipt.service_split_mode ?? null,
        tableHeadcount: data.receipt.table_headcount ?? null,
      });
      setServiceMode(selection.mode);
      setServicePartySize(selection.partySize);
      setServiceClaimKey(data.receipt.service_claim_key ?? null);
      const shareRows = await receiptService.listShareParticipants(receiptId).catch(() => [] as ShareSeat[]);
      setSharePeople(shareRows);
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
      await refreshServerSummary();
      setSelectedKey((current) => current ?? meResult?.userId ?? null);
    } catch {
      setNotice('Could not load this bill.');
    } finally {
      setLoading(false);
    }
  }, [applyClaims, receiptId, refreshServerSummary]);

  useFocusEffect(useCallback(() => {
    void load();
  }, [load]));

  useSplitRealtime(shareToken, () => {
    void load();
  }, receiptId);

  const claimGuests = useMemo(() => claimGuestsFromClaims(claims), [claims]);
  const people = useMemo(() => mergeSplitRoster({
    me,
    members,
    claimGuests,
    localGuests: guests,
    shareParticipants: sharePeople,
    colors: COLORS,
  }), [claimGuests, guests, me, members, sharePeople]);
  const selected = people.find((person) => person.key === selectedKey) ?? people[0] ?? null;
  const displayedParty = serviceMode === 'table'
    ? (servicePartySize ?? tablePartySizeOnSelect(people.length))
    : tablePartySizeOnSelect(people.length);
  const splitWayCount = serviceMode === 'table'
    ? displayedParty
    : equalSplitWayCount(servicePartySize, receipt?.table_headcount, people.length);
  const serviceSeats = useMemo(
    () => people.map((person) => serviceSeatFor(person, receipt?.host_id ?? null)),
    [people, receipt?.host_id],
  );
  const ledger = useMemo(() => {
    const serviceMinor = receipt
      ? (receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0)))
      : 0;
    const itemTotalMinor = items.reduce((sum, item) => (
      itemSplitMode(item) === 'complimentary' ? sum : sum + itemLinePence(item)
    ), 0);
    return splitParticipantTotals({
      participantKeys: people.map((person) => person.key),
      claims: claims.map((claim) => ({
        participantKey: claimKey(claim),
        allocatedPence: claim.allocated_pence,
      })),
      itemTotalMinor,
      serviceMinor,
      serviceMode,
      serviceClaimKey,
      servicePartySize: serviceMode === 'table' ? displayedParty : null,
      serviceSeats,
      equalIdentityKeys: people.map((person) => person.shareParticipantId ?? person.key),
    });
  }, [claims, displayedParty, items, people, receipt, serviceClaimKey, serviceMode, serviceSeats]);
  const settled = Boolean(receipt?.settled_at) || receipt?.status === 'settled';
  const assignMirror = useMemo(() => {
    const payerId = paidById ?? me?.userId ?? null;
    return assignItemsFooterPence({
      totalAmount: Number(receipt?.total_amount || 0),
      grandTotalPence: receipt?.grand_total_pence,
      claimableSubtotalPence: receipt?.claimable_subtotal_pence,
      serviceChargePence: receipt ? (receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0))) : 0,
      taxPence: receipt ? toMinorUnits(Number(receipt.tax_amount || 0)) : 0,
      tipPence: receipt ? toMinorUnits(Number(receipt.tip_amount || 0)) : 0,
      discountPence: receipt?.discount_pence ?? 0,
      payerId,
      serverUnclaimedPence: canonicalUnassignedPence(serverSummary?.unclaimedTotalPence, ledger.unassignedMinor),
      localUnassignedPence: ledger.unassignedMinor,
      items: items.map((item) => ({
        lineTotalCents: resolvedLineTotalCents(item.line_total_pence, Number(item.price) || 0, Number(item.quantity) || 1),
        totalTicks: itemTotalTicks(item),
        complimentary: itemSplitMode(item) === 'complimentary',
        claims: claims.flatMap((claim) => {
          if (claim.bill_item_id !== item.id) return [];
          const isHost = Boolean(payerId) && (claim.claimant_user_id === payerId || claimKey(claim) === payerId);
          const status: 'paid' | 'claimed' = claim.status === 'paid' || isHost ? 'paid' : 'claimed';
          return [{
            participantId: claimKey(claim),
            isHost,
            ticks: claim.claimed_ticks,
            status,
          }];
        }),
      })),
    });
  }, [claims, items, ledger.unassignedMinor, me?.userId, paidById, receipt, serverSummary?.unclaimedTotalPence]);
  const unassignedMinor = assignMirror.unassignedPence;
  const balanceCopy = assignItemsBalanceCopy(unassignedMinor);
  const cta = useMemo(() => splitFooterCta({
    unassignedMinor,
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
  }), [claims, ledger, paidAtTotal, paidById, people, selected?.key, settled, unassignedMinor]);

  useEffect(() => {
    if (!adding) return;
    const timer = setTimeout(() => nameInput.current?.focus(), 250);
    return () => clearTimeout(timer);
  }, [adding]);

  async function refreshClaims(source = items) {
    if (!receiptId || !receipt) return;
    const summaryPromise = refreshServerSummary();
    const liveClaims = await receiptService.listBillItemClaims(receiptId);
    applyClaims(liveClaims, source);
    const summary = await summaryPromise;
    if (!receipt.group_id || !paidById) return;
    if (!canPersistReceiptSplits({
      callerUserId: me?.userId,
      receiptHostId: receipt.host_id,
      receiptPaidBy: receipt.paid_by,
    })) return;
    const memberIds = people.flatMap((person) => (person.userId ? [person.userId] : []));
    if (memberIds.length === 0) return;
    const shares = summary
      ? sharesFromCanonicalLedger({ summary, memberIds, claims: liveClaims })
      : (() => {
          const fallback = splitParticipantTotals({
            participantKeys: memberIds,
            claims: liveClaims.flatMap((claim) => (
              claim.claimant_user_id && !claim.guest_session_id
                ? [{ participantKey: claim.claimant_user_id, allocatedPence: claim.allocated_pence }]
                : []
            )),
            itemTotalMinor: 0,
            serviceMinor: receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0)),
            serviceMode,
            serviceClaimKey,
            servicePartySize: serviceMode === 'equal' || serviceMode === 'table' ? splitWayCount : null,
            serviceSeats,
          });
          return Object.fromEntries(memberIds.map((userId) => [userId, fallback.totals[userId]?.totalMinor ?? 0]));
        })();
    try {
      await receiptService.saveReceiptSplits(
        receipt.id,
        paidById,
        groupSplitSaveRows({ memberIds, shares, claims: liveClaims }),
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
    void receiptService.ensureShareGuest(receipt.id, guest.guestSessionId, name).then(async () => {
      const rows = await receiptService.listShareParticipants(receipt.id);
      setSharePeople(rows);
    }).catch(() => {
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
  const printedMinor = assignMirror.billTotalPence;

  function saveService(next: ServiceAssignment, party: number | null, claimKey: string | null) {
    const equalSplit = next === 'table' || next === 'equal';
    const syncedParty = equalSplit ? party : null;
    const syncedHeadcount = equalSplit && party != null ? party : bill.table_headcount ?? null;
    setServiceMode(next);
    setServicePartySize(syncedParty);
    setServiceClaimKey(next === 'claim' ? claimKey : null);
    void receiptService.updateSplitSettings(bill.id, {
      tableHeadcount: syncedHeadcount,
      serviceSplitMode: next,
      servicePartySize: syncedParty,
      serviceClaimKey: next === 'claim' ? claimKey : null,
    }).then(async () => {
      setReceipt((current) => current ? {
        ...current,
        table_headcount: syncedHeadcount,
        service_assignment: next === 'table' ? 'equal' : next,
        service_split_mode: next === 'table' || next === 'equal' ? 'equal' : 'proportional',
        service_party_size: syncedParty,
        service_claim_key: next === 'claim' ? claimKey : null,
      } : current);
      await refreshServerSummary();
    }).catch(() => setNotice('Could not save the service split.'));
  }

  function stepTable(delta: number) {
    if (serviceMode !== 'table') {
      const base = serviceMode === 'equal'
        ? Math.min(50, Math.max(2, splitWayCount + delta))
        : tablePartySizeOnSelect(people.length);
      saveService('table', base, null);
      return;
    }
    const next = Math.min(50, Math.max(1, splitWayCount + delta));
    saveService('table', next, null);
  }
  const serviceMinor = receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0));
  const serviceIsEqual = serviceMode === 'equal' || serviceMode === 'table';
  const serviceControls = serviceControlModel(serviceMinor, serviceIsEqual ? 'equal' : 'proportional');
  const selectedShare = selected ? ledger.totals[selected.key] : null;
  const selectedItemsMinor = summaryAmount(serverSummary, selected, 'items') ?? selectedShare?.itemsMinor ?? 0;
  const selectedServiceMinor = summaryAmount(serverSummary, selected, 'service') ?? selectedShare?.serviceMinor ?? 0;
  const selectedTotal = summaryAmount(serverSummary, selected, 'total') ?? selectedShare?.totalMinor ?? 0;
  const totalLabel = moneyLabel(assignMirror.billTotalPence / 100, receipt.currency_code || 'GBP');
  const assignBalance = cta.action === 'assign';
  const bannerText = assignBalance ? balanceCopy.banner : cta.hint;
  const ctaLabel = assignBalance ? balanceCopy.ctaLabel : cta.label;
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
    const banner = bannerForHostAction({
      action: 'save',
      merchant: bill.merchant_name?.trim() || 'Bill',
      receiptId: bill.id,
      totalPence: printedMinor,
      remainingPence: unassignedMinor,
      unclaimedPence: unassignedMinor,
      isSettled: false,
      hostSharePence: 0,
    });
    router.replace({
      pathname: '/(tabs)',
      params: homeBannerParams(banner?.kind === 'settled' ? null : banner),
    });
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
    if (unassignedMinor !== 0 || !gate.ok || !footerCanSettle(cta, unassignedMinor)) {
      setNotice(
        unassignedMinor !== 0
          ? balanceCopy.banner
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
      const hostPerson = people.find((person) => person.isYou);
      const hostSharePence = hostPerson ? (ledger.totals[hostPerson.key]?.totalMinor ?? 0) : 0;
      const banner = bannerForHostAction({
        action: 'settle',
        merchant,
        receiptId: bill.id,
        totalPence: printedMinor,
        remainingPence: unassignedMinor,
        unclaimedPence: unassignedMinor,
        isSettled: gate.ok && unassignedMinor === 0 && printedMinor > 0,
        hostSharePence,
      });
      try {
        router.dismissAll();
      } catch {
        // Already at the root of the stack.
      }
      router.replace({
        pathname: '/(tabs)',
        params: homeBannerParams(banner?.kind === 'settled' ? banner : null),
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
      setNotice(balanceCopy.banner);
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
          const personTotal = summaryAmount(serverSummary, person, 'total') ?? ledger.totals[person.key]?.totalMinor ?? 0;
          const personMarked = personTotal > 0 && markedShareTotal(paidAtTotal, claims, person.key, personTotal) === personTotal;
          return (
            <Pressable
              key={person.key}
            accessibilityRole="button"
            accessibilityLabel={personMarked ? `${person.name}, ${formatPence(personTotal)}, paid` : `${person.name}, ${formatPence(personTotal)}`}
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
                <Text style={[styles.personAmount, personMarked && styles.personPaid]}>{formatPence(personTotal)}</Text>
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
              expanded={expandedSplitItemId === item.id}
              onToggleSplit={() => setExpandedSplitItemId((current) => nextExpandedSplitItem(current, item.id))}
              onClaim={(ticks) => {
                pulseHaptic();
                void claimTicks(item, ticks);
              }}
              onRelease={() => {
                pulseHaptic();
                void releaseLatest(item);
              }}
            />
          ))}
        </View>
        {serviceControls.visible ? (
          <View style={styles.serviceCard}>
            <View style={styles.serviceTop}>
              <View style={styles.serviceCopy}>
                <Text style={styles.itemName}>Service charge</Text>
                <Text style={styles.serviceSubtitle}>
                  {serviceControls.subtitle === 'Equal'
                    ? `Split ${splitWayCount} ways · ${equalServiceEachLabel(serviceMinor, splitWayCount)}`
                    : 'Proportional'}
                </Text>
              </View>
              <View style={styles.serviceActions}>
                <View style={styles.segment}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: !serviceIsEqual }}
                    onPress={() => saveService('proportional', null, null)}
                    style={[styles.segmentItem, !serviceIsEqual && styles.segmentOn]}
                  >
                    <Text style={[styles.segmentText, !serviceIsEqual && styles.segmentTextOn]}>Prop</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: serviceIsEqual }}
                    onPress={() => saveService('table', Math.max(2, serviceIsEqual ? splitWayCount : displayedParty), null)}
                    style={[styles.segmentItem, serviceIsEqual && styles.segmentOn]}
                  >
                    <Text style={[styles.segmentText, serviceIsEqual && styles.segmentTextOn]}>Equal</Text>
                  </Pressable>
                </View>
                <Text style={styles.itemPrice}>{formatPence(serviceMinor)}</Text>
              </View>
            </View>
            {serviceControls.showHeadcountStepper ? (
              <View style={styles.serviceAdjust}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Fewer people"
                  accessibilityState={{ disabled: splitWayCount <= 2 }}
                  disabled={splitWayCount <= 2}
                  onPress={() => stepTable(-1)}
                  style={[styles.adjustStep, splitWayCount <= 2 && styles.controlOff]}
                >
                  <Text style={styles.adjustStepText}>−</Text>
                </Pressable>
                <Text style={styles.adjustCount}>{splitWayCount}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="More people"
                  accessibilityState={{ disabled: splitWayCount >= 50 }}
                  disabled={splitWayCount >= 50}
                  onPress={() => stepTable(1)}
                  style={[styles.adjustStep, splitWayCount >= 50 && styles.controlOff]}
                >
                  <Text style={styles.adjustStepText}>+</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>

      <View
        onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
        style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 8) }]}
      >
        <View style={styles.footerTotals}>
          <View style={styles.footerCol}>
            <Text style={styles.footerLabel}>Bill total</Text>
            <Text style={styles.footerValue}>{formatPence(printedMinor)}</Text>
          </View>
          <View style={styles.footerCol}>
            <Text style={styles.footerLabel}>Unassigned</Text>
            <Text style={[styles.footerValue, unassignedMinor === 0 && styles.footerClear]}>{balanceCopy.unassignedLabel}</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="Your share breakdown" onPress={() => setShareOpen(true)} style={styles.footerCol}>
            <Text style={styles.footerLabelAccent}>{shareLabel}</Text>
            <Text style={styles.footerValueAccent}>{formatPence(selectedTotal)}</Text>
          </Pressable>
        </View>
        {bannerText ? <Text style={styles.footerHint}>{bannerText}</Text> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={ctaLabel}
          accessibilityHint={bannerText ?? undefined}
          accessibilityState={{ disabled: settling, busy: settling }}
          disabled={settling}
          onPress={onFooterPress}
          style={[styles.footerCta, settling && styles.footerCtaBusy]}
        >
          {settling ? (
            <ActivityIndicator color={theme.colors.accentText} />
          ) : (
            <Text style={styles.footerCtaText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{ctaLabel}</Text>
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
          keyboardVerticalOffset={0}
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
  expanded,
  onToggleSplit,
  onClaim,
  onRelease,
}: {
  item: Item;
  claims: BillItemClaim[];
  selected: Participant | null;
  pending: boolean;
  showDivider: boolean;
  expanded: boolean;
  onToggleSplit: () => void;
  onClaim: (ticks: number) => void;
  onRelease: () => void;
}) {
  const mode = itemSplitMode(item);
  const controls = itemControlModel({ splitMode: mode, quantity: item.quantity, expanded });
  const totalTicks = itemTotalTicks(item);
  const claimedTicks = Math.max(0, item.claimed_ticks ?? 0);
  const mine = selected ? claims.filter((claim) => claim.bill_item_id === item.id && claimKey(claim) === selected.key) : [];
  const mineTicks = mine.reduce((sum, claim) => sum + claim.claimed_ticks, 0);
  const remaining = Math.max(0, totalTicks - claimedTicks);
  const names = claimantNames(claims, item.id);
  const status = compactStatus(mode, totalTicks, claimedTicks, item.quantity, names);
  const busy = pending;
  const releaseDisabled = busy || mineTicks <= 0;
  const claimOneDisabled = busy || remaining < TICKS_PER_UNIT;
  const mineActive = mineTicks > 0;

  function onRow() {
    if (!selected || busy || controls.kind === 'complimentary') return;
    if (controls.kind === 'units') {
      if (mineTicks > 0) onRelease();
      else if (remaining >= TICKS_PER_UNIT) onClaim(TICKS_PER_UNIT);
      return;
    }
    if (mineTicks > 0) onRelease();
    else if (remaining > 0) onClaim(Math.min(remaining, TICKS_PER_UNIT));
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: mineActive, disabled: busy || !selected }}
      disabled={busy || !selected}
      onPress={onRow}
      style={[styles.row, showDivider && styles.rowDivider, mineActive && styles.rowMine]}
    >
      <View style={styles.rowTop}>
        <View style={styles.itemCopy}>
          <Text style={styles.itemName} numberOfLines={1} ellipsizeMode="tail">
            <Text style={styles.itemQty}>{item.quantity}× </Text>
            {item.display_name || item.original_name}
          </Text>
          {status || names.length > 1 ? (
            <View style={styles.metaLine}>
              {names.length > 1 ? names.slice(0, 4).map((name, index) => (
                <View key={`${name}-${index}`} style={[styles.miniAvatar, index > 0 && styles.miniOverlap]}>
                  <Text style={styles.miniAvatarText}>{initials(name)}</Text>
                </View>
              )) : status ? <Text style={styles.capacity} numberOfLines={1}>{status}</Text> : null}
            </View>
          ) : null}
        </View>
        <View style={styles.rowActions}>
          {controls.showStepper ? (
            <View style={styles.stepper}>
              <Pressable accessibilityRole="button" accessibilityLabel="Release one" accessibilityState={{ disabled: releaseDisabled }} disabled={releaseDisabled} onPress={onRelease} style={[styles.step, releaseDisabled && styles.controlOff]}>
                <Text style={styles.stepText}>−</Text>
              </Pressable>
              <Text style={styles.stepCount}>{unitStepperLabel(mineTicks)}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Claim one" accessibilityState={{ disabled: claimOneDisabled }} disabled={claimOneDisabled} onPress={() => onClaim(TICKS_PER_UNIT)} style={[styles.step, claimOneDisabled && styles.controlOff]}>
                <Text style={styles.stepText}>+</Text>
              </Pressable>
            </View>
          ) : null}
          {controls.showSplitToggle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? 'Hide split' : 'Split'}
              accessibilityState={{ expanded }}
              onPress={onToggleSplit}
              style={[styles.splitPill, expanded && styles.splitPillOn]}
            >
              <Text style={styles.splitPillText}>{expanded ? 'Hide' : 'Split'}</Text>
            </Pressable>
          ) : null}
          <Text style={styles.itemPrice}>{formatPence(itemLinePence(item))}</Text>
        </View>
      </View>
      {controls.showFractionChoices ? (
        <View style={styles.fractionStrip}>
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
                style={[styles.fractionChip, splitDisabled && styles.controlOff]}
              >
                <Text style={styles.fractionChipText}>{`1/${parts}`}</Text>
              </Pressable>
            );
          })}
          <Pressable accessibilityRole="button" accessibilityLabel="Clear split" disabled={busy || mineTicks <= 0} onPress={onRelease} style={[styles.fractionChip, (busy || mineTicks <= 0) && styles.controlOff]}>
            <Text style={styles.fractionChipText}>Clear</Text>
          </Pressable>
        </View>
      ) : null}
    </Pressable>
  );
}

function latestClaimant(claims: BillItemClaim[], itemId: string): string | null {
  const rows = claims.filter((claim) => claim.bill_item_id === itemId);
  return rows.length > 0 ? rows[rows.length - 1].claimant_display_name : null;
}

function claimantNames(claims: BillItemClaim[], itemId: string): string[] {
  const names: string[] = [];
  for (const claim of claims) {
    if (claim.bill_item_id !== itemId) continue;
    const name = claim.claimant_display_name.trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function compactStatus(mode: string, totalTicks: number, claimedTicks: number, quantity: number, names: string[]): string | null {
  if (mode === 'complimentary') return 'Complimentary';
  if (claimedTicks >= totalTicks && totalTicks > 0) return names[0] ?? latestClaimant([], '') ?? null;
  if (mode === 'units') {
    return remainingCapacityLabel({
      mode: 'units',
      totalTicks,
      claimedTicks,
      quantity,
      claimantName: names[0] ?? null,
    });
  }
  if (claimedTicks > 0) return names[0] ?? 'Split';
  return null;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
}

function summaryAmount(
  summary: CanonicalLedgerSummary | null,
  person: Participant | null,
  field: 'items' | 'service' | 'total',
): number | null {
  if (!summary || !person) return null;
  const match = summary.participants.find((entry) => (
    entry.id === person.shareParticipantId
    || entry.id === person.key
    || (person.userId != null && entry.userId === person.userId)
    || (person.guestSessionId != null && entry.guestSessionId === person.guestSessionId)
  ));
  if (!match) return null;
  if (field === 'items') return match.itemsPence;
  if (field === 'service') return match.servicePence - match.discountPence;
  return match.totalPence;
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
    height: 44,
    width: 148,
    borderRadius: 14,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.07)',
    backgroundColor: theme.colors.surface,
  },
  personOn: { borderColor: theme.colors.accent, backgroundColor: theme.colors.accentSubtle },
  initial: { width: 26, height: 26, borderRadius: 13, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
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
  row: { paddingHorizontal: 14, paddingVertical: 10, minHeight: 52, gap: 6 },
  rowMine: { backgroundColor: 'rgba(129, 140, 248, 0.08)' },
  rowDivider: { borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.07)' },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  itemCopy: { flex: 1, paddingRight: 8, minWidth: 0 },
  itemName: { color: theme.colors.textPrimary, fontSize: 15, lineHeight: 18, fontWeight: '600' },
  itemQty: { color: theme.colors.textSecondary, fontWeight: '600' },
  itemPrice: { color: theme.colors.textPrimary, fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
  metaLine: { marginTop: 2, flexDirection: 'row', alignItems: 'center', minHeight: 16 },
  capacity: { color: theme.colors.textSecondary, fontSize: 12, lineHeight: 16 },
  miniAvatar: { width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.08)' },
  miniOverlap: { marginLeft: -4 },
  miniAvatarText: { color: theme.colors.textPrimary, fontSize: 8, fontWeight: '700' },
  rowActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  stepper: {
    height: 28,
    minWidth: 80,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.07)',
  },
  step: { width: 22, height: 22, alignItems: 'center', justifyContent: 'center' },
  controlOff: { opacity: 0.35 },
  stepText: { color: theme.colors.textPrimary, fontSize: 16, fontWeight: '600' },
  stepCount: { minWidth: 16, textAlign: 'center', color: theme.colors.textPrimary, fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  splitPill: {
    height: 26,
    paddingHorizontal: 8,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.07)',
  },
  splitPillOn: { backgroundColor: theme.colors.accentSubtle, borderColor: theme.colors.accent },
  splitPillText: { color: theme.colors.textPrimary, fontSize: 12, fontWeight: '700' },
  fractionStrip: { height: 34, flexDirection: 'row', alignItems: 'center', gap: 6 },
  fractionChip: {
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.07)',
  },
  fractionChipText: { color: theme.colors.textPrimary, fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] },
  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 2,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 8,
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
  serviceCard: {
    marginTop: 8,
    minHeight: 48,
    borderRadius: 16,
    backgroundColor: theme.colors.surface,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.07)',
  },
  serviceTop: { minHeight: 28, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  serviceCopy: { flex: 1, minWidth: 0 },
  serviceSubtitle: { marginTop: 2, color: theme.colors.textSecondary, fontSize: 12 },
  serviceActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  segment: { height: 28, flexDirection: 'row', borderRadius: 8, overflow: 'hidden', borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)' },
  segmentItem: { paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center' },
  segmentOn: { backgroundColor: theme.colors.accentSubtle },
  segmentText: { color: theme.colors.textSecondary, fontSize: 12, fontWeight: '700' },
  segmentTextOn: { color: theme.colors.textPrimary },
  serviceAdjust: { height: 36, flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-end', gap: 8 },
  adjustStep: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)' },
  adjustStepText: { color: theme.colors.textPrimary, fontSize: 16, fontWeight: '600' },
  adjustCount: { minWidth: 18, textAlign: 'center', color: theme.colors.textPrimary, fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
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
