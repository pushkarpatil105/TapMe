-- Migration 0005: Allow AI Review on all_in_one cards
-- Target Database: Cloudflare D1 (SQLite 3.35+)
-- Prerequisites: Migration 0004 applied
--
-- Minimal trigger-only migration:
-- - Preserves all existing cards, card_numbers, public_tokens, links, and AI-disabled defaults.
-- - Updates the cards AI Review insert/update triggers so both 'google_review' and 'all_in_one'
--   cards may enable AI Review when a valid business_category is set, while still blocking
--   AI Review and business_category on 'instagram' and 'whatsapp' cards.

DROP TRIGGER IF EXISTS validate_cards_ai_review_insert;
DROP TRIGGER IF EXISTS validate_cards_ai_review_update;

CREATE TRIGGER validate_cards_ai_review_insert
BEFORE INSERT ON cards
FOR EACH ROW
BEGIN
    SELECT CASE
        -- Rule 1: Enabling AI Review requires qr_type IN ('google_review', 'all_in_one') AND business_category IS NOT NULL
        WHEN NEW.ai_review_enabled = 1 AND (NEW.qr_type NOT IN ('google_review', 'all_in_one') OR NEW.business_category IS NULL)
        THEN RAISE(ABORT, 'AI Review can only be enabled for google_review or all_in_one cards with a business category')

        -- Rule 2: Instagram and WhatsApp cards must NEVER have AI Review enabled or a business category assigned
        WHEN NEW.qr_type NOT IN ('google_review', 'all_in_one') AND (NEW.ai_review_enabled != 0 OR NEW.business_category IS NOT NULL)
        THEN RAISE(ABORT, 'Non-google_review/all_in_one cards cannot have AI Review enabled or a business category')
    END;
END;

CREATE TRIGGER validate_cards_ai_review_update
BEFORE UPDATE OF qr_type, ai_review_enabled, business_category ON cards
FOR EACH ROW
BEGIN
    SELECT CASE
        -- Rule 1: Enabling AI Review requires qr_type IN ('google_review', 'all_in_one') AND business_category IS NOT NULL
        WHEN NEW.ai_review_enabled = 1 AND (NEW.qr_type NOT IN ('google_review', 'all_in_one') OR NEW.business_category IS NULL)
        THEN RAISE(ABORT, 'AI Review can only be enabled for google_review or all_in_one cards with a business category')

        -- Rule 2: Instagram and WhatsApp cards must NEVER have AI Review enabled or a business category assigned
        WHEN NEW.qr_type NOT IN ('google_review', 'all_in_one') AND (NEW.ai_review_enabled != 0 OR NEW.business_category IS NOT NULL)
        THEN RAISE(ABORT, 'Non-google_review/all_in_one cards cannot have AI Review enabled or a business category')
    END;
END;
