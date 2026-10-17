package user

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/auth"
	"nexemail/core/cache"
	"nexemail/core/response"
	"nexemail/pkg/idgen"
)

// 登录安全设置：设置页（sys_setting.security）优先，其次 sys_config 参数，最后默认值。
const (
	cfgMaxRetry        = "login.max_retry"    // 连续密码错误几次后锁定
	cfgLockMinutes     = "login.lock_minutes" // 锁定多少分钟
	defaultMaxRetry    = 5
	defaultLockMinutes = 15
)

// ---- 锁定状态：放在 core/cache（按租户前缀），对存在与不存在的用户名一视同仁，避免靠锁定行为枚举账号 ----

func lockKey(ctx context.Context, username string) string {
	return cache.Key(ctx, "login", "lock", strings.ToLower(username))
}

func failKey(ctx context.Context, username string) string {
	return cache.Key(ctx, "login", "fail", strings.ToLower(username))
}

// lockedUntil 返回账号的锁定截止时间；未锁定返回零值。
func lockedUntil(ctx context.Context, c cache.Cache, username string) (time.Time, error) {
	v, err := c.Get(ctx, lockKey(ctx, username))
	if errors.Is(err, cache.ErrNotFound) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, err
	}
	sec, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return time.Time{}, nil
	}
	if until := time.Unix(sec, 0); until.After(time.Now()) {
		return until, nil
	}
	return time.Time{}, nil
}

// clearLock 清除失败计数与锁定（登录成功、管理员解锁时调用）。
func clearLock(ctx context.Context, c cache.Cache, username string) error {
	return c.Del(ctx, failKey(ctx, username), lockKey(ctx, username))
}

// readConfigInt 读取 sys_config 里的整数参数，缺失、非法或表不存在时返回默认值。
func readConfigInt(db *gorm.DB, key string, def int) int {
	var v string
	if err := db.Table("sys_config").Select("config_value").Where("config_key = ?", key).Limit(1).Scan(&v).Error; err != nil {
		return def
	}
	if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n > 0 {
		return n
	}
	return def
}

// loginPolicy 返回（最大连续错误次数, 锁定时长）。
// 优先读设置页“安全设置”（sys_setting 的 security 分区，管理员在后台改的就是它），
// 其次读 sys_config 的 login.max_retry / login.lock_minutes，都没有则用默认值。
func loginPolicy(db *gorm.DB) (int, time.Duration) {
	maxRetry, lockMin := 0, 0
	var content string
	if err := db.Table("sys_setting").Select("content").Where("section = ?", "security").Limit(1).Scan(&content).Error; err == nil && content != "" {
		var sec struct {
			MaxAttempts json.Number `json:"maxAttempts"`
			LockMinutes json.Number `json:"lockMinutes"`
		}
		dec := json.NewDecoder(strings.NewReader(content))
		dec.UseNumber()
		if dec.Decode(&sec) == nil {
			maxRetry, _ = strconv.Atoi(strings.TrimSpace(sec.MaxAttempts.String()))
			lockMin, _ = strconv.Atoi(strings.TrimSpace(sec.LockMinutes.String()))
		}
	}
	if maxRetry <= 0 {
		maxRetry = readConfigInt(db, cfgMaxRetry, defaultMaxRetry)
	}
	if lockMin <= 0 {
		lockMin = readConfigInt(db, cfgLockMinutes, defaultLockMinutes)
	}
	return maxRetry, time.Duration(lockMin) * time.Minute
}

// recordFailure 记一次密码错误；达到上限则锁定并返回锁定秒数，否则返回 0。
func recordFailure(ctx context.Context, db *gorm.DB, c cache.Cache, username string) (int, error) {
	maxRetry, lockFor := loginPolicy(db)
	n := 1
	if v, err := c.Get(ctx, failKey(ctx, username)); err == nil {
		old, _ := strconv.Atoi(v)
		n = old + 1
	} else if !errors.Is(err, cache.ErrNotFound) {
		return 0, err
	}
	if n >= maxRetry {
		until := time.Now().Add(lockFor)
		if err := c.Set(ctx, lockKey(ctx, username), strconv.FormatInt(until.Unix(), 10), lockFor); err != nil {
			return 0, err
		}
		if err := c.Del(ctx, failKey(ctx, username)); err != nil {
			return 0, err
		}
		return int(lockFor.Seconds()), nil
	}
	return 0, c.Set(ctx, failKey(ctx, username), strconv.Itoa(n), lockFor)
}

// ---- auth.Provider ----

var (
	dummyOnce sync.Once
	dummyHash string
)

