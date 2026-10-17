package settings

import (
	"encoding/json"
	"testing"
	"time"
)

const testKey = "ADMIN-KEY-ZZZ-not-serializable"

func TestAdminKeyNeverSerializes(t *testing.T) {
	c := Defaults()
	c.URL = "https://mail.corp.example"
	c.SetAdminKey(testKey)

	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	for i, s := range []string{string(b), c.String(), c.GoString()} {
		if contains(s, testKey) {
			t.Fatalf("第 %d 种输出泄漏了 admin key: %s", i, s)
		}
	}
	if c.AdminKey() != testKey {
		t.Fatal("AdminKey() 自身要能取到（只有开通流程用）")
	}
	if !c.Ready() || c.Err() != nil {
		t.Fatal("URL + key 齐备时应 Ready")
	}
}

func TestReadyNeedsBothValues(t *testing.T) {
	c := Defaults()
	c.SetAdminKey(testKey)
	if c.Ready() {
		t.Fatal("缺 URL 不该 Ready")
	}
	if c.Err() != ErrNotConfigured {
		t.Fatalf("Err() 应返回 ErrNotConfigured，实际 %v", c.Err())
	}
}

func TestDefaultsAndBoundaries(t *testing.T) {
	c := Defaults()
	if got := c.MaxAttachmentBytes(); got != int64(DefaultMaxAttachmentMB)<<20 {
		t.Fatalf("附件上限默认值不对: %d", got)
	}
	if c.Timeout() != 30*time.Second {
		t.Fatalf("超时默认值不对: %v", c.Timeout())
	}
	var nilCfg *Config
	if nilCfg.Timeout() != 30*time.Second || nilCfg.MaxAttachmentBytes() == 0 {
		t.Fatal("nil 接收者也该给出默认值，别在 webmail 路径上 panic")
	}
	if nilCfg.StalwartURL() != "" {
		t.Fatal("nil 的 URL 应为空")
	}
}

func TestBlockedExtensions(t *testing.T) {
	c := Defaults()
	for _, n := range []string{"setup.EXE", "a.b.scr", "note.js", `C:\Users\x\malware.jar`, "script.vbs"} {
		if !c.IsBlockedExt(n) {
			t.Errorf("%q 应当命中黑名单", n)
		}
	}
	for _, n := range []string{"report.pdf", "photo.PNG", "no-extension", "archive.zip", ""} {
		if c.IsBlockedExt(n) {
			t.Errorf("%q 不该命中黑名单", n)
		}
	}
}

func TestSplitExtsOverridesDefaults(t *testing.T) {
	c := Defaults()
	c.BlockedExtensions = splitExts("EXE, , .js")
	if len(c.BlockedExtensions) != 2 || c.BlockedExtensions[0] != "exe" {
		t.Fatalf("解析黑名单不对: %+v", c.BlockedExtensions)
	}
	if c.IsBlockedExt("script.vbs") {
		t.Fatal("覆盖后 vbs 不该再命中")
	}
}

func contains(hay, needle string) bool {
	return len(hay) >= len(needle) && func() bool {
		for i := 0; i+len(needle) <= len(hay); i++ {
			if hay[i:i+len(needle)] == needle {
				return true
			}
		}
		return false
	}()
}
