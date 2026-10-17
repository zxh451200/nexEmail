// Package auth 是鉴权核心：JWT 双 token、令牌吊销、登录提供者接口、权限点登记。
// core 只管令牌和路由；“谁能登录、有哪些权限”由用户模块实现 Provider 接口提供。
package auth

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"nexemail/core/cache"
	"nexemail/core/config"
	"nexemail/core/tenant"
	"nexemail/pkg/idgen"
)

// User 与前端 AuthUser 一一对应。
type User struct {
	ID       idgen.ID `json:"id"`
	Username string   `json:"username"`
	Nickname string   `json:"nickname"`
	Avatar   string   `json:"avatar"`
	TenantID idgen.ID `json:"tenantId"`
	Roles    []string `json:"roles"`
	Perms    []string `json:"perms"` // "*" = 全部；"user:*" = 该前缀下全部
	Super    bool     `json:"-"`     // 超管：可进 /api/v1/admin、可跨租户
}

// LoginRequest 是 POST /auth/login 的请求体（字段与前端 LoginPayload 一致）。
type LoginRequest struct {
	Type       string `json:"type"` // password | phone
	Username   string `json:"username"`
	Password   string `json:"password"`
	Captcha    string `json:"captcha"`
	CaptchaKey string `json:"captchaKey"`
	Phone      string `json:"phone"`
	Code       string `json:"code"`

	IP        string `json:"-"`
	UserAgent string `json:"-"`
}

// Provider 由用户模块实现，并通过 core.WithAuth(...) 或让模块本身实现该接口来注册。
// 失败时返回 *response.Error（如 response.BadRequest("auth.invalid_credentials")、response.Locked(300)）。
type Provider interface {
	// Login 校验凭据（含验证码、锁定、登录日志）并返回用户。
	Login(ctx context.Context, req LoginRequest) (*User, error)
	// Profile 按用户 ID 读取最新用户信息与权限；ctx 里已带该用户的租户。
	Profile(ctx context.Context, userID idgen.ID) (*User, error)
}

// Claims 是 JWT 载荷。Kind 区分 access / refresh；access 里的 RID 是配对 refresh 的 jti，登出时一并吊销。
type Claims struct {
	UserID   idgen.ID `json:"uid"`
	TenantID idgen.ID `json:"tid"`
	Username string   `json:"un"`
	Super    bool     `json:"su,omitempty"`
	Kind     string   `json:"knd"`
	RID      string   `json:"rid,omitempty"`
	// Principal / Perms 不进 JWT，只由开放平台中间件为个人访问令牌（PrincipalPAT）与签名调用的应用（PrincipalApp）填充。
	// PrincipalApp 没有对应的用户，权限直接取 Perms（见 middleware.Perm）。
	Principal string   `json:"-"`
	Perms     []string `json:"-"`
	jwt.RegisteredClaims
}

// 非会话令牌的主体类型（Claims.Principal；空串 = 普通登录会话）。
const (
	PrincipalPAT = "pat"
	PrincipalApp = "app"
)

// Pair 是一对令牌，字段名与前端一致。
type Pair struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
}

// ErrInvalidToken 表示令牌无效、过期、类型不对或已吊销。
var ErrInvalidToken = errors.New("auth: invalid token")

// ErrNoProvider 表示没有注册登录提供者。
var ErrNoProvider = errors.New("auth: no provider registered")

const (
	kindAccess  = "access"
	kindRefresh = "refresh"
)

// Service 负责签发、校验、吊销令牌。
type Service struct {
	secret     []byte
	accessTTL  time.Duration
	refreshTTL time.Duration
	cache      cache.Cache
	provider   atomic.Pointer[Provider]
}

// NewService 创建服务。jwt_secret 为空时读取/生成 data/jwt.secret（权限 0600）。
func NewService(cfg *config.Config, c cache.Cache) (*Service, error) {
	secret := cfg.Auth.JWTSecret
	if secret == "" {
		var err error
		if secret, err = loadOrCreateSecret(filepath.Join(cfg.DataDir, "jwt.secret")); err != nil {
			return nil, err
		}
	}
	if len(secret) < 32 {
		return nil, errors.New("auth: auth.jwt_secret must be at least 32 characters")
	}
	return &Service{secret: []byte(secret), accessTTL: cfg.Auth.AccessTTL, refreshTTL: cfg.Auth.RefreshTTL, cache: c}, nil
}

