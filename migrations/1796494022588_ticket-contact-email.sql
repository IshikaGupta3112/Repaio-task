-- Up Migration

-- Where the support team can reply. For signed-in customers it's their account email; anonymous
-- visitors are asked for it, otherwise nobody could follow up once they leave the chat.
ALTER TABLE support_tickets ADD COLUMN contact_email text;

-- Down Migration

ALTER TABLE support_tickets DROP COLUMN IF EXISTS contact_email;
