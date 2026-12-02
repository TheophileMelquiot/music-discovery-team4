CREATE TABLE IF NOT EXISTS profiles (
    id INTEGER PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    progress TEXT,
    revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS study_consents (
    profile_id INTEGER PRIMARY KEY REFERENCES profiles (id) ON DELETE CASCADE,
    consent_id TEXT NOT NULL,
    joined_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tracking_events (
    event_id TEXT PRIMARY KEY,
    profile_id INTEGER NOT NULL REFERENCES study_consents (profile_id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    track_id TEXT,
    occurred_ms INTEGER NOT NULL,
    exploration_level INTEGER NOT NULL,
    requested_pool TEXT,
    actual_pool TEXT,
    app_version TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS tracking_profile_session_time
    ON tracking_events (profile_id, session_key, occurred_ms);
