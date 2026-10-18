package mail

import (
	"gorm.io/gorm"

	"nexemail/core/seed"
)

// seedMenus 补齐 webmail 菜单与数据面权限：按 code 幂等，已存在（哪怕被后台改过）不动。
//
// 三条页面**都种成顶层菜单，不挂在 /mail 下面**。原因是真机验证出来的：
// 前端 buildMenuFromServer 只渲染 dir→leaf 两层，而 `/mail` 这行是 type=menu，
// 挂在它下面的子页连超管侧边栏都不出现，只能直链进入；更糟的是上一版把 /mail 的
// perm 改成 mail:use 之后，只有 maildomain:list 的人连父节点都看不见，
// 「域名体检」这类页面就彻底没有入口了。平铺之后每条各按自己的权限出现，语义才对得上。
//
// 菜单 code 与 Perm 也是两回事：code 是这行的稳定标识（后台改过的外键/角色分配都靠它，改不得），
// Perm 才是「看得见这条菜单」所需的权限。
func seedMenus(db *gorm.DB) error {
	_, err := seed.Menus(db, []seed.MenuItem{
		{Code: "mail:view", Type: "menu", Title: "mail.menu", Icon: "Mail", Path: "/mail",
			Component: "mail/MailPage", Perm: "mail:use", Sort: 90, KeepAlive: true},
		{Code: "mail:setup", Type: "menu", Title: "mail.setup.menu", Icon: "Cable",
			Path: "/mail/setup", Component: "mail/ClientSetupPage", Perm: "mail:view", Sort: 91},
		{Code: "mail:check", Type: "menu", Title: "mail.check.menu", Icon: "ShieldCheck",
			Path: "/mail/check", Component: "mail/DomainCheckPage", Perm: "maildomain:list", Sort: 92},
		{Parent: "mail:view", Code: "mail:use", Type: "button", Title: "common.edit", Perm: "mail:use", Sort: 40},
	})
	return err
}
