// Package mailaccount 由 nexadmin add module 生成：Mailaccount 的增删改查。
// 模型嵌入 TenantModel（多租户 + 雪花 ID）；业务表不使用 sys_ 前缀。
package mailaccount

import (
	"strings"
	"time"

	"nexemail/core/database"
	"nexemail/pkg/idgen"
)

// Mailaccount 对应表 mailaccount。
// CredCipher 是**邮箱口令**的密文（enc:v1:…）：社区版邮件服务每个邮箱只有一把凭据，
// webmail 与第三方客户端共用它。json:"-" 保证它不可能出现在任何序列化输出里，
// 接口返回一律走 View/Form 白名单（两者都没有这个字段）。
type Mailaccount struct {
	database.TenantModel
	Email               string     `gorm:"column:email"`
	UserID              idgen.ID   `gorm:"column:user_id"`
	DisplayName         string     `gorm:"column:display_name"`
	QuotaMb             int        `gorm:"column:quota_mb"`
	Status              string     `gorm:"column:status"`
	LastSyncAt          *time.Time `gorm:"column:last_sync_at"`
	CredCipher          string     `gorm:"column:cred_cipher" json:"-"`
	StalwartAccountID   string     `gorm:"column:stalwart_account_id"`
	StalwartPrincipalID string     `gorm:"column:stalwart_principal_id"`
	StalwartDomainID    string     `gorm:"column:stalwart_domain_id"`
	LastUsedAt          *time.Time `gorm:"column:last_used_at"`
}

func (Mailaccount) TableName() string { return "mailaccount" }

// 账号状态取值。空串按启用处理（新增时表单常常不填）。
const (
	StatusEnabled  = "enabled"
	StatusDisabled = "disabled"
)

// isEnabled 判断状态是否可用；同时兼容前端可能传来的 active/1/正常。
func isEnabled(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "", StatusEnabled, "active", "1", "true", "正常":
		return true
	default:
		return false
	}
}

// isProvisioned 报告账号是否已经在 Stalwart 侧开通过。
func (m *Mailaccount) isProvisioned() bool {
	return m != nil && m.StalwartAccountID != "" && m.CredCipher != ""
}

// domainOf 取邮箱域名（小写）；不合法返回空串。
func domainOf(email string) string {
	e := strings.ToLower(strings.TrimSpace(email))
	if strings.Count(e, "@") != 1 {
		return ""
	}
	i := strings.Index(e, "@")
	if i <= 0 || i == len(e)-1 {
		return ""
	}
	return e[i+1:]
}

// MailAppPassword 对应表 mail_app_password：邮箱口令的**轮换历史**台账。
// 社区版邮件服务一个账号只允许一把 Password 凭据，没有可单独吊销的应用专用口令，
// 所以未失效的行同一账号最多一条，其余都是 revoked=true 的历史记录；
// 当前生效的凭据永远以 mailaccount.cred_cipher 为准。明文只在建出那一刻返回一次，库里只留 CredCipher。
// AppPasswordID 恒空（上游更新凭据时不回填 credentialId），字段名与表名是历史命名，改了要动迁移，保持原样。
type MailAppPassword struct {
	database.TenantModel
	AccountID     idgen.ID   `gorm:"column:account_id"`
	Label         string     `gorm:"column:label"`
	CredCipher    string     `gorm:"column:cred_cipher" json:"-"`
	AppPasswordID string     `gorm:"column:app_password_id"` // 恒空，见类型注释
	Revoked       bool       `gorm:"column:revoked"`
	LastUsedAt    *time.Time `gorm:"column:last_used_at"`
}

func (MailAppPassword) TableName() string { return "mail_app_password" }

// MailAlias 对应表 mail_alias：账号别名（Stalwart 侧 aliases 的本地台账）。
type MailAlias struct {
	database.TenantModel
	AccountID idgen.ID `gorm:"column:account_id"`
	Alias     string   `gorm:"column:alias"`
}

func (MailAlias) TableName() string { return "mail_alias" }

// MailSyncLog 对应表 mail_sync_log：管理面变更的落库台账 + 失败补偿队列。
// Detail 里只允许出现对象 id、方法名、上游错误的 title/detail，绝不含任何凭据。
type MailSyncLog struct {
	database.TenantModel
	Kind     string `gorm:"column:kind"`
	Target   string `gorm:"column:target"`
	Status   string `gorm:"column:status"`
	Detail   string `gorm:"column:detail"`
	Attempts int    `gorm:"column:attempts"`
}

func (MailSyncLog) TableName() string { return "mail_sync_log" }

// 同步日志状态与类型。
const (
	SyncKindProvision = "provision"
	// SyncKindPassword 的字符串值是落库数据，改成别的会让历史台账行读错，只能沿用；
	// 它的语义是邮箱口令的轮换（社区版没有可单独吊销的应用专用口令）。
	SyncKindPassword  = "app_password"
	SyncKindPrincipal = "principal"

	SyncStatusSuccess = "success"
	SyncStatusFailed  = "failed"
)
