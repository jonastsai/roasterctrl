-- Cloudflare D1 Schema for meetate-roaster (roaster-db)

CREATE TABLE IF NOT EXISTS roasts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at REAL NOT NULL,
    title TEXT NOT NULL,
    bean_name TEXT DEFAULT '',
    bean_country TEXT DEFAULT '',
    bean_process TEXT DEFAULT '',
    bean_farm TEXT DEFAULT '',
    roast_level TEXT DEFAULT '',
    mode TEXT DEFAULT 'hardware',
    profile_id TEXT DEFAULT '',
    green_weight_g REAL DEFAULT 320,
    roasted_weight_g REAL DEFAULT 0,
    duration_sec INTEGER DEFAULT 0,
    charge_temp REAL DEFAULT 0,
    drop_temp REAL DEFAULT 0,
    dtr_pct REAL DEFAULT 0,
    notes TEXT DEFAULT '',
    events_json TEXT NOT NULL,
    samples_json TEXT NOT NULL,
    green_bean_id INTEGER DEFAULT NULL,
    client_request_id TEXT DEFAULT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_roasts_client_req
    ON roasts(client_request_id) WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_roasts_created_at
    ON roasts(created_at DESC);

CREATE TABLE IF NOT EXISTS green_beans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    bean_country TEXT DEFAULT '',
    bean_process TEXT DEFAULT '',
    bean_farm TEXT DEFAULT '',
    initial_weight_g REAL NOT NULL DEFAULT 990,
    remaining_weight_g REAL NOT NULL DEFAULT 990,
    default_profile_id TEXT DEFAULT '',
    purchase_date TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS roast_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at REAL NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    bean_country TEXT DEFAULT '',
    bean_process TEXT DEFAULT '',
    bean_farm TEXT DEFAULT '',
    green_weight_g REAL DEFAULT 320,
    profile_id TEXT DEFAULT '',
    profile_name TEXT DEFAULT '',
    roast_level TEXT DEFAULT '',
    preheat_target REAL DEFAULT 188,
    notes TEXT DEFAULT '',
    roast_id INTEGER DEFAULT NULL,
    green_bean_id INTEGER DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS bean_tags (
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (kind, value)
);

CREATE TABLE IF NOT EXISTS app_prefs (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);
