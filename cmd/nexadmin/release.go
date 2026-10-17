package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"nexemail/core/plugin"
)

// 发布前检查：把"上线前必须做、容易忘"的事变成机器能查的项。
// 用法：nexadmin release check [--strict]
// FAIL 一律让命令返回非零（可接进 CI / 打包脚本）；--strict 时 WARN 也算失败。

type relItem struct {
	level string // FAIL / WARN
	msg   string
}

func cmdRelease(args []string, out io.Writer) error {
	if len(args) > 0 && args[0] == "pack" {
		return cmdReleasePack(args[1:], out)
	}
	if len(args) == 0 || args[0] != "check" {
		return errors.New("用法: nexadmin release check [--strict] | nexadmin release pack [--out <路径.zip>] [--force]")
	}
	strict := false
	for _, a := range args[1:] {
		if a == "--strict" {
			strict = true
		}
	}
	root, err := findRoot()
	if err != nil {
		return err
	}
	items := releaseChecks(root)

	fails, warns := 0, 0
	for _, it := range items {
		fmt.Fprintf(out, "[%s] %s\n", it.level, it.msg)
		if it.level == "FAIL" {
			fails++
		} else {
			warns++
		}
	}
	if len(items) == 0 {
		fmt.Fprintln(out, "自动检查全部通过。")
	}
	fmt.Fprintln(out, "\n以下是工具查不出来、需要人工确认的事：")
	for _, m := range releaseManual {
		fmt.Fprintln(out, "  [ ] "+m)
	}
	if fails > 0 || (strict && warns > 0) {
		return fmt.Errorf("发布前检查未通过：%d 项 FAIL，%d 项 WARN", fails, warns)
	}
	return nil
}

// releaseManual 是自动检查覆盖不到的事项，每次发布都打印，防止遗忘。
var releaseManual = []string{
	"正式授权私钥已生成（plugin keygen），加密备份过，并且只放在发行方自己的机器上",
	"在一台干净机器上完整走过一遍：nexadmin new → 构建 → deploy/ctl 启动 → 初始化向导 → reinit",
	"三种数据库（mysql / mariadb / postgres）的迁移与种子都在真实库上跑过",
	"升级包用 nexadmin upgrade 在 new 出来的项目上实际升级过一次",
	"框架版本号、升级说明（没有手动步骤就写「无」）已更新",
	"go mod tidy 在有网环境执行过，go.mod 里不再有错误的 // indirect",
	"飞书登录图标已替换成官方 SVG（当前是自绘占位）",
}

func releaseChecks(root string) []relItem {
	var items []relItem
	add := func(level, format string, a ...any) { items = append(items, relItem{level, fmt.Sprintf(format, a...)}) }
	exists := func(rel string) bool { _, err := os.Stat(filepath.Join(root, rel)); return err == nil }

	// 1. 内置公钥集合里有开发公钥 —— 用开发私钥签的授权谁都能伪造
	if plugin.IsDevKey() {
		if n := len(plugin.BuiltinKeys()); n > 1 {
			add("FAIL", "core/plugin/pubkey.go 的内置公钥集合（共 %d 把）里同时留着开发公钥；正式发布前必须把开发公钥移除，只留正式公钥", n)
		} else {
			add("FAIL", "core/plugin/pubkey.go 里仍是开发公钥；先 `plugin keygen` 生成正式密钥并替换公钥")
		}
	}
	// 2. 开发私钥 / 演示授权不能随源码发出去
	if exists(".dev-keys") {
		add("FAIL", ".dev-keys/ 存在（开发私钥），发布源码包前必须删除")
	}
	if ls, _ := filepath.Glob(filepath.Join(root, "data", "licenses", "*.lic")); len(ls) > 0 {
		add("FAIL", "data/licenses/ 下有 %d 个授权文件（演示授权），发布前必须清掉", len(ls))
	}
	// 3. 生产前端不能带 mock：VITE_MOCK 只有显式为 false 才关闭
	envProd := filepath.Join(root, "web", ".env.production")
	if b, err := os.ReadFile(envProd); err != nil {
		add("FAIL", "缺少 web/.env.production：不设 VITE_MOCK=false 的话，生产构建会带着假数据")
	} else if !strings.Contains(string(b), "VITE_MOCK=false") {
		add("FAIL", "web/.env.production 里没有 VITE_MOCK=false，生产构建会启用 mock")
	}
	// 4. 本机配置不能随包发出
	if exists(filepath.Join("config", "config.yaml")) {
		add("FAIL", "config/config.yaml 存在（含数据库密码等），发布前必须删除")
	}
	// 5. 数据与日志目录里不应有内容
	for _, d := range []string{"data", "logs"} {
		if es, _ := os.ReadDir(filepath.Join(root, d)); hasRealFiles(es) {
			add("WARN", "%s/ 下有运行产生的文件，发布前建议清空", d)
		}
	}
	// 6. 模板里带着已安装的付费插件
	if es, _ := os.ReadDir(filepath.Join(root, "plugins")); hasDirs(es) {
		add("FAIL", "plugins/ 下有已安装的插件目录；模板发布包里不能带付费插件，发布前请移除（nexadmin new 默认会排除）")
	}
	// 7. 版本还在 0.x
	if b, err := os.ReadFile(filepath.Join(root, ".nexadmin.manifest.json")); err == nil && strings.Contains(string(b), `"framework_version": "0.`) {
		add("WARN", "framework_version 仍是 0.x，确认这是预期的")
	}
	return items
}

func hasRealFiles(es []os.DirEntry) bool {
	for _, e := range es {
		if e.Name() != ".gitkeep" {
			return true
		}
	}
	return false
}

func hasDirs(es []os.DirEntry) bool {
	for _, e := range es {
		if e.IsDir() {
			return true
		}
	}
	return false
}
