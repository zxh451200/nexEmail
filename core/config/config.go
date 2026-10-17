// Package config 加载 config/default.yaml（框架默认值）+ config/config.yaml（用户覆盖项）。
package config

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/spf13/viper"

	"nexemail/core/storage"
)

type Config struct {
	App struct {
		Env      string `mapstructure:"env"` // dev | production
		Name     string `mapstructure:"name"`
		Timezone string `mapstructure:"timezone"`
		// AutoMigrate 启动时自动执行待迁移的 SQL（默认 true）。生产环境可设 false：有待执行迁移就拒绝启动，
		// 改由 `nexadmin-server migrate` 手动执行。
		AutoMigrate bool `mapstructure:"auto_migrate"`
	} `mapstructure:"app"`
	Server struct {
		Port int `mapstructure:"port"`
		// CORSOrigins 是允许跨域的 Origin 白名单（精确匹配，不支持通配符）。空 = 同源，生产不输出 CORS 头；
		// 开发环境（app.env=dev）无论是否配置都放行前端开发服务器。
		CORSOrigins []string `mapstructure:"cors_origins"`
	} `mapstructure:"server"`
	Database  Database   `mapstructure:"database"`
	Cache     Cache      `mapstructure:"cache"`
	Languages []Language `mapstructure:"languages"`
	Auth      Auth       `mapstructure:"auth"`
	SMS       struct {
		Provider string `mapstructure:"provider"` // log | webhook | aliyun；空 = 不启用
		Template string `mapstructure:"template"` // 验证码模板标识（阿里云 TemplateCode / webhook 的 template 字段）
		Webhook  struct {
			URL    string `mapstructure:"url"`
			Secret string `mapstructure:"secret"`
		} `mapstructure:"webhook"`
		Aliyun struct {
			AccessKeyID     string `mapstructure:"access_key_id"`
			AccessKeySecret string `mapstructure:"access_key_secret"`
			SignName        string `mapstructure:"sign_name"`
			Endpoint        string `mapstructure:"endpoint"`
		} `mapstructure:"aliyun"`
	} `mapstructure:"sms"`
	Upload struct {
		MaxSizeImageMB int `mapstructure:"max_size_image_mb"`
		MaxSizeVideoMB int `mapstructure:"max_size_video_mb"`
		MaxSizeFileMB  int `mapstructure:"max_size_file_mb"`
	} `mapstructure:"upload"`
	// Storage 是文件存储：driver local（默认，data/uploads）或 s3（S3 兼容）；s3.* 字符串支持 ${ENV}。
	Storage storage.Config `mapstructure:"storage"`
	Message struct {
		RetentionDays int `mapstructure:"retention_days"`
	} `mapstructure:"message"`
	// Job 是异步任务运行器（core/job）：并发 worker 数、结果文件保留天数、每用户进行中任务上限；0 = 用默认值。
	Job struct {
		Workers    int `mapstructure:"workers"`
		KeepDays   int `mapstructure:"keep_days"`
		MaxPerUser int `mapstructure:"max_per_user"`
	} `mapstructure:"job"`
	// Export 是导出行为：匹配行数不超过 sync_limit 时同步直出，超过则前端改走导出中心的异步任务；0 = 默认 5000。
	Export struct {
		SyncLimit int `mapstructure:"sync_limit"`
	} `mapstructure:"export"`
	Setup struct {
		AllowRemote bool `mapstructure:"allow_remote"`
	} `mapstructure:"setup"`
	AI struct {
		BaseURL string `mapstructure:"base_url"`
		APIKey  string `mapstructure:"api_key"`
		Model   string `mapstructure:"model"`
	} `mapstructure:"ai"`
	DisabledModules []string  `mapstructure:"disabled_modules"`
	RateLimit       RateLimit `mapstructure:"ratelimit"`
	// Backup 是数据库备份（modules/system/backup）：目录、保留策略、每天定时。后三项只是初始值，
	// 页面上保存后以数据库里的设置为准（多实例共享）。
	Backup Backup `mapstructure:"backup"`
	// Metrics 是 /metrics（Prometheus 文本格式）：enabled 默认 true 但仅回环地址可访问；配置 token 后必须带 Bearer。
	Metrics struct {
		Enabled bool   `mapstructure:"enabled"`
		Token   string `mapstructure:"token"`
	} `mapstructure:"metrics"`

	// 以下由 Load 填充，不来自 yaml。
	DefaultConfigPath string `mapstructure:"-"`
	UserConfigPath    string `mapstructure:"-"`
	DataDir           string `mapstructure:"-"`
	LocalesDir        string `mapstructure:"-"`
}

