import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useForegroundRefresh } from '@/hooks/useForegroundRefresh';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Modal, Pressable, RefreshControl, ScrollView, Share, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { AmbientScreenBackground } from '@/components/AmbientScreenBackground';
import { AvatarBadge } from '@/components/AvatarBadge';
import { CategoryIconTile } from '@/components/CategoryIconTile';
import { GlossyButton } from '@/components/GlossyButton';
import { MerchantLogo } from '@/components/MerchantLogo';
import { MoneyText } from '@/components/MoneyText';
import { useSplitRealtime } from '@/hooks/useSplitRealtime';
import { useSupabaseSession } from '@/lib/use-session';
import { groupService, type GroupMemberProfile } from '@/services/GroupService';
import { listRecentNudgedRecipients, sendSettlementNudge } from '@/services/NotificationService';
import { getSignedReceiptImageUrl } from '@/services/ReceiptImageService';
import { billShareService, shareBillUrl, type SharedBill, BillShareServiceError } from '@/services/BillShareService';
import { publicHostLabel } from '@/utils/hostAttribution';
import { payoutService } from '@/services/PayoutService';
import { receiptService } from '@/services/ReceiptService';
import { subscribeSettlementChanged } from '@/services/settlementEvents';
import { theme } from '@/theme/theme';
import type { Item, Receipt, Split } from '@/types/database.types';
import { mapErrorToUserMessage, mapSettlementNudgeError } from '@/utils/errorMapper';
import { logger } from '@/utils/logger';
import { bannerForHostAction, homeBannerParams } from '@/utils/homeBanner';
import { formatPence, toMinorUnits } from '@/utils/money';
import {
  buildCanonicalLedgerSummary,
  checkDateVisible,
  formatLedgerDate,
  hostReviewWarningVisible,
  HOST_REVIEW_WARNING,
  summaryFromSharedBill,
  tableChipText,
  vatCaption,
  type CanonicalLedgerSummary,
} from '@/utils/canonicalLedger';
import { allocateUnitMinor, canSettleBill } from '@/utils/receiptLedger';
import {
  applyConfirmFooter,
  cappedStoredTicks,
  confirmItemsSuccessMessage,
  buildHostSelectionFingerprint,
  confirmPhaseFromFingerprint,
  deriveReceiptSettlementState,
  hostSelectedPenceFromFingerprint,
  receiptDetailSettlementInput,
  resolveParticipantPaidStatus,
  resolvedLineTotalCents,
} from '@/utils/receiptSettlementState';
import { parseGBPToPence, penceToPounds } from '@/utils/manualBill';
import { receiptDiscrepancy } from '@/utils/receiptReconciliation';
import {
  breakdownCaption,
  claimedSlicePence,
  confirmClaimWrites,
  getBreakdownRows,
  hostExistingClaimTicks,
  getReceiptFooterState,
  getReceiptStatusPill,
  resolveReceiptConfirmShare,
  settlementDisplayPence,
  viewerClaimedTicks,
} from '@/utils/receiptViewModel';
import { createTapId } from '@/utils/notifications';
import { itemTotalTicks } from '@/utils/splitAssignment';
import { beginLocalMutation, captureEpoch, createSyncGate, finishLocalMutation, mayApplyRemoteSnapshot } from '@/utils/splitSync';

type LedgerReceipt = Receipt & {
  restaurant_name?: string | null;
  website?: string | null;
};

type Ledger = {
  receipt: LedgerReceipt;
  items: Item[];
  splits: Split[];
};

type Assignee = {
  id: string;
  name: string;
};

const LedgerItem = memo(function LedgerItem({
  item,
  priceMinor,
  highlighted,
  assignees,
  activeMemberId,
  onToggle,
}: {
  item: Item;
  priceMinor: number;
  highlighted: boolean;
  assignees: Assignee[];
  activeMemberId: string | null;
  onToggle: (id: string) => void;
}) {
  const quantity = Number(item.quantity);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: highlighted }}
      onPress={() => onToggle(item.id)}
      style={({ pressed }) => [styles.itemRow, pressed && styles.itemRowPressed, highlighted && styles.itemRowSelected]}
    >
      <View style={styles.itemTop}>
        <View style={styles.itemIdentity}>
          <Text style={styles.quantityText}>{`${Math.max(1, quantity)}×`}</Text>
          <View style={styles.itemNameBlock}>
            <Text style={styles.itemName} numberOfLines={1} ellipsizeMode="tail">{item.display_name || item.original_name}</Text>
            {quantity > 1 ? (
              <Text style={styles.eachText}>{`${formatPence(allocateUnitMinor(priceMinor, quantity)[0] ?? 0)} ea`}</Text>
            ) : null}
          </View>
        </View>
        {assignees.length > 0 ? (
          <View style={styles.inlineAvatars}>
            {assignees.map((person, index) => (
              <View key={person.id} style={index > 0 ? styles.avatarOverlap : null}>
                <AvatarBadge
                  name={person.name}
                  userId={person.id}
                  size={22}
                  active={person.id === activeMemberId}
                />
              </View>
            ))}
          </View>
        ) : null}
        <MoneyText amountMinor={priceMinor} size="md" color={theme.colors.textPrimary} />
      </View>
    </Pressable>
  );
});

