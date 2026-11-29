
-- =====================================================
-- ASTRA TUNNEL v1.0
-- PostgreSQL Initial Schema
-- =====================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- =====================================================
-- 1. PROFILES
-- =====================================================

CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id)
        ON DELETE CASCADE,

    github_id TEXT UNIQUE NOT NULL,
    github_username TEXT NOT NULL,
    avatar_url TEXT,
    email TEXT,

    role TEXT NOT NULL DEFAULT 'user'
        CHECK (role IN ('owner', 'admin', 'user')),

    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended', 'banned')),

    display_name TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS profiles_role_idx
ON public.profiles(role);

CREATE INDEX IF NOT EXISTS profiles_status_idx
ON public.profiles(status);


-- =====================================================
-- 2. API TOKENS
-- =====================================================

CREATE TABLE IF NOT EXISTS public.api_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL REFERENCES public.profiles(id)
        ON DELETE CASCADE,

    name TEXT NOT NULL,

    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,

    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'revoked')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS api_tokens_user_idx
ON public.api_tokens(user_id);

CREATE INDEX IF NOT EXISTS api_tokens_status_idx
ON public.api_tokens(status);


-- =====================================================
-- 3. TUNNELS
-- =====================================================

CREATE TABLE IF NOT EXISTS public.tunnels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL REFERENCES public.profiles(id)
        ON DELETE CASCADE,

    name TEXT NOT NULL UNIQUE,

    local_port INTEGER
        CHECK (local_port BETWEEN 1 AND 65535),

    status TEXT NOT NULL DEFAULT 'offline'
        CHECK (status IN ('online', 'offline', 'disabled')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_connected_at TIMESTAMPTZ,
    last_disconnected_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS tunnels_user_idx
ON public.tunnels(user_id);

CREATE INDEX IF NOT EXISTS tunnels_status_idx
ON public.tunnels(status);


-- =====================================================
-- 4. DAILY USAGE
-- =====================================================

CREATE TABLE IF NOT EXISTS public.daily_usage (
    user_id UUID NOT NULL REFERENCES public.profiles(id)
        ON DELETE CASCADE,

    usage_date DATE NOT NULL DEFAULT
        (NOW() AT TIME ZONE 'UTC')::DATE,

    request_count BIGINT NOT NULL DEFAULT 0
        CHECK (request_count >= 0),

    bandwidth_bytes BIGINT NOT NULL DEFAULT 0
        CHECK (bandwidth_bytes >= 0),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (user_id, usage_date)
);

CREATE INDEX IF NOT EXISTS daily_usage_date_idx
ON public.daily_usage(usage_date);


-- =====================================================
-- 5. ADMIN MEMBERS
-- =====================================================

CREATE TABLE IF NOT EXISTS public.admin_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL UNIQUE REFERENCES public.profiles(id)
        ON DELETE CASCADE,

    assigned_by UUID REFERENCES public.profiles(id)
        ON DELETE SET NULL,

    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'revoked')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ
);


-- =====================================================
-- 6. AUDIT LOGS
-- =====================================================

CREATE TABLE IF NOT EXISTS public.audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    actor_user_id UUID REFERENCES public.profiles(id)
        ON DELETE SET NULL,

    target_user_id UUID REFERENCES public.profiles(id)
        ON DELETE SET NULL,

    action TEXT NOT NULL,

    resource_type TEXT,
    resource_id TEXT,

    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,

    ip_address INET,
    user_agent TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS audit_logs_actor_idx
ON public.audit_logs(actor_user_id);

CREATE INDEX IF NOT EXISTS audit_logs_created_idx
ON public.audit_logs(created_at DESC);


-- =====================================================
-- 7. PLATFORM SETTINGS
-- =====================================================

CREATE TABLE IF NOT EXISTS public.platform_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.platform_settings(key, value)
VALUES
    ('daily_request_limit', '1000'::JSONB),
    ('allow_registration', 'true'::JSONB),
    ('platform_name', '"Astra Tunnel"'::JSONB),
    ('platform_version', '"1.0.0"'::JSONB),
    ('default_user_role', '"user"'::JSONB)
ON CONFLICT (key) DO NOTHING;


-- =====================================================
-- 8. OAUTH STATES
-- =====================================================

CREATE TABLE IF NOT EXISTS public.oauth_states (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    state_hash TEXT NOT NULL UNIQUE,

    provider TEXT NOT NULL DEFAULT 'github',

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS oauth_states_expiry_idx
ON public.oauth_states(expires_at);


-- =====================================================
-- 9. UPDATED_AT TRIGGER
-- =====================================================

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

CREATE TRIGGER profiles_updated_at
BEFORE UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER daily_usage_updated_at
BEFORE UPDATE ON public.daily_usage
FOR EACH ROW
EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER settings_updated_at
BEFORE UPDATE ON public.platform_settings
FOR EACH ROW
EXECUTE FUNCTION public.set_updated_at();


-- =====================================================
-- 10. ROLE CHECK FUNCTIONS
-- =====================================================

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE id = (SELECT auth.uid())
          AND role IN ('owner', 'admin')
          AND status = 'active'
    );
$$;

