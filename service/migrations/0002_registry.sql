-- The curated addon registry /v1/registry serves and search ranks first. aliases, flavors and
-- folders are JSON arrays of strings; rank orders entries as the registry lists them.
CREATE TABLE registry_addons (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  source TEXT NOT NULL UNIQUE COLLATE NOCASE,
  aliases TEXT NOT NULL DEFAULT '[]',
  flavors TEXT NOT NULL,
  folders TEXT NOT NULL,
  description TEXT,
  disabled TEXT,
  rank INTEGER NOT NULL,
  checked_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX registry_addons_rank ON registry_addons (rank);

-- version (an integer that increases on every registry change) and updated_at.
CREATE TABLE registry_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Every change to the registry or the release metadata: who, what and to which entry.
CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entry TEXT,
  detail TEXT
);
