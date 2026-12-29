CREATE TABLE IF NOT EXISTS mangashot (
  id VARCHAR(255) PRIMARY KEY,
  title TEXT NOT NULL,
  manga_name TEXT NOT NULL,
  photo_url TEXT NOT NULL,
  thumbnail_url TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TRIGGER IF NOT EXISTS update_updated_at
AFTER UPDATE ON mangashot
BEGIN
    UPDATE mangashot SET updated_at = CURRENT_TIMESTAMP WHERE rowid = NEW.rowid;
END;

CREATE TABLE IF NOT EXISTS draft_mangashot (
  id VARCHAR(255) PRIMARY KEY,
  source_uuid TEXT UNIQUE,
  suggested_title TEXT NOT NULL,
  suggested_tag TEXT,
  quick_tags TEXT NOT NULL DEFAULT '[]',
  crop_key TEXT NOT NULL,
  crop_thumb_key TEXT NOT NULL,
  full_key TEXT,
  full_thumb_key TEXT,
  file_ext TEXT NOT NULL DEFAULT 'jpeg',
  use_full INTEGER NOT NULL DEFAULT 0,
  telegram_chat_id TEXT,
  telegram_message_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TRIGGER IF NOT EXISTS update_draft_mangashot_updated_at
AFTER UPDATE ON draft_mangashot
BEGIN
    UPDATE draft_mangashot SET updated_at = CURRENT_TIMESTAMP WHERE rowid = NEW.rowid;
END;
