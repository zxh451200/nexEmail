-- 共享通讯录（008）：共享联系人本租户可见，仅创建者可改/删。
ALTER TABLE mail_contact ADD COLUMN shared BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX idx_mail_contact_shared ON mail_contact (tenant_id, shared);
