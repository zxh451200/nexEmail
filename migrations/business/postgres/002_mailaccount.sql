-- 业务表 mailaccount（nexadmin add module 生成）。迁移里只建表，不写数据。
CREATE TABLE mailaccount (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  email VARCHAR(255) NOT NULL DEFAULT '',
  user_id BIGINT NOT NULL DEFAULT 0,
  display_name VARCHAR(255) NOT NULL DEFAULT '',
  quota_mb INT NOT NULL DEFAULT 0,
  status VARCHAR(255) NOT NULL DEFAULT '',
  last_sync_at TIMESTAMP(3) NULL,
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_mailaccount_tenant ON mailaccount (tenant_id);
