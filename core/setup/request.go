package setup

import (
	"bytes"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"nexemail/core/config"
	"nexemail/core/database"
)

// flexInt 同时接受 3306 和 "3306"（前端表单里端口是字符串）。
type flexInt int

func (f *flexInt) UnmarshalJSON(b []byte) error {
	n, err := strconv.Atoi(strings.Trim(strings.TrimSpace(string(b)), `"`))
	if err != nil {
		return fmt.Errorf("invalid number %s", b)
	}
	*f = flexInt(n)
	return nil
}

type dbReq struct {
	Type       string  `json:"type"` // mysql | mariadb | postgresql
	Host       string  `json:"host"`
	Port       flexInt `json:"port"`
	Username   string  `json:"username"`
	Password   string  `json:"password"`
	Database   string  `json:"database"`
	AutoCreate bool    `json:"autoCreate"`
}

type cacheReq struct {
	Type     string `json:"type"` // memory | valkey
	Addr     string `json:"addr"`
	Password string `json:"password"`
}

type adminReq struct {
	Username string `json:"username"`
	Password string `json:"password"`
	SiteName string `json:"siteName"`
	Language string `json:"language"`
	Timezone string `json:"timezone"`
}

type aiReq struct {
	AIEnabled bool   `json:"aiEnabled"`
	AIBaseURL string `json:"aiBaseUrl"`
	AIAPIKey  string `json:"aiApiKey"`
	AIModel   string `json:"aiModel"`
}

type executeReq struct {
	DB       dbReq    `json:"db"`
	Cache    cacheReq `json:"cache"`
	Admin    adminReq `json:"admin"`
	Optional aiReq    `json:"optional"` // 文件存储(S3)等其余可选项暂不持久化
}

var (
	identRe    = regexp.MustCompile(`^[A-Za-z0-9_]{1,64}$`)
	usernameRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{2,31}$`)
)

// configType 保留 mariadb 与 mysql 的区别，postgresql 写成 postgres。
func configType(raw string) string {
	if raw == "postgresql" {
		return "postgres"
	}
	return raw
}

func (d dbReq) toConfig(nodeID int) (config.Database, error) {
	if _, err := database.Normalize(d.Type); err != nil {
		return config.Database{}, err
	}
	if d.Host == "" || d.Username == "" || d.Port < 1 || d.Port > 65535 {
		return config.Database{}, fmt.Errorf("host, port and username are required")
	}
	if !identRe.MatchString(d.Database) {
		return config.Database{}, fmt.Errorf("invalid database name (letters, digits, underscore only)")
	}
	return config.Database{Type: configType(d.Type), Host: d.Host, Port: int(d.Port), User: d.Username, Password: d.Password, Name: d.Database, NodeID: nodeID}, nil
}

func (c cacheReq) toConfig() config.Cache {
	if c.Type == "valkey" || c.Type == "redis" {
		return config.Cache{Driver: "redis", Addr: c.Addr, Password: c.Password}
	}
	return config.Cache{Driver: "memory"}
}

// redact 从错误文本里抹掉密码，密码和令牌不进日志也不回显。
func redact(s, secret string) string {
	if secret == "" {
		return s
	}
	return strings.ReplaceAll(s, secret, "***")
}

// passwordStrong：长度 >= 8，且小写、大写、数字、符号至少 3 类（与前端 passwordScore 一致）。
func passwordStrong(pw string) bool {
	if len(pw) < 8 {
		return false
	}
	classes := 0
	for _, re := range []*regexp.Regexp{regexp.MustCompile(`[a-z]`), regexp.MustCompile(`[A-Z]`), regexp.MustCompile(`\d`), regexp.MustCompile(`[^A-Za-z0-9]`)} {
		if re.MatchString(pw) {
			classes++
		}
	}
	return classes >= 3
}

// validate 校验整个请求；返回的错误会原样展示在向导里（不含密码）。
func (r *Runner) validate(req *executeReq) (config.Database, error) {
	dbCfg, err := req.DB.toConfig(r.Cfg.Database.NodeID)
	if err != nil {
		return dbCfg, err
	}
	if req.Cache.toConfig().Driver == "redis" && req.Cache.Addr == "" {
		return dbCfg, fmt.Errorf("cache address is required")
	}
	a := req.Admin
	if !usernameRe.MatchString(a.Username) {
		return dbCfg, fmt.Errorf("invalid admin username")
	}
	if !passwordStrong(a.Password) {
		return dbCfg, fmt.Errorf("admin password is too weak")
	}
	if strings.TrimSpace(a.SiteName) == "" {
		return dbCfg, fmt.Errorf("site name is required")
	}
	if _, err := time.LoadLocation(a.Timezone); err != nil {
		return dbCfg, fmt.Errorf("invalid timezone %q", a.Timezone)
	}
	for _, l := range r.Cfg.Languages {
		if l.Code == a.Language {
			return dbCfg, nil
		}
	}
	return dbCfg, fmt.Errorf("unknown language %q", a.Language)
}

// overlay 生成要写入 config/config.yaml 的覆盖项。
func (r *Runner) overlay(req *executeReq, dbCfg config.Database) map[string]any {
	langs := make([]map[string]any, 0, len(r.Cfg.Languages))
	for _, l := range r.Cfg.Languages {
		m := map[string]any{"code": l.Code, "name": l.Name, "dir": l.Dir}
		if l.Code == req.Admin.Language {
			m["default"] = true
		}
		langs = append(langs, m)
	}
	cc := req.Cache.toConfig()
	out := map[string]any{
		"app":       map[string]any{"name": strings.TrimSpace(req.Admin.SiteName), "timezone": req.Admin.Timezone},
		"database":  map[string]any{"type": dbCfg.Type, "host": dbCfg.Host, "port": dbCfg.Port, "user": dbCfg.User, "password": dbCfg.Password, "name": dbCfg.Name},
		"cache":     map[string]any{"driver": cc.Driver, "addr": cc.Addr, "password": cc.Password},
		"languages": langs,
	}
	if req.Optional.AIEnabled {
		out["ai"] = map[string]any{"base_url": req.Optional.AIBaseURL, "api_key": req.Optional.AIAPIKey, "model": req.Optional.AIModel}
	}
	return out
}

func deepMerge(dst, src map[string]any) {
	for k, v := range src {
		sm, sok := v.(map[string]any)
		dm, dok := dst[k].(map[string]any)
		if sok && dok {
			deepMerge(dm, sm)
			continue
		}
		dst[k] = v
	}
}

// writeConfig 把覆盖项合并进 config/config.yaml（权限 0600），返回回滚函数。
func writeConfig(path string, overlay map[string]any) (rollback func(), err error) {
	prev, readErr := os.ReadFile(path)
	existed := readErr == nil
	if readErr != nil && !os.IsNotExist(readErr) {
		return nil, readErr
	}
	cur := map[string]any{}
	if existed {
		if err := yaml.Unmarshal(prev, &cur); err != nil {
			return nil, fmt.Errorf("existing %s is not valid yaml: %w", path, err)
		}
	}
	deepMerge(cur, overlay)
	var buf bytes.Buffer
	buf.WriteString("# 由初始化向导生成；只写需要覆盖 config/default.yaml 的项。\n")
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(cur); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		return nil, err
	}
	_ = os.Chmod(path, 0o600)
	return func() {
		if existed {
			_ = os.WriteFile(path, prev, 0o600)
		} else {
			_ = os.Remove(path)
		}
	}, nil
}
