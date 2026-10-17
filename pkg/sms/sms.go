// Package sms 是短信发送能力（不是模块）：log（开发用）、webhook（POST 到任意网关，带 HMAC 签名）、
// aliyun（Dysmsapi RPC 签名 v1，标准库 HMAC-SHA1 手写）。上层只依赖 Provider 接口。
package sms

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"go.uber.org/zap"
)

// Provider 发送一条模板短信。template 是模板标识（阿里云的 TemplateCode，或 webhook 网关自定义的模板名），
// params 是模板变量，例如 {"code": "123456"}。
type Provider interface {
	Send(ctx context.Context, phone, template string, params map[string]string) error
}

// Config 是 sms.* 配置（已展开 ${ENV}）。
type Config struct {
	Provider string // log | webhook | aliyun；空 = 未启用
	Proxy    string // auth.proxy 同款，国内网关一般不需要
	Timeout  time.Duration

	WebhookURL    string
	WebhookSecret string

	AliyunKeyID     string
	AliyunKeySecret string
	AliyunSignName  string
	AliyunEndpoint  string // 默认 https://dysmsapi.aliyuncs.com

	Log *zap.Logger
}

// New 按配置创建 Provider。Provider 为空返回 (nil, nil)，表示未启用短信。
func New(c Config) (Provider, error) {
	if c.Timeout <= 0 {
		c.Timeout = 10 * time.Second
	}
	switch strings.ToLower(strings.TrimSpace(c.Provider)) {
	case "":
		return nil, nil
	case "log":
		return &logProvider{log: c.Log}, nil
	case "webhook":
		return newWebhook(c)
	case "aliyun":
		return newAliyun(c)
	}
	return nil, fmt.Errorf("sms: unknown provider %q (want log, webhook or aliyun)", c.Provider)
}

// logProvider 只把短信内容打到日志里，仅供开发。
type logProvider struct{ log *zap.Logger }

func (l *logProvider) Send(_ context.Context, phone, template string, params map[string]string) error {
	if l.log == nil {
		return nil
	}
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fields := []zap.Field{zap.String("phone", MaskPhone(phone)), zap.String("template", template)}
	for _, k := range keys {
		fields = append(fields, zap.String("param."+k, params[k]))
	}
	l.log.Warn("sms(log provider): message NOT sent, development only", fields...)
	return nil
}

// MaskPhone 138****8000。
func MaskPhone(p string) string {
	if len(p) == 11 {
		return p[:3] + "****" + p[7:]
	}
	return p
}
