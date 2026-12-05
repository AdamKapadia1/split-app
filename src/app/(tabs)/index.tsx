import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AccountSettingsSheet } from '@/components/AccountSettingsSheet';
import { AmbientScreenBackground } from '@/components/AmbientScreenBackground';
import { AvatarBadge } from '@/components/AvatarBadge';
import { BrushedHeroCard } from '@/components/BrushedHeroCard';
import { CategoryIconTile } from '@/components/CategoryIconTile';
import { MerchantLogo } from '@/components/MerchantLogo';
import { GlossyButton } from '@/components/GlossyButton';
import { MoneyText } from '@/components/MoneyText';
import { Skeleton } from '@/components/skeleton';
import { SmokedGlassCard } from '@/components/SmokedGlassCard';
import { VelorHeader } from '@/components/VelorHeader';
import { luxury } from '@/constants/theme';
import { useReceiptLedgerRealtime } from '@/hooks/useReceiptLedgerRealtime';
import { resolveMemberIdentity } from '@/lib/memberName';
import { useWelcomeTitle } from '@/lib/welcomeSession';
import { supabase } from '@/lib/supabase';
import { useSupabaseSession } from '@/lib/use-session';
import { groupService } from '@/services/GroupService';
import { useForegroundRefresh } from '@/hooks/useForegroundRefresh';
import { fetchHomeFeed, shouldCommitHomeFeed, type HomeFeedReceipt } from '@/services/HomeFeedService';
import { subscribeSettlementChanged } from '@/services/settlementEvents';
import { sendSettlementNudge, unregisterPushTokenAsync } from '@/services/NotificationService';
import { theme } from '@/theme/theme';
import { velor, type VelorTone } from '@/theme/velorVisuals';
import { mapErrorToUserMessage, mapSettlementNudgeError } from '@/utils/errorMapper';
import { logger } from '@/utils/logger';
import { formatSmartDate } from '@/utils/formatSmartDate';
import {
  awaitingFreshHomeFeed,
  EMPTY_HOME_BANNER_PARAMS,
  HOME_BANNER_VISIBLE_MS,
  planHomeBanner,
} from '@/utils/homeBanner';
import { hapticImpactLight, hapticSelection, hapticSuccess, hapticWarning } from '@/utils/haptics';
import {
  computeHomeBalances,
  formatPenceParts,
  type AttentionItem,
  type HomeBalanceReceipt,
  type HomeBalances,
} from '@/utils/homeBalances';
import { deriveHomeSettlementMetrics, historyReceiptBadge, recentOpenSplits, type HomeSettlementMetrics } from '@/utils/receiptSettlementState';
import { createTapId } from '@/utils/notifications';

const CARD = luxury.bgElevated;
const BORDER = luxury.borderSubtle;

const EMPTY_BALANCES: HomeBalances = {
  owedToYouPence: 0,
  youOwePence: 0,
  netPence: 0,
  status: 'settled',
  needsAttention: [],
};

