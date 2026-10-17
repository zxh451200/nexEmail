// Package tenant 是租户与租户套餐模块（平台级表，仅超管可管理）。
package tenant

import (
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"time"

	"nexemail/core/database"
	"nexemail/pkg/idgen"
)

// 租户状态。
const (
	StatusActive    = "active"
	StatusSuspended = "suspended"
	StatusExpired   = "expired"
)

// IDList 是 ID 数组，库里存 JSON 文本，对外序列化为字符串数组。
type IDList []idgen.ID

// Value 实现 driver.Valuer。
func (l IDList) Value() (driver.Value, error) {
	if l == nil {
		return "[]", nil
	}
	b, err := json.Marshal(l)
	return string(b), err
}

// Scan 实现 sql.Scanner。
func (l *IDList) Scan(src any) error {
	var raw []byte
	switch v := src.(type) {
	case nil:
		*l = IDList{}
		return nil
	case []byte:
		raw = v
	case string:
		raw = []byte(v)
	default:
		return fmt.Errorf("tenant: cannot scan %T into IDList", src)
	}
	if len(raw) == 0 {
		*l = IDList{}
		return nil
	}
	return json.Unmarshal(raw, l)
}

// GormDataType 告诉 GORM 列类型为 TEXT。
func (IDList) GormDataType() string { return "text" }

// Package 对应表 sys_tenant_pkg，JSON 字段与前端 TenantPackageRow 一致。
type Package struct {
	database.PlatformModel
	Name         string `gorm:"size:100;not null" json:"name"`
	MenuIDs      IDList `gorm:"column:menu_ids;not null" json:"menuIds"`
	MaxUsers     int    `gorm:"not null" json:"maxUsers"`      // 0 不限制
	MaxStorageMb int64  `gorm:"not null" json:"maxStorageMb"`  // MB，0 不限制
	Status       string `gorm:"size:1;not null" json:"status"` // "1" 启用 "0" 停用
	Remark       string `gorm:"size:500;not null" json:"remark,omitempty"`
}

// TableName 指定表名。
func (Package) TableName() string { return "sys_tenant_pkg" }

// Tenant 对应表 sys_tenant，JSON 字段与前端 TenantRow 一致。
type Tenant struct {
	database.PlatformModel
	Name          string    `gorm:"size:100;not null" json:"name"`
	Domain        string    `gorm:"size:255;not null" json:"domain"`
	PackageID     idgen.ID  `gorm:"not null" json:"packageId"`
	ExpireAt      time.Time `gorm:"not null" json:"expireAt"`
	Status        string    `gorm:"size:16;not null" json:"status"`
	AdminUsername string    `gorm:"size:64;not null" json:"adminUsername"`
}

// TableName 指定表名。
func (Tenant) TableName() string { return "sys_tenant" }

// PackageInput 是套餐新增/修改的请求体（前端 TenantPackageInput）。
type PackageInput struct {
	Name         string     `json:"name" binding:"required,max=100"`
	MenuIDs      []idgen.ID `json:"menuIds"`
	MaxUsers     int        `json:"maxUsers" binding:"min=0"`
	MaxStorageMb int64      `json:"maxStorageMb" binding:"min=0"`
	Status       string     `json:"status" binding:"omitempty,oneof=0 1"`
	Remark       string     `json:"remark" binding:"max=500"`
}

// TenantInput 是租户新增/修改的请求体（前端 TenantInput）。
// expireAt 接受 yyyy-MM-dd（取当天正午 UTC，避免时区造成日期偏移）或 RFC3339。
// adminPassword 仅新建时提交，本模块不存储，也不创建管理员账号（框架尚无跨模块的建号接口，租户内管理员需由用户模块创建）。
type TenantInput struct {
	Name          string   `json:"name" binding:"required,max=100"`
	Domain        string   `json:"domain" binding:"required,max=255"`
	PackageID     idgen.ID `json:"packageId" binding:"required"`
	ExpireAt      string   `json:"expireAt" binding:"required"`
	Status        string   `json:"status" binding:"omitempty,oneof=active suspended expired"`
	AdminUsername string   `json:"adminUsername" binding:"required,max=64"`
	AdminPassword string   `json:"adminPassword"`
}

// ListQuery 是 GET /tenants 与 GET /tenant-packages 的查询参数。
type ListQuery struct {
	Keyword   string `form:"keyword"`
	Status    string `form:"status"`
	PackageID string `form:"packageId"`
}

// Option 是 GET /tenant-packages/options 的返回项。
type Option struct {
	ID   idgen.ID `json:"id"`
	Name string   `json:"name"`
}
