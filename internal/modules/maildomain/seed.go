package maildomain

import (
	"gorm.io/gorm"

	"nexemail/core/seed"
)

// seedMenus 补齐菜单与按钮权限：按业务键 code 匹配，不存在才插入，已存在（哪怕被改过）一律不动。
// 新增的菜单超管默认可见，普通角色需要到「角色管理」里分配。
func seedMenus(db *gorm.DB) error {
	_, err := seed.Menus(db, []seed.MenuItem{
		{Code: "maildomain:list", Type: "menu", Title: "maildomain.menu", Icon: "FileText", Path: "/maildomain",
			Component: "maildomain/MaildomainPage", Perm: "maildomain:list", Sort: 100, KeepAlive: true},
		{Parent: "maildomain:list", Code: "maildomain:edit", Type: "button", Title: "common.edit", Perm: "maildomain:edit", Sort: 10},
		{Parent: "maildomain:list", Code: "maildomain:delete", Type: "button", Title: "common.delete", Perm: "maildomain:delete", Sort: 20},
	})
	return err
}
