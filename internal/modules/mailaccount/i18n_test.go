package mailaccount

// 这个包的用户可见文案已经全部改成 i18n key（真话住在 config/locales/*.yaml）。
// 但单测里默认没有加载语言包，`i18n.T` 会把 key **原样返回**：
// 那样测试看到的永远是 "error.alias_taken" 这种机器名，
// 「响应里给人读的那句话对不对」这件事就没人守了，断言会退化成只比 key。
// 所以这里在测试进程启动时装一次真字典（框架内置 + 本项目 config/locales 覆盖层），
// 让用例能核对渲染后的整句 —— 顺带变成「key 必须在字典里存在」的闸：
// 谁改了 key 名而没补文案，用例就会红在那句人话上（第一次跑就靠它逮到一条
// YAML 里没加引号的值，那种错会让整个语言包解析失败、应用启动直接挂）。

import (
	"context"
	"errors"
	"os"
	"testing"

	"nexemail/core/config"
	"nexemail/core/i18n"
	"nexemail/core/response"
)

func TestMain(m *testing.M) {
	langs := []config.Language{
		{Code: "zh-CN", Name: "简体中文", Dir: "ltr", Default: true},
		{Code: "en-US", Name: "English", Dir: "ltr"},
	}
	b, err := i18n.New(langs, "zh-CN", "../../../config/locales")
	if err != nil {
		// 字典读不到就不要静默退回 key：那正是本文件要防的假绿。
		panic("mailaccount 测试加载 config/locales 失败：" + err.Error())
	}
	i18n.SetDefault(b)
	os.Exit(m.Run())
}

// errKey 取出错误的契约 key。服务层的契约是 key，不是某一种语言的句子。
func errKey(t *testing.T, err error) string {
	t.Helper()
	var e *response.Error
	if !errors.As(err, &e) {
		t.Fatalf("不是 *response.Error，拿不到契约 key：%v", err)
	}
	return e.Key
}

// renderedMsg 走一遍出口渲染：`*response.Error.Error()` 按设计返回 key
// （本地化发生在 response.Fail 里），所以用例想核对「这句话有没有讲清原因和下一步」
// 必须自己调 i18n.T，而不是回去断硬码字符串。默认语言是 zh-CN。
func renderedMsg(t *testing.T, err error) string {
	t.Helper()
	var e *response.Error
	if !errors.As(err, &e) {
		t.Fatalf("不是 *response.Error，无法渲染文案：%v", err)
	}
	return i18n.T(context.Background(), e.Key, e.Args...)
}