export default function ReceiptLedgerScreen() {
  const router = useRouter();
  const { session } = useSupabaseSession();
  const { id: idParam } = useLocalSearchParams<{ id?: string | string[] }>();
  const receiptId = Array.isArray(idParam) ? idParam[0] : idParam;

  const [receiptData, setReceiptData] = useState<Ledger | null>(null);
  const [isLoading, setIsLoading] = useState(Boolean(receiptId));
  const [notFound, setNotFound] = useState(!receiptId);
  const [selectedItemIds, setSelectedItemIds] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [confirmNotice, setConfirmNotice] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [members, setMembers] = useState<GroupMemberProfile[]>([]);
  const [claims, setClaims] = useState<Record<string, string[]>>({});
  const [activeMemberId, setActiveMemberId] = useState<string | null>(null);
  const [paidById, setPaidById] = useState<string | null>(null);
  const [nudgedRecipients, setNudgedRecipients] = useState<string[]>([]);
  const [nudgingId, setNudgingId] = useState<string | null>(null);
  const [togglingSettled, setTogglingSettled] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [signedUrl, setSignedUrl] = useState<string | null>(null);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [confirmedFingerprint, setConfirmedFingerprint] = useState<string | null>(null);
  const [adjustMode, setAdjustMode] = useState<'add' | 'edit' | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftPrice, setDraftPrice] = useState('');
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const [shareToken, setShareToken] = useState<string | null>(null);
  const [shareEnabled, setShareEnabled] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [payoutHint, setPayoutHint] = useState(false);
  const [sharedOverlay, setSharedOverlay] = useState<SharedBill | null>(null);
  const [hostDisplayName, setHostDisplayName] = useState('Host');
  const selectedItemRef = useRef<Set<string>>(new Set());
  const confirmNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmLock = useRef(false);
  const suspendSelection = useRef(false);
  const syncGate = useRef(createSyncGate());
  const shareTokenRef = useRef<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [footerHeight, setFooterHeight] = useState(160);
  const [remoteSummary, setRemoteSummary] = useState<CanonicalLedgerSummary | null>(null);
  const [inspectingTotal, setInspectingTotal] = useState(false);
  const viewerGeneration = useRef(0);
  const ledgerAlive = useRef(true);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  useEffect(() => {
    return () => {
      viewerGeneration.current += 1;
      if (confirmNoticeTimer.current) clearTimeout(confirmNoticeTimer.current);
    };
  }, []);

  const showConfirmNotice = useCallback((message: string) => {
    setConfirmNotice(message);
    if (confirmNoticeTimer.current) clearTimeout(confirmNoticeTimer.current);
    confirmNoticeTimer.current = setTimeout(() => {
      confirmNoticeTimer.current = null;
      setConfirmNotice(null);
    }, 3000);
  }, []);

  const loadLedger = useCallback(async (id: string, isCurrent: () => boolean) => {
    async function loadShare(hostId: string) {
      try {
        const status = await billShareService.getShareStatus(id);
        if (!isCurrent()) return;
        shareTokenRef.current = status.shareToken;
        setShareToken(status.shareToken);
        setShareEnabled(status.shareEnabled);
        if (!status.shareEnabled || !status.shareToken) {
          setSharedOverlay(null);
          return;
        }
        const shared = await billShareService.fetchSharedBill(status.shareToken);
        if (!isCurrent()) return;
        setSharedOverlay(shared);
        if (!shared || suspendSelection.current) return;
        const hostItems = new Set<string>();
        setClaims((current) => {
          const next = { ...current };
          for (const item of shared.items) {
            const ids = item.claimedBy.flatMap((person) => {
              if (person.isHost) {
                hostItems.add(item.id);
                return hostId ? [hostId] : [];
              }
              return person.userId ? [person.userId] : [];
            });
            if (ids.length === 0) continue;
            const merged = [...(next[item.id] ?? [])];
            for (const personId of ids) {
              if (!merged.includes(personId)) merged.push(personId);
            }
            next[item.id] = merged;
          }
          return next;
        });
        if (hostItems.size > 0) {
          setSelectedItemIds((current) => {
            const next = new Set(current);
            for (const itemId of hostItems) next.add(itemId);
            selectedItemRef.current = next;
            return next;
          });
        }
        const hostPerson = shared.participants.find((person) => person.isHost);
        if (hostPerson) setHostDisplayName(publicHostLabel(hostPerson.displayName));
      } catch {
        if (isCurrent()) logger.error('receipt', { code: 'SHARE_STATUS_FAILED' });
      }
    }

    async function loadHostClaims(hostId: string, receiptItems: Item[]) {
      try {
        const hostClaims = await billShareService.fetchHostClaims(id);
        if (!isCurrent() || !hostClaims) return;
        setHostDisplayName(hostClaims.hostDisplayName);
        setConfirmedFingerprint(hostClaims.hostConfirmedAt
          ? buildHostSelectionFingerprint(hostSelectionSlices(receiptItems, hostClaims.claimedItemIds))
          : null);
        if (suspendSelection.current) return;
        const nextSelected = new Set(hostClaims.claimedItemIds);
        selectedItemRef.current = nextSelected;
        setSelectedItemIds(nextSelected);
        setClaims((current) => {
          const next = { ...current };
          for (const itemId of hostClaims.claimedItemIds) {
            const list = [...(next[itemId] ?? [])];
            if (!list.includes(hostId)) list.push(hostId);
            next[itemId] = list;
          }
          return next;
        });
      } catch (error) {
        if (!isCurrent()) return;
        if (error instanceof BillShareServiceError && (error.code === 'UNAUTHORIZED' || error.code === 'INVALID')) return;
        logger.error('receipt', { code: 'HOST_CLAIM_LOAD_FAILED' });
      }
    }

    try {
      const data = await receiptService.getReceiptWithItems(id);
      if (!isCurrent()) return;
      if (!data) {
        setReceiptData(null);
        setNotFound(true);
        return;
      }
      setReceiptData(data);
      setNotFound(false);

      if (!data.receipt.group_id) {
        setMembers([]);
        setClaims({});
        setPaidById(null);
        setActiveMemberId(null);
        await loadHostClaims(data.receipt.host_id, data.items);
        await loadShare(data.receipt.host_id);
        const summary = await receiptService.fetchLedgerSummary(id, shareTokenRef.current);
        if (isCurrent()) setRemoteSummary(summary);
        return;
      }

      try {
        const [roster, savedSplits] = await Promise.all([
          groupService.getGroupMembers(data.receipt.group_id),
          receiptService.getReceiptSplits(data.receipt.id),
        ]);
        if (!isCurrent()) return;
        const memberIds = new Set(roster.map((member) => member.userId));
        const nextClaims: Record<string, string[]> = {};
        for (const split of savedSplits) {
          if (!memberIds.has(split.user_id)) continue;
          for (const itemId of split.item_ids) {
            const existing = nextClaims[itemId] ?? [];
            if (!existing.includes(split.user_id)) existing.push(split.user_id);
            nextClaims[itemId] = existing;
          }
        }
        const preferred = preferredMemberId(data.receipt, roster);
        setMembers(roster);
        setClaims(nextClaims);
        setPaidById(preferred);
        setActiveMemberId(preferred);
      } catch {
        if (!isCurrent()) return;
        logger.error('receipt', { code: 'GROUP_FAILED' });
        setMembers([]);
        setClaims({});
        setPaidById(null);
        setActiveMemberId(null);
      }
      await loadHostClaims(data.receipt.host_id, data.items);
      await loadShare(data.receipt.host_id);
      const summary = await receiptService.fetchLedgerSummary(id, shareTokenRef.current);
      if (isCurrent()) setRemoteSummary(summary);
    } catch {
      if (isCurrent()) logger.error('receipt', { code: 'LEDGER_FAILED' });
    } finally {
      if (isCurrent()) {
        setIsLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useFocusEffect(useCallback(() => {
    if (!receiptId) return;
    let current = true;
    ledgerAlive.current = true;
    void (async () => {
      try {
        await loadLedger(receiptId, () => current);
      } catch (error) {
        if (current) logger.error('receipt', { code: 'LEDGER_FAILED', error });
      } finally {
        if (!current) ledgerAlive.current = false;
      }
    })();
    return () => {
      current = false;
      ledgerAlive.current = false;
    };
  }, [loadLedger, receiptId]));

  useEffect(() => subscribeSettlementChanged(() => {
    if (!receiptId) return;
    ledgerAlive.current = true;
    void loadLedger(receiptId, () => ledgerAlive.current);
  }), [loadLedger, receiptId]);

  useForegroundRefresh(() => {
    if (!receiptId) return;
    ledgerAlive.current = true;
    void loadLedger(receiptId, () => ledgerAlive.current);
  });

  const refreshShared = useCallback(() => {
    if (!receiptId) return;
    const token = shareTokenRef.current;
    if (!token) return;
    const seen = captureEpoch(syncGate.current);
    void (async () => {
      try {
        const [shared, hostClaims] = await Promise.all([
          billShareService.fetchSharedBill(token),
          billShareService.fetchHostClaims(receiptId).catch(() => null),
        ]);
        if (!ledgerAlive.current || !mayApplyRemoteSnapshot(syncGate.current, seen)) return;
        if (shared) setSharedOverlay(shared);
        const summary = await receiptService.fetchLedgerSummary(receiptId, token);
        if (!ledgerAlive.current || !mayApplyRemoteSnapshot(syncGate.current, seen)) return;
        setRemoteSummary(summary);
        if (!hostClaims) return;
        setHostDisplayName(hostClaims.hostDisplayName);
        if (suspendSelection.current) return;
        const nextSelected = new Set(hostClaims.claimedItemIds);
        selectedItemRef.current = nextSelected;
        setSelectedItemIds(nextSelected);
      } catch {
        logger.error('receipt', { code: 'SPLIT_SYNC_FAILED' });
      }
    })();
  }, [receiptId]);

  useSplitRealtime(
    shareEnabled ? shareToken : null,
    refreshShared,
    receiptId ?? null,
  );

  useEffect(() => {
    if (!receiptId || !session?.user.id) return;
    let cancelled = false;
    void listRecentNudgedRecipients(receiptId)
      .then((ids) => {
        if (!cancelled) setNudgedRecipients(ids);
      })
      .catch(() => {
        if (!cancelled) logger.error('notifications', { code: 'NUDGE_LIST_FAILED' });
      });
    return () => {
      cancelled = true;
    };
  }, [receiptId, session?.user.id]);

  const sendNudge = useCallback(async (recipientId: string) => {
    if (!receiptData || nudgingId) return;
    const tapId = createTapId();
    setNudgingId(recipientId);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    try {
      const result = await sendSettlementNudge(receiptData.receipt.id, recipientId, tapId);
      if (result.sent || result.reason === 'NUDGE_COOLDOWN') {
        setNudgedRecipients((current) => (current.includes(recipientId) ? current : [...current, recipientId]));
      }
      if (result.sent) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      Alert.alert('Reminder not sent', result.message || 'Could not send that reminder. Please try again.');
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'NUDGE_COOLDOWN') {
        setNudgedRecipients((current) => (current.includes(recipientId) ? current : [...current, recipientId]));
      }
      logger.error('notifications', { code: code || 'NUDGE_FAILED' });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Alert.alert('Reminder not sent', mapSettlementNudgeError(error));
    } finally {
      setNudgingId(null);
    }
  }, [nudgingId, receiptData]);

  const toggleItem = useCallback((itemId: string) => {
    if (!receiptData) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const previous = selectedItemRef.current;
    const next = new Set(previous);
    if (next.has(itemId)) next.delete(itemId);
    else next.add(itemId);
    selectedItemRef.current = next;
    suspendSelection.current = true;
    setSelectedItemIds(next);
    setConfirmNotice(null);
    setConfirmError(null);
  }, [receiptData]);

  const confirmHostItems = useCallback(async (confirmedCents: number, unclaimedCents: number) => {
    if (confirmLock.current || confirming) return;
    const viewerId = session?.user.id ?? null;
    if (!receiptData) {
      const message = 'This receipt is still loading.';
      setConfirmError(message);
      Alert.alert('Could not confirm your items', message);
      return;
    }
    if (!viewerId) {
      const message = 'Sign in again to confirm your items.';
      setConfirmError(message);
      Alert.alert('Could not confirm your items', message);
      return;
    }
    if (viewerId !== receiptData.receipt.host_id) {
      const message = 'Only the person who paid this bill can confirm items.';
      setConfirmError(message);
      Alert.alert('Could not confirm your items', message);
      return;
    }
    const writes = confirmClaimWrites((receiptData.items ?? []).map((item) => {
      const totalTicks = itemTotalTicks(item);
      const quantity = Math.max(1, Number(item.quantity) || 1);
      const shared = sharedOverlay?.items.find((row) => row.id === item.id);
      return {
        itemId: item.id,
        quantity,
        totalTicks,
        existingTicks: hostExistingClaimTicks({
          quantity,
          totalTicks,
          itemClaimedTicks: item.claimed_ticks ?? 0,
          viewerId,
          sharedClaims: (shared?.claimedBy ?? []).map((person) => ({
            userId: person.userId,
            isHost: person.isHost,
            claimedTwelfths: person.claimedTwelfths,
          })),
        }),
        selected: selectedItemRef.current.has(item.id),
      };
    }));
    const confirmedSelectionFingerprint = buildHostSelectionFingerprint(
      hostSelectionSlices(receiptData.items ?? [], selectedItemRef.current),
    );
    if (selectedItemRef.current.size > 0 && writes.length === 0) {
      const message = 'Choose an item before confirming.';
      setConfirmError(message);
      Alert.alert('Could not confirm your items', message);
      return;
    }
    confirmLock.current = true;
    beginLocalMutation(syncGate.current);
    setConfirmError(null);
    setConfirmNotice(null);
    setConfirming(true);
    try {
      const state = await billShareService.confirmHostItems(receiptData.receipt.id, writes.map((row) => row.itemId));
      if (!state) {
        throw new BillShareServiceError('FAILED', 'Could not confirm your items.');
      }
      const next = new Set(state.claimedItemIds);
      selectedItemRef.current = next;
      suspendSelection.current = false;
      setSelectedItemIds(next);
      setConfirmedFingerprint(confirmedSelectionFingerprint);
      setHostDisplayName(state.hostDisplayName);
      try {
        const token = shareTokenRef.current;
        const summary = await receiptService.fetchLedgerSummary(receiptData.receipt.id, token);
        if (summary) setRemoteSummary(summary);
        if (token) {
          const shared = await billShareService.fetchSharedBill(token);
          if (shared) setSharedOverlay(shared);
        }
      } catch {
        logger.error('receipt', { code: 'LEDGER_REFRESH_FAILED' });
      }
      try {
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch {
        // Simulators and devices without a haptic engine.
      }
      const homeBanner = bannerForHostAction({
        action: 'confirm',
        merchant: receiptData.receipt.restaurant_name || receiptData.receipt.merchant_name || 'Bill',
        receiptId: receiptData.receipt.id,
        totalPence: Math.max(0, confirmedCents) + Math.max(0, unclaimedCents),
        remainingPence: unclaimedCents,
        unclaimedPence: unclaimedCents,
        isSettled: false,
        hostSharePence: confirmedCents,
      });
      if (homeBanner?.kind !== 'settled') {
        showConfirmNotice(confirmItemsSuccessMessage(confirmedCents, unclaimedCents));
      }
    } catch (error) {
      const message = error instanceof BillShareServiceError
        ? error.message
        : mapErrorToUserMessage(error, 'Could not confirm your items.');
      logger.error('receipt', { code: 'HOST_CONFIRM_FAILED' });
      setConfirmError(message);
      try {
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      } catch {
        // Simulators and devices without a haptic engine.
      }
      Alert.alert('Could not confirm your items', message);
    } finally {
      confirmLock.current = false;
      finishLocalMutation(syncGate.current);
      setConfirming(false);
    }
  }, [confirming, receiptData, session?.user.id, sharedOverlay, showConfirmNotice]);

  const closeViewer = useCallback(() => {
    viewerGeneration.current += 1;
    setViewerOpen(false);
    setSignedUrl(null);
    setViewerError(null);
    setViewerLoading(false);
  }, []);

  const openOriginal = useCallback(async (imagePath: string) => {
    const generation = viewerGeneration.current + 1;
    viewerGeneration.current = generation;
    setViewerOpen(true);
    setSignedUrl(null);
    setViewerError(null);
    setViewerLoading(true);
    try {
      const url = await getSignedReceiptImageUrl(imagePath);
      if (viewerGeneration.current !== generation) return;
      setSignedUrl(url);
    } catch (error) {
      if (viewerGeneration.current !== generation) return;
      logger.error('receipt', { code: 'IMAGE_SIGN_FAILED' });
      setViewerError(mapErrorToUserMessage(error, 'Could not open the receipt photo.'));
    } finally {
      if (viewerGeneration.current === generation) setViewerLoading(false);
    }
  }, []);

  const goBack = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    router.back();
  };

  async function shareSplit() {
    if (!receiptData || sharing) return;
    if (receiptData.receipt.reconciliation_status === 'NEEDS_HOST_REVIEW' || (receiptData.receipt.variance_pence ?? 0) !== 0) {
      setShareError('Check the total before sharing this bill.');
      return;
    }
    setSharing(true);
    setShareError(null);
    try {
      const enabled = shareEnabled && shareToken
        ? { shareToken, shareEnabled: true as const }
        : await billShareService.enableBillShare(receiptData.receipt.id);
      shareTokenRef.current = enabled.shareToken;
      setShareToken(enabled.shareToken);
      setShareEnabled(true);
      const merchant = receiptData.receipt.restaurant_name || receiptData.receipt.merchant_name || 'your bill';
      const shareTotalPence = Math.max(
        receiptData.receipt.grand_total_pence ?? 0,
        toMinorUnits(Number(receiptData.receipt.total_amount || 0)),
      );
      const shareRemainingPence = Math.max(
        remoteSummary?.unclaimedTotalPence ?? 0,
        remoteSummary?.unpaidByGuestsPence ?? 0,
      );
      const shareBanner = bannerForHostAction({
        action: 'share',
        merchant,
        receiptId: receiptData.receipt.id,
        totalPence: shareTotalPence,
        remainingPence: shareRemainingPence,
        unclaimedPence: remoteSummary?.unclaimedTotalPence ?? 0,
        unpaidPence: remoteSummary?.unpaidByGuestsPence ?? 0,
        isSettled: false,
        hostSharePence: 0,
      });
      if (shareBanner?.kind === 'settled') return;
      const pounds = (toMinorUnits(Number(receiptData.receipt.total_amount || 0)) / 100).toFixed(2);
      const shareUrl = shareBillUrl(enabled.shareToken);
      await Share.share({
        message: `Split for ${merchant} (£${pounds}) — tap what you had and pay here: ${shareUrl}`,
      });
      const method = await payoutService.getMyPayoutMethod().catch(() => null);
      const hasPayout = Boolean(
        method?.monzoHandle || method?.revolutHandle || method?.paypalHandle || method?.bankAccountNumber,
      );
      if (!hasPayout) setPayoutHint(true);
    } catch (error) {
      const message = error instanceof BillShareServiceError
        ? error.message
        : mapErrorToUserMessage(error, 'Could not create the share link.');
      setShareError(message);
    } finally {
      setSharing(false);
    }
  }

  async function copyShareLink() {
    if (!receiptData || sharing) return;
    setSharing(true);
    setShareError(null);
    try {
      const enabled = shareEnabled && shareToken
        ? { shareToken, shareEnabled: true as const }
        : await billShareService.enableBillShare(receiptData.receipt.id);
      shareTokenRef.current = enabled.shareToken;
      setShareToken(enabled.shareToken);
      setShareEnabled(true);
      await Clipboard.setStringAsync(shareBillUrl(enabled.shareToken));
      Alert.alert('Link copied', 'Send it to anyone at the table.');
    } catch (error) {
      const message = error instanceof BillShareServiceError
        ? error.message
        : mapErrorToUserMessage(error, 'Could not copy the share link.');
      setShareError(message);
    } finally {
      setSharing(false);
    }
  }

  async function saveTableSettings(headcount: number, mode: 'proportional' | 'equal') {
    if (!receiptData) return;
    const previous = receiptData.receipt;
    setReceiptData((current) => (
      current
        ? { ...current, receipt: { ...current.receipt, table_headcount: headcount, service_split_mode: mode } }
        : current
    ));
    try {
      await receiptService.updateSplitSettings(receiptData.receipt.id, {
        tableHeadcount: headcount,
        serviceSplitMode: mode,
      });
    } catch (error) {
      setReceiptData((current) => (current ? { ...current, receipt: previous } : current));
      setShareError(mapErrorToUserMessage(error, 'Could not save split settings.'));
    }
  }

  function askRevokeShare() {
    if (!receiptData || revoking) return;
    Alert.alert('Turn off this link?', 'Friends will no longer be able to open it.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Revoke', style: 'destructive', onPress: () => { void revokeShare(); } },
    ]);
  }

  async function revokeShare() {
    if (!receiptData) return;
    setRevoking(true);
    setShareError(null);
    try {
      await billShareService.revokeBillShare(receiptData.receipt.id);
      shareTokenRef.current = null;
      setShareToken(null);
      setShareEnabled(false);
      setSharedOverlay(null);
    } catch (error) {
      setShareError(error instanceof BillShareServiceError ? error.message : 'Could not turn off the share link.');
    } finally {
      setRevoking(false);
    }
  }

  if (isLoading) {
    return (
      <AmbientScreenBackground>
      <View style={styles.container}>
        <SafeAreaView edges={['top']} style={styles.headerSafe}>
          <View style={styles.headerRow}>
            <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={goBack} hitSlop={12}>
              <Ionicons name="chevron-back" size={22} color={theme.colors.textPrimary} />
            </Pressable>
          </View>
        </SafeAreaView>
        <View style={styles.center}>
          <ActivityIndicator size="large" color={theme.colors.accent} />
        </View>
      </View>
      </AmbientScreenBackground>
    );
  }

  if (notFound || !receiptData) {
    return (
      <AmbientScreenBackground>
      <View style={styles.container}>
        <SafeAreaView edges={['top']} style={styles.headerSafe}>
          <View style={styles.headerRow}>
            <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={goBack} hitSlop={12} style={styles.backRow}>
              <Ionicons name="chevron-back" size={22} color={theme.colors.textPrimary} />
              <Text style={styles.backLabel}>Back</Text>
            </Pressable>
          </View>
        </SafeAreaView>
        <View style={styles.center}>
          <Text style={styles.missingTitle}>Receipt not found</Text>
          <Text style={styles.missingSubtitle}>This receipt was deleted or is no longer available.</Text>
        </View>
      </View>
      </AmbientScreenBackground>
    );
  }

  const { receipt } = receiptData;
  const items = Array.isArray(receiptData.items) ? receiptData.items : [];
  const liveParticipants = sharedOverlay && Array.isArray(sharedOverlay.participants) ? sharedOverlay.participants : [];
  const people = members.map((member) => toAssignee(member));
  const merchantName = receipt.restaurant_name || receipt.merchant_name || 'Ledger';
  const receiptDate = new Date(receipt.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const lineTotalMinor = items.reduce((sum, item) => sum + lineMinor(item), 0);
  const receiptTotalMinor = toMinorUnits(Number(receipt.total_amount || 0));
  const discrepancy = receiptDiscrepancy(lineTotalMinor, receiptTotalMinor);
  const differenceLabel = discrepancy.differenceMinor > 0
    ? `${formatPence(discrepancy.differenceMinor)} short of the receipt`
    : `${formatPence(Math.abs(discrepancy.differenceMinor))} over the receipt`;
  const viewerIsHost = session?.user.id === receipt.host_id;
  const hostPreviewIds = viewerIsHost ? [...selectedItemIds] : [];
  const hostParticipantId = sharedOverlay?.participants.find((person) => person.isHost)?.id ?? receipt.host_id;
  const currentFingerprint = buildHostSelectionFingerprint(
    viewerIsHost ? hostSelectionSlices(items, selectedItemIds) : [],
  );
  const confirmPhase = confirmPhaseFromFingerprint({
    saving: confirming,
    failed: confirmError != null,
    confirmedFingerprint,
    currentFingerprint,
  });
  const selectionPence = hostSelectedPenceFromFingerprint(currentFingerprint);
  const payerName = publicHostLabel(hostDisplayName);
  const settlement = deriveReceiptSettlementState(receiptDetailSettlementInput({
    totalAmount: Number(receipt.total_amount || 0),
    grandTotalPence: receipt.grand_total_pence,
    payerName,
    hostId: receipt.host_id,
    payerId: receipt.paid_by ?? receipt.host_id,
    viewerIsHost,
    items: items.map((item) => ({
      id: item.id,
      lineTotalCents: resolvedLineTotalCents(item.line_total_pence, Number(item.price) || 0, Number(item.quantity) || 1),
      quantity: Number(item.quantity) || 1,
      totalTicks: item.total_ticks ?? null,
      claimedTicks: item.claimed_ticks ?? null,
      splitMode: item.split_mode ?? null,
    })),
    hostSelectedIds: hostPreviewIds,
    assigneesByItemId: claims,
    sharedItems: (sharedOverlay?.items ?? []).map((item) => ({
      id: item.id,
      claimedBy: item.claimedBy.map((person) => ({
        id: person.id,
        userId: person.userId,
        isHost: person.isHost,
        claimedTwelfths: person.claimedTwelfths,
      })),
    })),
    participants: liveParticipants.map((person) => ({
      id: person.id,
      userId: person.userId,
      isHost: person.isHost,
      isPaid: resolveParticipantPaidStatus({
        participantId: person.id,
        userId: person.userId,
        guestSessionId: person.guestSessionId,
        isHost: person.isHost,
        isPaid: person.isPaid,
        paidAt: person.paidAt,
        payerId: receipt.paid_by ?? receipt.host_id,
        hostId: receipt.host_id,
      }),
    })),
  }));
  const archived = Boolean(receipt.settled_at) || receipt.status === 'settled';
  const variancePence = receipt.variance_pence ?? 0;
  const reconciliationStatus = receipt.reconciliation_status ?? null;
  const servicePence = receipt.service_charge_pence ?? toMinorUnits(Number(receipt.service_charge || 0));
  const discountPence = receipt.discount_pence ?? 0;
  const claimablePence = receipt.claimable_subtotal_pence ?? Math.max(lineTotalMinor, 0);
  const grandPence = receipt.grand_total_pence ?? receiptTotalMinor;
  const localSummary = sharedOverlay
    ? summaryFromSharedBill({
      totalPence: sharedOverlay.bill.totalPence || grandPence,
      servicePence: sharedOverlay.bill.serviceChargePence || servicePence,
      informationalVatPence: receipt.informational_vat_pence ?? sharedOverlay.bill.informationalVatPence,
      serviceAssignment: receipt.service_split_mode === 'equal' ? 'equal' : sharedOverlay.bill.serviceAssignment,
      servicePartySize: receipt.table_headcount ?? sharedOverlay.bill.servicePartySize,
      explicitSettled: archived,
      participants: sharedOverlay.participants.map((person) => ({
        id: person.id,
        displayName: person.displayName,
        isHost: person.isHost,
        isPaid: person.isPaid,
      })),
      items: sharedOverlay.items.map((item) => ({
        id: item.id,
        quantity: item.quantity,
        lineTotalPence: item.lineTotalPence,
        claimedBy: item.claimedBy.map((entry) => ({
          id: entry.id,
          claimedTwelfths: entry.claimedTwelfths,
          isHost: entry.isHost,
        })),
      })),
    })
    : buildCanonicalLedgerSummary({
      grandTotalPence: grandPence,
      claimableSubtotalPence: claimablePence,
      serviceChargePence: servicePence,
      discountPence,
      informationalVatPence: receipt.informational_vat_pence,
      serviceSplitMode: receipt.service_split_mode === 'equal' ? 'equal' : 'proportional',
      tableHeadcount: receipt.table_headcount ?? null,
      explicitSettled: archived,
      items: items.map((item) => ({
        id: item.id,
        lineTotalPence: item.line_total_pence ?? lineMinor(item),
        splitMode: item.split_mode ?? (item.quantity > 1 ? 'units' : 'single'),
        totalTicks: item.total_ticks ?? Math.max(1, item.quantity) * 720720,
        claimedTicks: item.claimed_ticks ?? 0,
      })),
      participants: [{ id: hostParticipantId, displayName: hostDisplayName, isHost: true, paid: true }],
      claims: [],
    });
  const summary = remoteSummary ?? localSummary;
  const headerSettled = archived;
  const billSettled = archived || settlement.status === 'all_settled';
  const needsReview = hostReviewWarningVisible({
    variancePence,
    reconciliationStatus,
    settled: billSettled,
  });
  const dateLabel = formatLedgerDate(receipt.scanned_on) ?? formatLedgerDate(receipt.created_at);
  const showCheckDate = checkDateVisible({
    scannedOn: receipt.scanned_on,
    createdAt: receipt.created_at,
    variancePence,
    reconciliationStatus,
    settled: billSettled,
  });
  const reviewPill = getReceiptStatusPill({
    settled: false,
    variancePence,
    reconciliationStatus,
    remainingPence: settlement.amountLeftCents,
  });
  const statusPill = needsReview
    ? reviewPill
    : { tone: settlement.pillTone, label: settlement.pillLabel };
  const serviceSplitMode = receipt.service_split_mode === 'equal' ? 'equal' : 'proportional';
  const viewerId = session?.user.id ?? null;
  const confirmShare = resolveReceiptConfirmShare({
    ledgerSummary: remoteSummary,
    currentUserId: viewerId,
    viewerIsHost,
    serviceSplitMode,
    servicePence,
    discountPence,
    claimablePence: Math.max(claimablePence, 0),
    equalPartySize: serviceSplitMode === 'equal'
      ? (receipt.service_party_size ?? receipt.table_headcount ?? Math.max(liveParticipants.length, members.length, 1))
      : null,
    items: items.map((item) => {
      const totalTicks = itemTotalTicks(item);
      const shared = sharedOverlay?.items.find((row) => row.id === item.id);
        return {
        lineTotalPence: resolvedLineTotalCents(item.line_total_pence, Number(item.price) || 0, Number(item.quantity) || 1),
        totalTicks,
        claimedTicks: cappedStoredTicks(
          item.claimed_ticks,
          viewerClaimedTicks({
            quantity: Math.max(1, Number(item.quantity) || 1),
            totalTicks,
            itemClaimedTicks: item.claimed_ticks ?? 0,
            viewerId,
            viewerIsHost,
            claimantIds: claims[item.id] ?? [],
            sharedClaims: (shared?.claimedBy ?? []).map((person) => ({
              userId: person.userId,
              isHost: person.isHost,
              claimedTwelfths: person.claimedTwelfths,
            })),
            selected: viewerIsHost && selectedItemIds.has(item.id),
          }),
          totalTicks,
        ),
      };
    }),
  });
  const confirmTotalPence = confirmShare.totalPence > 0 ? confirmShare.totalPence : selectionPence;
  const soloHostClaim = !settlement.isSettled && settlement.paidGuestCents === 0 && settlement.unpaidGuestCents === 0;
  const balancedUnclaimedPence = confirmShare.itemsPence > 0 && soloHostClaim
    ? Math.max(0, settlement.totalCents - confirmShare.totalPence)
    : settlement.unclaimedCents;
  const heroLabel = balancedUnclaimedPence === settlement.unclaimedCents
    ? settlement.heroLabel
    : `${formatPence(balancedUnclaimedPence)} left`;
  const amountLeftPence = balancedUnclaimedPence === settlement.unclaimedCents
    ? settlement.amountLeftCents
    : balancedUnclaimedPence;
  const footerState = getReceiptFooterState({
    settled: headerSettled,
    selectedCount: hostPreviewIds.length,
    hasUnconfirmedChanges: viewerIsHost && confirmPhase !== 'confirmed' && (hostPreviewIds.length > 0 || confirmPhase === 'saving'),
    shareLinkShared: shareEnabled,
    confirmAmountLabel: formatPence(confirmTotalPence),
    adjustmentPreview: confirmShare.subtitle,
    viewerIsHost,
    needsReview,
  });
  const footerButtons = applyConfirmFooter({
    buttons: footerState.buttons,
    phase: confirmPhase,
    amountLabel: formatPence(confirmTotalPence),
    amountLeftCents: amountLeftPence,
    viewerIsHost,
    archived: headerSettled,
    needsReview,
    selectedCount: hostPreviewIds.length,
  });
  const showHeroShare = !needsReview && !headerSettled && !footerButtons.some((button) => button.id === 'share');
  const tableHeadcount = typeof receipt.table_headcount === 'number' && receipt.table_headcount >= 1 ? receipt.table_headcount : 0;
  const tableLabel = tableChipText({
    serviceSplitMode,
    hasTableSharedItem: items.some((item) => item.split_mode === 'table_shared'),
    tableHeadcount: receipt.table_headcount ?? null,
    participantCount: Math.max(liveParticipants.length, members.length, 1),
  });
  const breakdownRows = getBreakdownRows({
    subtotalPence: toMinorUnits(Number(receipt.subtotal || 0)),
    taxPence: toMinorUnits(Number(receipt.tax_amount || 0)),
    servicePence,
    discountPence,
    tipPence: toMinorUnits(Number(receipt.tip_amount || 0)),
    totalPence: receiptTotalMinor,
  });
  const totalPence = settlement.totalCents;
  const claimedOrPaidRatio = totalPence > 0
    ? Math.min(1, Math.max(0, (totalPence - amountLeftPence) / totalPence))
    : 0;
  const progressSettled = claimedOrPaidRatio >= 1;
  const vatLine = vatCaption(summary.vatPence, summary.grandTotalPence);

  async function refreshSubtotal(nextItems: Item[]) {
    const nextMinor = nextItems.reduce((sum, item) => sum + lineMinor(item), 0);
    const updated = await receiptService.updateReceiptTotals(receipt.id, { subtotal: penceToPounds(nextMinor) });
    setReceiptData((current) => current ? { ...current, receipt: { ...current.receipt, ...updated }, items: nextItems } : current);
  }

  async function commitAdjustment() {
    if (adjusting) return;
    const pricePence = parseGBPToPence(draftPrice);
    if (pricePence == null) {
      setAdjustError('Enter a price in pounds.');
      return;
    }
    setAdjusting(true);
    setAdjustError(null);
    try {
      if (adjustMode === 'add') {
        const name = draftName.trim();
        if (!name) {
          setAdjustError('Name the missing item.');
          setAdjusting(false);
          return;
        }
        const created = await receiptService.addScannedItems(receipt.id, [{
          original_name: name,
          display_name: name,
          price: penceToPounds(pricePence),
          quantity: 1,
          is_tax_exempt: false,
        }]);
        await refreshSubtotal([...items, ...created]);
      } else if (editingItemId) {
        await receiptService.updateItemPrice(editingItemId, penceToPounds(pricePence));
        const nextItems = items.map((item) => item.id === editingItemId ? { ...item, price: penceToPounds(pricePence) } : item);
        await refreshSubtotal(nextItems);
      }
      setAdjustMode(null);
      setDraftName('');
      setDraftPrice('');
      setEditingItemId(null);
    } catch (error) {
      logger.error('receipt', { code: 'RECONCILE_FAILED' });
      setAdjustError(mapErrorToUserMessage(error, 'Could not update the bill.'));
    } finally {
      setAdjusting(false);
    }
  }

  function askMarkSettled() {
    if (togglingSettled) return;
    const printedMinor = receipt.grand_total_pence ?? receiptTotalMinor;
    const claimedMinor = items.reduce((sum, item) => (
      sum + claimedSlicePence(item.line_total_pence ?? lineMinor(item), itemTotalTicks(item), item.claimed_ticks ?? 0)
    ), 0);
    const participantRows = summary.participants.map((person) => ({
      owedMinor: person.totalPence,
      paidMinor: person.paidPence,
    }));
    const assignedMinor = participantRows.length > 0
      ? participantRows.reduce((sum, person) => sum + person.owedMinor, 0)
      : claimedMinor;
    const gate = canSettleBill({
      printedTotalMinor: printedMinor,
      assignedMinor,
      participants: participantRows,
    });
    if (!gate.ok) {
      Alert.alert('Cannot settle yet', gate.reason ?? 'Check the remaining balance.');
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const sharedGroup = Boolean(receipt.group_id) && members.length > 1;
    Alert.alert(
      'Mark receipt as settled?',
      sharedGroup
        ? 'This archives the receipt into Settlement History to keep your active list clean. It will not change group cash balances—record a payment in Balances to clear debts.'
        : 'This moves the receipt out of Active Receipts and into Settlement History. You can reopen it anytime.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Mark Settled', onPress: () => { void commitSettled(true); } },
      ],
    );
  }

  function askReopen() {
    if (togglingSettled) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    Alert.alert('Move this receipt back to Active Receipts?', undefined, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Reopen', onPress: () => { void commitSettled(false); } },
    ]);
  }

  async function commitSettled(settled: boolean) {
    if (togglingSettled) return;
    const previous = receipt;
    setTogglingSettled(true);
    setReceiptData((current) => (
      current
        ? {
          ...current,
          receipt: {
            ...current.receipt,
            settled_at: settled ? new Date().toISOString() : null,
            settled_by: settled ? session?.user.id ?? current.receipt.settled_by : null,
          },
        }
        : current
    ));
    try {
      const updated = await receiptService.setReceiptSettled(receipt.id, settled);
      setReceiptData((current) => (
        current ? { ...current, receipt: { ...current.receipt, settled_at: updated.settled_at, settled_by: updated.settled_by, status: updated.status } } : current
      ));
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (settled) {
        const banner = bannerForHostAction({
          action: 'settle',
          merchant: merchantName,
          receiptId: receipt.id,
          totalPence: settlement.totalPence,
          remainingPence: settlement.amountLeftPence,
          unclaimedPence: settlement.unclaimedPence,
          unpaidPence: settlement.unpaidGuestPence,
          isSettled: settlement.isSettled,
          hostSharePence: confirmShare.totalPence,
        });
        try {
          router.dismissAll();
        } catch {
          // Already on the first screen.
        }
        router.replace({
          pathname: '/(tabs)',
          params: homeBannerParams(banner?.kind === 'settled' ? banner : null),
        });
      }
    } catch (error) {
      setReceiptData((current) => (current ? { ...current, receipt: previous } : current));
      logger.error('receipt', { code: 'ARCHIVE_FAILED' });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Alert.alert('Could not update receipt', mapErrorToUserMessage(error, 'Try again.'));
    } finally {
      setTogglingSettled(false);
    }
  }

  return (
    <AmbientScreenBackground>
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false, title: merchantName }} />

      <SafeAreaView edges={['top']} style={styles.headerSafe}>
        <View style={styles.headerRow}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={goBack} hitSlop={12}>
            <Ionicons name="chevron-back" size={22} color={theme.colors.textPrimary} />
          </Pressable>
          <View style={styles.headerIdentity}>
            <MerchantLogo
              merchantName={merchantName}
              size={36}
              borderRadius={10}
              fallbackIcon={<CategoryIconTile title={merchantName} size={36} />}
            />
            <View style={styles.headerCenter}>
            <Text style={styles.headerTitle} numberOfLines={1}>{merchantName}</Text>
            {showCheckDate ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Check date"
                onPress={() => Alert.alert('Check date', 'The date on this receipt was covered. Confirm it on the paper bill.')}
              >
                <Text style={styles.checkDate}>Check date</Text>
              </Pressable>
            ) : (
              <Text style={styles.headerDate} numberOfLines={1}>{dateLabel ?? receiptDate}</Text>
            )}
            {archived ? <Text style={styles.readOnly}>Settled · read only</Text> : null}
            </View>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Split settings"
            hitSlop={12}
            onPress={() => setSettingsOpen(true)}
            style={styles.settingsButton}
          >
            <Ionicons name="ellipsis-horizontal" size={20} color={theme.colors.textPrimary} />
          </Pressable>
        </View>
      </SafeAreaView>

      <ScrollView
        contentContainerStyle={[styles.scrollContent, { paddingBottom: footerHeight + 24 }]}
        showsVerticalScrollIndicator={false}
        refreshControl={(
          <RefreshControl
            refreshing={refreshing}
            tintColor={theme.colors.accent}
            onRefresh={() => {
              if (!receiptId) return;
              setRefreshing(true);
              void loadLedger(receiptId, () => ledgerAlive.current);
            }}
          />
        )}
      >
        <View style={styles.heroCard}>
          <LinearGradient
            pointerEvents="none"
            colors={['rgba(99, 102, 241, 0.08)', 'rgba(129, 140, 248, 0.06)', 'rgba(9, 9, 15, 0)']}
            start={{ x: 0, y: 0 }}
            end={{ x: 0.85, y: 1 }}
            style={StyleSheet.absoluteFill}
          />
          <View style={styles.heroCardInner}>
          <Text style={styles.heroMeta}>{`Total ${formatPence(settlement.totalCents)} · Paid by ${payerName}`}</Text>
          {tableLabel ? <Text style={styles.tableChip}>{tableLabel}</Text> : null}
          <View style={styles.heroFigureRow}>
            <Text style={styles.heroFigure}>{heroLabel}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={statusPill.label}
              disabled={statusPill.tone !== 'warning'}
              onPress={() => {
                if (statusPill.tone === 'warning') setInspectingTotal(true);
              }}
              style={[
                styles.statusPill,
                statusPill.tone === 'settled'
                  ? styles.statusPillSettled
                  : statusPill.tone === 'warning' || statusPill.tone === 'unclaimed'
                    ? styles.statusPillUnclaimed
                    : statusPill.tone === 'awaiting'
                      ? styles.statusPillAwaiting
                      : styles.statusPillNeutral,
              ]}
            >
              <Text
                style={[
                  styles.statusPillText,
                  statusPill.tone === 'settled'
                    ? styles.statusPillTextSettled
                    : statusPill.tone === 'warning' || statusPill.tone === 'unclaimed'
                      ? styles.statusPillTextWarning
                      : statusPill.tone === 'awaiting'
                        ? styles.statusPillTextAwaiting
                        : styles.statusPillTextNeutral,
                ]}
              >
                {statusPill.label}
              </Text>
            </Pressable>
          </View>
          <View
            accessibilityRole="progressbar"
            accessibilityValue={{ min: 0, max: 1, now: claimedOrPaidRatio }}
            style={styles.progressTrackWide}
          >
            <LinearGradient
              colors={progressSettled ? ['#10B981', '#10B981'] : ['#6366F1', '#818CF8']}
              start={{ x: 0, y: 0.5 }}
              end={{ x: 1, y: 0.5 }}
              style={[styles.progressFillWide, { width: `${claimedOrPaidRatio * 100}%` }]}
            />
          </View>
          <View style={styles.progressMetaRow}>
            <Text style={styles.progressMeta}>{`${settlement.claimedItemsCount} of ${settlement.totalItemsCount} items claimed`}</Text>
            <Text style={[styles.progressMeta, styles.progressMetaEnd]}>
              {balancedUnclaimedPence === settlement.unclaimedCents
                ? settlement.subLabel
                : settlement.subLabel.replace(formatPence(settlement.unclaimedCents), formatPence(balancedUnclaimedPence))}
            </Text>
          </View>
          {showHeroShare ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Share split link"
              disabled={sharing}
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                void shareSplit();
              }}
              style={({ pressed }) => [styles.heroShare, pressed && styles.heroSharePressed]}
            >
              <Text style={styles.heroShareText}>{sharing ? 'Sharing…' : 'Share Split Link'}</Text>
            </Pressable>
          ) : null}
          </View>
        </View>
        {needsReview ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Inspect bill total" onPress={() => setInspectingTotal(true)} style={styles.reviewBanner}>
            <Text style={styles.reviewBannerText}>{HOST_REVIEW_WARNING}</Text>
          </Pressable>
        ) : null}
        {shareError ? <Text style={styles.errorText}>{shareError}</Text> : null}
        {payoutHint ? (
          <View style={styles.payoutHint}>
            <Text style={styles.payoutHintText}>Payout details are optional. Add a Monzo, Revolut, or bank account in Settings whenever you want friends to pay you in one tap.</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Dismiss payout reminder" hitSlop={8} onPress={() => setPayoutHint(false)} style={styles.payoutHintDismiss}>
              <Ionicons name="close" size={14} color={theme.colors.textSecondary} />
            </Pressable>
          </View>
        ) : null}
        {receipt.image_path ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="View original receipt"
            onPress={() => {
              const imagePath = receipt.image_path;
              if (!imagePath) return;
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              void openOriginal(imagePath);
            }}
            style={styles.quietLink}
          >
            <Text style={styles.quietLinkText}>View original receipt</Text>
          </Pressable>
        ) : null}
        {receipt.website ? (
          <Pressable accessibilityRole="link" onPress={() => Linking.openURL(receipt.website!.startsWith('http') ? receipt.website! : `https://${receipt.website}`)} style={styles.quietLink}>
            <Text style={styles.quietLinkText}>Book again</Text>
          </Pressable>
        ) : null}

        {inspectingTotal ? (
          <View style={styles.reconcile}>
            <Text style={styles.reconcileTitle}>Lines and total do not match</Text>
            <Text style={styles.reconcileBody}>
              {`Sum of items ${formatPence(discrepancy.itemsMinor)}. Receipt total ${formatPence(discrepancy.receiptTotalMinor)}. ${differenceLabel}.`}
            </Text>
            <View style={styles.reconcileActions}>
              <Pressable accessibilityRole="button" accessibilityLabel="Add a missing item" onPress={() => { setAdjustMode('add'); setAdjustError(null); }} style={styles.reconcileChip}>
                <Text style={styles.reconcileChipText}>Add item</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="Edit an item price" onPress={() => { setAdjustMode('edit'); setAdjustError(null); }} style={styles.reconcileChip}>
                <Text style={styles.reconcileChipText}>Edit price</Text>
              </Pressable>
            </View>
            {adjustMode === 'edit' ? (
              <View style={styles.reconcileList}>
                {items.map((item) => (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    onPress={() => setEditingItemId(item.id)}
                    style={[styles.reconcileChoice, editingItemId === item.id && styles.reconcileChipOn]}
                  >
                    <Text style={styles.reconcileChoiceText} numberOfLines={1}>{item.display_name || item.original_name}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            {Boolean(adjustMode === 'add' || (adjustMode === 'edit' && editingItemId)) ? (
              <View style={styles.reconcileForm}>
                {adjustMode === 'add' ? (
                  <TextInput
                    accessibilityLabel="Missing item name"
                    placeholder="Item"
                    placeholderTextColor={theme.colors.textMuted}
                    value={draftName}
                    onChangeText={setDraftName}
                    style={styles.reconcileInput}
                  />
                ) : null}
                <TextInput
                  accessibilityLabel="Item price"
                  placeholder="0.00"
                  keyboardType="decimal-pad"
                  placeholderTextColor={theme.colors.textMuted}
                  value={draftPrice}
                  onChangeText={setDraftPrice}
                  style={styles.reconcileInput}
                />
                <Pressable accessibilityRole="button" accessibilityLabel="Save adjustment" disabled={adjusting} onPress={() => { void commitAdjustment(); }} style={styles.reconcileSave}>
                  <Text style={styles.reconcileSaveText}>{adjusting ? 'Saving' : 'Save'}</Text>
                </Pressable>
              </View>
            ) : null}
            {adjustError ? <Text style={styles.reconcileError}>{adjustError}</Text> : null}
          </View>
        ) : null}

        <Text style={styles.sectionHeading}>Items</Text>
        <View style={styles.ledgerCard}>
          {items.map((item, index) => {
            const assigned = people.filter((person) => (claims[item.id] ?? []).includes(person.id));
            const guests = (sharedOverlay?.items.find((row) => row.id === item.id)?.claimedBy ?? [])
              .filter((person) => !assigned.some((member) => member.id === person.userId || member.id === person.id))
              .map((person) => ({ id: person.id, name: person.displayName }));
            const highlighted = selectedItemIds.has(item.id);
            return (
              <View key={item.id}>
                {index > 0 ? <View style={styles.itemDivider} /> : null}
                <LedgerItem
                  item={item}
                  priceMinor={item.line_total_pence ?? lineMinor(item)}
                  highlighted={highlighted}
                  assignees={[...assigned, ...guests]}
                  activeMemberId={activeMemberId}
                  onToggle={viewerIsHost && !headerSettled ? toggleItem : () => undefined}
                />
              </View>
            );
          })}
          {servicePence > 0 ? (
            <>
              <View style={styles.itemDivider} />
              <View style={styles.serviceRow}>
                <Text style={styles.itemName}>Service charge</Text>
                <Text style={styles.serviceAmount}>{formatPence(servicePence)}</Text>
              </View>
            </>
          ) : null}
        </View>

        {liveParticipants.length > 0 ? (
          <View>
            <Text style={styles.sectionHeading}>Settlements</Text>
            <View style={styles.ledgerCard}>
              {liveParticipants.map((person, index) => {
                const owed = settlementDisplayPence({
                  summary,
                  participantId: person.id,
                  userId: person.userId,
                  isHost: person.isHost,
                });
                const guestPaid = resolveParticipantPaidStatus({
                  participantId: person.id,
                  userId: person.userId,
                  guestSessionId: person.guestSessionId,
                  isHost: person.isHost,
                  isPaid: person.isPaid,
                  paidAt: person.paidAt,
                  payerId: receipt.paid_by ?? receipt.host_id,
                  hostId: receipt.host_id,
                });
                const creditorId = paidById ?? receipt.host_id;
                const showNudge = viewerIsHost
                  && !person.isHost
                  && !headerSettled
                  && person.userId
                  && person.userId !== session?.user.id
                  && person.userId !== creditorId
                  && owed > 0;
                const alreadyNudged = person.userId ? nudgedRecipients.includes(person.userId) : false;
                return (
                  <View key={person.id} style={[styles.settlementRow, index > 0 && styles.itemDivider]}>
                    <View style={styles.settlementIdentity}>
                      <AvatarBadge name={person.displayName} userId={person.userId ?? person.id} size={28} active={person.isHost} />
                      <View style={styles.settlementCopy}>
                        <Text style={styles.settlementName} numberOfLines={1}>{person.displayName}</Text>
                        <Text style={styles.settlementAmount}>{formatPence(owed)}</Text>
                      </View>
                    </View>
                    <View style={[styles.settlementPill, guestPaid ? styles.settlementPillPaid : styles.settlementPillOwes]}>
                      <Text style={styles.settlementPillText}>{guestPaid ? 'Paid' : `Owes ${formatPence(owed)}`}</Text>
                    </View>
                    {showNudge && person.userId ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={alreadyNudged ? 'Nudged' : `Nudge ${person.displayName}`}
                        disabled={alreadyNudged || nudgingId !== null}
                        onPress={() => { void sendNudge(person.userId as string); }}
                        style={styles.nudgeText}
                      >
                        <Text style={styles.nudgeTextLabel}>{nudgingId === person.userId ? 'Sending' : alreadyNudged ? 'Nudged' : 'Nudge'}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        <Text style={styles.sectionHeading}>Breakdown</Text>
        <View style={styles.ledgerCard}>
          {breakdownRows.map((row) => (
            <View key={row.label} style={styles.breakdownRow}>
              <Text style={[styles.breakdownLabel, row.emphasis && styles.breakdownLabelStrong]}>{row.label}</Text>
              <Text style={[styles.breakdownAmount, row.emphasis && styles.breakdownAmountStrong]}>{formatPence(row.pence)}</Text>
            </View>
          ))}
          <Text style={styles.breakdownCaption}>{breakdownCaption(reconciliationStatus)}</Text>
          {vatLine ? <Text style={styles.vatCaption}>{vatLine}</Text> : null}
        </View>
      </ScrollView>

      <View
        onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
        style={[styles.bottomBar, { paddingBottom: Math.max(insets.bottom, 12) }]}
      >
        {confirmNotice ? (
          <View accessibilityLiveRegion="polite" style={styles.confirmToast}>
            <Text style={styles.confirmToastText}>{confirmNotice}</Text>
          </View>
        ) : null}
        {confirmError ? (
          <View accessibilityLiveRegion="assertive" style={styles.confirmErrorBanner}>
            <Text style={styles.confirmErrorText}>{confirmError}</Text>
          </View>
        ) : null}
        {footerState.adjustmentPreview ? <Text style={styles.adjustmentPreview}>{footerState.adjustmentPreview}</Text> : null}
        {footerButtons.map((button) => {
          const savingButton = confirmPhase === 'saving' && (button.id === 'confirm' || button.id === 'confirm-none');
          return (
            <GlossyButton
              key={button.id}
              variant={button.role === 'primary' ? 'iris' : 'glass'}
              label={button.label}
              accessibilityLabel={button.label}
              loading={savingButton || (button.id === 'share' && sharing)}
              showLabelWhileLoading={savingButton}
              labelColor={button.id === 'confirm' && confirmPhase === 'confirmed' ? theme.colors.positive : undefined}
              disabled={button.id === 'assign' && items.length === 0}
              onPress={() => {
                if (button.id === 'confirm' || button.id === 'confirm-none') {
                  if (confirmPhase === 'confirmed') {
                    showConfirmNotice(confirmItemsSuccessMessage(confirmShare.totalPence, settlement.unclaimedCents));
                    return;
                  }
                  void confirmHostItems(confirmTotalPence, balancedUnclaimedPence);
                  return;
                }
                if (button.id === 'share') {
                  void shareSplit();
                  return;
                }
                if (button.id === 'assign') {
                  if (!receiptId || items.length === 0) return;
                  router.push({ pathname: '/split', params: { id: receiptId } });
                  return;
                }
                goBack();
              }}
              style={styles.cta}
            />
          );
        })}
      </View>
      <Modal visible={settingsOpen} animationType="slide" transparent statusBarTranslucent onRequestClose={() => setSettingsOpen(false)}>
        <View style={styles.sheetScrim}>
          <Pressable accessibilityRole="button" accessibilityLabel="Close split settings" style={StyleSheet.absoluteFill} onPress={() => setSettingsOpen(false)} />
          <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
            <Text style={styles.sheetTitle}>Split settings</Text>
            <Text style={styles.sheetLabel}>People at table</Text>
            <View style={styles.headcountRow}>
              {[2, 3, 4, 5, 6, 7].map((count) => (
                <Pressable
                  key={count}
                  accessibilityRole="button"
                  accessibilityState={{ selected: tableHeadcount === count }}
                  onPress={() => { void saveTableSettings(count, serviceSplitMode); }}
                  style={[styles.headcountPill, tableHeadcount === count && styles.headcountPillOn]}
                >
                  <Text style={styles.headcountText}>{count}</Text>
                </Pressable>
              ))}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: tableHeadcount >= 8 }}
                onPress={() => { void saveTableSettings(Math.max(8, tableHeadcount, members.length || 8), serviceSplitMode); }}
                style={[styles.headcountPill, tableHeadcount >= 8 && styles.headcountPillOn]}
              >
                <Text style={styles.headcountText}>8+</Text>
              </Pressable>
            </View>
            <Text style={styles.sheetLabel}>Service charge split</Text>
            <View style={styles.modeRow}>
              {(['proportional', 'equal'] as const).map((mode) => {
                const enabled = servicePence > 0;
                const selected = serviceSplitMode === mode;
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled: !enabled }}
                    disabled={!enabled}
                    onPress={() => { void saveTableSettings(tableHeadcount >= 2 ? tableHeadcount : Math.max(2, members.length), mode); }}
                    style={[styles.modePill, selected && enabled && styles.modePillOn, !enabled && styles.modePillOff]}
                  >
                    <Text style={[styles.modeText, selected && enabled && styles.modeTextOn]}>{mode === 'equal' ? 'Equal' : 'Proportional'}</Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={styles.sheetLabel}>Share link</Text>
            <View style={styles.modeRow}>
              <Pressable accessibilityRole="button" disabled={sharing} onPress={() => { void copyShareLink(); }} style={styles.modePill}>
                <Text style={styles.modeText}>{sharing ? 'Copying' : 'Copy link'}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={!shareEnabled || revoking} onPress={askRevokeShare} style={styles.modePill}>
                <Text style={styles.modeText}>{revoking ? 'Revoking' : 'Revoke link'}</Text>
              </Pressable>
            </View>
            <Text style={styles.sheetLabel}>Bill status</Text>
            <Pressable
              accessibilityRole="button"
              disabled={togglingSettled}
              onPress={headerSettled ? askReopen : askMarkSettled}
              style={styles.modePill}
            >
              <Text style={styles.modeText}>{togglingSettled ? 'Updating' : headerSettled ? 'Reopen bill' : 'Mark bill settled'}</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <Modal
        visible={viewerOpen}
        animationType="fade"
        transparent
        statusBarTranslucent
        onRequestClose={closeViewer}
      >
        <View style={styles.viewer}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss receipt photo"
            style={StyleSheet.absoluteFill}
            onPress={closeViewer}
          />
          {viewerLoading ? (
            <View pointerEvents="none" style={styles.viewerCenter}>
              <ActivityIndicator accessibilityLabel="Loading receipt photo" color={theme.colors.textPrimary} size="large" />
            </View>
          ) : null}
          {viewerError ? (
            <View pointerEvents="box-none" style={styles.viewerCenter}>
              <Text style={styles.viewerError}>{viewerError}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Retry receipt photo"
                onPress={() => {
                  const imagePath = receipt.image_path;
                  if (!imagePath) return;
                  void openOriginal(imagePath);
                }}
                style={({ pressed }) => [styles.viewerRetry, pressed && styles.originalButtonPressed]}
              >
                <Text style={styles.viewerRetryText}>Retry</Text>
              </Pressable>
            </View>
          ) : null}
          {signedUrl ? (
            <ScrollView
              pointerEvents="box-none"
              style={styles.viewerScroll}
              contentContainerStyle={styles.viewerScrollContent}
              maximumZoomScale={4}
              minimumZoomScale={1}
              centerContent
              bouncesZoom
              showsHorizontalScrollIndicator={false}
              showsVerticalScrollIndicator={false}
            >
              <View
                onStartShouldSetResponder={() => true}
                style={styles.viewerImageFrame}
              >
                <Image
                  accessibilityLabel="Original receipt"
                  source={{ uri: signedUrl }}
                  style={{ width: windowWidth, height: Math.max(windowHeight - insets.top - insets.bottom - 120, 240) }}
                  contentFit="contain"
                  onError={() => {
                    setSignedUrl(null);
                    setViewerError(mapErrorToUserMessage(new Error('This receipt photo link expired. Try again.'), 'Could not open the receipt photo.'));
                  }}
                />
              </View>
            </ScrollView>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close receipt photo"
            hitSlop={12}
            onPress={closeViewer}
            style={({ pressed }) => [
              styles.viewerClose,
              { top: Math.max(insets.top, 16) + 8 },
              pressed && styles.viewerClosePressed,
            ]}
          >
            <Ionicons name="close" size={22} color={theme.colors.textPrimary} />
          </Pressable>
        </View>
      </Modal>
    </View>
    </AmbientScreenBackground>
  );
}

function preferredMemberId(receipt: Receipt, roster: GroupMemberProfile[]) {
  const preferred = receipt.paid_by ?? receipt.host_id;
  if (roster.some((member) => member.userId === preferred)) return preferred;
  if (roster.some((member) => member.userId === receipt.host_id)) return receipt.host_id;
  return roster[0]?.userId ?? null;
}

function toAssignee(member: GroupMemberProfile): Assignee {
  return {
    id: member.userId,
    name: member.fullName,
  };
}

function hostSelectionSlices(receiptItems: readonly Item[], selected: ReadonlySet<string> | readonly string[]) {
  const ids = selected instanceof Set ? selected : new Set(selected);
  return receiptItems.filter((item) => ids.has(item.id)).map((item) => {
    const totalTicks = itemTotalTicks(item);
    const linePence = resolvedLineTotalCents(item.line_total_pence, Number(item.price) || 0, Number(item.quantity) || 1);
    const ticks = cappedStoredTicks(item.claimed_ticks, totalTicks, totalTicks);
    return {
      itemId: item.id,
      ticks,
      pence: claimedSlicePence(linePence, totalTicks, ticks),
    };
  });
}

function lineMinor(item: Item) {
  return toMinorUnits(item.price) * item.quantity;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  headerSafe: { backgroundColor: theme.colors.canvas },
  headerRow: {
    minHeight: 52,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  backLabel: { ...theme.typography.body, color: theme.colors.textSecondary },
  headerIdentity: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10, marginLeft: 8 },
  headerCenter: { flex: 1, minWidth: 0 },
  headerTitle: { fontSize: 16, lineHeight: 20, fontWeight: '600', color: theme.colors.textPrimary },
  headerDate: { marginTop: 1, fontSize: 12, lineHeight: 16, color: theme.colors.textMuted },
  checkDate: { marginTop: 1, fontSize: 12, lineHeight: 16, color: theme.colors.warning, fontWeight: '700' },
  readOnly: { marginTop: 2, fontSize: 11, lineHeight: 14, color: theme.colors.textMuted, fontWeight: '600' },
  itemNameBlock: { flex: 1, minWidth: 0 },
  eachText: { marginTop: 1, color: theme.colors.textSecondary, fontSize: 11, lineHeight: 14, fontVariant: ['tabular-nums'] },
  serviceRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 14 },
  serviceAmount: { color: theme.colors.textPrimary, fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
  vatCaption: { color: theme.colors.textMuted, fontSize: 12, paddingHorizontal: 16, paddingBottom: 14 },
  headerTrail: { alignItems: 'flex-end', gap: 6 },
  hostSettled: {
    borderRadius: theme.radius.lg,
    backgroundColor: theme.colors.positiveSubtle,
    borderWidth: 1,
    borderColor: theme.colors.positive,
    padding: theme.spacing.lg,
    gap: 4,
  },
  hostSettledTitle: { color: theme.colors.textPrimary, fontSize: 16, fontWeight: '700' },
  hostSettledBody: { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 18 },
  progressTrack: { height: 3, width: '100%', backgroundColor: theme.colors.surfaceElevated },
  progressFill: { height: 3 },
  settlePill: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: theme.radius.full,
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.borderStrong,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  settlePillDone: {
    backgroundColor: 'rgba(46, 229, 157, 0.12)',
    borderColor: 'rgba(46, 229, 157, 0.28)',
  },
  settlePillPressed: { backgroundColor: theme.colors.surfacePressed },
  settlePillText: { fontSize: 12, fontWeight: '700', color: theme.colors.textPrimary },
  settlePillTextDone: { color: '#45F0AE' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 32 },
  missingTitle: { ...theme.typography.screenTitle, color: theme.colors.textPrimary, fontSize: 24, lineHeight: 30, textAlign: 'center' },
  missingSubtitle: { ...theme.typography.body, color: theme.colors.textSecondary, marginTop: 8, textAlign: 'center' },
  scrollContent: { paddingTop: 16, paddingBottom: 120 },
  shareButton: {
    marginHorizontal: 16,
    marginBottom: 8,
  },
  shareButtonPressed: { backgroundColor: theme.colors.accentPressed },
  shareButtonText: { color: theme.colors.accentText, fontSize: 15, fontWeight: '700' },
  shareStatus: { marginHorizontal: 16, marginBottom: 8, minHeight: 32, alignItems: 'center', justifyContent: 'center' },
  shareStatusText: { color: theme.colors.textSecondary, fontSize: 13, fontWeight: '600' },
  payoutHint: {
    marginHorizontal: 16,
    marginBottom: 12,
    paddingVertical: 10,
    paddingLeft: 12,
    paddingRight: 8,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surface,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  payoutHintText: { flex: 1, color: theme.colors.textSecondary, fontSize: 13, lineHeight: 18 },
  payoutHintDismiss: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  liveShare: {
    marginHorizontal: 16,
    marginBottom: 12,
    padding: 12,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surface,
    gap: 4,
  },
  liveShareText: { color: theme.colors.textSecondary, fontSize: 13, fontVariant: ['tabular-nums'] },
  originalButton: {
    marginHorizontal: 16,
    marginBottom: 16,
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.borderStrong,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  originalButtonPressed: { backgroundColor: theme.colors.surfacePressed },
  originalButtonText: { fontSize: 15, lineHeight: 20, fontWeight: '600', color: theme.colors.textPrimary },
  viewer: { flex: 1, backgroundColor: '#000000' },
  viewerClose: {
    position: 'absolute',
    right: 16,
    zIndex: 50,
    minWidth: 44,
    minHeight: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.surfaceElevated,
  },
  viewerClosePressed: { backgroundColor: theme.colors.surfacePressed },
  viewerCenter: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 16 },
  viewerError: { color: theme.colors.textSecondary, fontSize: 15, lineHeight: 22, textAlign: 'center' },
  viewerRetry: {
    minHeight: 44,
    paddingHorizontal: 18,
    borderRadius: theme.radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.borderStrong,
  },
  viewerRetryText: { color: theme.colors.textPrimary, fontSize: 15, fontWeight: '600' },
  viewerScroll: { flex: 1 },
  viewerScrollContent: { flexGrow: 1, alignItems: 'center', justifyContent: 'center' },
  viewerImageFrame: { alignItems: 'center', justifyContent: 'center' },
  bookLink: { alignSelf: 'flex-start', marginLeft: 16, marginBottom: 16, paddingVertical: 4 },
  bookLinkText: { color: theme.colors.accent, fontSize: 13, fontWeight: '600' },
  block: { marginBottom: 18 },
  sectionLabel: { ...theme.typography.sectionLabel, color: theme.colors.textMuted },
  paidLabel: { marginBottom: 8, marginHorizontal: 16 },
  pillScroller: { paddingHorizontal: 16, gap: 8 },
  paidPill: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: theme.radius.full,
    backgroundColor: theme.colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  paidPillSelected: {
    backgroundColor: theme.colors.accentSubtle,
    borderWidth: 1,
    borderColor: theme.colors.accentBorder,
  },
  paidPillText: { color: theme.colors.textSecondary, fontSize: 14, lineHeight: 18, fontWeight: '500' },
  paidPillTextSelected: { color: theme.colors.accent, fontWeight: '600' },
  assignBlock: { marginBottom: 18 },
  assignHeader: {
    paddingHorizontal: 16,
    marginBottom: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  equalPill: {
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: theme.radius.full,
  },
  equalPillPressed: { backgroundColor: theme.colors.surfacePressed },
  equalText: { color: theme.colors.accent, fontSize: 12, lineHeight: 16, fontWeight: '600' },
  memberScroller: { paddingHorizontal: 16, gap: 10 },
  memberSlot: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  nudgePill: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: theme.radius.full,
    backgroundColor: theme.colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 64,
  },
  nudgePillPressed: { backgroundColor: theme.colors.accentPressed },
  nudgePillDone: {
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.borderStrong,
  },
  nudgePillText: { color: theme.colors.accentText, fontSize: 12, fontWeight: '700' },
  nudgePillTextDone: { color: theme.colors.textSecondary, fontWeight: '600' },
  memberCard: {
    minWidth: 124,
    padding: 10,
    borderRadius: theme.radius.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  memberCardActive: { borderWidth: 1.5, borderColor: theme.colors.accent, backgroundColor: '#181822' },
  memberCardIdle: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface,
  },
  memberCopy: { flexShrink: 1, minWidth: 0 },
  memberName: { fontSize: 13, lineHeight: 17, fontWeight: '600', color: theme.colors.textPrimary },
  assignHint: { paddingHorizontal: 16, marginBottom: 10, fontSize: 12, lineHeight: 16, color: theme.colors.textMuted },
  errorText: { color: theme.colors.danger, fontSize: 14, lineHeight: 20, marginHorizontal: 16, marginBottom: 10 },
  reconcile: {
    marginHorizontal: 16,
    marginBottom: 12,
    padding: 14,
    borderRadius: 16,
    backgroundColor: 'rgba(245, 158, 11, 0.08)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.28)',
    gap: 8,
  },
  reconcileTitle: { fontSize: 14, lineHeight: 18, fontWeight: '700', color: '#FDE68A' },
  reconcileBody: { fontSize: 13, lineHeight: 18, color: theme.colors.textSecondary },
  reconcileActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  reconcileChip: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  reconcileChipOn: { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
  reconcileChipText: { fontSize: 12, lineHeight: 16, fontWeight: '600', color: theme.colors.textPrimary },
  reconcileChipTextOn: { color: theme.colors.accentText },
  reconcileList: { gap: 6 },
  reconcileChoice: { borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, backgroundColor: theme.colors.surface },
  reconcileChoiceText: { fontSize: 13, lineHeight: 18, color: theme.colors.textPrimary },
  reconcileForm: { gap: 8 },
  reconcileInput: {
    height: 44,
    borderRadius: 12,
    paddingHorizontal: 12,
    backgroundColor: theme.colors.canvas,
    borderWidth: 1,
    borderColor: theme.colors.border,
    color: theme.colors.textPrimary,
    fontSize: 15,
  },
  reconcileSave: {
    height: 40,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.accent,
  },
  reconcileSaveText: { fontSize: 14, fontWeight: '700', color: theme.colors.accentText },
  reconcileError: { fontSize: 13, lineHeight: 18, color: theme.colors.danger },
  ledger: {
    marginHorizontal: 16,
  },
  totalCard: {
    marginHorizontal: 16,
    marginTop: 12,
  },
  itemDivider: { height: 1, marginLeft: 14, backgroundColor: 'rgba(255,255,255,0.07)' },
  itemRow: { paddingHorizontal: 14, paddingVertical: 10, minHeight: 46 },
  itemRowPressed: { backgroundColor: theme.colors.surfaceElevated },
  itemRowSelected: { backgroundColor: theme.colors.accentSubtle },
  itemTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  itemIdentity: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8 },
  quantityPill: {
    backgroundColor: theme.colors.surfaceElevated,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  quantityText: { ...theme.typography.micro, color: theme.colors.textSecondary },
  itemName: { flexShrink: 1, fontSize: 15, lineHeight: 18, fontWeight: '600', color: theme.colors.textPrimary },
  inlineAvatars: { flexDirection: 'row', alignItems: 'center' },
  avatarOverlap: { marginLeft: -4 },
  footerDivider: { height: 1, backgroundColor: 'rgba(255, 255, 255, 0.10)' },
  footer: { padding: 14, gap: 8 },
  totalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  metaLabel: { ...theme.typography.caption, color: theme.colors.textSecondary },
  grandRow: {
    marginTop: 4,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  grandLabel: { fontSize: 15, lineHeight: 20, fontWeight: '700', color: theme.colors.textPrimary },
  unassignedLabel: { fontSize: 13, lineHeight: 18, fontWeight: '600', color: theme.colors.warning },
  trustPill: {
    alignSelf: 'flex-start',
    marginHorizontal: 16,
    marginBottom: 8,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
  },
  trustPillMatched: {
    backgroundColor: 'rgba(52, 211, 153, 0.12)',
    borderColor: 'rgba(52, 211, 153, 0.45)',
  },
  trustPillReview: {
    backgroundColor: 'rgba(251, 191, 36, 0.12)',
    borderColor: 'rgba(251, 191, 36, 0.5)',
  },
  trustPillText: { color: theme.colors.textPrimary, fontSize: 12, fontWeight: '700' },
  bottomBar: {
    backgroundColor: 'rgba(5, 6, 11, 0.92)',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 12,
  },
  continueHelper: { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 18 },
  reviewCard: { marginHorizontal: 16, marginBottom: 12, gap: 8 },
  headcountRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  headcountPill: {
    minWidth: 44,
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headcountPillOn: { borderColor: theme.colors.accent, backgroundColor: theme.colors.accentSubtle },
  headcountText: { color: theme.colors.textPrimary, fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  barError: { color: theme.colors.danger, fontSize: 13, lineHeight: 18, marginBottom: 8 },
  cta: { marginTop: 0 },
  ctaReady: { backgroundColor: theme.colors.accent },
  ctaReadyPressed: { backgroundColor: theme.colors.accentPressed },
  ctaUnavailable: { opacity: 0.45 },
  ctaSaving: { backgroundColor: theme.colors.accent, opacity: 0.75 },
  ctaBlocked: {
    backgroundColor: theme.colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(251, 146, 60, 0.30)',
  },
  ctaSaved: {
    backgroundColor: theme.colors.positiveSubtle,
    borderWidth: 1,
    borderColor: theme.colors.positive,
  },
  ctaReadyText: { color: theme.colors.accentText, fontSize: 16, fontWeight: '700' },
  ctaBlockedText: { color: theme.colors.warning, fontSize: 15, fontWeight: '600', fontVariant: ['tabular-nums'] },
  ctaSavedText: { color: theme.colors.positive, fontSize: 16, fontWeight: '600' },
  continueLink: { alignItems: 'center', paddingTop: 10, paddingBottom: 2 },
  continueLinkText: { color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500' },
  settingsButton: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  heroCard: {
    marginHorizontal: 16,
    marginBottom: 12,
    borderRadius: 18,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.09)',
    borderTopColor: 'rgba(255, 255, 255, 0.14)',
    overflow: 'hidden',
  },
  heroCardInner: {
    padding: 16,
    gap: 8,
  },
  heroMeta: { color: theme.colors.textSecondary, fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  tableChip: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: theme.colors.surfaceElevated,
    color: theme.colors.textSecondary,
    overflow: 'hidden',
    fontSize: 12,
    fontWeight: '700',
  },
  heroFigureRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  heroFigure: { flex: 1, color: theme.colors.textPrimary, fontSize: 34, lineHeight: 40, fontWeight: '700', letterSpacing: -1, fontVariant: ['tabular-nums'] },
  statusPill: { maxWidth: 150, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 999 },
  statusPillNeutral: { backgroundColor: theme.colors.accentSubtle },
  statusPillWarning: { backgroundColor: theme.colors.warningSubtle },
  statusPillUnclaimed: { backgroundColor: theme.colors.warningSubtle },
  statusPillAwaiting: { backgroundColor: theme.colors.accentSubtle },
  statusPillSettled: { backgroundColor: theme.colors.positiveSubtle },
  statusPillText: { fontSize: 12, fontWeight: '700', textAlign: 'center', fontVariant: ['tabular-nums'] },
  statusPillTextNeutral: { color: theme.colors.accent },
  statusPillTextWarning: { color: theme.colors.warning },
  statusPillTextAwaiting: { color: theme.colors.warning },
  statusPillTextSettled: { color: theme.colors.positive },
  progressMetaEnd: { textAlign: 'right' },
  confirmToast: {
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: theme.colors.positiveSubtle,
    borderWidth: 1,
    borderColor: 'rgba(46, 229, 157, 0.45)',
  },
  confirmToastText: { color: theme.colors.positive, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  confirmErrorBanner: {
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: theme.colors.dangerSubtle,
    borderWidth: 1,
    borderColor: theme.colors.dangerBorder,
  },
  confirmErrorText: { color: theme.colors.danger, fontSize: 13, lineHeight: 18, fontWeight: '600' },
  progressTrackWide: { height: 6, borderRadius: 999, backgroundColor: 'rgba(255, 255, 255, 0.08)', overflow: 'hidden' },
  progressFillWide: { height: 6, borderRadius: 999 },
  progressMetaRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  progressMeta: { flex: 1, color: theme.colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] },
  heroShare: {
    minHeight: 44,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  heroSharePressed: { opacity: 0.88, transform: [{ scale: 0.985 }] },
  heroShareText: { color: theme.colors.textPrimary, fontSize: 15, fontWeight: '700' },
  reviewBanner: {
    marginHorizontal: 16,
    marginBottom: 12,
    padding: 12,
    borderRadius: 12,
    backgroundColor: theme.colors.warningSubtle,
  },
  reviewBannerText: { color: theme.colors.warning, fontSize: 13, fontWeight: '600' },
  quietLink: { marginHorizontal: 16, marginBottom: 8, minHeight: 32, justifyContent: 'center' },
  quietLinkText: { color: theme.colors.textSecondary, fontSize: 13, fontWeight: '600' },
  sectionHeading: {
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 8,
    color: theme.colors.textMuted,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  ledgerCard: {
    marginHorizontal: 16,
    marginBottom: 16,
    borderRadius: 16,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    borderTopColor: 'rgba(255, 255, 255, 0.09)',
    overflow: 'hidden',
  },
  settlementRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 12 },
  settlementIdentity: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
  settlementCopy: { flex: 1, minWidth: 0 },
  settlementName: { color: theme.colors.textPrimary, fontSize: 15, fontWeight: '600' },
  settlementAmount: { color: theme.colors.textSecondary, fontSize: 13, fontVariant: ['tabular-nums'] },
  settlementPill: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999 },
  settlementPillPaid: { backgroundColor: theme.colors.positiveSubtle },
  settlementPillOwes: { backgroundColor: theme.colors.surfaceElevated },
  settlementPillText: { color: theme.colors.textPrimary, fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] },
  nudgeText: { paddingHorizontal: 4, minHeight: 32, justifyContent: 'center' },
  nudgeTextLabel: { color: theme.colors.textSecondary, fontSize: 12, fontWeight: '700' },
  breakdownRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  breakdownLabel: { color: theme.colors.textSecondary, fontSize: 14 },
  breakdownLabelStrong: { color: theme.colors.textPrimary, fontWeight: '700' },
  breakdownAmount: { color: theme.colors.textSecondary, fontSize: 14, fontVariant: ['tabular-nums'] },
  breakdownAmountStrong: { color: theme.colors.textPrimary, fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  breakdownCaption: { color: theme.colors.textMuted, fontSize: 12, paddingHorizontal: 16, paddingBottom: 14 },
  adjustmentPreview: { color: theme.colors.textSecondary, fontSize: 13, fontVariant: ['tabular-nums'], textAlign: 'center' },
  sheetScrim: { flex: 1, justifyContent: 'flex-end', backgroundColor: theme.colors.scrim },
  sheet: {
    backgroundColor: theme.colors.surface,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 16,
    paddingTop: 16,
    gap: 12,
  },
  sheetTitle: { color: theme.colors.textPrimary, fontSize: 18, fontWeight: '700' },
  sheetLabel: { color: theme.colors.textMuted, fontSize: 11, fontWeight: '700', letterSpacing: 0.8, textTransform: 'uppercase' },
  modeRow: { flexDirection: 'row', gap: 8 },
  modePill: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.08)',
  },
  modePillOn: { borderColor: theme.colors.accent, backgroundColor: theme.colors.accentSubtle },
  modePillOff: { opacity: 0.4 },
  modeText: { color: theme.colors.textPrimary, fontSize: 14, fontWeight: '600' },
  modeTextOn: { color: theme.colors.accent },
});
