/** First-session greeting. Independent of how many splits the account has. */

export const NEW_ACCOUNT_WINDOW_MS = 120_000;

export type WelcomeAuthEvent =
  | 'INITIAL_SESSION'
  | 'SIGNED_IN'
  | 'SIGNED_OUT'
  | 'TOKEN_REFRESHED'
  | 'USER_UPDATED'
  | 'OTHER';

export type WelcomeSessionState = {
  /** In-session flag. True only for the signup session. */
  showWelcomeToVelor: boolean;
  /** Set once this user has signed out or signed in again. */
  reloginUserIds: readonly string[];
};

export const INITIAL_WELCOME_STATE: WelcomeSessionState = {
  showWelcomeToVelor: false,
  reloginUserIds: [],
};

/**
 * New account when there has been no sign-in yet, or the only sign-in
 * happened within 120 seconds of `created_at` (no later sign-in has moved
 * `last_sign_in_at`).
 */
export function isNewAccountByAuthTimestamps(
  createdAt: string | null | undefined,
  lastSignInAt: string | null | undefined,
): boolean {
  if (lastSignInAt == null || String(lastSignInAt).trim() === '') return true;
  if (createdAt == null || String(createdAt).trim() === '') return false;
  const created = Date.parse(createdAt);
  const last = Date.parse(lastSignInAt);
  if (!Number.isFinite(created) || !Number.isFinite(last)) return false;
  return Math.abs(last - created) <= NEW_ACCOUNT_WINDOW_MS;
}

export function welcomeTitle(showWelcomeToVelor: boolean, greetingName: string | null): string {
  const lead = showWelcomeToVelor ? 'Welcome to Velor' : 'Welcome back';
  return greetingName ? `${lead}, ${greetingName}` : lead;
}

/**
 * The signup session shows "Welcome to Velor". Sign-out and any later
 * SIGNED_IN clear that flag for the user, including a re-login that still
 * falls inside the 120 second timestamp window.
 * A restored session (INITIAL_SESSION) keeps the signup greeting when the
 * timestamps still show no subsequent sign-in.
 */
export function reduceWelcomeSession(
  state: WelcomeSessionState,
  event: WelcomeAuthEvent,
  userId: string | null,
  timestampsLookNew: boolean,
): WelcomeSessionState {
  if (event === 'SIGNED_OUT' || !userId) {
    const reloginUserIds = userId && !state.reloginUserIds.includes(userId)
      ? [...state.reloginUserIds, userId]
      : state.reloginUserIds;
    return { showWelcomeToVelor: false, reloginUserIds };
  }

  if (event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED' || event === 'OTHER') {
    return state;
  }

  const consumed = state.reloginUserIds.includes(userId);
  if (event === 'SIGNED_IN') {
    if (consumed || !timestampsLookNew) {
      const reloginUserIds = state.reloginUserIds.includes(userId)
        ? state.reloginUserIds
        : [...state.reloginUserIds, userId];
      return { showWelcomeToVelor: false, reloginUserIds };
    }
    return { showWelcomeToVelor: true, reloginUserIds: state.reloginUserIds };
  }

  // INITIAL_SESSION restores the signup session without counting as a new sign-in.
  if (consumed || !timestampsLookNew) {
    return { ...state, showWelcomeToVelor: false };
  }
  return { ...state, showWelcomeToVelor: true };
}
