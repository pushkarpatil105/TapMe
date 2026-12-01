-- Migration 0004: Platform expansion and optional Google Review Assistant
-- Target Database: Cloudflare D1 (SQLite 3.35+)
-- Prerequisites: Migrations 0001, 0002, 0003 applied

-- ============================================================================
-- 1. Rebuild card_links to expand allowed platform values
-- ============================================================================

CREATE TABLE card_links_new (
    id TEXT PRIMARY KEY,
    card_number INTEGER NOT NULL REFERENCES cards(card_number),
    platform TEXT NOT NULL
        CHECK (platform IN (
            'google_reviews',
            'instagram',
            'whatsapp',
            'github',
            'linkedin',
            'facebook',
            'youtube',
            'email',
            'website',
            'other'
        )),
    label TEXT NOT NULL,
    destination_url TEXT NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    is_enabled INTEGER NOT NULL DEFAULT 1
        CHECK (is_enabled IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO card_links_new (
    id,
    card_number,
    platform,
    label,
    destination_url,
    display_order,
    is_enabled,
    created_at
)
SELECT
    id,
    card_number,
    platform,
    label,
    destination_url,
    display_order,
    is_enabled,
    created_at
FROM card_links;

DROP TABLE card_links;

ALTER TABLE card_links_new RENAME TO card_links;

CREATE INDEX idx_card_links_card_number ON card_links(card_number);

-- ============================================================================
-- 2. Add AI Review columns, triggers, and partial index to cards table
-- ============================================================================

-- Step A: Add business_category column (nullable, restricted to valid categories)
ALTER TABLE cards ADD COLUMN business_category TEXT
    CHECK (business_category IS NULL OR business_category IN ('hotel', 'restaurant', 'cafe', 'salon', 'other'));

-- Step B: Add ai_review_enabled column (non-null binary integer, default 0)
ALTER TABLE cards ADD COLUMN ai_review_enabled INTEGER NOT NULL DEFAULT 0
    CHECK (ai_review_enabled IN (0, 1));

-- Step C: Insert trigger enforcing AI Review rules
CREATE TRIGGER validate_cards_ai_review_insert
BEFORE INSERT ON cards
FOR EACH ROW
BEGIN
    SELECT CASE
        -- Rule 1: Enabling AI Review requires qr_type = 'google_review' AND business_category IS NOT NULL
        WHEN NEW.ai_review_enabled = 1 AND (NEW.qr_type != 'google_review' OR NEW.business_category IS NULL)
        THEN RAISE(ABORT, 'AI Review can only be enabled for google_review cards with a business category')

        -- Rule 2: Non-Google-Review cards must NEVER have AI Review enabled or a business category assigned
        WHEN NEW.qr_type != 'google_review' AND (NEW.ai_review_enabled != 0 OR NEW.business_category IS NOT NULL)
        THEN RAISE(ABORT, 'Non-google_review cards cannot have AI Review enabled or a business category')
    END;
END;

-- Step D: Update trigger enforcing AI Review rules
CREATE TRIGGER validate_cards_ai_review_update
BEFORE UPDATE OF qr_type, ai_review_enabled, business_category ON cards
FOR EACH ROW
BEGIN
    SELECT CASE
        -- Rule 1: Enabling AI Review requires qr_type = 'google_review' AND business_category IS NOT NULL
        WHEN NEW.ai_review_enabled = 1 AND (NEW.qr_type != 'google_review' OR NEW.business_category IS NULL)
        THEN RAISE(ABORT, 'AI Review can only be enabled for google_review cards with a business category')

        -- Rule 2: Non-Google-Review cards must NEVER have AI Review enabled or a business category assigned
        WHEN NEW.qr_type != 'google_review' AND (NEW.ai_review_enabled != 0 OR NEW.business_category IS NOT NULL)
        THEN RAISE(ABORT, 'Non-google_review cards cannot have AI Review enabled or a business category')
    END;
END;

-- Step E: Partial index for AI Review enabled cards
CREATE INDEX idx_cards_ai_review ON cards(card_number) WHERE ai_review_enabled = 1;
