// Package modules 汇总框架内置模块。每个内置模块在自己的 init() 里调用 core.RegisterBuiltin，
// 并在此文件加一行空导入，例如：
//
//	_ "nexadmin/modules/system/user"
//
// 这样 core 不需要反向依赖 modules（避免循环引用），main.go 也不用改。
package modules

import (
	_ "nexemail/modules/about"
	_ "nexemail/modules/ai"
	_ "nexemail/modules/apimonitor"
	_ "nexemail/modules/cachemonitor"
	_ "nexemail/modules/clienterror"
	_ "nexemail/modules/dashboard"
	_ "nexemail/modules/exportcenter"
	_ "nexemail/modules/file"
	_ "nexemail/modules/log"
	_ "nexemail/modules/message"
	_ "nexemail/modules/notice"
	_ "nexemail/modules/online"
	_ "nexemail/modules/openapi"
	_ "nexemail/modules/plugin"
	_ "nexemail/modules/profile"
	_ "nexemail/modules/recycle"
	_ "nexemail/modules/region"
	_ "nexemail/modules/servermonitor"
	_ "nexemail/modules/sso"
	_ "nexemail/modules/system/backup"
	_ "nexemail/modules/system/config"
	_ "nexemail/modules/system/dept"
	_ "nexemail/modules/system/dict"
	_ "nexemail/modules/system/menu"
	_ "nexemail/modules/system/post"
	_ "nexemail/modules/system/role"
	_ "nexemail/modules/system/tenant"
	_ "nexemail/modules/system/user"
)
