// Package smscode 是短信验证码服务：发送（经 pkg/sms）、限流、校验。手机号登录与个人中心绑定手机号共用。
//
// 规则（设计文档 §12）：6 位、5 分钟有效、加盐哈希后存 core/cache；同一手机号 60 秒一次、每天有上限，
// 同一 IP 每小时有上限；同一验证码连续输错 5 次作废；校验成功即作废。
package smscode

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"

	"nexemail/core/cache"
	"nexemail/core/config"
	"nexemail/core/response"
	"nexemail/pkg/sms"
)

// 限流与有效期。
const (
	CodeTTL     = 5 * time.Minute
	Cooldown    = 60 * time.Second
	DailyLimit  = 10
	IPHourLimit = 10
	MaxAttempts = 5
)

// Service 发送与校验验证码。零值不可用，请用 New / Shared。
type Service struct {
	cache    cache.Cache
	log      *zap.Logger
	prov     sms.Provider
	template string
	now      func() time.Time
	mu       sync.Mutex // 让同进程内的“读-改-写”计数不丢更新；多实例共享 redis 时仍是尽力而为
}

var (
	once   sync.Once
	shared *Service
)

// Shared 返回进程内共享的服务（首次调用时创建）。短信配置有误时返回一个“未启用”的服务并记错误日志，不影响启动。
func Shared(cfg *config.Config, c cache.Cache, log *zap.Logger) *Service {
	once.Do(func() {
		s, err := New(cfg, c, log)
		if err != nil {
			log.Error("sms disabled: invalid configuration", zap.Error(err))
			s = &Service{cache: c, log: log, now: time.Now}
		}
		shared = s
	})
	return shared
}

// New 按配置创建服务。sms.provider 为空时返回未启用的服务（Enabled()==false）。
// 生产环境启用 log 通道会在启动时警告：它只把验证码写进日志。
func New(cfg *config.Config, c cache.Cache, log *zap.Logger) (*Service, error) {
	prov, err := sms.New(sms.Config{
		Provider: cfg.SMS.Provider, Log: log, Proxy: cfg.Auth.Proxy,
		WebhookURL: config.ExpandEnv(cfg.SMS.Webhook.URL), WebhookSecret: config.ExpandEnv(cfg.SMS.Webhook.Secret),
		AliyunKeyID: config.ExpandEnv(cfg.SMS.Aliyun.AccessKeyID), AliyunKeySecret: config.ExpandEnv(cfg.SMS.Aliyun.AccessKeySecret),
		AliyunSignName: cfg.SMS.Aliyun.SignName, AliyunEndpoint: cfg.SMS.Aliyun.Endpoint,
	})
	if err != nil {
		return nil, err
	}
	if prov != nil && cfg.SMS.Provider == "log" && cfg.IsProduction() {
		log.Warn("sms.provider=log is enabled in production: verification codes are written to the log instead of being sent")
	}
	tpl := cfg.SMS.Template
	if tpl == "" {
		tpl = "login"
	}
	return &Service{cache: c, log: log, prov: prov, template: tpl, now: time.Now}, nil
}

// Enabled 是否配置了可用的短信通道。
func (s *Service) Enabled() bool { return s != nil && s.prov != nil }

func tooMany() error {
	return response.New(429, "error.bad_request").WithMsg("发送过于频繁，请稍后再试")
}

// ErrBadCode 的文案不区分“没发过”“过期”“输错”“已作废”。
func badCode() error {
	return response.BadRequest("error.bad_request").WithMsg("验证码错误或已过期")
}

func digest(parts ...string) string {
	h := sha256.Sum256([]byte(strings.Join(parts, ":")))
	return hex.EncodeToString(h[:])
}