CREATE OR REPLACE FUNCTION public.is_owner()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE id = (SELECT auth.uid())
          AND role = 'owner'
          AND status = 'active'
    );
$$;


-- =====================================================
-- 11. DAILY REQUEST QUOTA FUNCTION
-- Backend only
-- =====================================================

CREATE OR REPLACE FUNCTION public.consume_request(
    p_user_id UUID,
    p_limit INTEGER DEFAULT 1000
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_role TEXT;
    v_status TEXT;
    v_count BIGINT;
BEGIN
    SELECT role, status
    INTO v_role, v_status
    FROM public.profiles
    WHERE id = p_user_id;

    IF NOT FOUND OR v_status <> 'active' THEN
        RETURN FALSE;
    END IF;

    -- Owner and Admin have no application quota.
    IF v_role IN ('owner', 'admin') THEN
        RETURN TRUE;
    END IF;

    IF p_limit < 1 THEN
        RETURN FALSE;
    END IF;

    INSERT INTO public.daily_usage (
        user_id,
        usage_date,
        request_count
    )
    VALUES (
        p_user_id,
        (NOW() AT TIME ZONE 'UTC')::DATE,
        1
    )
    ON CONFLICT (user_id, usage_date)
    DO UPDATE SET
        request_count =
            public.daily_usage.request_count + 1,
        updated_at = NOW()
    WHERE public.daily_usage.request_count < p_limit
    RETURNING request_count INTO v_count;

    RETURN FOUND;
END;
$$;


-- =====================================================
-- 12. CLEANUP EXPIRED OAUTH STATES
-- =====================================================

CREATE OR REPLACE FUNCTION public.cleanup_oauth_states()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    deleted_count INTEGER;
BEGIN
    DELETE FROM public.oauth_states
    WHERE expires_at < NOW();

    GET DIAGNOSTICS deleted_count = ROW_COUNT;

    RETURN deleted_count;
END;
$$;


-- =====================================================
-- 13. ROW LEVEL SECURITY
-- =====================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tunnels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_states ENABLE ROW LEVEL SECURITY;


-- PROFILES

CREATE POLICY "Users can read own profile"
ON public.profiles
FOR SELECT
TO authenticated
USING (
    id = (SELECT auth.uid())
    OR (SELECT public.is_admin())
);

-- Only profile display fields can be updated by users.
REVOKE UPDATE ON public.profiles FROM authenticated;

GRANT UPDATE (display_name)
ON public.profiles TO authenticated;

CREATE POLICY "Users can update own display name"
ON public.profiles
FOR UPDATE
TO authenticated
USING (id = (SELECT auth.uid()))
WITH CHECK (id = (SELECT auth.uid()));


-- API TOKENS

CREATE POLICY "Users can read own tokens"
ON public.api_tokens
FOR SELECT
TO authenticated
USING (
    user_id = (SELECT auth.uid())
    OR (SELECT public.is_admin())
);

-- Token creation, revocation and hash changes
-- must go through the trusted backend.


-- TUNNELS

CREATE POLICY "Users can read own tunnels"
ON public.tunnels
FOR SELECT
TO authenticated
USING (
    user_id = (SELECT auth.uid())
    OR (SELECT public.is_admin())
);


-- DAILY USAGE

CREATE POLICY "Users can read own usage"
ON public.daily_usage
FOR SELECT
TO authenticated
USING (
    user_id = (SELECT auth.uid())
    OR (SELECT public.is_admin())
);


-- ADMIN MEMBERS

CREATE POLICY "Admins can read admin membership"
ON public.admin_members
FOR SELECT
TO authenticated
USING ((SELECT public.is_admin()));


-- AUDIT LOGS

CREATE POLICY "Admins can read audit logs"
ON public.audit_logs
FOR SELECT
TO authenticated
USING ((SELECT public.is_admin()));


-- PLATFORM SETTINGS

CREATE POLICY "Authenticated users can read public settings"
ON public.platform_settings
FOR SELECT
TO authenticated
USING (
    key IN (
        'daily_request_limit',
        'allow_registration',
        'platform_name',
        'platform_version',
        'default_user_role'
    )
    OR (SELECT public.is_admin())
);


-- OAUTH STATES
-- No direct client access. Backend only.


-- =====================================================
-- 14. FUNCTION PERMISSIONS
-- =====================================================

REVOKE ALL ON FUNCTION public.consume_request(UUID, INTEGER)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.consume_request(UUID, INTEGER)
TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_oauth_states()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.cleanup_oauth_states()
TO service_role;

REVOKE ALL ON FUNCTION public.is_admin()
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.is_admin()
TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_owner()
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.is_owner()
TO authenticated, service_role;


-- =====================================================
-- 15. TABLE PERMISSIONS
-- =====================================================

GRANT SELECT ON public.profiles TO authenticated;
GRANT SELECT ON public.api_tokens TO authenticated;
GRANT SELECT ON public.tunnels TO authenticated;
GRANT SELECT ON public.daily_usage TO authenticated;
GRANT SELECT ON public.admin_members TO authenticated;
GRANT SELECT ON public.audit_logs TO authenticated;
GRANT SELECT ON public.platform_settings TO authenticated;

GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

-- =====================================================
-- END ASTRA TUNNEL INITIAL SCHEMA
-- =====================================================
