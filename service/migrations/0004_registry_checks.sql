-- The latest check of each registry entry, written by the RegistryCheck Workflow. outcome is ok,
-- updated, enabled, disabled or error; detail is JSON: the mismatches found, or the error message.
CREATE TABLE registry_checks (
  entry_id INTEGER PRIMARY KEY REFERENCES registry_addons (id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT
);
