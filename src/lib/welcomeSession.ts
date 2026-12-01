import { useEffect, useState } from 'react';
import type { AuthChangeEvent, User } from '@supabase/supabase-js';

import { supabase } from '@/lib/supabase';
import {
  INITIAL_WELCOME_STATE,
  isNewAccountByAuthTimestamps,
  reduceWelcomeSession,
  welcomeTitle,
  type WelcomeAuthEvent,
  type WelcomeSessionState,
} from '@/utils/welcomeGreeting';

let memory: WelcomeSessionState = INITIAL_WELCOME_STATE;

function mapEvent(event: AuthChangeEvent): WelcomeAuthEvent {
  if (event === 'INITIAL_SESSION' || event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') {
    return event;
  }
  return 'OTHER';
}

export function applyWelcomeEvent(event: AuthChangeEvent, user: User | null): boolean {
  const timestampsLookNew = user
    ? isNewAccountByAuthTimestamps(user.created_at, user.last_sign_in_at)
    : false;
  memory = reduceWelcomeSession(memory, mapEvent(event), user?.id ?? null, timestampsLookNew);
  return memory.showWelcomeToVelor;
}

export function useWelcomeTitle(greetingName: string | null, user: User | null | undefined): string {
  const [showWelcomeToVelor, setShowWelcomeToVelor] = useState(memory.showWelcomeToVelor);

  useEffect(() => {
    if (!supabase) return undefined;
    const { data } = supabase.auth.onAuthStateChange((event, next) => {
      setShowWelcomeToVelor(applyWelcomeEvent(event, next?.user ?? null));
    });
    return () => {
      data.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!user || memory.showWelcomeToVelor || memory.reloginUserIds.includes(user.id)) return;
    setShowWelcomeToVelor(applyWelcomeEvent('INITIAL_SESSION', user));
  }, [user]);

  return welcomeTitle(showWelcomeToVelor, greetingName);
}
