// Package settings 读取邮箱能力的配置。
//
// 两级来源：
//   - 部署级（不放进后台设置页）：环境变量 NEXADMIN_MAIL_URL / NEXADMIN_MAIL_ADMIN_KEY。
//     管理用 API key 只在「开通」流程里使用（internal/mail/stalwart），绝不允许进入 webmail
//     请求路径、绝不允许被任何 API 返回、绝不允许写进日志。
//   - 运行期可调项：读框架已有的 sys_config 表（config_key / config_value 两列）。
//     框架「系统参数」分区是硬编码白名单（isSection 只认 site/security/cache/storage/ai/sms/auth），
//     加不进 mail 分区，所以这里直接用 gorm 参数化查询读表：这是读数据，不是改框架。
//
// 缺表 / 缺键都回退到默认值，邮箱功能没配也不要把整个服务拖崩。
package settings

import (
	"context"
	"errors"
	"os"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

// 环境变量名（部署级）。
const (
	EnvURL      = "NEXADMIN_MAIL_URL"       // Stalwart base URL，如 https://mail.corp.example
	EnvAdminKey = "NEXADMIN_MAIL_ADMIN_KEY" // 管理面 Bearer token（API key）
	// 社区版 Stalwart 0.16.26 实测：x:ApiKey / x:AppPassword 的 create 一律 notFound，
	// 拿不到 API key 时可以用「管理员账号 + 口令」走 Basic（下面两项），实测管理面接受它。
	EnvAdminUser     = "NEXADMIN_MAIL_ADMIN_USER"     // 管理面 Basic 用户名（如 admin@corp.example）
	EnvAdminPassword = "NEXADMIN_MAIL_ADMIN_PASSWORD" // 管理面 Basic 口令
	// EnvServerIP 是发信出口 IP，只给「域名体检」的 PTR 项用（反解要按 IP 查 in-addr）。
	// 留空不是错误：PTR 项会明确报「未提供出口 IP 所以跳过」，其余六项照查。
	// 为什么放部署级而不是域表里一个字段：出口 IP 属于这台站点，不属于某个域名。
	EnvServerIP          = "NEXADMIN_MAIL_SERVER_IP"
	KeyMaxAttachmentMB   = "mail.max_attachment_mb"
	KeyBlockedExtensions = "mail.blocked_extensions"
	KeyRequestTimeoutSec = "mail.request_timeout_sec"
)

// 默认值。
const (
	DefaultMaxAttachmentMB   = 25
	DefaultBlockedExtensions = "exe,scr,js,vbs,jar,bat,cmd,com,lnk,iso,img,msi"
	DefaultRequestTimeoutSec = 30
)

// ErrNotConfigured 表示部署级配置缺失（没配 URL，或两种管理面凭据都没配），邮箱能力不可用。
var ErrNotConfigured = errors.New("mail: 未配置 Stalwart 服务地址与管理凭据（" + EnvURL + " + " +
	EnvAdminKey + " 或 " + EnvAdminUser + "/" + EnvAdminPassword + "）")

// Config 是邮箱能力的运行期配置。
// adminKey 是未导出字段：不会被 encoding/json 序列化、不会被 fmt 的 %v 展开（见 String/GoString），
// 只能通过 AdminKey() 显式取用。
type Config struct {
	// URL 是 Stalwart 的 base URL（不含 /jmap 后缀）。
	URL string `json:"url"`
	// adminKey 是管理面 Bearer token。绝不放进任何响应体、日志或 %v 输出。
	adminKey string
	// adminUser / adminPass 是管理面 Basic 凭据（社区版拿不到 API key 时的替代）。同样只出现在请求头。
	adminUser string
	adminPass string
	// MaxAttachmentMB 是单封邮件附件上限（webmail 与代理层用）。
	MaxAttachmentMB int `json:"maxAttachmentMb"`
	// BlockedExtensions 是附件黑名单（小写、不含点）。
	BlockedExtensions []string `json:"blockedExtensions"`
	// RequestTimeoutSec 是调用 Stalwart 的单次请求超时。
	RequestTimeoutSec int `json:"requestTimeoutSec"`
	// ServerIP 是发信出口 IP，只用于域名体检的 PTR 项；不是凭据，可以出现在 JSON 里。
	ServerIP string `json:"serverIp"`
}

// AdminKey 返回管理用 API key。调用方仅限于开通流程（internal/mail/stalwart）；
// webmail 代理路径与任何 handler 都不应该调用它。
func (c *Config) AdminKey() string {
	if c == nil {
		return ""
	}
	return c.adminKey
}

// SetAdminKey 注入管理 key（测试或特殊装配用；正常路径由 Load 从环境变量读）。
func (c *Config) SetAdminKey(k string) { c.adminKey = strings.TrimSpace(k) }

// AdminUser / AdminPassword 取管理面 Basic 凭据。与 AdminKey 一样，只允许开通流程使用。
func (c *Config) AdminUser() string {
	if c == nil {
		return ""
	}
	return c.adminUser
}

func (c *Config) AdminPassword() string {
	if c == nil {
		return ""
	}
	return c.adminPass
}

// SetAdminBasic 注入 Basic 凭据（测试或特殊装配用）。
func (c *Config) SetAdminBasic(user, pass string) {
	c.adminUser = strings.TrimSpace(user)
	c.adminPass = strings.TrimSpace(pass)
}

// String / GoString 打码 admin key，避免 %v / %+v 把密钥带进日志。
func (c *Config) String() string {
	if c == nil {
		return "<nil mail settings>"
	}
	return "mail.Config{URL:" + c.URL + ", adminKey:" + c.masked() +
		", MaxAttachmentMB:" + strconv.Itoa(c.MaxAttachmentMB) +
		", BlockedExtensions:" + strings.Join(c.BlockedExtensions, ",") +
		", RequestTimeoutSec:" + strconv.Itoa(c.RequestTimeoutSec) + "}"
}

// GoString 保证 %#v 同样打码。
func (c *Config) GoString() string { return c.String() }

func (c *Config) masked() string {
	if c.adminKey != "" {
		return "(bearer redacted)"
	}
	if c.adminPass != "" {
		return "(basic redacted)"
	}
	return "(unset)"
}

// StalwartURL 返回 Stalwart 的 base URL（不含 /jmap 后缀，不含任何凭据）。
// webmail 代理与开通流程都用它，方便把配置形状收成一个接口。
func (c *Config) StalwartURL() string {
	if c == nil {
		return ""
	}
	return c.URL
}

// Ready 报告部署级配置是否齐备：URL + 至少一种管理面凭据（Bearer key 或 Basic 用户口令）。
func (c *Config) Ready() bool {
	if c == nil || strings.TrimSpace(c.URL) == "" {
		return false
	}
	return c.adminKey != "" || (c.adminUser != "" && c.adminPass != "")
}

// Err 是 Ready 的错误形式，便于调用方直接返回。
func (c *Config) Err() error {
	if !c.Ready() {
		return ErrNotConfigured
	}
	return nil
}

// MaxAttachmentBytes 是附件上限（字节）；nil 接收者也返回默认值，方便上游少写判空。
func (c *Config) MaxAttachmentBytes() int64 {
	if c == nil {
		return int64(DefaultMaxAttachmentMB) << 20
	}
	return int64(c.intOr(c.MaxAttachmentMB, DefaultMaxAttachmentMB)) << 20
}

// Timeout 是单次上游请求超时；nil 接收者返回默认 30s。
func (c *Config) Timeout() time.Duration {
	if c == nil {
		return DefaultRequestTimeoutSec * time.Second
	}
	return time.Duration(c.intOr(c.RequestTimeoutSec, DefaultRequestTimeoutSec)) * time.Second
}

func (c *Config) intOr(v, def int) int {
	if v <= 0 {
		return def
	}
	return v
}

// IsBlockedExt 判断文件名后缀是否命中黑名单（大小写与前导点都忽略）。
// 只看最后一个后缀：report.exe.zip 的 zip 不在黑名单时不算命中，交由上层再判断。
func (c *Config) IsBlockedExt(name string) bool {
	ext := strings.ToLower(strings.TrimPrefix(extOf(name), "."))
	if ext == "" {
		return false
	}
	for _, b := range c.blocked() {
		if b == ext {
			return true
		}
	}
	return false
}

func (c *Config) blocked() []string {
	if c == nil {
		return splitExts(DefaultBlockedExtensions)
	}
	return c.BlockedExtensions
}

func extOf(name string) string {
	name = strings.ReplaceAll(name, "\\", "/")
	if i := strings.LastIndex(name, "/"); i >= 0 {
		name = name[i+1:]
	}
	if i := strings.LastIndex(name, "."); i >= 0 && i < len(name)-1 {
		return name[i+1:]
	}
	return ""
}

func splitExts(s string) []string {
	var out []string
	seen := map[string]bool{}
	for _, p := range strings.Split(s, ",") {
		p = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(p, ".")))
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
	}
	return out
}

