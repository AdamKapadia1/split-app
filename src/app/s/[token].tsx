import Head from 'expo-router/head';
import * as Clipboard from 'expo-clipboard';
import { useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { VelorBrand } from '@/components/VelorBrand';
import { APP_NAME, APP_TAGLINE } from '@/constants/brand';
import { luxury } from '@/constants/theme';
import { useWebSplitRealtime, type WebRefreshReason } from '@/hooks/useWebSplitRealtime';
import { getWebBaseUrl } from '@/lib/url';

const WEB_LOGO_PATH = '/assets/velor-logo.png';

function webLogoUrl() {
  return `${getWebBaseUrl().replace(/\/$/, '')}${WEB_LOGO_PATH}`;
}
import {
  billShareService,
  shareBillUrl,
  type SharedBill,
  BillShareServiceError,
} from '@/services/BillShareService';
import { receiptService } from '@/services/ReceiptService';
import {
  canMarkSharePaid,
  hostConfirmActionLabel,
  hostConfirmMode,
  hostDeductedShareCopy,
  hostPayerPillLabel,
  publicHostLabel,
  selectNamePrompt,
  whoAreYouPrompt,
} from '@/utils/hostAttribution';
import { formatPence } from '@/utils/money';
import {
  deriveWebGuestSettlementState,
  formatWebGuestProgressLabel,
  type SettlementPillTone,
} from '@/utils/receiptSettlementState';
import { settlementDisplayPence, sharedConfirmClaimWrites, sharedHostConfirmShare } from '@/utils/receiptViewModel';
import { beginLocalMutation, captureEpoch, createSyncGate, finishLocalMutation, mayApplyRemoteSnapshot } from '@/utils/splitSync';
import { createClaimIdempotencyKey } from '@/utils/claimOutcome';
import { allocateUnitMinor } from '@/utils/receiptLedger';
import { effectiveClaimTwelfths, TWELFTHS_PER_UNIT, unitsLeftLabel } from '@/utils/guestShareLedger';
import {
  claimantBadgeOverflow,
  claimsAfterEqualToggle,
  claimsAfterGuestEdit,
  formatShareError,
  guestClaimDecision,
  guestParticipantStorageKey,
  guestSessionStorageKey,
  resolveWebGuestSession,
  singleItemTap,
  splitButtonLabel,
  splitWaysLabel,
  webGuestClaimPayload,
  webGuestEqualSplitPayload,
  webGuestJoinPayload,
  webGuestPayPayload,
} from '@/utils/webGuestClaim';
import { retainLedgerSummary, summaryFromSharedBill, vatCaption, type CanonicalLedgerSummary } from '@/utils/canonicalLedger';
import { itemControlModel, serviceControlModel } from '@/utils/compactSplitControls';
import {
  confirmationFailure,
  reconcilePendingPayment,
  recordPendingPayment,
  tryAcquireLocks,
  withPaidFlag,
  clearPendingPayment,
  type PendingPaymentProvider,
  type PendingPaymentRecord,
} from '@/utils/pendingPaymentReturn';
import {
  copyPlainText,
  isHttpsUrl,
  resolveUkPaymentRails,
  type UkPaymentRails,
} from '@/utils/ukPaymentRails';

const INVALID_COPY = 'This link is inactive or has been revoked.';

export default function SharedSplitScreen() {
  const params = useLocalSearchParams<{ token?: string | string[] }>();
  const token = Array.isArray(params.token) ? params.token[0] ?? '' : params.token ?? '';
  const insets = useSafeAreaInsets();
  const usableToken = isShareToken(token);
  const [bill, setBill] = useState<SharedBill | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'invalid' | 'error'>(usableToken ? 'loading' : 'invalid');
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [joining, setJoining] = useState(false);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [settledSummary, setSettledSummary] = useState<{ stamp: string; summary: CanonicalLedgerSummary } | null>(null);
  const summarySeq = useRef(0);
  const [paying, setPaying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const busy = useRef(false);
  const syncGate = useRef(createSyncGate());
  const [hostDraft, setHostDraft] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pendingPayment, setPendingPayment] = useState<PendingPaymentRecord | null>(null);
  const [confirmingPaid, setConfirmingPaid] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const confirmingRef = useRef(false);

  const remember = useCallback((id: string | null) => {
    setParticipantId(id);
    writeStoredParticipant(token, id);
  }, [token]);

  const fetchBill = useCallback(async () => {
    try {
      const next = await billShareService.fetchSharedBill(token);
      if (!next) return { status: 'invalid' as const, bill: null };
      return { status: 'ready' as const, bill: next };
    } catch (error) {
      if (error instanceof BillShareServiceError && (error.code === 'INVALID' || error.code === 'NOT_FOUND')) {
        return { status: 'invalid' as const, bill: null };
      }
      return { status: 'error' as const, bill: null };
    }
  }, [token]);

  const applyBill = useCallback((
    result: { status: 'ready' | 'invalid' | 'error'; bill: SharedBill | null },
    silent: boolean,
    revealReturn = false,
  ) => {
    if (result.status === 'ready' && result.bill) {
      const next = result.bill;
      setBill(next);
      setPhase('ready');
      setParticipantId((current) => {
        const stored = current ?? readStoredParticipant(token);
        const storedPerson = stored ? next.participants.find((person) => person.id === stored) : null;
        if (storedPerson && !(storedPerson.isHost && !next.bill.viewerIsHost)) return storedPerson.id;
        const currentPerson = current ? next.participants.find((person) => person.id === current) : null;
        if (currentPerson && !(currentPerson.isHost && !next.bill.viewerIsHost)) return currentPerson.id;
        return null;
      });
      const guestId = readStoredParticipant(token);
      if (guestId) {
        const match = next.participants.find((entry) => entry.id === guestId);
        const decision = reconcilePendingPayment({
          shareToken: token,
          guestId,
          shareIsPaid: !match || match.isPaid,
        });
        setPendingPayment((current) => {
          if (!decision.showPrompt) return null;
          if (revealReturn) return decision.pending;
          if (current && current.guestId === guestId) return decision.pending;
          return current;
        });
        if (!decision.showPrompt) setConfirmError(null);
      }
      return;
    }
    if (result.status === 'invalid') {
      setBill(null);
      setPhase('invalid');
      return;
    }
    if (!silent) setPhase('error');
  }, [token]);

  useEffect(() => {
    if (!usableToken) return;
    let cancelled = false;
    void fetchBill().then((result) => {
      if (!cancelled) applyBill(result, false, true);
    });
    return () => {
      cancelled = true;
    };
  }, [applyBill, fetchBill, usableToken]);

  const refreshFromSync = useCallback((isCurrent: () => boolean, reason: WebRefreshReason) => {
    const seen = captureEpoch(syncGate.current);
    return fetchBill().then((result) => {
      if (!isCurrent()) return;
      if (!mayApplyRemoteSnapshot(syncGate.current, seen)) return;
      applyBill(result, true, reason === 'visible');
    });
  }, [applyBill, fetchBill]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => {
      setToast(null);
      setCopiedKey(null);
    }, 1600);
    return () => clearTimeout(timer);
  }, [toast]);

  const person = bill?.participants.find((entry) => entry.id === participantId) ?? null;
  const hostName = publicHostLabel(bill?.owner.displayName);
  const guestSettlement = webGuestSettlementFromBill(bill, participantId, hostName);
  const myItems = guestSettlement.yourItemsPence;
  const myService = guestSettlement.yourServicePence;
  const myShare = guestSettlement.yourSharePence;
  const showShareMath = myService !== 0;

  async function join() {
    const name = cleanGuestName(draftName);
    const payload = name ? webGuestJoinPayload(name, createClaimIdempotencyKey()) : null;
    if (!payload || joining) {
      setNotice('Enter a first name, up to 40 characters.');
      return;
    }
    const release = tryAcquireLocks([busy]);
    if (!release) return;
    beginLocalMutation(syncGate.current);
    setJoining(true);
    setNotice(null);
    try {
      const next = await billShareService.mutateSharedBill(token, 'toggle_item_claim', payload);
      if (!next) {
        setPhase('invalid');
        return;
      }
      const created = next.participants.find((entry) => entry.guestSessionId === payload.guest_session_id)
        ?? next.participants.find((entry) => entry.isGuest && entry.displayName.toLowerCase() === payload.display_name.toLowerCase());
      setBill(next);
      setPhase('ready');
      if (created) remember(created.id);
      setAdding(false);
      setDraftName('');
      if (created?.guestSessionId) writeStoredGuestSession(token, created.guestSessionId);
    } catch (error) {
      setNotice(shareFailure(error, 'Could not add that name.'));
    } finally {
      release();
      finishLocalMutation(syncGate.current);
      setJoining(false);
    }
  }

  async function setTwelfths(itemId: string, twelfths: number) {
    if (!bill || !participantId) {
      setNotice(formatShareError('INVALID_PARTICIPANT', 'Choose who is claiming.', 'Choose who is claiming.'));
      return;
    }
    if (busy.current) return;
    const personNow = bill.participants.find((entry) => entry.id === participantId) ?? null;
    if (!personNow) {
      setNotice(formatShareError('INVALID_PARTICIPANT', 'Choose who is claiming.', 'Choose who is claiming.'));
      return;
    }
    const identity = resolveWebGuestSession({
      participantId: personNow.id,
      serverSessionId: personNow.guestSessionId,
      storedSessionId: readStoredGuestSession(token),
      isHost: personNow.isHost,
      isPaid: personNow.isPaid,
      userId: personNow.userId,
      hostUserId: bill.participants.find((entry) => entry.isHost)?.userId ?? null,
      viewerIsHost: bill.bill.viewerIsHost,
    });
    if (!identity.ok) {
      setNotice(formatShareError(identity.code, identity.message, identity.message));
      return;
    }
    const item = bill.items.find((entry) => entry.id === itemId);
    if (!item) return;
    const decision = guestClaimDecision({
      requested: twelfths,
      quantity: item.quantity,
      participantId: identity.participantId,
      claims: item.claimedBy.map((entry) => ({ participantId: entry.id, twelfths: entry.claimedTwelfths })),
    });
    if (!decision.ok) {
      if (decision.code !== 'UNCHANGED') setNotice(decision.message);
      return;
    }
    const payload = webGuestClaimPayload({
      itemId,
      participantId: identity.participantId,
      guestSessionId: identity.guestSessionId,
      displayName: personNow.displayName,
      twelfths: decision.twelfths,
    });
    if (!payload) {
      setNotice(formatShareError('INVALID', 'Could not update that item.', 'Could not update that item.'));
      return;
    }
    const release = tryAcquireLocks([busy]);
    if (!release) return;
    const previous = bill;
    beginLocalMutation(syncGate.current);
    setBusyItemId(itemId);
    setNotice(null);
    setBill(withLocalClaim(bill, personNow, itemId, decision.twelfths));
    try {
      const next = await billShareService.mutateSharedBill(token, 'toggle_item_claim', payload);
      if (!next) {
        setBill(previous);
        setNotice(formatShareError('INVALID', 'Could not update that item.', 'Could not update that item.'));
        return;
      }
      setBill(next);
      rememberLedger(next);
      const saved = next.participants.find((entry) => entry.id === identity.participantId);
      if (saved && !saved.isHost) writeStoredGuestSession(token, saved.guestSessionId);
    } catch (error) {
      setBill(previous);
      setNotice(shareFailure(error, 'Could not update that item.'));
    } finally {
      release();
      finishLocalMutation(syncGate.current);
      setBusyItemId(null);
    }
  }

  async function setEqualSplit(itemId: string) {
    if (!bill || !participantId) {
      setNotice(formatShareError('INVALID_PARTICIPANT', 'Choose who is claiming.', 'Choose who is claiming.'));
      return;
    }
    if (busy.current) return;
    const personNow = bill.participants.find((entry) => entry.id === participantId) ?? null;
    if (!personNow) {
      setNotice(formatShareError('INVALID_PARTICIPANT', 'Choose who is claiming.', 'Choose who is claiming.'));
      return;
    }
    const identity = resolveWebGuestSession({
      participantId: personNow.id,
      serverSessionId: personNow.guestSessionId,
      storedSessionId: readStoredGuestSession(token),
      isHost: personNow.isHost,
      isPaid: personNow.isPaid,
      userId: personNow.userId,
      hostUserId: bill.participants.find((entry) => entry.isHost)?.userId ?? null,
      viewerIsHost: bill.bill.viewerIsHost,
    });
    if (!identity.ok) {
      setNotice(formatShareError(identity.code, identity.message, identity.message));
      return;
    }
    const item = bill.items.find((entry) => entry.id === itemId);
    if (!item) return;
    const payload = webGuestEqualSplitPayload({
      itemId,
      participantId: identity.participantId,
      guestSessionId: identity.guestSessionId,
      displayName: personNow.displayName,
      isHost: personNow.isHost,
      viewerIsHost: bill.bill.viewerIsHost,
    });
    if (!payload) {
      setNotice(formatShareError('INVALID', 'Could not update that item.', 'Could not update that item.'));
      return;
    }
    const release = tryAcquireLocks([busy]);
    if (!release) return;
    const previous = bill;
    beginLocalMutation(syncGate.current);
    setBusyItemId(itemId);
    setNotice(null);
    setBill(withLocalEqualSplit(bill, personNow, itemId));
    try {
      const next = await billShareService.mutateSharedBill(token, 'toggle_item_claim', payload);
      if (!next) {
        setBill(previous);
        setNotice(formatShareError('INVALID', 'Could not update that item.', 'Could not update that item.'));
        return;
      }
      setBill(next);
      rememberLedger(next);
      const saved = next.participants.find((entry) => entry.id === identity.participantId);
      if (saved && !saved.isHost) writeStoredGuestSession(token, saved.guestSessionId);
    } catch (error) {
      setBill(previous);
      setNotice(shareFailure(error, 'Could not update that item.'));
    } finally {
      release();
      finishLocalMutation(syncGate.current);
      setBusyItemId(null);
    }
  }

  async function setTableSize(nextSize: number) {
    if (!bill || !bill.bill.viewerIsHost || busy.current) return;
    const size = Math.min(50, Math.max(1, Math.trunc(nextSize)));
    const release = tryAcquireLocks([busy]);
    if (!release) return;
    const previous = bill;
    beginLocalMutation(syncGate.current);
    setNotice(null);
    try {
      const next = await billShareService.mutateSharedBill(token, 'set_service_table', { party_size: size });
      if (next) setBill(next);
    } catch (error) {
      setBill(previous);
      setNotice(shareFailure(error, 'Could not save the service split.'));
    } finally {
      release();
      finishLocalMutation(syncGate.current);
    }
  }

  async function confirmHostItems() {
    if (!bill || !bill.bill.viewerIsHost || confirming) return;
    const ids = hostDraft ?? hostItemIds(bill);
    const writes = sharedConfirmClaimWrites({
      viewerIsHost: true,
      currentUserId: bill.participants.find((entry) => entry.isHost)?.userId ?? null,
      selectedItemIds: ids,
      items: bill.items.map((item) => ({
        id: item.id,
        quantity: item.quantity,
        claimedBy: item.claimedBy.map((entry) => ({
          userId: entry.userId,
          isHost: entry.isHost,
          claimedTwelfths: entry.claimedTwelfths,
        })),
      })),
    });
    const release = tryAcquireLocks([busy]);
    if (!release) return;
    beginLocalMutation(syncGate.current);
    setConfirming(true);
    setNotice(null);
    try {
      const state = await billShareService.confirmHostItems(bill.bill.id, writes.map((row) => row.itemId));
      if (!state) {
        setPhase('invalid');
        return;
      }
      const next = await billShareService.fetchSharedBill(token);
      if (!next) {
        setPhase('invalid');
        return;
      }
      setHostDraft(null);
      setBill(next);
      setPhase('ready');
    } catch (error) {
      setNotice(shareFailure(error, 'Could not confirm your items.'));
    } finally {
      release();
      finishLocalMutation(syncGate.current);
      setConfirming(false);
    }
  }

  async function setPaid(isPaid: boolean) {
    if (!bill || !participantId || !person || busy.current || confirmingRef.current) return;
    if (!canMarkSharePaid(person)) return;
    const payload = webGuestPayPayload({
      participantId,
      isPaid,
      isHost: person.isHost,
      viewerIsHost: bill.bill.viewerIsHost,
    });
    if (!payload) {
      setNotice(formatShareError('HOST_LOCKED', 'The host claims their own items.', 'The host claims their own items.'));
      return;
    }
    const release = tryAcquireLocks([busy], [confirmingRef]);
    if (!release) return;
    const previous = bill;
    beginLocalMutation(syncGate.current);
    setPaying(true);
    setNotice(null);
    setBill({
      ...bill,
      participants: bill.participants.map((entry) => (
        entry.id === participantId
          ? { ...entry, isPaid, paidAt: isPaid ? new Date().toISOString() : null }
          : entry
      )),
    });
    try {
      const next = await billShareService.mutateSharedBill(token, 'set_paid_status', payload);
      if (!next) {
        setBill(previous);
        setNotice(formatShareError('INVALID', 'Could not update payment status.', 'Could not update payment status.'));
        return;
      }
      setBill(next);
    } catch (error) {
      setBill(previous);
      setNotice(shareFailure(error, 'Could not update payment status.'));
    } finally {
      release();
      finishLocalMutation(syncGate.current);
      setPaying(false);
    }
  }

  async function copyText(value: string, key: string) {
    let copied = await copyPlainText(value);
    if (!copied) {
      try {
        await Clipboard.setStringAsync(value);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      setNotice('Could not copy that. Try again.');
      return;
    }
    setNotice(null);
    setCopiedKey(key);
    setToast('Copied');
  }

  function notePending(provider: PendingPaymentProvider) {
    if (!person || person.isPaid || person.isHost || !usableToken) return;
    recordPendingPayment({
      provider,
      shareToken: token,
      guestId: person.id,
      amountPence: myShare,
    });
  }

  function dismissReturnPrompt() {
    if (!pendingPayment || confirmingRef.current) return;
    clearPendingPayment(pendingPayment.shareToken, pendingPayment.guestId);
    setPendingPayment(null);
    setConfirmError(null);
  }

  async function confirmReturnedPayment() {
    if (confirmingRef.current || busy.current) return;
    if (!bill || !pendingPayment || !usableToken) return;
    const guestId = pendingPayment.guestId;
    const personRow = bill.participants.find((entry) => entry.id === guestId);
    if (!personRow || personRow.isPaid || !canMarkSharePaid(personRow)) return;
    // Holds both locks so an in-flight Undo and this tap can never overlap.
    const release = tryAcquireLocks([confirmingRef, busy]);
    if (!release) return;
    const previous = bill;
    const paidAt = new Date().toISOString();
    beginLocalMutation(syncGate.current);
    setConfirmingPaid(true);
    setConfirmError(null);
    setBill({
      ...bill,
      participants: withPaidFlag(bill.participants, guestId, true, paidAt),
    });
    try {
      const payPayload = webGuestPayPayload({
        participantId: guestId,
        isPaid: true,
        isHost: personRow.isHost,
        viewerIsHost: bill.bill.viewerIsHost,
      });
      if (!payPayload) {
        const failure = confirmationFailure(previous, pendingPayment);
        setBill(failure.bill);
        setPendingPayment(failure.pending);
        setConfirmError(formatShareError('HOST_LOCKED', 'The host claims their own items.', failure.error));
        return;
      }
      const next = await billShareService.mutateSharedBill(token, 'set_paid_status', payPayload);
      if (!next) {
        const failure = confirmationFailure(previous, pendingPayment);
        setBill(failure.bill);
        setPendingPayment(failure.pending);
        setConfirmError(formatShareError('INVALID', failure.error, failure.error));
        return;
      }
      clearPendingPayment(token, guestId);
      setPendingPayment(null);
      setConfirmError(null);
      setBill(next);
    } catch (error) {
      const failure = confirmationFailure(previous, pendingPayment);
      setBill(failure.bill);
      setPendingPayment(failure.pending);
      setConfirmError(shareFailure(error, failure.error));
    } finally {
      release();
      finishLocalMutation(syncGate.current);
      setConfirmingPaid(false);
    }
  }

  async function openHttps(url: string) {
    if (!isHttpsUrl(url)) {
      setNotice('That payment link could not be opened.');
      return;
    }
    try {
      await Linking.openURL(url);
    } catch {
      setNotice('That payment link could not be opened.');
    }
  }

  const serverHostItems = bill ? hostItemIds(bill) : [];
  const selectedHostItems = hostDraft ?? serverHostItems;
  const hostDirty = hostDraft !== null && !sameIds(hostDraft, serverHostItems);
  const hostConfirmed = Boolean(bill?.bill.hostConfirmedAt);
  const localSummary = bill ? summaryFromSharedBill({
    totalPence: bill.bill.totalPence,
    servicePence: bill.bill.serviceChargePence,
    informationalVatPence: bill.bill.informationalVatPence,
    serviceAssignment: bill.bill.serviceAssignment,
    servicePartySize: bill.bill.servicePartySize,
    participants: bill.participants.map((entry) => ({
      id: entry.id,
      displayName: entry.displayName,
      isHost: entry.isHost,
      isPaid: entry.isPaid,
    })),
    items: bill.items.map((item) => ({
      id: item.id,
      quantity: item.quantity,
      lineTotalPence: item.lineTotalPence,
      claimedBy: item.claimedBy.map((entry) => ({
        id: entry.id,
        claimedTwelfths: entry.claimedTwelfths,
        isHost: entry.isHost,
      })),
    })),
  }) : null;
  const stamp = bill ? claimStamp(bill) : '';
  const summary = settledSummary && settledSummary.stamp === stamp ? settledSummary.summary : localSummary;
  const vatLine = bill
    ? vatCaption(summary?.vatPence ?? bill.bill.informationalVatPence, guestSettlement.billTotalPence)
    : null;
  useWebSplitRealtime({
    shareToken: usableToken ? token : null,
    receiptId: bill?.bill.id ?? null,
    settled: guestSettlement.isSettled,
    onRefresh: refreshFromSync,
  });
  function rememberLedger(nextBill: SharedBill) {
    if (!usableToken) return;
    const requested = claimStamp(nextBill);
    const seq = ++summarySeq.current;
    void receiptService.fetchLedgerSummary(nextBill.bill.id, token).then((next) => {
      if (seq !== summarySeq.current) return;
      setSettledSummary((previous) => {
        const summary = applyLedgerSummary(
          previous && previous.stamp === requested ? previous.summary : null,
          next,
        );
        if (!next || summary == null) return previous;
        return { stamp: requested, summary };
      });
    });
  }

  useEffect(() => {
    if (!bill || !usableToken || !stamp) return;
    rememberLedger(bill);
  }, [bill, stamp, token, usableToken]);
  const hostMode = hostConfirmMode({
    confirmed: hostConfirmed,
    selectedCount: selectedHostItems.length,
    dirty: hostDirty,
  });
  const hostServiceMode = bill && (bill.bill.serviceAssignment === 'equal' || bill.bill.serviceAssignment === 'table')
    ? 'equal'
    : 'proportional';
  const hostShare = bill ? sharedHostConfirmShare({
    ledgerSummary: summary,
    viewerIsHost: bill.bill.viewerIsHost,
    currentUserId: bill.participants.find((entry) => entry.isHost)?.userId ?? null,
    serviceSplitMode: hostServiceMode,
    servicePence: bill.bill.serviceChargePence,
    discountPence: 0,
    claimablePence: bill.items.reduce((sum, item) => sum + item.lineTotalPence, 0),
    equalPartySize: hostServiceMode === 'equal'
      ? (bill.bill.servicePartySize ?? Math.max(bill.participants.length, 1))
      : null,
    selectedItemIds: selectedHostItems,
    items: bill.items.map((item) => ({
      id: item.id,
      quantity: item.quantity,
      lineTotalPence: item.lineTotalPence,
      claimedBy: item.claimedBy.map((entry) => ({
        userId: entry.userId,
        isHost: entry.isHost,
        claimedTwelfths: entry.claimedTwelfths,
      })),
    })),
  }) : null;
  const hostActionAmount = hostShare?.totalPence ?? 0;
  const hostSettledPence = person
    ? (settlementDisplayPence({
      summary,
      participantId: person.id,
      userId: person.userId,
      isHost: person.isHost,
    }) || hostActionAmount)
    : hostActionAmount;
  const hostActionLabel = hostConfirmActionLabel(formatPence(hostActionAmount), hostMode);
  const rails = person && bill
    ? resolveUkPaymentRails({
        monzoHandle: bill.owner.payoutDetails?.monzoHandle ?? null,
        revolutHandle: bill.owner.payoutDetails?.revolutHandle ?? null,
        paymentLink: bill.owner.payoutDetails?.paymentLink ?? null,
        bankAccountName: bill.owner.payoutDetails?.bankAccountName ?? null,
        bankSortCode: bill.owner.payoutDetails?.bankSortCode ?? null,
        bankAccountNumber: bill.owner.payoutDetails?.bankAccountNumber ?? null,
        amountPence: myShare,
        amountLabel: formatPence(myShare),
        referenceSource: token,
      })
    : null;
  const mutating = busyItemId !== null || paying || joining;

  return (
    <View style={styles.page}>
      {Platform.OS === 'web' ? (
        <Head>
          <title>{APP_NAME}</title>
          <meta name="theme-color" content={luxury.bgCanvas} />
          <meta name="description" content={APP_TAGLINE} />
          <meta property="og:title" content={APP_NAME} />
          <meta property="og:description" content={APP_TAGLINE} />
          <meta property="og:type" content="website" />
          <meta property="og:site_name" content={APP_NAME} />
          <meta property="og:url" content={usableToken ? shareBillUrl(token) : getWebBaseUrl()} />
          <meta property="og:image" content={webLogoUrl()} />
          <meta property="og:image:width" content="1024" />
          <meta property="og:image:height" content="1024" />
          <meta name="twitter:image" content={webLogoUrl()} />
          <link rel="icon" href={WEB_LOGO_PATH} />
          <link rel="apple-touch-icon" href={WEB_LOGO_PATH} />
        </Head>
      ) : null}
      <View style={[styles.column, { paddingTop: Math.max(insets.top, 12), paddingBottom: Math.max(insets.bottom, 16) }]}>
        <View style={styles.brandRow}>
          {Platform.OS === 'web' ? (
            <Image accessibilityLabel="Velor" source={{ uri: WEB_LOGO_PATH }} style={styles.brandLogo} />
          ) : (
            <VelorBrand variant="header" />
          )}
          <View style={styles.guestPill}>
            <Text style={styles.guestPillText}>No-account guest split</Text>
          </View>
        </View>

        {phase === 'loading' ? <Skeleton /> : null}
        {phase === 'invalid' ? (
          <View style={styles.messageCard}>
            <Text style={styles.messageTitle}>Link unavailable</Text>
            <Text style={styles.messageBody}>{INVALID_COPY}</Text>
          </View>
        ) : null}
        {phase === 'error' ? (
          <View style={styles.messageCard}>
            <Text style={styles.messageTitle}>Could not load this split</Text>
            <Text style={styles.messageBody}>Check the connection and try again.</Text>
            <Pressable accessibilityRole="button" onPress={() => { void fetchBill().then((result) => applyBill(result, false, true)); }} style={styles.secondaryButton}>
              <Text style={styles.secondaryButtonText}>Retry</Text>
            </Pressable>
          </View>
        ) : null}

        {phase === 'ready' && pendingPayment && person && !person.isPaid && person.id === pendingPayment.guestId ? (
          <View style={styles.returnBar}>
            <Text style={styles.returnCopy}>{`Back from ${pendingPayment.provider}? Confirm your £${pendingPayment.amountFormatted} payment`}</Text>
            <Pressable
              accessibilityRole="button"
              disabled={confirmingPaid}
              onPress={() => { void confirmReturnedPayment(); }}
              style={[styles.returnPrimary, confirmingPaid && styles.payButtonOff]}
            >
              {confirmingPaid ? <ActivityIndicator color="#09090B" /> : (
                <Text style={styles.returnPrimaryText}>{`Yes, I've Paid £${pendingPayment.amountFormatted}`}</Text>
              )}
            </Pressable>
            <Pressable accessibilityRole="button" disabled={confirmingPaid} onPress={dismissReturnPrompt}>
              <Text style={styles.returnSecondary}>Not yet</Text>
            </Pressable>
            {confirmError ? <Text style={styles.returnError}>{confirmError}</Text> : null}
          </View>
        ) : null}

        {phase === 'ready' && bill ? (
          <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
            <View style={styles.hero}>
              <Text style={[styles.statusBadge, statusToneStyle(guestSettlement.pillTone)]}>{guestSettlement.statusLabel}</Text>
              <Text style={styles.merchant}>{bill.bill.merchantName}</Text>
              <Text style={styles.date}>{formatUkDate(bill.bill.createdAt || bill.bill.billDate)}</Text>
              <Text style={styles.meta}>{vatLine ?? 'UK VAT-inclusive'}</Text>
              <View style={styles.balanceRow}>
                <View style={styles.balanceCol}>
                  <Text style={styles.kicker}>Bill total</Text>
                  <Text style={styles.figure}>{formatPence(guestSettlement.billTotalPence)}</Text>
                </View>
                <View style={styles.balanceCol}>
                  <Text style={styles.kicker}>Left to claim</Text>
                  <Text style={[styles.figure, guestSettlement.leftToClaimPence === 0 && styles.figureClear]}>{formatPence(guestSettlement.leftToClaimPence)}</Text>
                </View>
                <View style={styles.balanceCol}>
                  <Text style={styles.kicker}>Your share</Text>
                  <Text style={styles.figure}>{formatPence(guestSettlement.yourSharePence)}</Text>
                </View>
              </View>
              {showShareMath ? (
                <Text style={styles.meta}>{`Items ${formatPence(guestSettlement.yourItemsPence)} + Service ${formatPence(guestSettlement.yourServicePence)} = ${formatPence(guestSettlement.yourSharePence)}`}</Text>
              ) : null}
              <View style={styles.track}>
                <View style={[styles.fill, { width: guestSettlement.progressFill }]} />
              </View>
              <Text style={styles.progressLabel}>{formatWebGuestProgressLabel({
                claimedItemsCount: guestSettlement.claimedItemsCount,
                totalItemsCount: guestSettlement.totalItemsCount,
                unclaimedPence: guestSettlement.leftToClaimPence,
                leftToPayHostPence: guestSettlement.leftToPayHostPence,
                isSettled: guestSettlement.isSettled,
                payerName: hostName,
              })}</Text>
            </View>

            <Text style={styles.section}>Who are you?</Text>
            <Text style={styles.prompt}>{whoAreYouPrompt(hostName)}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.pills}>
              {bill.participants.map((entry) => {
                const selected = entry.id === participantId;
                const label = entry.isHost ? hostPayerPillLabel(hostName) : entry.displayName;
                return (
                  <Pressable
                    key={entry.id}
                    accessibilityRole="button"
                    accessibilityLabel={entry.isHost ? `${hostName}, paid the bill` : label}
                    accessibilityState={{ selected, disabled: false }}
                    disabled={false}
                    onPress={() => {
                      if (entry.isHost && !bill.bill.viewerIsHost) {
                        setNotice(formatShareError('HOST_LOCKED', 'The host claims their own items.', 'The host claims their own items.'));
                        return;
                      }
                      remember(entry.id);
                      if (!entry.isHost) writeStoredGuestSession(token, entry.guestSessionId);
                      setNotice(null);
                    }}
                    style={[styles.pill, entry.isHost && styles.pillHost, selected && !entry.isHost && styles.pillOn, selected && entry.isHost && styles.pillHostOn]}
                  >
                    <Text style={[styles.pillText, entry.isHost && styles.pillHostText, selected && !entry.isHost && styles.pillTextOn, selected && entry.isHost && styles.pillHostTextOn]}>{label}</Text>
                  </Pressable>
                );
              })}
              <Pressable accessibilityRole="button" onPress={() => setAdding(true)} style={styles.pill}>
                <Text style={styles.pillText}>+ I&apos;m not listed</Text>
              </Pressable>
            </ScrollView>
            {adding ? (
              <View style={styles.joinRow}>
                <TextInput
                  accessibilityLabel="First name"
                  autoCapitalize="words"
                  autoCorrect={false}
                  maxLength={40}
                  placeholder="First name"
                  placeholderTextColor="#71717A"
                  value={draftName}
                  onChangeText={setDraftName}
                  style={styles.joinInput}
                />
                <Pressable accessibilityRole="button" disabled={joining} onPress={() => { void join(); }} style={styles.joinButton}>
                  {joining ? <ActivityIndicator color="#09090B" /> : <Text style={styles.joinButtonText}>Join</Text>}
                </Pressable>
              </View>
            ) : null}
            {notice ? <Text accessibilityRole="alert" style={styles.notice}>{notice}</Text> : null}

            <View style={styles.list}>
              {bill.items.map((item) => {
                const mine = item.claimedBy.find((entry) => entry.id === participantId);
                const mineTwelfths = mine ? effectiveClaimTwelfths(mine.claimedTwelfths) : 0;
                const mineUnits = Math.floor(mineTwelfths / TWELFTHS_PER_UNIT);
                const units = allocateUnitMinor(item.lineTotalPence, item.quantity);
                const each = units[0] ?? 0;
                const canEdit = Boolean(participantId) && (!person?.isHost || bill.bill.viewerIsHost);
                const controls = itemControlModel({
                  splitMode: item.quantity > 1 ? 'units' : 'single',
                  quantity: item.quantity,
                  expanded: false,
                });
                const takenTwelfths = item.claimedBy.reduce((sum, entry) => sum + effectiveClaimTwelfths(entry.claimedTwelfths), 0);
                const remainingTwelfths = Math.max(0, item.quantity * TWELFTHS_PER_UNIT - takenTwelfths);
                const ways = item.quantity === 1 ? splitWaysLabel(item.claimedBy.length) : null;
                const badges = claimantBadgeOverflow(item.claimedBy);
                const inSplit = Boolean(mine);
                const claimRow = () => {
                  if (mutating) return;
                  if (!canEdit || !participantId) {
                    setNotice(formatShareError(
                      person?.isHost ? 'HOST_LOCKED' : 'INVALID_PARTICIPANT',
                      person?.isHost ? 'The host claims their own items.' : 'Choose who is claiming.',
                      'Choose who is claiming.',
                    ));
                    return;
                  }
                  if (controls.kind === 'units') {
                    const next = mineTwelfths > 0 ? mineTwelfths - TWELFTHS_PER_UNIT : mineTwelfths + TWELFTHS_PER_UNIT;
                    void setTwelfths(item.id, Math.max(0, next));
                    return;
                  }
                  const action = singleItemTap(participantId, item.claimedBy.map((entry) => entry.id));
                  if (action === 'claim_all') void setTwelfths(item.id, TWELFTHS_PER_UNIT);
                  else if (action === 'release') void setTwelfths(item.id, 0);
                  else void setEqualSplit(item.id);
                };
                return (
                  <View key={item.id} style={[styles.item, mine && styles.itemMine]}>
                    <View pointerEvents="box-none" style={styles.itemTop}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${item.quantity} times ${item.name}${ways ? `, ${ways}` : ''}`}
                        disabled={mutating}
                        onPress={claimRow}
                        style={styles.itemCopy}
                      >
                        <Text style={styles.itemName} numberOfLines={1}>{`${item.quantity}× ${item.name}`}</Text>
                        {item.quantity > 1 ? <Text style={styles.each}>{`${formatPence(each)} ea`}</Text> : ways ? (
                          <Text style={styles.each}>{ways}</Text>
                        ) : remainingTwelfths > 0 && remainingTwelfths < TWELFTHS_PER_UNIT ? (
                          <Text style={styles.each}>{unitsLeftLabel(remainingTwelfths, item.quantity)}</Text>
                        ) : null}
                      </Pressable>
                      {badges.shown.length > 0 ? (
                        <View pointerEvents="none" style={styles.avatars}>
                          {badges.shown.map((entry, index) => (
                            <View key={entry.id} style={[styles.avatar, index > 0 && styles.avatarOverlap]}>
                              <Text style={styles.avatarText}>{initials(entry.displayName)}</Text>
                            </View>
                          ))}
                          {badges.extra > 0 ? (
                            <View style={styles.avatarMore}>
                              <Text style={styles.avatarMoreText}>{`+${badges.extra}`}</Text>
                            </View>
                          ) : null}
                        </View>
                      ) : null}
                      {controls.showStepper && canEdit ? (
                        <View pointerEvents="box-none" style={styles.stepper}>
                          <Pressable accessibilityRole="button" accessibilityLabel="Release one" disabled={mutating || mineTwelfths < TWELFTHS_PER_UNIT} hitSlop={8} onPress={() => { void setTwelfths(item.id, Math.max(0, mineTwelfths - TWELFTHS_PER_UNIT)); }} style={styles.step}>
                            <Text style={styles.stepText}>−</Text>
                          </Pressable>
                          <Text style={styles.stepCount}>{mineUnits}</Text>
                          <Pressable accessibilityRole="button" accessibilityLabel="Claim one" disabled={mutating || remainingTwelfths < TWELFTHS_PER_UNIT} hitSlop={8} onPress={() => { void setTwelfths(item.id, mineTwelfths + TWELFTHS_PER_UNIT); }} style={styles.step}>
                            <Text style={styles.stepText}>+</Text>
                          </Pressable>
                        </View>
                      ) : null}
                      {controls.showSplitToggle ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={inSplit ? 'Leave split' : 'Split'}
                          accessibilityState={{ selected: inSplit, disabled: mutating }}
                          disabled={mutating}
                          onPress={() => { void setEqualSplit(item.id); }}
                          style={[styles.splitPill, inSplit && styles.splitPillOn]}
                        >
                          <Text style={[styles.splitPillText, inSplit && styles.splitPillTextOn]}>{splitButtonLabel(inSplit)}</Text>
                        </Pressable>
                      ) : null}
                      <Text pointerEvents="none" style={styles.itemPrice}>{formatPence(item.lineTotalPence)}</Text>
                    </View>
                  </View>
                );
              })}
              {(() => {
                const serviceMode = bill.bill.serviceAssignment === 'equal' || bill.bill.serviceAssignment === 'table' ? 'equal' : 'proportional';
                const serviceControls = serviceControlModel(bill.bill.serviceChargePence, serviceMode);
                if (!serviceControls.visible) return null;
                return (
                  <View style={styles.serviceRow}>
                    <View style={styles.serviceBody}>
                      <View style={styles.itemTop}>
                        <View style={styles.itemCopy}>
                          <Text style={styles.itemName}>Service charge</Text>
                          <Text style={styles.each}>{serviceMode === 'equal' ? `Split ${tablePartySize(bill)} ways` : 'Proportional'}</Text>
                        </View>
                        <Text style={styles.itemPrice}>{formatPence(bill.bill.serviceChargePence)}</Text>
                      </View>
                      {serviceControls.showHeadcountStepper && bill.bill.viewerIsHost ? (
                        <View style={styles.fractionStrip}>
                          <Pressable accessibilityRole="button" accessibilityLabel="Fewer people" disabled={mutating || tablePartySize(bill) <= 2} onPress={() => { void setTableSize(tablePartySize(bill) - 1); }} style={styles.step}>
                            <Text style={styles.stepText}>−</Text>
                          </Pressable>
                          <Text style={styles.stepCount}>{tablePartySize(bill)}</Text>
                          <Pressable accessibilityRole="button" accessibilityLabel="More people" disabled={mutating || tablePartySize(bill) >= 50} onPress={() => { void setTableSize(tablePartySize(bill) + 1); }} style={styles.step}>
                            <Text style={styles.stepText}>+</Text>
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })()}
            </View>

            <View style={styles.settle}>
              <Text style={styles.section}>Your share</Text>
              {person ? (
                <>
                  <Row label="Claimed items" value={formatPence(myItems)} />
                  {bill.bill.serviceChargePence > 0 ? (
                    <Row
                      label={serviceModeLabel(bill.bill.serviceAssignment, bill.bill.servicePartySize)}
                      value={formatPence(myService)}
                    />
                  ) : null}
                  <Row label="Your total to pay" value={formatPence(myShare)} strong />
                  {vatLine ? null : <Text style={styles.meta}>UK VAT-inclusive</Text>}
                  {person.isHost ? (
                    hostMode === 'settled' ? (
                      <View style={styles.paidCard}>
                        <Text style={styles.paidTitle}>{hostDeductedShareCopy(formatPence(hostSettledPence)).title}</Text>
                        <Text style={styles.meta}>{hostDeductedShareCopy(formatPence(hostSettledPence)).subtitle}</Text>
                      </View>
                    ) : bill.bill.viewerIsHost ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={hostActionLabel}
                        disabled={confirming}
                        onPress={() => { void confirmHostItems(); }}
                        style={[styles.payButton, confirming && styles.payButtonOff]}
                      >
                        {confirming ? <ActivityIndicator color="#09090B" /> : <Text style={styles.payButtonText}>{hostActionLabel}</Text>}
                      </Pressable>
                    ) : (
                      <Text style={styles.meta}>The host confirms their items in Velor. That share is already paid.</Text>
                    )
                  ) : (
                    <>
                      <PayoutBlock
                        rails={rails}
                        ownerName={hostName}
                        amountLabel={formatPence(myShare)}
                        copiedKey={copiedKey}
                        onOpen={(url, provider) => {
                          notePending(provider);
                          void openHttps(url);
                        }}
                        onCopy={(value, key) => {
                          notePending('Bank');
                          void copyText(value, key);
                        }}
                      />
                      {person.isPaid ? (
                        <View style={styles.paidCard}>
                          <Text style={styles.paidTitle}>Marked as Paid · Sent to {hostName}</Text>
                          <Pressable accessibilityRole="button" disabled={paying} onPress={() => { void setPaid(false); }}>
                            <Text style={styles.undo}>Undo</Text>
                          </Pressable>
                        </View>
                      ) : (
                        <Pressable
                          accessibilityRole="button"
                          disabled={paying || myShare <= 0}
                          onPress={() => { void setPaid(true); }}
                          style={[styles.payButton, myShare <= 0 && styles.payButtonOff]}
                        >
                          {paying ? <ActivityIndicator color="#09090B" /> : (
                            <Text style={styles.payButtonText}>I&apos;ve Paid {formatPence(myShare)}</Text>
                          )}
                        </Pressable>
                      )}
                    </>
                  )}
                </>
              ) : (
                <Text style={styles.meta}>{selectNamePrompt(hostName)}</Text>
              )}
              {notice ? <Text style={styles.notice}>{notice}</Text> : null}
              {confirmError && !(pendingPayment && person && !person.isPaid) ? <Text style={styles.returnError}>{confirmError}</Text> : null}
            </View>

            <View style={styles.footer}>
              {Platform.OS === 'web' ? (
                <Image accessibilityLabel="Velor" source={{ uri: WEB_LOGO_PATH }} style={styles.brandLogo} />
              ) : null}
              <Text style={styles.footerText}>Splitting bills with friends or housemates?</Text>
            </View>
          </ScrollView>
        ) : null}
        {toast ? (
          <View style={styles.toast}><Text style={styles.toastText}>{toast}</Text></View>
        ) : null}
      </View>
    </View>
  );
}

function serviceModeLabel(mode: 'proportional' | 'equal' | 'claim' | 'table', partySize?: number | null): string {
  if (mode === 'table') return partySize ? `1 of ${partySize}` : 'Split between the table';
  if (mode === 'equal') return 'Even split';
  if (mode === 'claim') return 'Claimed service';
  return 'Proportional';
}

function tablePartySize(bill: SharedBill): number {
  if (bill.bill.serviceAssignment === 'table' && bill.bill.servicePartySize) return bill.bill.servicePartySize;
  return Math.max(1, bill.participants.length);
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, strong && styles.rowStrong]}>{label}</Text>
      <Text style={[styles.rowValue, strong && styles.rowStrong]}>{value}</Text>
    </View>
  );
}

function PayoutBlock({
  rails,
  ownerName,
  amountLabel,
  copiedKey,
  onOpen,
  onCopy,
}: {
  rails: UkPaymentRails | null;
  ownerName: string;
  amountLabel: string;
  copiedKey: string | null;
  onOpen: (url: string, provider: PendingPaymentProvider) => void;
  onCopy: (value: string, key: string) => void;
}) {
  if (!rails || (!rails.monzo && !rails.revolut && !rails.bank)) {
    return <Text style={styles.meta}>Pay {ownerName} however you already settle with them.</Text>;
  }
  return (
    <View style={styles.payout}>
      <Text style={styles.railLabel}>Pay {ownerName}</Text>
      <View style={styles.trustNotice}>
        <Ionicons name="shield-checkmark-outline" size={14} color="#71717A" />
        <Text style={styles.trustNoticeText}>Direct bank payment — you pay directly in your own banking app. Velor never asks for your card details or bank login.</Text>
      </View>
      {rails.monzo ? (
        <>
          <Pressable accessibilityRole="link" accessibilityLabel={`Pay ${amountLabel} with Monzo`} onPress={() => onOpen(rails.monzo!.url, 'Monzo')} style={styles.primaryButton}>
            <Text style={styles.primaryButtonText}>Pay {amountLabel} with Monzo</Text>
          </Pressable>
          {rails.monzo.limitWarning ? <Text style={styles.meta}>{rails.monzo.limitWarning}</Text> : null}
        </>
      ) : null}
      {rails.revolut ? (
        <>
          <Pressable accessibilityRole="link" accessibilityLabel={`Pay ${amountLabel} with Revolut`} onPress={() => onOpen(rails.revolut!.url, 'Revolut')} style={styles.primaryButton}>
            <Text style={styles.primaryButtonText}>Pay {amountLabel} with Revolut</Text>
          </Pressable>
          {rails.revolut.limitWarning ? <Text style={styles.meta}>{rails.revolut.limitWarning}</Text> : null}
        </>
      ) : null}
      {rails.bank ? (
        <View style={styles.bankCard}>
          <Text style={styles.railLabel}>UK Faster Payments</Text>
          <Text style={styles.meta}>Any UK bank app. Barclays, HSBC, Lloyds, NatWest, Santander, Starling, Halifax.</Text>
          <CopyRow label="Recipient" value={rails.bank.recipient} copied={copiedKey === 'name'} onPress={() => onCopy(rails.bank!.recipient, 'name')} />
          <CopyRow label="Sort code" value={rails.bank.sortCodeDisplay} copied={copiedKey === 'sort'} onPress={() => onCopy(rails.bank!.sortCodeDigits, 'sort')} />
          <CopyRow label="Account number" value={rails.bank.accountNumber} copied={copiedKey === 'account'} onPress={() => onCopy(rails.bank!.accountNumber, 'account')} />
          <CopyRow label="Reference" value={rails.bank.reference} copied={copiedKey === 'ref'} onPress={() => onCopy(rails.bank!.reference, 'ref')} />
          <Text style={styles.bankLine}>Amount {amountLabel}</Text>
          <Pressable accessibilityRole="button" onPress={() => onCopy(rails.bank!.summary, 'all')} style={styles.secondaryButton}>
            <Text style={styles.secondaryButtonText}>{copiedKey === 'all' ? 'Copied' : 'Copy all bank details'}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function CopyRow({ label, value, copied, onPress }: { label: string; value: string; copied: boolean; onPress: () => void }) {
  return (
    <View style={styles.copyRow}>
      <View style={styles.copyText}>
        <Text style={styles.copyLabel}>{label}</Text>
        <Text style={styles.copyValue}>{value}</Text>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={`Copy ${label}`} onPress={onPress} style={styles.copyChip}>
        <Text style={styles.copyChipText}>{copied ? 'Copied' : 'Copy'}</Text>
      </Pressable>
    </View>
  );
}

function Skeleton() {
  return (
    <View style={styles.hero}>
      <View style={styles.boneWide} />
      <View style={styles.bone} />
      <View style={styles.boneTotal} />
      <ActivityIndicator color="#818CF8" style={styles.boneSpin} />
    </View>
  );
}

function hostItemIds(bill: SharedBill): string[] {
  return bill.items.filter((item) => item.claimedBy.some((entry) => entry.isHost)).map((item) => item.id);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((id, index) => id === sortedRight[index]);
}

function initials(name: string) {
  const letters = name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] ?? '');
  return letters.join('').toUpperCase() || '?';
}

function formatUkDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function isShareToken(value: string) {
  return /^[A-Za-z0-9_-]{20,}$/.test(value);
}

function cleanGuestName(raw: string) {
  const clean = raw.replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
  if (clean.length < 1 || clean.length > 40 || clean.includes('@')) return null;
  return clean;
}

function storageKey(token: string) {
  return guestParticipantStorageKey(token);
}

function readStoredValue(key: string) {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key) ?? window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredValue(key: string, id: string | null) {
  if (typeof window === 'undefined') return;
  try {
    if (!id) {
      window.localStorage.removeItem(key);
      window.sessionStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(key, id);
    window.sessionStorage.setItem(key, id);
  } catch {
    // Private browsing can reject storage. The choice still lasts for this view.
  }
}

function readStoredParticipant(token: string) {
  return readStoredValue(storageKey(token));
}

function writeStoredParticipant(token: string, id: string | null) {
  writeStoredValue(storageKey(token), id);
}

function readStoredGuestSession(token: string) {
  return readStoredValue(guestSessionStorageKey(token));
}

function writeStoredGuestSession(token: string, id: string | null) {
  writeStoredValue(guestSessionStorageKey(token), id);
}

function claimStamp(bill: SharedBill): string {
  const claims = bill.items.map((item) => (
    `${item.id}:${item.claimedBy.map((entry) => `${entry.id}:${entry.claimedTwelfths ?? 'n'}`).join(',')}`
  )).join('|');
  const people = bill.participants.map((entry) => (
    `${entry.id}:${entry.isPaid ? 1 : 0}:${entry.guestSessionId ?? ''}`
  )).join('|');
  return `${bill.bill.id}:${bill.bill.serviceChargePence}:${bill.bill.serviceAssignment}:${claims}:${people}`;
}

function withLocalEqualSplit(bill: SharedBill, person: SharedBill['participants'][number], itemId: string): SharedBill {
  return {
    ...bill,
    items: bill.items.map((item) => {
      if (item.id !== itemId) return item;
      const next = claimsAfterEqualToggle(
        item.claimedBy.map((entry) => ({ participantId: entry.id, twelfths: entry.claimedTwelfths })),
        person.id,
      );
      const byId = new Map(item.claimedBy.map((entry) => [entry.id, entry]));
      return {
        ...item,
        claimedBy: next.map((claim) => {
          const existing = byId.get(claim.participantId);
          if (existing) return { ...existing, claimedTwelfths: null };
          return {
            id: person.id,
            displayName: person.displayName,
            userId: person.userId,
            isHost: person.isHost,
            claimedTwelfths: null,
          };
        }),
      };
    }),
  };
}

function withLocalClaim(bill: SharedBill, person: SharedBill['participants'][number], itemId: string, twelfths: number): SharedBill {
  return {
    ...bill,
    items: bill.items.map((item) => {
      if (item.id !== itemId) return item;
      const next = claimsAfterGuestEdit(
        item.claimedBy.map((entry) => ({ participantId: entry.id, twelfths: entry.claimedTwelfths })),
        person.id,
        twelfths,
      );
      const byId = new Map(item.claimedBy.map((entry) => [entry.id, entry]));
      return {
        ...item,
        claimedBy: next.map((claim) => {
          const existing = byId.get(claim.participantId);
          if (existing) return { ...existing, claimedTwelfths: claim.twelfths };
          return {
            id: person.id,
            displayName: person.displayName,
            userId: person.userId,
            isHost: person.isHost,
            claimedTwelfths: claim.twelfths,
          };
        }),
      };
    }),
  };
}

function applyLedgerSummary<T>(previous: T | null, next: T | null): T | null {
  return retainLedgerSummary(previous, next);
}

function shareFailure(error: unknown, fallback: string): string {
  if (error instanceof BillShareServiceError) return formatShareError(error.code, error.message, fallback);
  return formatShareError(null, '', fallback);
}

function webGuestSettlementFromBill(bill: SharedBill | null, participantId: string | null, payerName: string) {
  const informationalVat = bill?.bill.informationalVatPence ?? 0;
  return deriveWebGuestSettlementState({
    totalPence: bill?.bill.totalPence ?? 0,
    grandTotalPence: bill?.bill.totalPence ?? 0,
    totalAmount: bill?.bill.totalAmount ?? 0,
    serviceChargePence: bill?.bill.serviceChargePence ?? 0,
    tipPence: bill?.bill.tipPence ?? 0,
    taxPence: informationalVat > 0 ? 0 : (bill?.bill.vatPence ?? 0),
    payerName,
    payerId: bill?.participants.find((entry) => entry.isHost)?.id ?? null,
    activeParticipantId: participantId,
    participants: (bill?.participants ?? []).map((entry) => ({
      id: entry.id,
      isHost: entry.isHost,
      isPaid: entry.isPaid,
    })),
    items: (bill?.items ?? []).map((item) => ({
      id: item.id,
      lineTotalPence: item.lineTotalPence,
      unitPricePence: item.unitPricePence,
      quantity: item.quantity,
      claimedBy: item.claimedBy.map((entry) => ({
        id: entry.id,
        isHost: entry.isHost,
        claimedTwelfths: entry.claimedTwelfths,
      })),
    })),
  });
}

function statusToneStyle(tone: SettlementPillTone) {
  if (tone === 'settled') return styles.statusSettled;
  if (tone === 'awaiting') return styles.statusAwaiting;
  if (tone === 'progress') return styles.statusProgress;
  return styles.statusOpen;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#050609', alignItems: 'center' },
  column: { flex: 1, width: '100%', maxWidth: 480 },
  brandRow: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  guestPill: {
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: '#0D0F15',
  },
  guestPillText: { color: '#A1A1AA', fontSize: 11, fontWeight: '600' },
  scroll: { paddingHorizontal: 16, paddingBottom: 28, gap: 12 },
  hero: {
    backgroundColor: '#0D0F15',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    padding: 18,
    gap: 6,
  },
  merchant: { color: '#FAFAFA', fontSize: 22, lineHeight: 28, fontWeight: '700' },
  date: { color: '#A1A1AA', fontSize: 13 },
  total: { color: '#FAFAFA', fontSize: 36, lineHeight: 42, fontWeight: '700', fontVariant: ['tabular-nums'], marginTop: 4 },
  trust: { alignSelf: 'flex-start', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6, marginTop: 6 },
  trustGood: { backgroundColor: 'rgba(52, 211, 153, 0.12)' },
  trustCheck: { backgroundColor: 'rgba(129, 140, 248, 0.14)' },
  trustText: { fontSize: 12, fontWeight: '700' },
  trustTextGood: { color: '#34D399' },
  trustTextCheck: { color: '#A5B4FC' },
  meta: { color: '#A1A1AA', fontSize: 13, lineHeight: 18 },
  payerLine: { color: '#A1A1AA', fontSize: 13, lineHeight: 18, marginTop: 2 },
  prompt: { color: '#A1A1AA', fontSize: 13, lineHeight: 18 },
  section: { color: '#FAFAFA', fontSize: 13, fontWeight: '700', letterSpacing: 0.4, textTransform: 'uppercase' },
  pills: { gap: 8, paddingVertical: 4 },
  pill: {
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    backgroundColor: '#0D0F15',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  pillOn: { backgroundColor: '#818CF8', borderColor: '#818CF8' },
  pillHost: { backgroundColor: '#101218', borderColor: '#2A2E3A' },
  pillHostOn: { backgroundColor: '#181B24', borderColor: '#3F4454' },
  pillText: { color: '#FAFAFA', fontSize: 14, fontWeight: '600' },
  pillTextOn: { color: '#09090B' },
  pillHostText: { color: '#71717A' },
  pillHostTextOn: { color: '#A1A1AA' },
  joinRow: { flexDirection: 'row', gap: 8 },
  joinInput: {
    flex: 1,
    minHeight: 48,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    backgroundColor: '#090B10',
    color: '#FAFAFA',
    paddingHorizontal: 14,
    fontSize: 16,
  },
  joinButton: {
    minWidth: 76,
    borderRadius: 14,
    backgroundColor: '#818CF8',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  joinButtonText: { color: '#09090B', fontWeight: '700' },
  progressHeader: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 },
  progressLabel: { color: '#A1A1AA', fontSize: 12, fontVariant: ['tabular-nums'] },
  track: { height: 3, borderRadius: 999, backgroundColor: '#1E2230', overflow: 'hidden' },
  fill: { height: 3, backgroundColor: '#818CF8' },
  list: {
    backgroundColor: '#0D0F15',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    overflow: 'hidden',
  },
  item: { position: 'relative', paddingHorizontal: 14, paddingVertical: 10, minHeight: 52, gap: 6, borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.07)' },
  itemStage: { position: 'relative', minHeight: 32 },
  itemHit: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 0 },
  itemMine: { backgroundColor: 'rgba(129, 140, 248, 0.08)' },
  itemTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, zIndex: 1 },
  itemNameRow: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  itemName: { color: '#FAFAFA', fontSize: 15, lineHeight: 18, fontWeight: '600' },
  itemCopy: { flex: 1, minWidth: 0 },
  each: { marginTop: 1, color: '#A1A1AA', fontSize: 11, fontVariant: ['tabular-nums'] },
  controls: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  stepper: { height: 28, minWidth: 80, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 },
  step: { width: 22, height: 22, alignItems: 'center', justifyContent: 'center' },
  stepText: { color: '#FAFAFA', fontSize: 18, fontWeight: '600' },
  stepCount: { minWidth: 20, textAlign: 'center', color: '#FAFAFA', fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  fraction: { minHeight: 36, paddingHorizontal: 12, borderRadius: 18, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: '#1E2230' },
  fractionText: { color: '#FAFAFA', fontSize: 13, fontWeight: '700' },
  balanceRow: { flexDirection: 'row', gap: 12, marginTop: 12 },
  balanceCol: { flex: 1, gap: 2 },
  kicker: { color: '#71717A', fontSize: 11, fontWeight: '700', letterSpacing: 0.6, textTransform: 'uppercase' },
  figure: { color: '#FAFAFA', fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  figureClear: { color: '#34D399' },
  itemPrice: { color: '#FAFAFA', fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  qty: { borderRadius: 999, backgroundColor: '#141722', paddingHorizontal: 7, paddingVertical: 3 },
  qtyText: { color: '#A1A1AA', fontSize: 12, fontWeight: '700' },
  avatars: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  avatarOverlap: { marginLeft: -4 },
  avatarMore: {
    minWidth: 22,
    height: 22,
    paddingHorizontal: 4,
    marginLeft: 4,
    borderRadius: 11,
    backgroundColor: '#141722',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarMoreText: { color: '#A1A1AA', fontSize: 10, fontWeight: '700' },
  splitPill: { height: 26, paddingHorizontal: 8, borderRadius: 13, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', flexShrink: 0 },
  splitPillOn: { backgroundColor: '#818CF8', borderColor: '#818CF8' },
  splitPillText: { color: '#FAFAFA', fontSize: 12, fontWeight: '700' },
  splitPillTextOn: { color: '#09090B' },
  fractionStrip: { height: 34, flexDirection: 'row', alignItems: 'center', gap: 6 },
  serviceRow: { minHeight: 48, paddingHorizontal: 14, paddingVertical: 8 },
  serviceBody: { gap: 6 },
  avatar: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#1E2230',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: '#FAFAFA', fontSize: 10, fontWeight: '700' },
  splitNote: { color: '#A5B4FC', fontSize: 12, fontVariant: ['tabular-nums'] },
  settle: {
    backgroundColor: '#0D0F15',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    padding: 16,
    gap: 10,
  },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  rowLabel: { color: '#A1A1AA', fontSize: 14 },
  rowValue: { color: '#FAFAFA', fontSize: 14, fontVariant: ['tabular-nums'] },
  rowStrong: { color: '#FAFAFA', fontSize: 18, fontWeight: '700' },
  payout: { gap: 8 },
  trustNotice: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  trustNoticeText: { flex: 1, color: '#71717A', fontSize: 12, lineHeight: 16 },
  railLabel: { color: '#FAFAFA', fontSize: 13, fontWeight: '700' },
  bankCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    backgroundColor: '#090B10',
    padding: 12,
    gap: 8,
  },
  bankLine: { color: '#FAFAFA', fontSize: 14, fontVariant: ['tabular-nums'] },
  copyRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  copyText: { flex: 1, gap: 2 },
  copyLabel: { color: '#A1A1AA', fontSize: 12 },
  copyValue: { color: '#FAFAFA', fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  copyChip: {
    minHeight: 36,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  copyChipText: { color: '#FAFAFA', fontSize: 13, fontWeight: '700' },
  itemLocked: { opacity: 0.72 },
  primaryButton: {
    minHeight: 52,
    borderRadius: 14,
    backgroundColor: '#818CF8',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  primaryButtonText: { color: '#09090B', fontSize: 16, fontWeight: '700' },
  secondaryButton: {
    minHeight: 44,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  secondaryButtonText: { color: '#FAFAFA', fontSize: 14, fontWeight: '600' },
  payButton: {
    minHeight: 52,
    borderRadius: 14,
    backgroundColor: '#FAFAFA',
    alignItems: 'center',
    justifyContent: 'center',
  },
  payButtonOff: { opacity: 0.4 },
  payButtonText: { color: '#09090B', fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  paidCard: {
    borderRadius: 14,
    backgroundColor: 'rgba(52, 211, 153, 0.12)',
    padding: 14,
    gap: 6,
  },
  paidTitle: { color: '#34D399', fontSize: 15, fontWeight: '700' },
  undo: { color: '#A1A1AA', fontSize: 13, fontWeight: '600' },
  notice: {
    color: '#FECACA',
    backgroundColor: 'rgba(248, 113, 113, 0.12)',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
    lineHeight: 18,
  },
  statusBadge: {
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  statusSettled: { color: '#2EE59D' },
  statusOpen: { color: '#FFB547' },
  statusAwaiting: { color: '#818CF8' },
  statusProgress: { color: '#FFB547' },
  returnBar: {
    marginHorizontal: 16,
    marginBottom: 12,
    backgroundColor: '#121524',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#7C8CFF',
    padding: 16,
    gap: 10,
  },
  returnCopy: { color: '#F5F7FF', fontSize: 15, lineHeight: 21, fontWeight: '600' },
  returnPrimary: {
    minHeight: 52,
    borderRadius: 14,
    backgroundColor: '#7C8CFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  returnPrimaryText: { color: '#09090B', fontSize: 16, fontWeight: '700' },
  returnSecondary: { color: '#A1A1AA', fontSize: 14, fontWeight: '600', textAlign: 'center', paddingVertical: 6 },
  returnError: { color: '#C4C8D4', fontSize: 13, lineHeight: 18 },
  brandLogo: { width: 28, height: 28 },
  footer: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    padding: 16,
  },
  footerText: { color: '#71717A', fontSize: 13, lineHeight: 18 },
  messageCard: {
    margin: 16,
    backgroundColor: '#0D0F15',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#1E2230',
    padding: 20,
    gap: 10,
  },
  messageTitle: { color: '#FAFAFA', fontSize: 22, fontWeight: '700' },
  messageBody: { color: '#A1A1AA', fontSize: 15, lineHeight: 21 },
  toast: {
    position: 'absolute',
    bottom: 24,
    alignSelf: 'center',
    backgroundColor: '#FAFAFA',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  toastText: { color: '#09090B', fontWeight: '700' },
  boneWide: { height: 18, width: '70%', borderRadius: 8, backgroundColor: '#1E2230' },
  bone: { height: 12, width: '40%', borderRadius: 8, backgroundColor: '#1E2230' },
  boneTotal: { height: 36, width: '46%', borderRadius: 10, backgroundColor: '#1E2230', marginTop: 8 },
  boneSpin: { marginTop: 16 },
});