// burn 在用户不存在时也做一次 bcrypt 比较，使响应耗时与“密码错误”接近，防止靠耗时枚举账号。
func burn(pw string) {
	dummyOnce.Do(func() { dummyHash, _ = auth.HashPassword("nexadmin-dummy-password") })
	auth.CheckPassword(dummyHash, pw)
}

// passwordLogin 校验账号密码（含锁定），返回用户及其角色、权限。真实失败原因只写日志，对外统一“用户名或密码错误”。
func (m *module) passwordLogin(ctx context.Context, req auth.LoginRequest) (*auth.User, error) {
	d := m.deps.Load()
	if d == nil {
		return nil, response.Unavailable("auth.provider_missing")
	}
	invalid := response.BadRequest("auth.invalid_credentials")
	username := strings.TrimSpace(req.Username)
	if (req.Type != "" && req.Type != "password") || username == "" || req.Password == "" {
		return nil, invalid // 手机号登录依赖短信服务，本模块只处理账号密码
	}
	db := d.DB.WithContext(ctx)

	until, err := lockedUntil(ctx, d.Cache, username)
	if err != nil {
		return nil, err
	}
	if !until.IsZero() {
		return nil, response.Locked(int(time.Until(until).Seconds()) + 1)
	}

	var u User
	err = db.Where("username = ?", username).First(&u).Error
	found := err == nil
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	switch {
	case !found:
		burn(req.Password)
	case !auth.CheckPassword(u.Password, req.Password):
		found = false
	case u.Status != statusOn:
		d.Log.Info("login rejected: user disabled", zap.String("username", username), zap.String("ip", req.IP))
		found = false
	}
	if !found {
		secs, err := recordFailure(ctx, db, d.Cache, username)
		if err != nil {
			return nil, err
		}
		if secs > 0 {
			d.Log.Warn("account locked after repeated failures", zap.String("username", username), zap.String("ip", req.IP))
			return nil, response.Locked(secs)
		}
		return nil, invalid
	}

	if err := clearLock(ctx, d.Cache, username); err != nil {
		return nil, err
	}
	if err := db.Model(&User{}).Where("id = ?", int64(u.ID)).UpdateColumn("last_login_at", time.Now().UTC()).Error; err != nil {
		d.Log.Warn("update last_login_at failed", zap.Error(err))
	}
	return buildAuthUser(db, &u)
}

// Profile 按用户 ID 读取最新信息与权限；用户不存在、已删除或已停用都按未登录处理，令牌随之失效。
func (m *module) Profile(ctx context.Context, userID idgen.ID) (*auth.User, error) {
	d := m.deps.Load()
	if d == nil {
		return nil, response.Unavailable("auth.provider_missing")
	}
	db := d.DB.WithContext(ctx)
	var u User
	if err := db.First(&u, "id = ?", int64(userID)).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.Unauthorized("error.unauthorized")
		}
		return nil, err
	}
	if u.Status != statusOn {
		return nil, response.Unauthorized("error.unauthorized")
	}
	return buildAuthUser(db, &u)
}

// buildAuthUser 组装角色编码与权限码。超管或持有内置超管角色 -> "*"；
// 其余用户 = 所属启用角色 -> 已分配的启用菜单/按钮上的权限码。
func buildAuthUser(db *gorm.DB, u *User) (*auth.User, error) {
	var roles []struct {
		Code    string
		Builtin bool
	}
	err := db.Table("sys_user_role AS ur").Select("r.code AS code, r.builtin AS builtin").
		Joins("JOIN sys_role r ON r.id = ur.role_id").
		Where("ur.user_id = ? AND r.status = ?", int64(u.ID), statusOn).Order("r.sort ASC, r.id ASC").Scan(&roles).Error
	if err != nil {
		return nil, err
	}
	out := &auth.User{
		ID: u.ID, Username: u.Username, Nickname: u.Nickname, Avatar: u.Avatar, TenantID: u.TenantID,
		Roles: []string{}, Perms: []string{}, Super: u.IsSuper,
	}
	all := u.IsSuper
	for _, r := range roles {
		out.Roles = append(out.Roles, r.Code)
		all = all || r.Builtin
	}
	if all {
		out.Perms = []string{"*"}
		return out, nil
	}
	err = db.Table("sys_user_role AS ur").Select("DISTINCT m.perm").
		Joins("JOIN sys_role r ON r.id = ur.role_id AND r.status = ?", statusOn).
		Joins("JOIN sys_role_menu rm ON rm.role_id = r.id").
		Joins("JOIN sys_menu m ON m.id = rm.menu_id AND m.status = ?", statusOn).
		Where("ur.user_id = ? AND m.perm <> ''", int64(u.ID)).Scan(&out.Perms).Error
	if out.Perms == nil {
		out.Perms = []string{}
	}
	return out, err
}