// Load 读取配置：环境变量（部署级）+ sys_config（运行期可调项）。
//
// db 为 nil，或 sys_config 读失败（表还没建、权限问题）时，返回带默认值的可用配置并把错误
// 一并返回，调用方可以「记一条 warning 后继续用默认值」，而不是让服务起不来。
// 返回的 Config 永远非 nil。
func Load(db *gorm.DB) (*Config, error) {
	cfg := Defaults()
	cfg.adminKey = strings.TrimSpace(os.Getenv(EnvAdminKey))
	cfg.adminUser = strings.TrimSpace(os.Getenv(EnvAdminUser))
	cfg.adminPass = strings.TrimSpace(os.Getenv(EnvAdminPassword))
	cfg.URL = strings.TrimRight(strings.TrimSpace(os.Getenv(EnvURL)), "/")
	cfg.ServerIP = strings.TrimSpace(os.Getenv(EnvServerIP))
	if db == nil {
		return cfg, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var rows []struct {
		ConfigKey   string `gorm:"column:config_key"`
		ConfigValue string `gorm:"column:config_value"`
	}
	err := db.WithContext(ctx).Table("sys_config").
		Select("config_key", "config_value").
		Where("config_key IN ?", []string{KeyMaxAttachmentMB, KeyBlockedExtensions, KeyRequestTimeoutSec}).
		Scan(&rows).Error
	if err != nil {
		// 表不可用也要给出可预期的默认值。
		return cfg, err
	}
	for _, r := range rows {
		v := strings.TrimSpace(r.ConfigValue)
		switch strings.ToLower(strings.TrimSpace(r.ConfigKey)) {
		case KeyMaxAttachmentMB:
			if n, e := strconv.Atoi(v); e == nil && n > 0 {
				cfg.MaxAttachmentMB = n
			}
		case KeyBlockedExtensions:
			if list := splitExts(v); len(list) > 0 {
				cfg.BlockedExtensions = list
			}
		case KeyRequestTimeoutSec:
			if n, e := strconv.Atoi(v); e == nil && n > 0 {
				cfg.RequestTimeoutSec = n
			}
		}
	}
	return cfg, nil
}

// Defaults 返回只含默认值的配置（不读环境变量也不读库，测试用）。
func Defaults() *Config {
	return &Config{
		MaxAttachmentMB:   DefaultMaxAttachmentMB,
		BlockedExtensions: splitExts(DefaultBlockedExtensions),
		RequestTimeoutSec: DefaultRequestTimeoutSec,
	}
}