type Database struct {
	Type     string `mapstructure:"type"` // mysql | mariadb | postgres
	Host     string `mapstructure:"host"`
	Port     int    `mapstructure:"port"`
	User     string `mapstructure:"user"`
	Password string `mapstructure:"password"`
	Name     string `mapstructure:"name"`
	NodeID   int    `mapstructure:"node_id"` // 雪花 ID 节点号 0-1023
}

// Backup 是 backup.* 配置。
type Backup struct {
	Dir       string `mapstructure:"dir"`        // 备份目录，默认 ./backup（权限 0700）
	KeepDays  int    `mapstructure:"keep_days"`  // 保留天数，0 = 不按天清理
	KeepCount int    `mapstructure:"keep_count"` // 保留份数，0 = 不按份数清理
	Schedule  string `mapstructure:"schedule"`   // 每天固定时刻 "HH:MM"，空 = 关闭定时
}

// ValidSchedule 判断定时是否合法：空串或 24 小时制 "HH:MM"。
func ValidSchedule(s string) bool {
	if s == "" {
		return true
	}
	t, err := time.Parse("15:04", s)
	return err == nil && t.Format("15:04") == s
}

type Cache struct {
	Driver   string `mapstructure:"driver"` // memory | redis
	Addr     string `mapstructure:"addr"`
	Password string `mapstructure:"password"`
}

// Rule 是一条固定窗口限流规则：Window 内最多 Limit 次；Limit <= 0 表示这条规则不限流。
type Rule struct {
	Limit  int           `mapstructure:"limit"`
	Window time.Duration `mapstructure:"window"`
}

// RateLimit 是 ratelimit.* 配置。计数存放在 cache（redis 时多实例共享，memory 时仅本进程）。
type RateLimit struct {
	Enabled bool `mapstructure:"enabled"` // 总开关；false 时所有规则放行
	Login   Rule `mapstructure:"login"`   // 登录
	Captcha Rule `mapstructure:"captcha"` // 图形验证码
	SMSCode Rule `mapstructure:"sms_code"`
	Token   Rule `mapstructure:"token"` // /oauth/token 失败次数
	Setup   Rule `mapstructure:"setup"` // 初始化向导
	Upload  Rule `mapstructure:"upload"`
	AI      Rule `mapstructure:"ai"`

	PATCreate   Rule `mapstructure:"pat_create"`   // 创建个人访问令牌（按用户）
	OpenAPISign Rule `mapstructure:"openapi_sign"` // 开放平台令牌/签名校验失败次数（按 IP）
	ClientError Rule `mapstructure:"client_error"` // 前端错误上报（按 IP）
}

// Rule 按名字取规则（login/captcha/sms_code/token/setup/upload/ai）；未知名字或总开关关闭时返回零值（不限流）。
func (r RateLimit) Rule(name string) Rule {
	if !r.Enabled {
		return Rule{}
	}
	switch name {
	case "login":
		return r.Login
	case "captcha":
		return r.Captcha
	case "sms_code":
		return r.SMSCode
	case "token":
		return r.Token
	case "setup":
		return r.Setup
	case "upload":
		return r.Upload
	case "ai":
		return r.AI
	case "pat_create":
		return r.PATCreate
	case "openapi_sign":
		return r.OpenAPISign
	case "client_error":
		return r.ClientError
	}
	return Rule{}
}

