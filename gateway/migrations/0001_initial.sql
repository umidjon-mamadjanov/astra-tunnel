PRAGMA foreign_keys = ON;

-- =========================================
-- USERS
-- =========================================

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    github_id TEXT NOT NULL UNIQUE,
    github_username TEXT NOT NULL,
    github_avatar TEXT,
    email TEXT,

    role TEXT NOT NULL DEFAULT 'user'
        CHECK(role IN ('owner', 'admin', 'user')),

    status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active', 'suspended', 'banned')),

    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_login_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_users_role
ON users(role);

CREATE INDEX IF NOT EXISTS idx_users_status
ON users(status);


-- =========================================
-- API TOKENS
-- =========================================

CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,

    name TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,

    status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active', 'revoked')),

    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_used_at INTEGER,
    expires_at INTEGER,
    revoked_at INTEGER,

    FOREIGN KEY(user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tokens_user
ON api_tokens(user_id);

CREATE INDEX IF NOT EXISTS idx_tokens_status
ON api_tokens(status);


-- =========================================
-- AUTH SESSIONS
-- =========================================

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,

    session_hash TEXT NOT NULL UNIQUE,

    ip_address TEXT,
    user_agent TEXT,

    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,

    FOREIGN KEY(user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user
ON sessions(user_id);

CREATE INDEX IF NOT EXISTS idx_sessions_expiry
ON sessions(expires_at);


-- =========================================
-- OAUTH STATES
-- =========================================

CREATE TABLE IF NOT EXISTS oauth_states (
    state_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    expires_at INTEGER NOT NULL
);


-- =========================================
-- TUNNELS
-- =========================================

CREATE TABLE IF NOT EXISTS tunnels (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,

    name TEXT NOT NULL UNIQUE,
    local_port INTEGER,

    status TEXT NOT NULL DEFAULT 'offline'
        CHECK(status IN ('online', 'offline', 'disabled')),

    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_connected_at INTEGER,
    last_disconnected_at INTEGER,

    FOREIGN KEY(user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tunnels_user
ON tunnels(user_id);

CREATE INDEX IF NOT EXISTS idx_tunnels_status
ON tunnels(status);


-- =========================================
-- DAILY REQUEST USAGE
-- =========================================

CREATE TABLE IF NOT EXISTS daily_usage (
    user_id TEXT NOT NULL,
    usage_date TEXT NOT NULL,

    request_count INTEGER NOT NULL DEFAULT 0
        CHECK(request_count >= 0),

    bandwidth_bytes INTEGER NOT NULL DEFAULT 0
        CHECK(bandwidth_bytes >= 0),

    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),

    PRIMARY KEY(user_id, usage_date),

    FOREIGN KEY(user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_usage_date
ON daily_usage(usage_date);


-- =========================================
-- AUDIT LOGS
-- =========================================

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,

    actor_user_id TEXT,
    target_user_id TEXT,

    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,

    metadata TEXT,

    created_at INTEGER NOT NULL DEFAULT (unixepoch()),

    FOREIGN KEY(actor_user_id)
        REFERENCES users(id)
        ON DELETE SET NULL,

    FOREIGN KEY(target_user_id)
        REFERENCES users(id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_actor
ON audit_logs(actor_user_id);

CREATE INDEX IF NOT EXISTS idx_audit_created
ON audit_logs(created_at);


-- =========================================
-- PLATFORM SETTINGS
-- =========================================

CREATE TABLE IF NOT EXISTS platform_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT OR IGNORE INTO platform_settings(key, value)
VALUES
    ('daily_request_limit', '1000'),
    ('default_user_role', 'user'),
    ('allow_user_registration', 'true'),
    ('platform_version', '1.0.0');
