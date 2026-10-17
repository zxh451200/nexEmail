// Package maildomain 由 nexadmin add module 生成：Maildomain 的增删改查。
// 模型嵌入 TenantModel（多租户 + 雪花 ID）；业务表不使用 sys_ 前缀。
package maildomain

import (
	"time"

	"nexemail/core/database"
)

// Maildomain 对应表 maildomain。
type Maildomain struct {
	database.TenantModel
	Domain       string     `gorm:"column:domain"`
	DkimSelector string     `gorm:"column:dkim_selector"`
	CheckedAt    *time.Time `gorm:"column:checked_at"`
	CheckResult  string     `gorm:"column:check_result"`
	Remark       string     `gorm:"column:remark"`
}

func (Maildomain) TableName() string { return "maildomain" }
