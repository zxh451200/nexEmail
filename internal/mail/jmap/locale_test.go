package jmap

// 附件被拒的五句话必须真的能在两种语言里查到。
// 单测里 response 的 message 会直接回落成 key（没有 bundle），所以那种断言证明不了文案存在；
// 只有拿部署时同一份 config/locales 建一个 Bundle 逐 key 取一遍，才能保证
// 用户看到的是「这类文件不允许上传」而不是「error.attachment_blocked」。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nexemail/core/config"
	"nexemail/core/i18n"
)

// mailMessageKeys 是邮箱侧自有的后端文案 key：少一条，用户看到的就是裸 key。
var mailMessageKeys = []string{
	"error.attachment_type",
	"error.attachment_blocked",
	"error.attachment_unknown_size",
	"error.attachment_empty",
	"error.attachment_too_large",
	"error.no_mailbox_bound",
}

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("找不到模块根目录（go.mod）")
		}
		dir = parent
	}
}

func TestMailMessageKeysResolveInBothLanguages(t *testing.T) {
	langs := []config.Language{
		{Code: "zh-CN", Name: "简体中文", Dir: "ltr", Default: true},
		{Code: "en-US", Name: "English", Dir: "ltr"},
	}
	b, err := i18n.New(langs, "zh-CN", filepath.Join(repoRoot(t), "config", "locales"))
	if err != nil {
		t.Fatal(err)
	}

	for _, lang := range []string{"zh-CN", "en-US"} {
		seen := map[string]string{}
		for _, key := range mailMessageKeys {
			got := b.T(lang, key)
			if got == key || strings.TrimSpace(got) == "" {
				t.Fatalf("%s 的 %s 没有文案（拿到 %q）：config/locales 少这一条，用户会看见裸 key", lang, key, got)
			}
			if other, dup := seen[got]; dup {
				t.Fatalf("%s 里 %s 与 %s 文案相同（%q）：几种拒因又混回一句话了", lang, key, other, got)
			}
			seen[got] = key
		}
		if lang == "zh-CN" {
			// 附件那几条要一眼看得出在说附件；没绑定邮箱那条要给出下一步（找管理员开通）。
			for _, key := range mailMessageKeys {
				if !strings.HasPrefix(key, "error.attachment_") {
					continue
				}
				if s := b.T(lang, key); !strings.Contains(s, "附件") {
					t.Errorf("%s 的中文文案没提到附件： %q", key, s)
				}
			}
			if s := b.T(lang, "error.no_mailbox_bound"); !strings.Contains(s, "邮箱") || !strings.Contains(s, "管理员") {
				t.Errorf("no_mailbox_bound 的中文没写主体或下一步：%q", s)
			}
		}
	}
}
