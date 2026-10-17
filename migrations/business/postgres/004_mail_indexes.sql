-- 邮箱能力索引（004）：唯一性给「必须有值且不可重复」的列，其余只加速。
-- stalwart_account_id 不加唯一键：未开通的行存的是空串，唯一约束会把第二个未开通账号直接拒掉。
-- mail_app_password.app_password_id 同理（上游失败时可能留空），只做查询加速。
CREATE UNIQUE INDEX ux_mailaccount_tenant_email ON mailaccount (tenant_id, email);
CREATE INDEX idx_mailaccount_stalwart_id ON mailaccount (tenant_id, stalwart_account_id);
CREATE UNIQUE INDEX ux_mail_alias_tenant_alias ON mail_alias (tenant_id, alias);
CREATE INDEX idx_mail_app_password_tid ON mail_app_password (tenant_id, app_password_id);
