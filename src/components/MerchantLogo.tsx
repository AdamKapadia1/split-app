import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import { theme } from '@/theme/theme';
import {
  invalidateSearchedMerchantLogo,
  readMerchantLogoSearchCache,
  searchMerchantLogo,
  subscribeMerchantLogoSearch,
} from '@/utils/merchantLogoSearch';
import {
  getMerchantLogoUrl,
  merchantMonogram,
  monogramSurfaceColor,
  normalizeMerchantName,
} from '@/utils/merchantLogos';

const FAILED_LOGO_LIMIT = 500;
const failedLogoUrls = new Set<string>();
const failedLogoListeners = new Set<() => void>();
let failedLogoVersion = 0;

export type MerchantLogoProps = {
  merchantName?: string | null;
  merchantDomain?: string | null;
  size?: number;
  borderRadius?: number;
  fallbackIcon: ReactNode;
};

function rememberFailedLogo(url: string) {
  if (!url || failedLogoUrls.has(url)) return;
  if (failedLogoUrls.size >= FAILED_LOGO_LIMIT) {
    const oldest = failedLogoUrls.values().next().value;
    if (typeof oldest === 'string') failedLogoUrls.delete(oldest);
  }
  failedLogoUrls.add(url);
  failedLogoVersion += 1;
  failedLogoListeners.forEach((listener) => listener());
}

function subscribeFailedLogos(listener: () => void) {
  failedLogoListeners.add(listener);
  return () => {
    failedLogoListeners.delete(listener);
  };
}

function getFailedLogoVersion() {
  return failedLogoVersion;
}

function MerchantMark({
  letters,
  merchantName,
  size,
  borderRadius,
  accessible,
  label,
}: {
  letters: string;
  merchantName?: string | null;
  size: number;
  borderRadius: number;
  accessible: boolean;
  label: string;
}) {
  const fontSize = Math.round(size * 0.4);
  return (
    <View
      accessibilityElementsHidden={!accessible}
      accessibilityLabel={accessible ? label : undefined}
      accessibilityRole={accessible ? 'image' : undefined}
      importantForAccessibility={accessible ? 'yes' : 'no-hide-descendants'}
      pointerEvents="none"
      style={[
        styles.monogram,
        {
          width: size,
          height: size,
          borderRadius,
          backgroundColor: monogramSurfaceColor(merchantName),
        },
      ]}
    >
      <Text
        allowFontScaling={false}
        importantForAccessibility="no"
        style={[styles.monogramText, { fontSize, lineHeight: Math.round(fontSize * 1.15) }]}
      >
        {letters}
      </Text>
    </View>
  );
}

function MerchantLogoComponent({
  merchantName,
  merchantDomain,
  size = 44,
  borderRadius = 14,
  fallbackIcon,
}: MerchantLogoProps) {
  const tier1Url = getMerchantLogoUrl(merchantName, merchantDomain);
  const nameKey = normalizeMerchantName(merchantName);
  const cachedLogo = useSyncExternalStore(
    subscribeMerchantLogoSearch,
    () => readMerchantLogoSearchCache(merchantName),
    () => readMerchantLogoSearchCache(merchantName),
  );
  const [resolved, setResolved] = useState<{ key: string; url: string | null } | null>(null);
  const searchedUrl = cachedLogo !== undefined
    ? cachedLogo
    : resolved?.key === nameKey
      ? resolved.url
      : null;
  const logoUrl = tier1Url ?? (typeof searchedUrl === 'string' ? searchedUrl : null);
  useSyncExternalStore(subscribeFailedLogos, getFailedLogoVersion, getFailedLogoVersion);
  const [phase, setPhase] = useState({ url: logoUrl, loaded: false, error: false });

  useEffect(() => {
    let cancelled = false;
    if (!tier1Url && nameKey && readMerchantLogoSearchCache(merchantName) === undefined) {
      void searchMerchantLogo(merchantName).then((url) => {
        if (cancelled) return;
        setResolved((current) => (
          current?.key === nameKey && current.url === url ? current : { key: nameKey, url }
        ));
      }).catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [merchantName, merchantDomain, nameKey, tier1Url]);

  if (phase.url !== logoUrl) {
    setPhase({ url: logoUrl, loaded: false, error: false });
  }
  const failed = logoUrl !== null && failedLogoUrls.has(logoUrl);
  const isLoaded = phase.url === logoUrl && phase.loaded;
  const hasError = phase.url === logoUrl && phase.error;
  const letters = merchantMonogram(merchantName);
  const accessibleName = typeof merchantName === 'string' ? merchantName.trim() : '';
  const accessibilityLabel = accessibleName ? `${accessibleName} logo` : 'Merchant logo';
  const fallback = letters ? (
    <MerchantMark
      accessible={!logoUrl || failed || hasError}
      borderRadius={borderRadius}
      label={accessibilityLabel}
      letters={letters}
      merchantName={merchantName}
      size={size}
    />
  ) : (
    fallbackIcon
  );

  if (!logoUrl || failed || hasError) return fallback;

  return (
    <View
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="image"
      pointerEvents="none"
      style={[styles.frame, { width: size, height: size, borderRadius }]}
    >
      {fallback}
      <View pointerEvents="none" style={[styles.plate, { borderRadius, opacity: isLoaded ? 1 : 0 }]}>
        <Image
          key={logoUrl}
          accessible={false}
          accessibilityIgnoresInvertColors
          fadeDuration={0}
          onError={() => {
            rememberFailedLogo(logoUrl);
            invalidateSearchedMerchantLogo(merchantName, logoUrl);
            setPhase((current) => (
              current.url === logoUrl ? { url: logoUrl, loaded: false, error: true } : current
            ));
          }}
          onLoad={() => {
            setPhase((current) => (
              current.url === logoUrl ? { url: logoUrl, loaded: true, error: false } : current
            ));
          }}
          resizeMode="cover"
          source={{ uri: logoUrl }}
          style={styles.image}
        />
        <View pointerEvents="none" style={[styles.rim, { borderRadius }]} />
      </View>
    </View>
  );
}

export const MerchantLogo = memo(MerchantLogoComponent);

const styles = StyleSheet.create({
  frame: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  monogram: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.10)',
  },
  monogramText: {
    color: theme.colors.textPrimary,
    fontWeight: '600',
    letterSpacing: 0.4,
    textAlign: 'center',
    includeFontPadding: false,
  },
  plate: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#FFFFFF',
    overflow: 'hidden',
    padding: 0,
  },
  image: {
    width: '100%',
    height: '100%',
  },
  rim: {
    ...StyleSheet.absoluteFill,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.10)',
  },
});