func (s *Service) bump(ctx context.Context, key string, limit int, ttl time.Duration) (bool, error) {
	n := 0
	if v, err := s.cache.Get(ctx, key); err == nil {
		n, _ = strconv.Atoi(v)
	} else if !errors.Is(err, cache.ErrNotFound) {
		return false, err
	}
	if n >= limit {
		return false, nil
	}
	return true, s.cache.Set(ctx, key, strconv.Itoa(n+1), ttl)
}

func codeKey(phone string) string { return cache.GlobalKey("sms", "code", digest(phone)) }

// Send 发送验证码。deliver=false 时走完全相同的限流与计数但不真正发送、不生成验证码：
// 用于登录场景下手机号未绑定任何账号 —— 对外表现与成功发送一致，避免枚举账号，也不浪费短信费用。
func (s *Service) Send(ctx context.Context, phone, ip string, deliver bool) error {
	if !s.Enabled() {
		return response.Unavailable("auth.provider_missing").WithMsg("短信服务未启用")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ph := digest(phone)
	if ok, err := s.cache.Exists(ctx, cache.GlobalKey("sms", "cool", ph)); err != nil {
		return err
	} else if ok {
		return tooMany()
	}
	for _, c := range []struct {
		key   string
		limit int
		ttl   time.Duration
	}{
		{cache.GlobalKey("sms", "ip", digest(ip)), IPHourLimit, time.Hour},
		{cache.GlobalKey("sms", "day", ph, s.now().UTC().Format("20060102")), DailyLimit, 24 * time.Hour},
	} {
		ok, err := s.bump(ctx, c.key, c.limit, c.ttl)
		if err != nil {
			return err
		}
		if !ok {
			return tooMany()
		}
	}
	if err := s.cache.Set(ctx, cache.GlobalKey("sms", "cool", ph), "1", Cooldown); err != nil {
		return err
	}
	if !deliver {
		return nil
	}
	n, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		return err
	}
	code := fmt.Sprintf("%06d", n.Int64())
	salt := make([]byte, 8)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	sl := hex.EncodeToString(salt)
	val := fmt.Sprintf("%s|%s|0|%d", sl, digest(sl, phone, code), s.now().Add(CodeTTL).Unix())
	if err := s.cache.Set(ctx, codeKey(phone), val, CodeTTL); err != nil {
		return err
	}
	if err := s.prov.Send(ctx, phone, s.template, map[string]string{"code": code}); err != nil {
		_ = s.cache.Del(ctx, codeKey(phone)) // 没发出去的验证码不留着
		s.log.Error("send sms failed", zap.String("phone", sms.MaskPhone(phone)), zap.Error(err))
		return response.Unavailable("auth.provider_missing").WithMsg("短信发送失败，请稍后再试")
	}
	return nil
}

// Verify 校验验证码，成功即作废；累计输错 MaxAttempts 次后作废。
func (s *Service) Verify(ctx context.Context, phone, code string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := codeKey(phone)
	raw, err := s.cache.Get(ctx, key)
	if errors.Is(err, cache.ErrNotFound) {
		return badCode()
	}
	if err != nil {
		return err
	}
	parts := strings.Split(raw, "|")
	if len(parts) != 4 {
		return badCode()
	}
	attempts, _ := strconv.Atoi(parts[2])
	exp, _ := strconv.ParseInt(parts[3], 10, 64)
	remain := time.Unix(exp, 0).Sub(s.now())
	if remain <= 0 || attempts >= MaxAttempts {
		_ = s.cache.Del(ctx, key)
		return badCode()
	}
	if subtle.ConstantTimeCompare([]byte(parts[1]), []byte(digest(parts[0], phone, code))) == 1 {
		return s.cache.Del(ctx, key)
	}
	if attempts+1 >= MaxAttempts { // 连续输错到上限：验证码作废，必须重新获取
		_ = s.cache.Del(ctx, key)
		return badCode()
	}
	_ = s.cache.Set(ctx, key, fmt.Sprintf("%s|%s|%d|%d", parts[0], parts[1], attempts+1, exp), remain)
	return badCode()
}
