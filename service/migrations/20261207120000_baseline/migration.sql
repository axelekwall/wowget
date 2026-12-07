-- The schema and seed of the four migrations production applied before the move to one
-- migration per folder: 0001_init, 0002_registry, 0003_registry_import, 0004_registry_checks.

-- From 0001_init.sql
-- The release metadata /v1/version serves, as the JSON body. One row.
CREATE TABLE app_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Upstream responses for /v1/resolve (key: source, prerelease, pin) and GitHub search
-- (key: query). body is a JSON object of URL -> { etag, lastModified, body, fetchedAt }.
CREATE TABLE upstream_cache (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX upstream_cache_updated ON upstream_cache (updated_at);

-- The WoWInterface catalogue, as projected in SPEC-SEARCH.md. versions and folders are JSON
-- arrays; search_text is the normalised name and folder names, space-separated.
CREATE TABLE catalogue (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  author TEXT,
  version TEXT,
  updated_at TEXT,
  downloads_monthly INTEGER NOT NULL DEFAULT 0,
  versions TEXT NOT NULL DEFAULT '[]',
  -- Flavors named by `versions`, one bit per flavor in the service's FLAVORS order, so search
  -- can filter by flavor before it caps candidates.
  flavors INTEGER NOT NULL DEFAULT 0,
  folders TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  search_text TEXT NOT NULL
);

-- Substring search over search_text: the trigram tokenizer serves LIKE '%word%' from the index
-- for words of three or more characters.
CREATE VIRTUAL TABLE catalogue_fts USING fts5(
  search_text,
  content = 'catalogue',
  content_rowid = 'id',
  tokenize = 'trigram'
);

CREATE TRIGGER catalogue_fts_insert AFTER INSERT ON catalogue BEGIN
  INSERT INTO catalogue_fts (rowid, search_text) VALUES (new.id, new.search_text);
END;
CREATE TRIGGER catalogue_fts_delete AFTER DELETE ON catalogue BEGIN
  INSERT INTO catalogue_fts (catalogue_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
END;
CREATE TRIGGER catalogue_fts_update AFTER UPDATE ON catalogue BEGIN
  INSERT INTO catalogue_fts (catalogue_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
  INSERT INTO catalogue_fts (rowid, search_text) VALUES (new.id, new.search_text);
END;

-- Catalogue imports. An import stages its changed rows and removed ids, then applies them by
-- moving its status from 'staging' to 'applied' (see catalogue_import_apply).
CREATE TABLE catalogue_imports (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('staging', 'applied', 'abandoned')),
  entries INTEGER NOT NULL,
  changed INTEGER NOT NULL,
  removed INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  applied_at TEXT
);

CREATE TABLE catalogue_staging (
  import_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  name TEXT NOT NULL,
  author TEXT,
  version TEXT,
  updated_at TEXT,
  downloads_monthly INTEGER NOT NULL DEFAULT 0,
  versions TEXT NOT NULL DEFAULT '[]',
  flavors INTEGER NOT NULL DEFAULT 0,
  folders TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  search_text TEXT NOT NULL,
  PRIMARY KEY (import_id, id)
);

CREATE TABLE catalogue_staging_removed (
  import_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  PRIMARY KEY (import_id, id)
);

-- A single UPDATE statement, with everything its trigger does, is atomic in SQLite. Applying an
-- import through this trigger replaces the catalogue in one step, however many batches
-- staged it.
CREATE TRIGGER catalogue_import_apply AFTER UPDATE OF status ON catalogue_imports
WHEN old.status = 'staging' AND new.status = 'applied'
BEGIN
  DELETE FROM catalogue
  WHERE id IN (SELECT id FROM catalogue_staging_removed WHERE import_id = new.id);
  INSERT INTO catalogue (id, name, author, version, updated_at, downloads_monthly, versions, flavors, folders, url, search_text)
  SELECT id, name, author, version, updated_at, downloads_monthly, versions, flavors, folders, url, search_text
  FROM catalogue_staging WHERE import_id = new.id
  ON CONFLICT (id) DO UPDATE SET
    name = excluded.name,
    author = excluded.author,
    version = excluded.version,
    updated_at = excluded.updated_at,
    downloads_monthly = excluded.downloads_monthly,
    versions = excluded.versions,
    flavors = excluded.flavors,
    folders = excluded.folders,
    url = excluded.url,
    search_text = excluded.search_text;
  DELETE FROM catalogue_staging WHERE import_id = new.id;
  DELETE FROM catalogue_staging_removed WHERE import_id = new.id;
END;

-- From 0002_registry.sql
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

-- From 0003_registry_import.sql
-- The registry as registry/addons.toml held it when the registry moved into D1, imported once.
INSERT INTO registry_addons (name, source, aliases, flavors, folders, description, disabled, rank, updated_at) VALUES
('Questie', 'github:Questie/Questie', '[]', '["forever","classic","bcc","wrath","mists"]', '["Questie","QuestieDB","QuestieTrace"]', NULL, NULL, 1, '2026-11-30T00:00:00Z'),
('WeakAuras', 'github:WeakAuras/WeakAuras2', '[]', '["classic","bcc","wrath","cata","mists"]', '["WeakAuras","WeakAurasArchive","WeakAurasModelPaths","WeakAurasOptions","WeakAurasTemplates"]', NULL, NULL, 2, '2026-11-30T00:00:00Z'),
('DBM', 'github:DeadlyBossMods/DeadlyBossMods', '["deadly boss mods"]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["DBM-Brawlers","DBM-Core","DBM-GUI","DBM-Lairs-Midnight","DBM-Midnight","DBM-Raids-Midnight","DBM-StatusBarTimers","DBM-VPVEM"]', NULL, NULL, 3, '2026-11-30T00:00:00Z'),
('BigWigs', 'github:BigWigsMods/BigWigs', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BigWigs","BigWigs_Core","BigWigs_MarchOnQuelDanas","BigWigs_MidnightLairs","BigWigs_MidnightWorld","BigWigs_Options","BigWigs_Plugins","BigWigs_Sporefall","BigWigs_TheDreamrift","BigWigs_TheUnbindingOfKithix","BigWigs_TheVenomousAbyss","BigWigs_TheVoidspire"]', NULL, NULL, 4, '2026-11-30T00:00:00Z'),
('LittleWigs', 'github:BigWigsMods/LittleWigs', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["LittleWigs","LittleWigs_BattleForAzeroth","LittleWigs_BurningCrusade","LittleWigs_Cataclysm","LittleWigs_Classic","LittleWigs_Dragonflight","LittleWigs_Forever","LittleWigs_Legion","LittleWigs_MistsOfPandaria","LittleWigs_Shadowlands","LittleWigs_TheWarWithin","LittleWigs_WarlordsOfDraenor","LittleWigs_WrathOfTheLichKing"]', NULL, NULL, 5, '2026-11-30T00:00:00Z'),
('Plater', 'github:Tercioo/Plater-Nameplates', '["plater nameplates"]', '["forever","mainline","classic","bcc","mists"]', '["Plater"]', NULL, NULL, 6, '2026-11-30T00:00:00Z'),
('Bartender4', 'github:Nevcairiel/Bartender4', '[]', '["forever","mainline","classic","bcc","mists"]', '["Bartender4"]', NULL, NULL, 7, '2026-11-30T00:00:00Z'),
('TomTom', 'wowi:7032', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["TomTom"]', NULL, NULL, 8, '2026-11-30T00:00:00Z'),
('Atlas', 'wowi:3896', '[]', '["forever","mainline","classic","bcc","mists"]', '["Atlas"]', NULL, NULL, 9, '2026-11-30T00:00:00Z'),
('Pawn', 'github:VgerMods/Pawn', '[]', '["forever","classic","wrath","cata"]', '["Pawn"]', NULL, NULL, 10, '2026-11-30T00:00:00Z'),
('Cell', 'github:enderneko/Cell', '[]', '["mainline","classic","bcc","wrath","cata","mists"]', '["Cell"]', NULL, NULL, 11, '2026-11-30T00:00:00Z'),
('HealBot', 'wowi:6096', '[]', '["forever","mainline","classic","bcc","mists"]', '["HealBot","HealBot_ExtraSkins","HealBot_Tips"]', NULL, NULL, 12, '2026-11-30T00:00:00Z'),
('VuhDo', 'wowi:14239', '[]', '["forever","mainline"]', '["VuhDo","VuhDoOptions"]', NULL, NULL, 13, '2026-11-30T00:00:00Z'),
('Grid2', 'github:michaelnpsp/Grid2', '[]', '["forever","mainline","classic","bcc","mists"]', '["Grid2","Grid2LDB","Grid2Options","Grid2RaidDebuffs","Grid2RaidDebuffsOptions"]', NULL, NULL, 14, '2026-11-30T00:00:00Z'),
('SilverDragon', 'github:kemayo/wow-silverdragon', '[]', '["forever","mainline","classic","bcc","wrath","mists"]', '["SilverDragon","SilverDragon_History","SilverDragon_Overlay","SilverDragon_RangeExtender"]', NULL, NULL, 15, '2026-11-30T00:00:00Z'),
('Titan Panel', 'wowi:8092', '[]', '["classic","bcc"]', '["Titan","TitanAlts","TitanAmmo","TitanBag","TitanClassic","TitanClock","TitanGold","TitanLocation","TitanLootType","TitanPerformance","TitanPost","TitanRegen","TitanRepair","TitanUI","TitanVolume","TitanXP"]', NULL, NULL, 16, '2026-11-30T00:00:00Z'),
('BugSack', 'github:funkydude/BugSack', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BugSack"]', NULL, NULL, 17, '2026-11-30T00:00:00Z'),
('BlizzMove', 'github:Kiatra/BlizzMove', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BlizzMove","BlizzMove_Debug"]', NULL, NULL, 18, '2026-11-30T00:00:00Z'),
('GTFO', 'wowi:17996', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["GTFO"]', NULL, NULL, 19, '2026-11-30T00:00:00Z'),
('Dominos', 'github:tullamods/Dominos', '[]', '["forever","mainline","classic","bcc","mists"]', '["Dominos","Dominos_Cast","Dominos_Config","Dominos_Progress","Dominos_Roll","Masque_Dominos"]', NULL, NULL, 20, '2026-11-30T00:00:00Z'),
('OmniCC', 'github:tullamods/OmniCC', '[]', '["mainline","classic","bcc","cata","mists"]', '["OmniCC","OmniCC_Config"]', NULL, NULL, 21, '2026-11-30T00:00:00Z'),
('tullaRange', 'github:tullamods/tullaRange', '[]', '["forever","mainline","classic","bcc","mists"]', '["tullaRange","tullaRange_Config"]', NULL, NULL, 22, '2026-11-30T00:00:00Z'),
('AdiBags', 'github:AdiAddons/AdiBags', '[]', '["mainline","classic","bcc","wrath"]', '["AdiBags","AdiBags_Config"]', NULL, NULL, 23, '2026-11-30T00:00:00Z'),
('ArkInventory', 'wowi:6488', '[]', '["mainline"]', '["ArkInventory","ArkInventoryConfig","ArkInventoryRules","ArkInventoryRules_Example","ArkInventorySearch"]', NULL, NULL, 24, '2026-11-30T00:00:00Z'),
('BagSync', 'wowi:15351', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BagSync"]', NULL, NULL, 25, '2026-11-30T00:00:00Z'),
('Threat Plates', 'wowi:15749', '[]', '["forever","mainline","classic","bcc","mists"]', '["TidyPlates_ThreatPlates"]', NULL, NULL, 26, '2026-11-30T00:00:00Z'),
('HandyNotes', 'github:Nevcairiel/HandyNotes', '[]', '["forever","mainline","classic","bcc","cata","mists"]', '["HandyNotes"]', NULL, NULL, 27, '2026-11-30T00:00:00Z'),
('SexyMap', 'github:funkydude/SexyMap', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["SexyMap"]', NULL, NULL, 28, '2026-11-30T00:00:00Z'),
('BasicMinimap', 'github:funkydude/BasicMinimap', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BasicMinimap","BasicMinimap_Options"]', NULL, NULL, 29, '2026-11-30T00:00:00Z'),
('BasicChatMods', 'github:funkydude/BasicChatMods', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BasicChatMods"]', NULL, NULL, 30, '2026-11-30T00:00:00Z'),
('BadBoy', 'github:funkydude/BadBoy', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BadBoy"]', NULL, NULL, 31, '2026-11-30T00:00:00Z'),
('MuteSoundFile', 'github:funkydude/MuteSoundFile', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["MuteSoundFile","MuteSoundFile_Options"]', NULL, NULL, 32, '2026-11-30T00:00:00Z'),
('WIM', 'wowi:5342', '["wow instant messenger"]', '["forever","mainline","classic","bcc","wrath","mists"]', '["WIM"]', NULL, NULL, 33, '2026-11-30T00:00:00Z'),
('Prat', 'wowi:10783', '["prat 3.0"]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["Prat-3.0"]', NULL, NULL, 34, '2026-11-30T00:00:00Z'),
('Masque', 'github:SFX-WoW/Masque', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["Masque"]', NULL, NULL, 35, '2026-11-30T00:00:00Z'),
('Clique', 'wowi:5108', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["Clique"]', NULL, NULL, 36, '2026-11-30T00:00:00Z'),
('Mapster', 'github:Nevcairiel/Mapster', '[]', '["forever","mainline"]', '["Mapster"]', NULL, NULL, 37, '2026-11-30T00:00:00Z'),
('Quartz', 'github:Nevcairiel/Quartz', '[]', '["forever","mainline","classic","bcc","cata","mists"]', '["Quartz"]', NULL, NULL, 38, '2026-11-30T00:00:00Z'),
('Shadowed Unit Frames', 'github:Nevcairiel/ShadowedUnitFrames', '[]', '["mainline","classic","bcc","mists"]', '["ShadowedUF_Options","ShadowedUnitFrames"]', NULL, NULL, 39, '2026-11-30T00:00:00Z'),
('GatherMate2', 'github:Nevcairiel/GatherMate2', '[]', '["forever","mainline","classic","bcc","mists"]', '["GatherMate2","GatherMate2Storage_Dragonflight","GatherMate2Storage_Midnight","GatherMate2Storage_TheWarWithin"]', NULL, NULL, 40, '2026-11-30T00:00:00Z'),
('TellMeWhen', 'github:ascott18/TellMeWhen', '[]', '["forever","mainline","classic","bcc","cata","mists"]', '["TellMeWhen","TellMeWhen_Options"]', NULL, NULL, 41, '2026-11-30T00:00:00Z'),
('SavedInstances', 'github:SavedInstances/SavedInstances', '[]', '["mainline"]', '["SavedInstances"]', NULL, NULL, 42, '2026-11-30T00:00:00Z'),
('Premade Groups Filter', 'github:0xbs/premade-groups-filter', '[]', '["mainline","mists"]', '["PremadeGroupsFilter"]', NULL, NULL, 43, '2026-11-30T00:00:00Z'),
('Raider.IO', 'github:RaiderIO/raiderio-addon', '[]', '["mainline"]', '["RaiderIO","RaiderIO_DB_CN_F","RaiderIO_DB_CN_M","RaiderIO_DB_CN_R","RaiderIO_DB_EU_F","RaiderIO_DB_EU_M","RaiderIO_DB_EU_R","RaiderIO_DB_KR_F","RaiderIO_DB_KR_M","RaiderIO_DB_KR_R","RaiderIO_DB_TW_F","RaiderIO_DB_TW_M","RaiderIO_DB_TW_R","RaiderIO_DB_US_F","RaiderIO_DB_US_M","RaiderIO_DB_US_R"]', NULL, NULL, 44, '2026-11-30T00:00:00Z'),
('ClassicCastbars', 'github:wardz/ClassicCastbars', '[]', '["mainline","classic","bcc","wrath","cata","mists"]', '["ClassicCastbars","ClassicCastbars_Options"]', NULL, NULL, 45, '2026-11-30T00:00:00Z'),
('RatingBuster', 'github:raethkcj/RatingBuster', '[]', '["forever","classic","bcc","wrath","cata","mists"]', '["RatingBuster","StatLogic"]', NULL, NULL, 46, '2026-11-30T00:00:00Z'),
('AdvancedInterfaceOptions', 'github:Stanzilla/AdvancedInterfaceOptions', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["AdvancedInterfaceOptions"]', NULL, NULL, 47, '2026-11-30T00:00:00Z'),
('Capping', 'github:BigWigsMods/Capping', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["Capping","Capping_Options"]', NULL, NULL, 48, '2026-11-30T00:00:00Z'),
('oRA3', 'github:BigWigsMods/oRA3', '[]', '["mainline"]', '["oRA3"]', NULL, NULL, 49, '2026-11-30T00:00:00Z'),
('Clicked', 'github:Snakybo/Clicked', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["Clicked","ClickedMedia"]', NULL, NULL, 50, '2026-11-30T00:00:00Z'),
('idTip', 'github:silverwind/idTip', '[]', '["forever","mainline","classic","bcc","mists"]', '["idTip"]', NULL, NULL, 51, '2026-11-30T00:00:00Z'),
('BetterBlizzPlates', 'github:Bodify/BetterBlizzPlates', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BetterBlizzPlates"]', NULL, NULL, 52, '2026-11-30T00:00:00Z'),
('BetterBlizzFrames', 'github:Bodify/BetterBlizzFrames', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["BetterBlizzFrames"]', NULL, NULL, 53, '2026-11-30T00:00:00Z'),
('SUI', 'github:Syiana/SUI', '[]', '["mainline"]', '["SUI"]', NULL, NULL, 54, '2026-11-30T00:00:00Z'),
('Azeroth Pilot Reloaded', 'wowi:26457', '["apr"]', '["forever","mainline"]', '["APR"]', NULL, NULL, 55, '2026-11-30T00:00:00Z'),
('SpartanUI', 'github:spartanui-wow/SpartanUI', '[]', '["forever","mainline","classic","bcc","mists"]', '["SpartanUI"]', NULL, NULL, 56, '2026-11-30T00:00:00Z'),
('ls_UI', 'wowi:22662', '[]', '["mainline"]', '["ls_UI","ls_UI_Options"]', NULL, NULL, 57, '2026-11-30T00:00:00Z'),
('ls_Toasts', 'github:ls-/ls_Toasts', '[]', '["forever","mainline"]', '["ls_Toasts"]', NULL, NULL, 58, '2026-11-30T00:00:00Z'),
('Macro Toolkit', 'github:NumyAddon/MacroToolkit', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["MacroToolkit","MacroToolkitIcons"]', NULL, NULL, 59, '2026-11-30T00:00:00Z'),
('ShestakUI', 'github:Wetxius/ShestakUI', '[]', '["mainline"]', '["ShestakUI","ShestakUI_Config"]', NULL, NULL, 60, '2026-11-30T00:00:00Z'),
('IceHUD', 'github:parnic/ice-hud', '[]', '["forever","mainline","classic","bcc","mists"]', '["IceHUD","IceHUD_Options"]', NULL, NULL, 61, '2026-11-30T00:00:00Z'),
('RCLootCouncil', 'github:evil-morfar/RCLootCouncil2', '[]', '["mainline"]', '["RCLootCouncil"]', NULL, NULL, 62, '2026-11-30T00:00:00Z'),
('Molinari', 'github:p3lim-wow/Molinari', '[]', '["forever","mainline","classic","bcc","mists"]', '["Molinari"]', NULL, NULL, 63, '2026-11-30T00:00:00Z'),
('ExtraQuestButton', 'github:p3lim-wow/ExtraQuestButton', '[]', '["forever","mainline"]', '["ExtraQuestButton"]', NULL, NULL, 64, '2026-11-30T00:00:00Z'),
('QuickQuest', 'github:p3lim-wow/QuickQuest', '[]', '["forever","mainline"]', '["QuickQuest"]', NULL, NULL, 65, '2026-11-30T00:00:00Z'),
('Mount Journal Enhanced', 'github:exochron/MountJournalEnhanced', '[]', '["mainline","mists"]', '["MountJournalEnhanced"]', NULL, NULL, 66, '2026-11-30T00:00:00Z'),
('XLoot', 'github:Xuerian/XLoot', '[]', '["forever","mainline","classic","bcc","mists"]', '["XLoot","XLoot_Frame","XLoot_Group","XLoot_Master","XLoot_Monitor","XLoot_Options","XLoot_Toast"]', NULL, NULL, 67, '2026-11-30T00:00:00Z'),
('Dejunk', 'github:moody/Dejunk', '[]', '["forever","mainline","classic","bcc","mists"]', '["Dejunk"]', NULL, NULL, 68, '2026-11-30T00:00:00Z'),
('Krowi Achievement Filter', 'github:TheKrowi/Krowi_AchievementFilter', '[]', '["mainline","wrath","mists"]', '["Krowi_AchievementFilter"]', NULL, NULL, 69, '2026-11-30T00:00:00Z'),
('Instance Achievement Tracker', 'github:Dragnogd/Instance-Achievement-Tracker', '[]', '["mainline","mists"]', '["InstanceAchievementTracker"]', NULL, NULL, 70, '2026-11-30T00:00:00Z'),
('Broker_Everything', 'github:HizurosWoWAddOns/Broker_Everything', '[]', '["forever","mainline","classic","bcc","mists"]', '["Broker_Everything"]', NULL, NULL, 71, '2026-11-30T00:00:00Z'),
('FarmHud', 'github:HizurosWoWAddOns/FarmHud', '[]', '["forever","mainline","classic","bcc","cata","mists"]', '["FarmHud","FarmHud_QuestArrow"]', NULL, NULL, 72, '2026-11-30T00:00:00Z'),
('Extended Character Stats', 'github:BreakBB/ExtendedCharacterStats', '[]', '["classic","bcc","wrath"]', '["ExtendedCharacterStats"]', NULL, NULL, 73, '2026-11-30T00:00:00Z'),
('Keystone Polaris', 'github:ZelionGG/KeystonePolaris', '[]', '["mainline"]', '["KeystonePolaris"]', NULL, NULL, 74, '2026-11-30T00:00:00Z'),
('XIV_Databar Continued', 'github:ZelionGG/XIV_Databar-Continued', '[]', '["forever","mainline","classic","bcc","mists"]', '["XIV_Databar_Continued"]', NULL, NULL, 75, '2026-11-30T00:00:00Z'),
('Postal', 'github:paradosi/postal-community-edition', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["Postal"]', NULL, NULL, 76, '2026-11-30T00:00:00Z'),
('NPCScan', 'github:Torhal/NPCScan', '[]', '["mainline"]', '["NPCScan"]', NULL, NULL, 77, '2026-11-30T00:00:00Z'),
('Caerdon Wardrobe', 'github:Caerdon/CaerdonWardrobe', '[]', '["forever","mainline"]', '["CaerdonWardrobe"]', NULL, NULL, 78, '2026-11-30T00:00:00Z'),
('KeystoneLoot', 'wowi:26597', '[]', '["mainline"]', '["KeystoneLoot"]', NULL, NULL, 79, '2026-11-30T00:00:00Z'),
('AutoGear', 'github:BujuArena/AutoGear', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["AutoGear"]', NULL, NULL, 80, '2026-11-30T00:00:00Z'),
('Simulationcraft', 'github:simulationcraft/simc-addon', '["simc"]', '["forever","mainline"]', '["Simulationcraft"]', NULL, NULL, 81, '2026-11-30T00:00:00Z'),
('Hekili', 'github:Hekili/hekili', '[]', '["mainline"]', '["Hekili"]', NULL, NULL, 82, '2026-11-30T00:00:00Z'),
('MaxDps', 'wowi:24637', '[]', '["mists"]', '["MaxDps"]', NULL, NULL, 83, '2026-11-30T00:00:00Z'),
('Rarity', 'github:WowRarity/Rarity', '[]', '["mainline","classic","cata","mists"]', '["Rarity","Rarity_Options"]', NULL, NULL, 84, '2026-11-30T00:00:00Z'),
('AllTheThings', 'github:ATTWoWAddon/AllTheThings', '["att"]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["AllTheThings"]', NULL, NULL, 85, '2026-11-30T00:00:00Z'),
('RXPGuides', 'github:RestedXP/RXPGuides', '["restedxp"]', '["forever","mainline","classic","bcc","mists"]', '["RXPGuides"]', NULL, NULL, 86, '2026-11-30T00:00:00Z'),
('MoveAny', 'github:d4kir92/MoveAny', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["MoveAny"]', NULL, NULL, 87, '2026-11-30T00:00:00Z'),
('OmniBar', 'github:jordonwow/omnibar', '[]', '["mainline","classic","bcc","wrath","cata","mists"]', '["OmniBar"]', NULL, NULL, 88, '2026-11-30T00:00:00Z'),
('CraftSim', 'github:derfloh205/CraftSim', '[]', '["mainline"]', '["CraftSim"]', NULL, NULL, 89, '2026-11-30T00:00:00Z'),
('Simple Item Levels', 'github:kemayo/wow-simpleitemlevel', '[]', '["forever","mainline","classic","bcc","wrath","mists"]', '["SimpleItemLevel"]', NULL, NULL, 90, '2026-11-30T00:00:00Z'),
('Total RP 3', 'github:Total-RP/Total-RP-3', '["trp3"]', '["forever","mainline","classic","bcc","mists"]', '["totalRP3","totalRP3_Data"]', NULL, NULL, 91, '2026-11-30T00:00:00Z'),
('Altoholic', 'wowi:8533', '[]', '["mainline"]', '["AddonFactory","Altoholic","Altoholic_Achievements","Altoholic_Agenda","Altoholic_Characters","Altoholic_Grids","Altoholic_Guild","Altoholic_Options","Altoholic_Search","Altoholic_Summary","DataStore","DataStore_Achievements","DataStore_Agenda","DataStore_Auctions","DataStore_Characters","DataStore_Containers","DataStore_Crafts","DataStore_Currencies","DataStore_Garrisons","DataStore_Inventory","DataStore_Mails","DataStore_Pets","DataStore_Quests","DataStore_Reputations","DataStore_Spells","DataStore_Stats","DataStore_Talents"]', NULL, NULL, 92, '2026-11-30T00:00:00Z'),
('GSE', 'github:TimothyLuke/GSE-Advanced-Macro-Compiler', '[]', '["forever","mainline","classic","bcc","mists"]', '["GSE","GSE_Actionbar","GSE_GUI","GSE_LDB","GSE_Options","GSE_Utils"]', NULL, NULL, 93, '2026-11-30T00:00:00Z'),
('Enhance QoL', 'wowi:26888', '[]', '["mainline"]', '["EnhanceQoL","EnhanceQoLBags","EnhanceQoLChatSocial","EnhanceQoLClassBuffReminder","EnhanceQoLCooldownPanels","EnhanceQoLCooldownPulse","EnhanceQoLDamageMeter","EnhanceQoLDungeonRaid","EnhanceQoLItems","EnhanceQoLMover","EnhanceQoLQuickActions","EnhanceQoLResourceBars","EnhanceQoLSharedMedia","EnhanceQoLSkinner","EnhanceQoLSound","EnhanceQoLTeleportCompendium","EnhanceQoLTooltip","EnhanceQoLUnitFrames","EnhanceQoLVendor"]', NULL, NULL, 94, '2026-11-30T00:00:00Z'),
('What''s Training', 'wowi:25031', '[]', '["forever","classic","bcc"]', '["WhatsTraining"]', NULL, NULL, 95, '2026-11-30T00:00:00Z'),
('Vendor Price', 'wowi:24922', '[]', '["classic","bcc","mists"]', '["VendorPrice"]', NULL, NULL, 96, '2026-11-30T00:00:00Z'),
('Better Vendor Price', 'github:mooreatv/BetterVendorPrice', '[]', '["forever","mainline","classic","wrath","cata","mists"]', '["BetterVendorPrice"]', NULL, NULL, 97, '2026-11-30T00:00:00Z'),
('BtWQuests', 'wowi:24680', '[]', '["mainline"]', '["BtWQuests","BtWQuestsMidnight"]', NULL, NULL, 98, '2026-11-30T00:00:00Z'),
('TacoTip', 'wowi:26368', '[]', '["classic"]', '["TacoTip"]', NULL, NULL, 99, '2026-11-30T00:00:00Z'),
('Carbonite', 'github:IrcDirk/Carbonite-All-in-One-Retail-Classic', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["Carbonite","Carbonite.Gathermate2_Data","Carbonite.Info","Carbonite.Notes","Carbonite.Quests","Carbonite.Warehouse"]', NULL, NULL, 100, '2026-11-30T00:00:00Z'),
('AtlasLootClassic', 'github:Hoizame/AtlasLootClassic', '[]', '["classic","bcc","wrath"]', '["AtlasLootClassic","AtlasLootClassic_Collections","AtlasLootClassic_Crafting","AtlasLootClassic_Data","AtlasLootClassic_DungeonsAndRaids","AtlasLootClassic_Factions","AtlasLootClassic_Options","AtlasLootClassic_PvP"]', NULL, NULL, 101, '2026-11-30T00:00:00Z'),
('Can I Mog It', 'wowi:24015', '[]', '["mainline"]', '["CanIMogIt"]', NULL, NULL, 102, '2026-11-30T00:00:00Z'),
('Aurora', 'wowi:18589', '[]', '["forever","mainline","classic","bcc","mists"]', '["Aurora"]', NULL, NULL, 103, '2026-11-30T00:00:00Z'),
('Immersion', 'wowi:24714', '[]', '["forever","mainline","classic","bcc","wrath","mists"]', '["Immersion"]', NULL, NULL, 104, '2026-11-30T00:00:00Z'),
('Skillet', 'wowi:7571', '[]', '["forever","mainline"]', '["Skillet"]', NULL, NULL, 105, '2026-11-30T00:00:00Z'),
('Deathlog', 'wowi:27170', '[]', '["forever","classic","bcc"]', '["Deathlog","DeathlogData","DeathNotificationLib","DeathNotificationLibData","ProfanityLib","ProfanityLibData"]', NULL, NULL, 106, '2026-11-30T00:00:00Z'),
('Rematch', 'wowi:22190', '[]', '["mainline"]', '["Rematch"]', NULL, NULL, 107, '2026-11-30T00:00:00Z'),
('NameplateAuras', 'wowi:27231', '[]', '["forever","mainline"]', '["NameplateAuras"]', NULL, NULL, 108, '2026-11-30T00:00:00Z'),
('NugRunning', 'wowi:10440', '[]', '["forever","mainline"]', '["NugRunning","NugRunningOptions"]', NULL, NULL, 109, '2026-11-30T00:00:00Z'),
('NugComboBar', 'wowi:6308', '[]', '["forever","mainline"]', '["NugComboBar","NugComboBarGUI"]', NULL, NULL, 110, '2026-11-30T00:00:00Z'),
('ThreatClassic2', 'wowi:25966', '[]', '["mainline"]', '["ThreatClassic2"]', NULL, NULL, 111, '2026-11-30T00:00:00Z'),
('Candy Buckets', 'wowi:20450', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["CandyBuckets"]', NULL, NULL, 112, '2026-11-30T00:00:00Z'),
('ActionbarPlus', 'wowi:26522', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["ActionbarPlus","ActionbarPlus-BarsUI","ActionbarPlus-Core","ActionbarPlus-OptionsUI"]', NULL, NULL, 113, '2026-11-30T00:00:00Z'),
('Target Nameplate Indicator', 'wowi:21391', '[]', '["mainline","classic","bcc","wrath","cata","mists"]', '["TargetNameplateIndicator"]', NULL, NULL, 114, '2026-11-30T00:00:00Z'),
('DialogKey_Numy', 'github:NumyAddon/DialogKey_Numy', '[]', '["forever","mainline","classic","bcc","wrath","cata","mists"]', '["DialogKey_Numy"]', NULL, NULL, 115, '2026-11-30T00:00:00Z'),
('YUI-Dialogue', 'github:Peterodox/YUI-Dialogue', '[]', '["forever","mainline","classic","bcc","mists"]', '["DialogueUI"]', NULL, NULL, 116, '2026-11-30T00:00:00Z'),
('social_diary', 'github:social-diary/social_diary', '[]', '["forever"]', '["social_diary"]', NULL, NULL, 117, '2026-11-30T00:00:00Z');
INSERT INTO registry_meta (key, value) VALUES ('version', '1'), ('updated_at', '2026-11-30T00:00:00Z');
INSERT INTO audit (at, actor, action, detail) VALUES ('2026-11-30T00:00:00Z', 'migration', 'import', '117 entries from registry/addons.toml');

-- From 0004_registry_checks.sql
-- The latest check of each registry entry, written by the RegistryCheck Workflow. outcome is ok,
-- updated, enabled, disabled or error; detail is JSON: the mismatches found, or the error message.
CREATE TABLE registry_checks (
  entry_id INTEGER PRIMARY KEY REFERENCES registry_addons (id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT
);