func loadOrCreateSecret(path string) (string, error) {
	if b, err := os.ReadFile(path); err == nil {
		return strings.TrimSpace(string(b)), nil
	} else if !os.IsNotExist(err) {
		return "", fmt.Errorf("auth: read %s: %w", path, err)
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	secret := hex.EncodeToString(buf)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(path, []byte(secret), 0o600); err != nil {
		return "", fmt.Errorf("auth: write %s: %w", path, err)
	}
	return secret, nil
}

// SetProvider 注册登录提供者。
func (s *Service) SetProvider(p Provider) { s.provider.Store(&p) }

// Provider 返回登录提供者，未注册返回 nil。
func (s *Service) Provider() Provider {
	if p := s.provider.Load(); p != nil {
		return *p
	}
	return nil
}

func newJTI() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// IssuePair 为用户签发 access + refresh。
func (s *Service) IssuePair(u *User) (Pair, error) {
	now := time.Now()
	rid := newJTI()
	mk := func(kind, jti, pair string, ttl time.Duration) (string, error) {
		cl := Claims{
			UserID: u.ID, TenantID: u.TenantID, Username: u.Username, Super: u.Super, Kind: kind, RID: pair,
			RegisteredClaims: jwt.RegisteredClaims{ID: jti, IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(ttl))},
		}
		return jwt.NewWithClaims(jwt.SigningMethodHS256, cl).SignedString(s.secret)
	}
	access, err := mk(kindAccess, newJTI(), rid, s.accessTTL)
	if err != nil {
		return Pair{}, err
	}
	refresh, err := mk(kindRefresh, rid, "", s.refreshTTL)
	if err != nil {
		return Pair{}, err
	}
	return Pair{AccessToken: access, RefreshToken: refresh}, nil
}

func revokedKey(jti string) string { return cache.GlobalKey("auth", "revoked", jti) }

func (s *Service) parse(ctx context.Context, token, kind string) (*Claims, error) {
	var cl Claims
	t, err := jwt.ParseWithClaims(token, &cl, func(*jwt.Token) (any, error) { return s.secret, nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	if err != nil || !t.Valid || cl.Kind != kind || cl.ID == "" {
		return nil, ErrInvalidToken
	}
	revoked, err := s.cache.Exists(ctx, revokedKey(cl.ID))
	if err != nil {
		return nil, fmt.Errorf("auth: check revocation: %w", err) // 缓存不可用时拒绝放行
	}
	if revoked {
		return nil, ErrInvalidToken
	}
	return &cl, nil
}

// ParseAccess 校验 access token。
func (s *Service) ParseAccess(ctx context.Context, token string) (*Claims, error) {
	return s.parse(ctx, token, kindAccess)
}

func (s *Service) revoke(ctx context.Context, jti string, ttl time.Duration) error {
	if jti == "" || ttl <= 0 {
		return nil
	}
	return s.cache.Set(ctx, revokedKey(jti), "1", ttl)
}

// Profile 用令牌里的租户读取用户最新信息。
func (s *Service) Profile(ctx context.Context, cl *Claims) (*User, error) {
	p := s.Provider()
	if p == nil {
		return nil, ErrNoProvider
	}
	if cl.TenantID != 0 {
		ctx = tenant.With(ctx, cl.TenantID)
	}
	return p.Profile(ctx, cl.UserID)
}

// Refresh 用 refresh token 换一对新令牌（旧 refresh 立即作废）。
func (s *Service) Refresh(ctx context.Context, refreshToken string) (Pair, error) {
	cl, err := s.parse(ctx, refreshToken, kindRefresh)
	if err != nil {
		return Pair{}, err
	}
	u, err := s.Profile(ctx, cl)
	if err != nil {
		return Pair{}, err
	}
	if err := s.revoke(ctx, cl.ID, time.Until(cl.ExpiresAt.Time)); err != nil {
		return Pair{}, err
	}
	return s.IssuePair(u)
}

// RevokeSession 登出：吊销当前 access 及其配对的 refresh。
func (s *Service) RevokeSession(ctx context.Context, cl *Claims) error {
	if err := s.revoke(ctx, cl.ID, time.Until(cl.ExpiresAt.Time)); err != nil {
		return err
	}
	return s.revoke(ctx, cl.RID, s.refreshTTL)
}

var def atomic.Pointer[Service]

// SetDefault 设置全局服务，供 core.Perm 等中间件在请求时取用。
func SetDefault(s *Service) { def.Store(s) }

// Default 返回全局服务（可能为 nil）。
func Default() *Service { return def.Load() }
