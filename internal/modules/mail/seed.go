package mail

import (
	"gorm.io/gorm"

	"nexemail/core/seed"
)

// seedMenus 补齐 webmail 菜单与数据面权限：按 code 幂等，已存在（哪怕被后台改过）不动。
//
// 菜单 code 与 Perm 是两回事：code 是这行菜单的稳定标识（子菜单靠它挂父级，改不得），
// Perm 才是「看得见这条菜单」所需的权限。/mail 的 perm 用 mail:use 而不是 mail:view ——
// 这个页面每次刷新都要 POST /mail/jmap，只给 mail:view 的角色点进来只会看到一片空白。
func seedMenus(db *gorm.DB) error {
	_, err := seed.Menus(db, []seed.MenuItem{
		{Code: "mail:view", Type: "menu", Title: "mail.menu", Icon: "Mail", Path: "/mail",
			Component: "mail/MailPage", Perm: "mail:use", Sort: 90, KeepAlive: true},
		{Parent: "mail:view", Code: "mail:setup", Type: "menu", Title: "mail.setup.menu", Icon: "Cable",
			Path: "/mail/setup", Component: "mail/ClientSetupPage", Perm: "mail:view", Sort: 20},
		{Parent: "mail:view", Code: "mail:check", Type: "menu", Title: "mail.check.menu", Icon: "ShieldCheck",
			Path: "/mail/check", Component: "mail/DomainCheckPage", Perm: "maildomain:list", Sort: 30},
		{Parent: "mail:view", Code: "mail:use", Type: "button", Title: "common.edit", Perm: "mail:use", Sort: 40},
	})
	return err
}
