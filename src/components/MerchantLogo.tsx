import { memo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Image, StyleSheet, View } from 'react-native';

import { getMerchantLogoUrl } from '@/utils/merchantLogos';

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

function MerchantLogoComponent({
  merchantName,
  merchantDomain,
  size = 44,
  borderRadius = 14,
  fallbackIcon,
}: MerchantLogoProps) {
  const logoUrl = getMerchantLogoUrl(merchantName, merchantDomain);
  useSyncExternalStore(subscribeFailedLogos, getFailedLogoVersion, getFailedLogoVersion);
  const [phase, setPhase] = useState({ url: logoUrl, loaded: false, error: false });
  if (phase.url !== logoUrl) {
    setPhase({ url: logoUrl, loaded: false, error: false });
  }
  const failed = logoUrl !== null && failedLogoUrls.has(logoUrl);
  const isLoaded = phase.url === logoUrl && phase.loaded;
  const hasError = phase.url === logoUrl && phase.error;
  if (!logoUrl || failed || hasError) return fallbackIcon;

  const accessibleName = typeof merchantName === 'string' ? merchantName.trim() : '';
  const accessibilityLabel = accessibleName ? `${accessibleName} logo` : 'Merchant logo';

  return (
    <View
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="image"
      pointerEvents="none"
      style={[styles.frame, { width: size, height: size, borderRadius }]}
    >
      {fallbackIcon}
      <View pointerEvents="none" style={[styles.plate, { borderRadius, opacity: isLoaded ? 1 : 0 }]}>
        <Image
          key={logoUrl}
          accessible={false}
          accessibilityIgnoresInvertColors
          fadeDuration={0}
          onError={() => {
            rememberFailedLogo(logoUrl);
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