type Language struct {
	Code    string `mapstructure:"code" json:"code"`
	Name    string `mapstructure:"name" json:"name"`
	Dir     string `mapstructure:"dir" json:"dir"`
	Default bool   `mapstructure:"default" json:"default,omitempty"`
}

type Auth struct {
	Methods    []string       `mapstructure:"methods"`
	Providers  map[string]any `mapstructure:"providers"`
	Proxy      string         `mapstructure:"proxy"`
	JWTSecret  string         `mapstructure:"jwt_secret"` // 空 = 自动生成并保存到 data/jwt.secret
	AccessTTL  time.Duration  `mapstructure:"access_ttl"`
	RefreshTTL time.Duration  `mapstructure:"refresh_ttl"`
}

// DefaultLanguage 返回默认语言码。
func (c *Config) DefaultLanguage() string {
	for _, l := range c.Languages {
		if l.Default {
			return l.Code
		}
	}
	return c.Languages[0].Code
}

// IsProduction 是否生产环境。
func (c *Config) IsProduction() bool { return c.App.Env == "production" }

// Load 读取框架默认值，再合并用户配置（文件不存在则忽略），环境变量 NEXADMIN_* 优先级最高。
func Load(defaultPath, userPath string) (*Config, error) {
	v := viper.New()
	v.SetConfigType("yaml")
	v.SetConfigFile(defaultPath)
	if err := v.ReadInConfig(); err != nil {
		return nil, fmt.Errorf("config: read %s: %w", defaultPath, err)
	}
	if _, err := os.Stat(userPath); err == nil {
		v.SetConfigFile(userPath)
		if err := v.MergeInConfig(); err != nil {
			return nil, fmt.Errorf("config: merge %s: %w", userPath, err)
		}
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("config: stat %s: %w", userPath, err)
	}
	v.SetEnvPrefix("NEXADMIN")
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()

	var cfg Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, fmt.Errorf("config: decode: %w", err)
	}
	cfg.DefaultConfigPath = defaultPath
	cfg.UserConfigPath = userPath
	cfg.DataDir = "data"
	cfg.LocalesDir = "config/locales"
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func (c *Config) validate() error {
	switch c.App.Env {
	case "dev", "production":
	default:
		return fmt.Errorf("config: app.env must be dev or production, got %q", c.App.Env)
	}
	if c.Server.Port < 1 || c.Server.Port > 65535 {
		return fmt.Errorf("config: server.port %d out of range", c.Server.Port)
	}
	switch c.Database.Type {
	case "mysql", "mariadb", "postgres":
	default:
		return fmt.Errorf("config: database.type must be mysql, mariadb or postgres, got %q", c.Database.Type)
	}
	if c.Database.NodeID < 0 || c.Database.NodeID > 1023 {
		return fmt.Errorf("config: database.node_id %d out of range 0-1023", c.Database.NodeID)
	}
	switch c.Cache.Driver {
	case "memory":
	case "redis":
		if c.Cache.Addr == "" {
			return fmt.Errorf("config: cache.addr is required when cache.driver is redis")
		}
	default:
		return fmt.Errorf("config: cache.driver must be memory or redis, got %q", c.Cache.Driver)
	}
	if len(c.Languages) == 0 {
		return fmt.Errorf("config: languages must not be empty")
	}
	if c.Auth.AccessTTL <= 0 || c.Auth.RefreshTTL <= 0 {
		return fmt.Errorf("config: auth.access_ttl and auth.refresh_ttl must be positive")
	}
	if err := c.Storage.Validate(); err != nil {
		return err
	}
	if !ValidSchedule(c.Backup.Schedule) {
		return fmt.Errorf("config: backup.schedule must be empty or HH:MM, got %q", c.Backup.Schedule)
	}
	if c.Backup.KeepDays < 0 || c.Backup.KeepCount < 0 {
		return fmt.Errorf("config: backup.keep_days and backup.keep_count must not be negative")
	}
	return nil
}
