CREATE TABLE IF NOT EXISTS profiles (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    progress LONGTEXT,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS account_credentials (
    profile_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    nickname VARCHAR(24) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL UNIQUE,
    pin_hash VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    FOREIGN KEY (profile_id) REFERENCES profiles (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS account_attempts (
    scope VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    hits SMALLINT UNSIGNED NOT NULL,
    expires_at BIGINT UNSIGNED NOT NULL,
    INDEX account_attempts_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS study_consents (
    profile_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    consent_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    joined_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (profile_id) REFERENCES profiles (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS tracking_events (
    event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    profile_id BIGINT UNSIGNED NOT NULL,
    session_key CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    event_type VARCHAR(16) NOT NULL,
    track_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin,
    occurred_ms BIGINT UNSIGNED NOT NULL,
    exploration_level TINYINT UNSIGNED NOT NULL,
    requested_pool VARCHAR(16),
    actual_pool VARCHAR(16),
    app_version VARCHAR(24) NOT NULL,
    FOREIGN KEY (profile_id) REFERENCES study_consents (profile_id) ON DELETE CASCADE,
    INDEX tracking_profile_session_time (profile_id, session_key, occurred_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
