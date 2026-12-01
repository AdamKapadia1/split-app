-- Email invites for groups. Accounts are created with email, so a phone lookup
-- raises P0002 when no row matches. This RPC returns a status instead.
-- add_group_member_by_phone and create_group_invite stay in place for Build 13.

CREATE OR REPLACE FUNCTION public.add_group_member_by_email(p_group_id uuid, p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid;
  v_email text;
  v_user uuid;
  v_allowed boolean := false;
  v_role text;
  v_joined timestamptz;
  v_profile_email text;
  v_phone text;
  v_full_name text;
  v_avatar text;
  v_payment text;
BEGIN
  v_actor := (SELECT auth.uid());
  IF v_actor IS NULL OR p_group_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 'not_authorized');
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = v_actor
  )
  INTO v_allowed;

  IF NOT v_allowed THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.groups g
      WHERE g.id = p_group_id
        AND g.created_by = v_actor
    )
    INTO v_allowed;
  END IF;

  IF NOT COALESCE(v_allowed, false) THEN
    RETURN jsonb_build_object('ok', false, 'status', 'not_authorized');
  END IF;

  v_email := lower(trim(COALESCE(p_email, '')));
  IF v_email = '' OR v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RETURN jsonb_build_object('ok', false, 'status', 'invalid_email');
  END IF;

  SELECT u.id
  INTO v_user
  FROM auth.users u
  WHERE lower(trim(u.email)) = v_email
  ORDER BY u.created_at
  LIMIT 1;

  IF v_user IS NULL THEN
    SELECT p.id
    INTO v_user
    FROM public.profiles p
    WHERE lower(trim(p.email)) = v_email
    ORDER BY p.id
    LIMIT 1;
  END IF;

  IF v_user IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'status', 'not_found');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = v_user
  ) THEN
    RETURN jsonb_build_object('ok', false, 'status', 'already_member');
  END IF;

  BEGIN
    INSERT INTO public.group_members (group_id, user_id, role, joined_at)
    VALUES (p_group_id, v_user, 'member', clock_timestamp());
  EXCEPTION
    WHEN unique_violation THEN
      RETURN jsonb_build_object('ok', false, 'status', 'already_member');
  END;

  SELECT
    gm.role,
    gm.joined_at,
    p.email,
    p.phone,
    p.full_name,
    p.avatar_url,
    p.payment_link
  INTO
    v_role,
    v_joined,
    v_profile_email,
    v_phone,
    v_full_name,
    v_avatar,
    v_payment
  FROM public.group_members gm
  LEFT JOIN public.profiles p ON p.id = gm.user_id
  WHERE gm.group_id = p_group_id
    AND gm.user_id = v_user;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'added',
    'member', jsonb_build_object(
      'user_id', v_user,
      'role', COALESCE(v_role, 'member'),
      'joined_at', v_joined,
      'email', COALESCE(NULLIF(btrim(v_profile_email), ''), v_email),
      'phone', NULLIF(btrim(v_phone), ''),
      'full_name', NULLIF(btrim(v_full_name), ''),
      'avatar_url', NULLIF(btrim(v_avatar), ''),
      'payment_link', NULLIF(btrim(v_payment), '')
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.add_group_member_by_email(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_group_member_by_email(uuid, text) TO authenticated;