function greetingFor(date: Date) {
  const hour = date.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

function poundsLabel(pence: number) {
  const parts = formatPenceParts(Math.abs(pence));
  return `£${parts.pounds}${parts.pence}`;
}

function merchantLabel(receipt: HomeFeedReceipt) {
  const merchant = typeof receipt.merchantName === 'string' ? receipt.merchantName.trim() : '';
  if (merchant) return merchant;
  const restaurant = typeof receipt.restaurantName === 'string' ? receipt.restaurantName.trim() : '';
  return restaurant || 'Receipt';
}

function settledHomeSummary(receipts: readonly HomeFeedReceipt[]) {
  let settledCount = 0;
  let totalSplitPence = 0;
  const venues = new Map<string, { name: string; visits: number; spendPence: number }>();
  for (const receipt of receipts) {
    if (receipt.settlement.isSettled !== true) continue;
    settledCount += 1;
    const spend = Number.isFinite(receipt.totalMinor) ? Math.max(0, Math.trunc(receipt.totalMinor)) : 0;
    totalSplitPence += spend;
    const name = merchantLabel(receipt);
    const current = venues.get(name) ?? { name, visits: 0, spendPence: 0 };
    current.visits += 1;
    current.spendPence += spend;
    venues.set(name, current);
  }
  let topVenue: { name: string; visits: number; spendPence: number } | null = null;
  for (const venue of venues.values()) {
    if (!topVenue || venue.visits > topVenue.visits || (venue.visits === topVenue.visits && venue.spendPence > topVenue.spendPence)) {
      topVenue = venue;
    }
  }
  return { settledCount, totalSplitPence, topVenue };
}

function recentSplitMeta(createdAt: string, groupName: string | null | undefined) {
  const when = formatSmartDate(createdAt);
  const group = typeof groupName === 'string' ? groupName.trim() : '';
  if (group) return when ? `${when} · ${group}` : group;
  return when || 'Link';
}

function relativeDate(iso: string) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const elapsed = Date.now() - then;
  if (elapsed < 60_000) return 'Just now';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d ago`;
  return formatSmartDate(iso);
}

function viewerOwesOnReceipt(receipt: HomeFeedReceipt, viewerId: string | null): number {
  if (!viewerId || receipt.settlement.isSettled) return 0;
  const payerId = receipt.paidBy || receipt.hostId;
  if (!payerId || payerId === viewerId) return 0;
  return receipt.shares.reduce((sum, share) => (
    share.userId === viewerId && share.amountPence > 0 ? sum + share.amountPence : sum
  ), 0);
}

function toBalanceReceipt(receipt: HomeFeedReceipt): HomeBalanceReceipt {
  return {
    id: receipt.id,
    hostId: receipt.hostId,
    paidBy: receipt.paidBy,
    creditorName: receipt.creditorName,
    merchantName: merchantLabel(receipt),
    createdAt: receipt.createdAt,
    settled: receipt.settled,
    shares: receipt.shares,
  };
}

export default function HomeScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    settledNotice?: string;
    settledMerchant?: string;
    settledMinor?: string;
    bannerKind?: string;
    bannerRemaining?: string;
    bannerReceiptId?: string;
    bannerSettled?: string;
    bannerTotal?: string;
    bannerUnclaimed?: string;
    bannerUnpaid?: string;
  }>();
  const { session, ready } = useSupabaseSession();
  const userId = session?.user.id ?? null;
  const [feed, setFeed] = useState<HomeFeedReceipt[] | null>(null);
  const [profileFullName, setProfileFullName] = useState<string | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nudgingId, setNudgingId] = useState<string | null>(null);
  const [nudgedIds, setNudgedIds] = useState<ReadonlySet<string>>(new Set());
  const [feedVersion, setFeedVersion] = useState(0);
  const hasLoadedRef = useRef(false);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const authKey = ready ? (userId ?? '') : null;
  const [seenAuthKey, setSeenAuthKey] = useState<string | null>(null);
  if (authKey !== null && seenAuthKey !== authKey) {
    setSeenAuthKey(authKey);
    if (authKey === '') {
      setFeed(null);
      setProfileFullName(null);
      setError(null);
      setIsInitialLoading(false);
      setIsRefreshing(false);
      setNudgedIds(new Set());
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    if (!ready || userId) return;
    requestIdRef.current += 1;
    hasLoadedRef.current = false;
  }, [ready, userId]);

  const load = useCallback(async (kind: 'load' | 'refresh' | 'silent', isMounted?: () => boolean) => {
    const mounted = isMounted ?? (() => mountedRef.current);
    if (!ready || !userId) {
      if (ready && !userId) setIsInitialLoading(false);
      return;
    }
    const requestId = (requestIdRef.current += 1);
    if (kind === 'load' && !hasLoadedRef.current) setIsInitialLoading(true);
    if (kind === 'refresh') setIsRefreshing(true);
    try {
      const receipts = await fetchHomeFeed({ isCurrent: () => shouldCommitHomeFeed(requestId, requestIdRef.current, mounted()) });
      if (!shouldCommitHomeFeed(requestId, requestIdRef.current, mounted())) return;
      const profile = await groupService.getAccountProfile(userId).catch(() => null);
      if (!shouldCommitHomeFeed(requestId, requestIdRef.current, mounted())) return;
      setFeed(receipts);
      setFeedVersion((version) => version + 1);
      hasLoadedRef.current = true;
      setProfileFullName(profile?.fullName ?? null);
      setError(null);
    } catch (caught) {
      if (!shouldCommitHomeFeed(requestId, requestIdRef.current, mounted())) return;
      setError(mapErrorToUserMessage(caught, 'Could not load your balances.'));
    } finally {
      if (!shouldCommitHomeFeed(requestId, requestIdRef.current, mounted())) return;
      setIsInitialLoading(false);
      setIsRefreshing(false);
    }
  }, [ready, userId]);

  useFocusEffect(useCallback(() => {
    if (!ready || !userId) return undefined;
    let isMounted = true;
    void (async () => {
      try {
        await load(hasLoadedRef.current ? 'silent' : 'load', () => isMounted);
      } catch (error) {
        if (!isMounted) return;
        logger.error('home', { operation: 'fetchHomeFeed.session', error });
      }
    })();
    return () => {
      isMounted = false;
      requestIdRef.current += 1;
    };
  }, [load, ready, userId]));

  useReceiptLedgerRealtime(() => {
    void load('silent');
  });

  useEffect(() => subscribeSettlementChanged(() => {
    void load('silent');
  }), [load]);

  useForegroundRefresh(() => {
    void load('silent');
  });

  // A settled banner is checked against the first feed loaded after it arrived,
  // never the feed Home kept from before the settle.
  const bannerArrivalKey = [
    params.bannerReceiptId ?? '',
    params.bannerKind ?? '',
    params.settledNotice ?? '',
    params.bannerTotal ?? '',
  ].join('|');
  const [bannerArrival, setBannerArrival] = useState({ key: bannerArrivalKey, feedVersion });
  if (bannerArrival.key !== bannerArrivalKey) {
    setBannerArrival({ key: bannerArrivalKey, feedVersion });
  }
  const arrivalFeedVersion = bannerArrival.key === bannerArrivalKey ? bannerArrival.feedVersion : feedVersion;
  const staleBannerFeed = awaitingFreshHomeFeed({
    bannerReceiptId: params.bannerReceiptId,
    feedVersion,
    arrivalFeedVersion,
  });
  const feedPending = Boolean(userId) && (feed === null || staleBannerFeed);
  const bannerDecision = planHomeBanner(params, staleBannerFeed ? null : feed, { pending: feedPending });
  const [dismissedBannerToken, setDismissedBannerToken] = useState<string | null>(null);
  if (bannerDecision.token === 'idle' && dismissedBannerToken !== null) {
    setDismissedBannerToken(null);
  }
  const homeBanner = bannerDecision.banner
    && dismissedBannerToken !== bannerDecision.token
    && !bannerDecision.banner.text.includes('(£0.00) settled')
    ? bannerDecision.banner
    : null;
  const bannerTokenRef = useRef(bannerDecision.token);
  const routerRef = useRef(router);

  useEffect(() => {
    bannerTokenRef.current = bannerDecision.token;
  }, [bannerDecision.token]);

  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  const suppressHomeBanner = useCallback(() => {
    setDismissedBannerToken(bannerTokenRef.current);
    routerRef.current.setParams(EMPTY_HOME_BANNER_PARAMS);
  }, []);

  useEffect(() => {
    if (!bannerDecision.clearParams) return;
    router.setParams(EMPTY_HOME_BANNER_PARAMS);
  }, [bannerDecision.clearParams, bannerDecision.token, router]);

  const homeBannerText = homeBanner?.text ?? null;
  useEffect(() => {
    if (!homeBannerText) return undefined;
    const timer = setTimeout(() => {
      suppressHomeBanner();
    }, HOME_BANNER_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [homeBannerText, suppressHomeBanner]);

  useFocusEffect(useCallback(() => {
    return () => {
      suppressHomeBanner();
    };
  }, [suppressHomeBanner]));

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'background') return;
      suppressHomeBanner();
    });
    return () => subscription.remove();
  }, [suppressHomeBanner]);

  const balances = feed
    ? computeHomeBalances(feed.map(toBalanceReceipt), userId)
    : EMPTY_BALANCES;
  const hero = deriveHomeSettlementMetrics((feed ?? []).map((receipt) => ({
    hostId: receipt.hostId,
    paidBy: receipt.paidBy,
    settlement: receipt.settlement,
    viewerOwesPence: viewerOwesOnReceipt(receipt, userId),
  })), userId);
  const recent = recentOpenSplits(feed ?? [], 3);
  const homeSummary = settledHomeSummary(feed ?? []);
  const hasHistory = homeSummary.settledCount > 0 || homeSummary.totalSplitPence > 0 || (feed?.length ?? 0) > 0;
  const openHistory = () => {
    hapticImpactLight();
    router.push('/(tabs)/history');
  };
  const identity = resolveMemberIdentity({
    metadata: session?.user.user_metadata,
    profileFullName,
    email: session?.user.email,
  });
  const greetingTitle = useWelcomeTitle(identity.greetingName, session?.user ?? null);
  const settingsName = identity.fullName ?? 'Account';

  const openAccount = () => {
    setAccountOpen(true);
  };

  const sendNudge = async (item: AttentionItem) => {
    if (nudgingId || item.isOnCooldown || nudgedIds.has(item.id)) return;
    setNudgingId(item.id);
    try {
      const result = await sendSettlementNudge(item.receiptId, item.counterpartyId, createTapId());
      if (result.sent || result.reason === 'NUDGE_COOLDOWN') {
        setNudgedIds((current) => new Set(current).add(item.id));
      }
      if (result.sent) {
        hapticSuccess();
        return;
      }
      hapticWarning();
      Alert.alert('Reminder not sent', result.message || 'Could not send that reminder. Please try again.');
    } catch (caught) {
      const code = caught && typeof caught === 'object' && 'code' in caught ? String(caught.code) : '';
      if (code === 'NUDGE_COOLDOWN') {
        setNudgedIds((current) => new Set(current).add(item.id));
      }
      logger.error('home', { code: code || 'NUDGE_FAILED' });
      hapticWarning();
      Alert.alert('Reminder not sent', mapSettlementNudgeError(caught));
    } finally {
      setNudgingId(null);
    }
  };

  return (
    <AmbientScreenBackground>
    <SafeAreaView edges={['top']} style={styles.container}>
      <View style={styles.header}>
        <VelorHeader name={identity.avatarName} userId={userId ?? undefined} onPressAvatar={openAccount} />
        <Text style={styles.greeting}>{greetingFor(new Date())}</Text>
        <Text accessibilityRole="header" style={styles.title} numberOfLines={1}>{greetingTitle}</Text>
      </View>

      {isInitialLoading && feed === null ? (
        <HomeSkeleton />
      ) : (
        <ScrollView
          contentContainerStyle={styles.scroll}
          showsVerticalScrollIndicator={false}
          refreshControl={(
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={() => {
                void load('refresh');
              }}
              tintColor="#FFFFFF"
            />
          )}
        >
          {homeBanner && !homeBanner.text.includes('(£0.00) settled') ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={homeBanner.kind === 'settled' ? 'Dismiss settled confirmation' : 'Dismiss confirmation'}
              onPress={suppressHomeBanner}
              style={styles.settledNotice}
            >
              <Text style={styles.settledNoticeText}>{homeBanner.text}</Text>
            </Pressable>
          ) : null}
          {error ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorText}>{error}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Retry"
                onPress={() => {
                  void load(feed === null ? 'load' : 'refresh');
                }}
                style={styles.retry}
              >
                <Text style={styles.retryText}>Retry</Text>
              </Pressable>
            </View>
          ) : null}

          {feed !== null ? (
            <>
              <HeroCard metrics={hero} />
              <View style={styles.quickRow}>
                <GlossyButton
                  variant="iris"
                  icon="camera-outline"
                  label="Scan Bill"
                  accessibilityLabel="Scan a bill"
                  style={styles.quickButton}
                  onPress={() => {
                    router.push('/scan');
                  }}
                />
                <GlossyButton
                  variant="glass"
                  icon="people-outline"
                  label="New Group"
                  accessibilityLabel="New group"
                  style={styles.quickButton}
                  onPress={() => {
                    router.push({ pathname: '/groups', params: { create: '1' } });
                  }}
                />
              </View>
              <View style={styles.section}>
                <View style={styles.sectionHeader}>
                  <Text style={styles.sectionLabel}>Recent splits</Text>
                  {recent.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="See all splits"
                      onPress={() => {
                        hapticSelection();
                        router.push('/history');
                      }}
                      style={styles.seeAll}
                    >
                      <Text style={styles.seeAllText}>See all →</Text>
                    </Pressable>
                  ) : null}
                </View>
                {recent.length === 0 ? (
                  hasHistory ? (
                    <>
                      <View style={styles.caughtUpCard}>
                        <View style={styles.caughtUpIcon}>
                          <Ionicons name="checkmark-circle" size={22} color="#34D399" />
                        </View>
                        <View style={styles.caughtUpCopy}>
                          <Text style={styles.caughtUpTitle} numberOfLines={1}>All caught up</Text>
                          <Text style={styles.caughtUpBody}>No open splits right now. Settled bills stay in History.</Text>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="View history"
                            hitSlop={8}
                            onPress={openHistory}
                            style={styles.historyLinkHit}
                          >
                            <Text style={styles.historyLink}>View History →</Text>
                          </Pressable>
                        </View>
                      </View>
                      <View style={styles.bentoRow}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="Total split"
                          onPress={openHistory}
                          style={styles.bentoCard}
                        >
                          <Text style={styles.bentoLabel}>Total split</Text>
                          <Text
                            style={styles.bentoValue}
                            numberOfLines={1}
                            adjustsFontSizeToFit
                            ellipsizeMode="tail"
                          >
                            {poundsLabel(homeSummary.totalSplitPence)}
                          </Text>
                          <Text style={styles.bentoMeta} numberOfLines={1} ellipsizeMode="tail">
                            {homeSummary.settledCount === 1 ? '1 bill settled' : `${homeSummary.settledCount} bills settled`}
                          </Text>
                        </Pressable>
                        {homeSummary.topVenue ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Top venue ${homeSummary.topVenue.name}`}
                            onPress={openHistory}
                            style={styles.bentoCard}
                          >
                            <Text style={styles.bentoLabel}>Top venue</Text>
                            <View style={styles.venueRow}>
                              <MerchantLogo
                                merchantName={homeSummary.topVenue.name}
                                size={24}
                                borderRadius={6}
                                fallbackIcon={<CategoryIconTile title={homeSummary.topVenue.name} size={24} />}
                              />
                              <Text style={styles.venueName} numberOfLines={1} ellipsizeMode="tail">
                                {homeSummary.topVenue.name}
                              </Text>
                            </View>
                            <Text style={styles.bentoMeta} numberOfLines={1} ellipsizeMode="tail">
                              {homeSummary.topVenue.visits > 1
                                ? `${homeSummary.topVenue.visits} visits`
                                : homeSummary.topVenue.spendPence > 0
                                  ? poundsLabel(homeSummary.topVenue.spendPence)
                                  : 'Most recent'}
                            </Text>
                          </Pressable>
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Settled bills"
                            onPress={openHistory}
                            style={styles.bentoCard}
                          >
                            <Text style={styles.bentoLabel}>Settled bills</Text>
                            <Text style={styles.bentoValue} numberOfLines={1} adjustsFontSizeToFit>
                              {String(homeSummary.settledCount)}
                            </Text>
                            <Text style={styles.bentoPaid} numberOfLines={1}>100% paid up</Text>
                          </Pressable>
                        )}
                      </View>
                    </>
                  ) : (
                    <View style={styles.emptyCard}>
                      <View style={styles.emptyIcon}>
                        <Ionicons name="receipt-outline" size={22} color={theme.colors.textSecondary} />
                      </View>
                      <Text style={styles.emptyTitle}>No splits yet</Text>
                      <Text style={styles.emptyBody}>Tap Scan Bill above to itemise a receipt with friends.</Text>
                    </View>
                  )
                ) : (
                  recent.map((receipt) => {
                    const badge = historyReceiptBadge(receipt.settlement);
                    const merchant = merchantLabel(receipt);
                    return (
                      <SmokedGlassCard
                        key={receipt.id}
                        accessibilityLabel={merchant}
                        onPress={() => {
                          router.push({ pathname: '/receipt/[id]', params: { id: receipt.id } });
                        }}
                        style={styles.activityWrap}
                        contentStyle={styles.activityCard}
                      >
                        <MerchantLogo
                          merchantName={merchant}
                          size={44}
                          borderRadius={14}
                          fallbackIcon={<CategoryIconTile title={merchant} />}
                        />
                        <View style={styles.activityCopy}>
                          <Text style={styles.activityTitle} numberOfLines={1}>{merchant}</Text>
                          <View style={styles.activityMetaRow}>
                            <Text style={styles.activityMeta} numberOfLines={1} ellipsizeMode="tail">
                              {recentSplitMeta(receipt.createdAt, receipt.groupName)}
                            </Text>
                            <BalanceStatusPill label={badge.label} settled={badge.tone === 'settled'} />
                          </View>
                        </View>
                        <MoneyText amountMinor={receipt.totalMinor} size="lg" color={velor.ink} />
                        <Ionicons name="chevron-forward" size={16} color={luxury.textMuted} />
                      </SmokedGlassCard>
                    );
                  })
                )}
              </View>

              {balances.needsAttention.length > 0 ? (
                <View style={styles.section}>
                  <View style={styles.sectionHeader}>
                    <Text style={styles.sectionLabel}>Needs attention</Text>
                    <View style={styles.countBadge}>
                      <Text style={styles.countText}>{String(balances.needsAttention.length)}</Text>
                    </View>
                  </View>
                  {balances.needsAttention.map((item) => (
                    <AttentionRow
                      key={item.id}
                      item={item}
                      busy={nudgingId === item.id}
                      nudged={item.isOnCooldown || nudgedIds.has(item.id)}
                      disabled={nudgingId !== null}
                      onNudge={() => {
                        void sendNudge(item);
                      }}
                      onPay={() => {
                        hapticImpactLight();
                        router.push({ pathname: '/receipt/[id]', params: { id: item.receiptId, action: 'pay' } });
                      }}
                    />
                  ))}
                </View>
              ) : null}

            </>
          ) : null}
        </ScrollView>
      )}

      <AccountSettingsSheet
        visible={accountOpen}
        userId={userId}
        displayName={settingsName}
        subtitle={session?.user.email ?? ''}
        onClose={() => {
          setAccountOpen(false);
          void load('silent');
        }}
        onLogout={() => {
          setAccountOpen(false);
          if (!supabase) return;
          void (async () => {
            if (userId) await unregisterPushTokenAsync(userId);
            await supabase.auth.signOut();
          })();
        }}
      />
    </SafeAreaView>
    </AmbientScreenBackground>
  );
}

