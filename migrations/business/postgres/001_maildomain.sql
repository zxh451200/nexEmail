-- 业务表 maildomain（nexadmin add module 生成）。迁移里只建表，不写数据。
CREATE TABLE maildomain (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  domain VARCHAR(255) NOT NULL DEFAULT '',
  dkim_selector VARCHAR(255) NOT NULL DEFAULT '',
  checked_at TIMESTAMP(3) NULL,
  check_result TEXT,
  remark TEXT,
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_maildomain_tenant ON maildomain (tenant_id);
