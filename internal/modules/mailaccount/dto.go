package mailaccount

import (
	"time"

	"nexemail/pkg/idgen"
)

// View 是接口返回的表示（ID 一律是字符串）。
// 白名单 DTO：只有对象 id 与业务字段，**永远不放 cred_cipher**。
type View struct {
	ID                idgen.ID   `json:"id"`
	Email             string     `json:"email"`
	UserID            idgen.ID   `json:"userId"`
	DisplayName       string     `json:"displayName"`
	QuotaMb           int        `json:"quotaMb"`
	Status            string     `json:"status"`
	LastSyncAt        *time.Time `json:"lastSyncAt"`
	StalwartAccountId string     `json:"stalwartAccountId"`
	StalwartDomainId  string     `json:"stalwartDomainId"`
	Provisioned       bool       `json:"provisioned"`
	CreatedAt         time.Time  `json:"createdAt"`
	UpdatedAt         time.Time  `json:"updatedAt"`
}

// Form 是新增 / 修改的请求体。同样是白名单：不接受也不返回任何凭据列。
type Form struct {
	Email       string   `json:"email" binding:"required,max=255"`
	UserID      idgen.ID `json:"userId"`
	DisplayName string   `json:"displayName" binding:"max=255"`
	QuotaMb     int      `json:"quotaMb"`
	Status      string   `json:"status" binding:"max=255"`
	LastSyncAt  *string  `json:"lastSyncAt"`
}

// ListQuery 是列表查询条件；Filters 的键是固定的列名（来自生成代码，不来自请求）。
type ListQuery struct {
	Keyword  string
	Filters  map[string]any
	Page     int
	PageSize int
}

// PasswordView 是邮箱口令的轮换历史台账行（不含明文，也不含密文）。
// 社区版邮件服务每个邮箱只允许一把 Password 凭据，webmail 与第三方客户端共用它，
// 所以这里没有「应用专用口令」：一行记录的只是一次口令轮换，生效的始终只有最新的那条。
type PasswordView struct {
	ID            idgen.ID   `json:"id"`
	AccountID     idgen.ID   `json:"accountId"`
	Label         string     `json:"label"`
	AppPasswordID string     `json:"appPasswordId"` // 恒空：上游更新凭据时不回填 credentialId；字段名与 JSON key 是历史命名
	Revoked       bool       `json:"revoked"`
	LastUsedAt    *time.Time `json:"lastUsedAt"`
	CreatedAt     time.Time  `json:"createdAt"`
	UpdatedAt     time.Time  `json:"updatedAt"`
}

// IssuedPassword 是「刚签发的口令」：Password 只在这一个响应里出现一次，列表接口绝不返回它。
type IssuedPassword struct {
	PasswordView
	Password string `json:"password"`
}

// PasswordForm 是签发新口令的请求体。
type PasswordForm struct {
	Label      string `json:"label" binding:"max=255"`
	ExpireDays int    `json:"expireDays" binding:"min=0,max=3650"`
}

// toPasswordView 把口令行转成对外表示（丢弃 CredCipher）。
func (m *MailAppPassword) toPasswordView() PasswordView {
	return PasswordView{
		ID: m.ID, AccountID: m.AccountID, Label: m.Label, AppPasswordID: m.AppPasswordID,
		Revoked: m.Revoked, LastUsedAt: m.LastUsedAt, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
	}
}
