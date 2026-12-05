import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

/**
 * Silent refetch when the app returns to the foreground.
 * A guest can pay on the web link while Velor is open or backgrounded.
 */
export function useForegroundRefresh(onRefresh: () => void): void {
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;

  useEffect(() => {
    let active = true;
    const subscription = AppState.addEventListener('change', (state) => {
      if (!active || state !== 'active') return;
      refreshRef.current();
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);
}
