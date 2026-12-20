-- Staff granular permissions & account freeze support
ALTER TABLE admins ADD COLUMN is_frozen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE admins ADD COLUMN frozen_reason TEXT;
ALTER TABLE admins ADD COLUMN can_manage_products INTEGER NOT NULL DEFAULT 1;
ALTER TABLE admins ADD COLUMN can_manage_orders INTEGER NOT NULL DEFAULT 1;
ALTER TABLE admins ADD COLUMN can_publish_channel INTEGER NOT NULL DEFAULT 1;
