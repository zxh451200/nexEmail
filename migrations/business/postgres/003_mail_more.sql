-- 邮箱能力扩展（003）：mailaccount 补列 + 应用专用口令 / 别名 / 同步日志三张新表。
-- 只做结构变更，不写 INSERT/UPDATE/DELETE（出厂数据走 Seeder）。cred_cipher 存密文，绝不外泄到接口。
ALTER TABLE mailaccount ADD COLUMN cred_cipher TEXT;
ALTER TABLE mailaccount ADD COLUMN stalwart_account_id VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE mailaccount ADD COLUMN stalwart_principal_id VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE mailaccount ADD COLUMN stalwart_domain_id VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE mailaccount ADD COLUMN last_used_at TIMESTAMP(3) NULL;

CREATE TABLE mail_app_password (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  account_id BIGINT NOT NULL DEFAULT 0,
  label VARCHAR(255) NOT NULL DEFAULT '',
  cred_cipher TEXT,
  app_password_id VARCHAR(64) NOT NULL DEFAULT '',
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  last_used_at TIMESTAMP(3) NULL,
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_mail_app_password_tenant ON mail_app_password (tenant_id);
CREATE INDEX idx_mail_app_password_account ON mail_app_password (account_id);

CREATE TABLE mail_alias (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  account_id BIGINT NOT NULL DEFAULT 0,
  alias VARCHAR(255) NOT NULL DEFAULT '',
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_mail_alias_tenant ON mail_alias (tenant_id);
CREATE INDEX idx_mail_alias_account ON mail_alias (account_id);

CREATE TABLE mail_sync_log (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  kind VARCHAR(32) NOT NULL DEFAULT '',
  target VARCHAR(255) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT '',
  detail TEXT,
  attempts INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_mail_sync_log_tenant ON mail_sync_log (tenant_id);
CREATE INDEX idx_mail_sync_log_status ON mail_sync_log (status);
