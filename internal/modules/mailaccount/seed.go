package mailaccount

import (
	"gorm.io/gorm"

	"nexemail/core/seed"
)

// seedMenus 补齐菜单与按钮权限：按业务键 code 匹配，不存在才插入，已存在（哪怕被改过）一律不动。
// 新增的菜单超管默认可见，普通角色需要到「角色管理」里分配。
func seedMenus(db *gorm.DB) error {
	_, err := seed.Menus(db, []seed.MenuItem{
		{Code: "mailaccount:list", Type: "menu", Title: "mailaccount.menu", Icon: "FileText", Path: "/mailaccount",
			Component: "mailaccount/MailaccountPage", Perm: "mailaccount:list", Sort: 100, KeepAlive: true},
		{Parent: "mailaccount:list", Code: "mailaccount:edit", Type: "button", Title: "common.edit", Perm: "mailaccount:edit", Sort: 10},
		{Parent: "mailaccount:list", Code: "mailaccount:delete", Type: "button", Title: "common.delete", Perm: "mailaccount:delete", Sort: 20},
	})
	return err
}
