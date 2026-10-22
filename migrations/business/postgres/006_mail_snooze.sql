-- 稍后处理（006）：只存邮件定位、目标邮箱与唤醒时间，不存正文或凭据。
CREATE TABLE mail_snooze (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL DEFAULT 0,
  account_id VARCHAR(64) NOT NULL DEFAULT '',
  email_id VARCHAR(128) NOT NULL DEFAULT '',
  subject VARCHAR(255) NOT NULL DEFAULT '',
  wake_at TIMESTAMP(3) NOT NULL,
  inbox_id VARCHAR(128) NOT NULL DEFAULT '',
  snoozed_id VARCHAR(128) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  last_error VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_mail_snooze_due ON mail_snooze (status, wake_at);
CREATE INDEX idx_mail_snooze_user ON mail_snooze (tenant_id, user_id);
