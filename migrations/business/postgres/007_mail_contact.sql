-- 企业通讯录（007）：本地台账，不依赖 Stalwart ContactCard。
CREATE TABLE mail_contact (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL DEFAULT 0,
  name VARCHAR(120) NOT NULL DEFAULT '',
  email VARCHAR(255) NOT NULL DEFAULT '',
  phone VARCHAR(64) NOT NULL DEFAULT '',
  company VARCHAR(160) NOT NULL DEFAULT '',
  notes VARCHAR(2000) NOT NULL DEFAULT '',
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_mail_contact_user ON mail_contact (tenant_id, user_id);
CREATE INDEX idx_mail_contact_email ON mail_contact (tenant_id, email);
