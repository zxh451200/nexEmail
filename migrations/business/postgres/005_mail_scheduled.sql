-- 定时发送任务（005）：只存草稿定位与发送时间，不存邮件正文或凭据。
CREATE TABLE mail_scheduled_send (
  id BIGINT NOT NULL,
  tenant_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL DEFAULT 0,
  account_id VARCHAR(64) NOT NULL DEFAULT '',
  draft_email_id VARCHAR(128) NOT NULL DEFAULT '',
  identity_id VARCHAR(128) NOT NULL DEFAULT '',
  sent_mailbox_id VARCHAR(128) NOT NULL DEFAULT '',
  subject VARCHAR(255) NOT NULL DEFAULT '',
  send_at TIMESTAMP(3) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  last_error VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMP(3) NOT NULL,
  updated_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX idx_mail_scheduled_due ON mail_scheduled_send (status, send_at);
CREATE INDEX idx_mail_scheduled_user ON mail_scheduled_send (tenant_id, user_id);
