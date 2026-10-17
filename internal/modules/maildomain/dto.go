package maildomain

import (
	"time"

	"nexemail/pkg/idgen"
)

// View 是接口返回的表示（ID 一律是字符串）。
type View struct {
	ID           idgen.ID   `json:"id"`
	Domain       string     `json:"domain"`
	DkimSelector string     `json:"dkimSelector"`
	CheckedAt    *time.Time `json:"checkedAt"`
	CheckResult  string     `json:"checkResult"`
	Remark       string     `json:"remark"`
	CreatedAt    time.Time  `json:"createdAt"`
	UpdatedAt    time.Time  `json:"updatedAt"`
}

// Form 是新增 / 修改的请求体。
type Form struct {
	Domain       string  `json:"domain" binding:"required,max=255"`
	DkimSelector string  `json:"dkimSelector" binding:"max=255"`
	CheckedAt    *string `json:"checkedAt"`
	CheckResult  string  `json:"checkResult"`
	Remark       string  `json:"remark"`
}

// ListQuery 是列表查询条件；Filters 的键是固定的列名（来自生成代码，不来自请求）。
type ListQuery struct {
	Keyword  string
	Filters  map[string]any
	Page     int
	PageSize int
}