function heroTone(metrics: HomeSettlementMetrics): VelorTone {
  if (metrics.allSettled) return 'mint';
  if (metrics.youOwePence > 0 && metrics.owedToYouPence === 0) return 'amber';
  return 'iris';
}

function subBalanceInk(amount: number, active: string) {
  return amount > 0 ? active : velor.zero;
}

function HeroCard({ metrics }: { metrics: HomeSettlementMetrics }) {
  const open = !metrics.allSettled;
  const parts = formatPenceParts(metrics.headlinePence);
  const settled = metrics.allSettled;
  const statusLabel = metrics.statusLabel;
  const pill = settled
    ? { fill: 'rgba(46, 229, 157, 0.12)', border: 'rgba(46, 229, 157, 0.28)', dot: velor.mint, text: velor.mintText }
    : metrics.youOwePence > 0 && metrics.owedToYouPence === 0
      ? { fill: 'rgba(255, 181, 71, 0.12)', border: 'rgba(255, 181, 71, 0.28)', dot: velor.amber, text: '#FFD089' }
      : { fill: 'rgba(124, 140, 255, 0.14)', border: 'rgba(124, 140, 255, 0.34)', dot: velor.iris, text: '#C5CDFF' };
  const owedInk = subBalanceInk(metrics.owedToYouPence, velor.mint);
  const oweInk = subBalanceInk(metrics.youOwePence, velor.amber);

  return (
    <BrushedHeroCard tone={heroTone(metrics)} style={styles.hero} contentStyle={styles.heroContent}>
      <View style={styles.heroTop}>
        <View style={[styles.heroStatus, { backgroundColor: pill.fill, borderColor: pill.border }]}>
          <View style={[styles.statusDot, { backgroundColor: pill.dot, shadowColor: pill.dot }]} />
          <Text style={[styles.heroStatusText, { color: pill.text }]}>{statusLabel}</Text>
        </View>
      </View>
      <Text accessibilityLabel={open ? metrics.caption : poundsLabel(0)} style={styles.heroAmount}>
        <Text style={styles.heroPounds}>{`£${parts.pounds}`}</Text>
        <Text style={styles.heroPence}>{parts.pence}</Text>
      </Text>
      {open ? <Text style={styles.heroCaption}>{metrics.caption}</Text> : null}
      <View style={styles.heroSplit}>
        <View style={styles.heroPill}>
          <View style={styles.heroPillLabel}>
            <View style={[styles.dot, { backgroundColor: owedInk }]} />
            <Text style={styles.heroPillCaption}>Owed to you</Text>
          </View>
          <Text style={[styles.heroPillAmount, { color: owedInk }]}>{poundsLabel(metrics.owedToYouPence)}</Text>
        </View>
        <View style={styles.heroDivider} />
        <View style={styles.heroPill}>
          <View style={styles.heroPillLabel}>
            <View style={[styles.dot, { backgroundColor: oweInk }]} />
            <Text style={styles.heroPillCaption}>You owe</Text>
          </View>
          <Text style={[styles.heroPillAmount, { color: oweInk }]}>{poundsLabel(metrics.youOwePence)}</Text>
        </View>
      </View>
    </BrushedHeroCard>
  );
}

