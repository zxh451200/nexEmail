package mail

import (
	"gorm.io/gorm"

	"nexemail/core/seed"
)

// seedMenus 补齐 webmail 菜单与数据面权限：按 code 幂等，已存在（哪怕被后台改过）不动。
func seedMenus(db *gorm.DB) error {
	_, err := seed.Menus(db, []seed.MenuItem{
		{Code: "mail:view", Type: "menu", Title: "mail.menu", Icon: "Mail", Path: "/mail",
			Component: "mail/MailPage", Perm: "mail:view", Sort: 90, KeepAlive: true},
		{Parent: "mail:view", Code: "mail:setup", Type: "menu", Title: "mail.setup.menu", Icon: "Cable",
			Path: "/mail/setup", Component: "mail/ClientSetupPage", Perm: "mail:view", Sort: 20},
		{Parent: "mail:view", Code: "mail:check", Type: "menu", Title: "mail.check.menu", Icon: "ShieldCheck",
			Path: "/mail/check", Component: "mail/DomainCheckPage", Perm: "mail:view", Sort: 30},
		{Parent: "mail:view", Code: "mail:use", Type: "button", Title: "common.edit", Perm: "mail:use", Sort: 40},
	})
	return err
}