function AttentionRow({
  item,
  busy,
  nudged,
  disabled,
  onNudge,
  onPay,
}: {
  item: AttentionItem;
  busy: boolean;
  nudged: boolean;
  disabled: boolean;
  onNudge: () => void;
  onPay: () => void;
}) {
  const title = item.type === 'nudge' ? `${item.counterpartyName} owes you` : `You owe ${item.counterpartyName}`;
  const when = relativeDate(item.createdAt);
  return (
    <View style={styles.attentionCard}>
      <AvatarBadge name={item.counterpartyName} userId={item.counterpartyId} size={40} />
      <View style={styles.attentionCopy}>
        <Text style={styles.attentionTitle} numberOfLines={1}>{title}</Text>
        <Text style={styles.attentionMeta} numberOfLines={1}>
          {item.merchantName}{when ? ` · ${when}` : ''}
        </Text>
      </View>
      <View style={styles.attentionTrail}>
        <Text style={styles.attentionAmount}>{poundsLabel(item.amountPence)}</Text>
        {item.type === 'nudge' ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={nudged ? 'Nudged' : `Nudge ${item.counterpartyName}`}
            accessibilityState={{ disabled: nudged || disabled, busy }}
            disabled={nudged || disabled}
            onPress={onNudge}
            style={[styles.actionPill, nudged && styles.actionPillDone]}
          >
            {busy ? (
              <ActivityIndicator color="#FFFFFF" size="small" />
            ) : (
              <Text style={[styles.actionPillText, nudged && styles.actionPillTextDone]}>{nudged ? 'Nudged' : 'Nudge'}</Text>
            )}
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Pay ${item.counterpartyName}`}
            onPress={onPay}
            style={styles.actionPill}
          >
            <Text style={styles.actionPillText}>Pay</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

function BalanceStatusPill({ label, settled }: { label: string; settled: boolean }) {
  return (
    <View style={[styles.statusPill, settled ? styles.statusSettled : styles.statusOpen]}>
      <View style={[styles.statusDot, { backgroundColor: settled ? luxury.positive : luxury.warning }]} />
      <Text style={[styles.statusText, settled ? styles.statusSettledText : styles.statusOpenText]}>
        {label}
      </Text>
    </View>
  );
}

function HomeSkeleton() {
  return (
    <View accessibilityLabel="Loading home" accessibilityRole="progressbar" style={styles.skeleton}>
      <Skeleton style={styles.skelGreeting} />
      <Skeleton style={styles.skelTitle} />
      <Skeleton style={styles.skelHero} />
      <Skeleton style={styles.skelRow} />
      <Skeleton style={styles.skelRow} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  header: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 8,
  },
  greeting: {
    marginTop: 16,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    letterSpacing: 1.8,
    textTransform: 'uppercase',
    color: luxury.textMuted,
    marginBottom: 4,
  },
  title: { fontSize: 26, lineHeight: 32, fontWeight: '700', letterSpacing: -0.5, color: luxury.textPrimary },
  scroll: { paddingBottom: 28 },
  hero: {
    marginHorizontal: 16,
  },
  heroContent: {
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 4,
  },
  quickRow: {
    marginTop: 16,
    marginHorizontal: 16,
    flexDirection: 'row',
    gap: 12,
  },
  quickButton: { flex: 1 },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  heroStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  heroStatusSettled: { backgroundColor: luxury.positiveSoft },
  heroStatusOpen: { backgroundColor: luxury.warningSoft },
  heroStatusText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 1.2,
  },
  heroCaption: {
    marginTop: 6,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
    color: '#FFD089',
  },
  heroAmount: {
    marginTop: 18,
    fontSize: 44,
    lineHeight: 50,
    letterSpacing: -1,
    fontVariant: ['tabular-nums'],
  },
  heroPounds: {
    fontSize: 44,
    lineHeight: 50,
    fontWeight: '700',
    letterSpacing: -1,
    color: '#F5F7FF',
    fontVariant: ['tabular-nums'],
  },
  heroPence: {
    fontSize: 44,
    lineHeight: 50,
    fontWeight: '500',
    letterSpacing: -1,
    color: '#8A93AB',
    fontVariant: ['tabular-nums'],
  },
  heroSplit: {
    marginTop: 18,
    borderTopWidth: 1,
    borderTopColor: luxury.borderSubtle,
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  heroPill: { flex: 1, paddingVertical: 14, gap: 4 },
  heroPillLabel: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  heroDivider: { width: 1, backgroundColor: luxury.borderSubtle, marginVertical: 12 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  dotOwed: { backgroundColor: luxury.positive },
  dotOwe: { backgroundColor: luxury.warning },
  heroPillCaption: { fontSize: 12, lineHeight: 16, fontWeight: '500', color: luxury.textSecondary },
  heroPillAmount: { fontSize: 17, lineHeight: 22, fontWeight: '700', fontVariant: ['tabular-nums'] },
  amountOwed: { color: luxury.positive },
  amountOwe: { color: luxury.warning },
  section: { marginTop: 28, paddingHorizontal: 16 },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
    paddingHorizontal: 2,
    gap: 8,
  },
  sectionLabel: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    letterSpacing: 1.8,
    textTransform: 'uppercase',
    color: luxury.textMuted,
  },
  countBadge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1C1C21',
    borderWidth: 1,
    borderColor: BORDER,
  },
  countText: { fontSize: 11, lineHeight: 14, fontWeight: '700', color: theme.colors.textPrimary, fontVariant: ['tabular-nums'] },
  seeAll: { marginLeft: 'auto' },
  seeAllText: { fontSize: 13, lineHeight: 18, fontWeight: '600', color: luxury.accentPrimary },
  attentionCard: {
    backgroundColor: CARD,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    borderTopColor: 'rgba(255, 255, 255, 0.09)',
    overflow: 'hidden',
    paddingHorizontal: 12,
    paddingVertical: 12,
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  attentionCopy: { flex: 1, minWidth: 0 },
  attentionTitle: { fontSize: 14, lineHeight: 18, fontWeight: '600', color: theme.colors.textPrimary },
  attentionMeta: { marginTop: 2, fontSize: 12, lineHeight: 16, color: theme.colors.textSecondary },
  attentionTrail: { alignItems: 'flex-end', gap: 6 },
  attentionAmount: { fontSize: 15, lineHeight: 20, fontWeight: '700', color: '#FFFFFF', fontVariant: ['tabular-nums'] },
  actionPill: {
    minWidth: 72,
    minHeight: 30,
    paddingHorizontal: 12,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.accent,
  },
  actionPillDone: { backgroundColor: '#1C1C21', borderWidth: 1, borderColor: BORDER },
  actionPillText: { fontSize: 12, lineHeight: 16, fontWeight: '700', color: theme.colors.accentText },
  actionPillTextDone: { color: theme.colors.textMuted },
  activityWrap: { marginBottom: 8 },
  activityCard: {
    paddingHorizontal: 12,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  cardPressed: { backgroundColor: luxury.bgElevatedHigh },
  activityIcon: {
    width: 40,
    height: 40,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#151822',
    borderWidth: 1,
    borderColor: luxury.borderSubtle,
  },
  activityCopy: { flex: 1, minWidth: 0 },
  activityTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600', color: luxury.textPrimary },
  activityMetaRow: { marginTop: 4, flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 },
  activityMeta: { flexGrow: 1, flexShrink: 1, minWidth: 0, fontSize: 12, lineHeight: 16, color: luxury.textSecondary },
  statusPill: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    shadowOpacity: 0.85,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 0 },
  },
  statusSettled: { backgroundColor: luxury.positiveSoft },
  statusOpen: { backgroundColor: luxury.warningSoft },
  statusText: { fontSize: 10, lineHeight: 14, fontWeight: '700', letterSpacing: 0.2, fontVariant: ['tabular-nums'] },
  statusSettledText: { color: luxury.positive },
  statusOpenText: { color: luxury.warning },
  activityAmount: { fontSize: 16, lineHeight: 20, fontWeight: '700', color: '#FFFFFF', fontVariant: ['tabular-nums'] },
  emptyCard: {
    backgroundColor: CARD,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    borderTopColor: 'rgba(255, 255, 255, 0.09)',
    overflow: 'hidden',
    paddingHorizontal: 20,
    paddingVertical: 28,
    alignItems: 'center',
  },
  emptyIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1C1C21',
  },
  emptyTitle: { marginTop: 12, fontSize: 16, lineHeight: 22, fontWeight: '600', color: theme.colors.textPrimary },
  emptyBody: { marginTop: 4, fontSize: 13, lineHeight: 18, color: theme.colors.textSecondary, textAlign: 'center' },
  caughtUpCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingVertical: 18,
    paddingHorizontal: 18,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    borderTopColor: 'rgba(255, 255, 255, 0.09)',
    backgroundColor: CARD,
  },
  caughtUpIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(52, 211, 153, 0.12)',
  },
  caughtUpCopy: { flex: 1, minWidth: 0 },
  caughtUpTitle: { fontSize: 16, lineHeight: 22, fontWeight: '700', color: theme.colors.textPrimary },
  caughtUpBody: { marginTop: 4, fontSize: 13, lineHeight: 18, color: theme.colors.textSecondary },
  historyLinkHit: { alignSelf: 'flex-start', marginTop: 10 },
  historyLink: { fontSize: 14, lineHeight: 18, fontWeight: '600', color: '#818CF8' },
  bentoRow: { marginTop: 12, flexDirection: 'row', gap: 12 },
  bentoCard: {
    flex: 1,
    minWidth: 0,
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    borderTopColor: 'rgba(255, 255, 255, 0.09)',
    backgroundColor: CARD,
  },
  bentoLabel: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    color: '#8E8E9F',
  },
  bentoValue: {
    marginTop: 8,
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '700',
    color: theme.colors.textPrimary,
    fontVariant: ['tabular-nums'],
  },
  bentoMeta: { marginTop: 4, fontSize: 12, lineHeight: 16, color: theme.colors.textSecondary, fontVariant: ['tabular-nums'] },
  bentoPaid: { marginTop: 4, fontSize: 12, lineHeight: 16, fontWeight: '600', color: '#34D399' },
  venueRow: { marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 },
  venueName: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20, fontWeight: '600', color: theme.colors.textPrimary },
  primaryButton: {
    alignSelf: 'stretch',
    marginTop: 18,
    minHeight: 48,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.accent,
  },
  primaryButtonText: { fontSize: 15, lineHeight: 20, fontWeight: '700', color: theme.colors.accentText },
  settledNotice: {
    marginHorizontal: 16,
    marginBottom: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    backgroundColor: theme.colors.positiveSubtle,
  },
  settledNoticeText: { color: theme.colors.positive, fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
  errorBanner: {
    marginHorizontal: 16,
    marginBottom: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.colors.dangerBorder,
    backgroundColor: theme.colors.dangerSubtle,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  errorText: { flex: 1, fontSize: 13, lineHeight: 18, color: theme.colors.textPrimary },
  retry: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: CARD,
  },
  retryText: { fontSize: 13, lineHeight: 16, fontWeight: '700', color: theme.colors.textPrimary },
  skeleton: { paddingHorizontal: 16, paddingTop: 8 },
  skelGreeting: { width: 120, height: 12, marginBottom: 10, backgroundColor: '#1C1C21' },
  skelTitle: { width: 160, height: 28, marginBottom: 18, backgroundColor: '#1C1C21' },
  skelHero: { height: 168, borderRadius: 22, marginBottom: 28, backgroundColor: '#1C1C21' },
  skelRow: { height: 72, borderRadius: 16, marginTop: 10, backgroundColor: '#1C1C21' },
});
