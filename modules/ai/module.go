// Package ai 是 AI 网关的 HTTP 层：GET /ai/status、POST /ai/filter、POST /ai/translate。
// 模型调用、限流、校验都在 core/ai；这里只做路由、鉴权、配置读取与错误映射。
package ai

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"nexemail/core"
	coreai "nexemail/core/ai"
	"nexemail/core/auth"
	"nexemail/core/config"
	"nexemail/core/middleware"
	"nexemail/core/response"
	tn "nexemail/core/tenant"
)

func init() { core.RegisterBuiltin(module{}) }

type module struct{}

func (module) Name() string { return "ai" }

// Register 注册 /ai/*。登录即可调用；筛选额外要求对应页面的列表权限，AI 不放大权限。
// TODO: 公告 / 文案写作辅助（POST /ai/write）前端暂无入口，M2 再加。
func (module) Register(r *gin.RouterGroup, d *core.Deps) {
	loc, err := time.LoadLocation(d.Config.App.Timezone)
	if err != nil {
		loc = time.UTC
	}
	gw := coreai.NewGateway(loader(d.DB, d.Config), d.Log, loc)
	h := &handler{gw: gw}
	g := r.Group("/ai")
	lim := middleware.RateLimitRule(d.Cache, d.Log, d.Config.RateLimit, "ai", middleware.ByUser())
	g.GET("/status", h.status)
	g.POST("/filter", lim, h.filter)
	g.POST("/translate", lim, h.translate)
}

// loader 读取 AI 配置：设置页保存在 sys_setting(section=ai)；没有保存过时回落到向导写入 config.yaml 的 ai.*。
func loader(db *gorm.DB, cfg *config.Config) func(ctx context.Context) (coreai.Config, error) {
	return func(ctx context.Context) (coreai.Config, error) {
		fb := coreai.Config{BaseURL: cfg.AI.BaseURL, APIKey: cfg.AI.APIKey, Model: cfg.AI.Model}
		var rows []string
		err := db.WithContext(tn.Skip(ctx)).Table("sys_setting").Where("section = ?", "ai").Limit(1).Pluck("content", &rows).Error
		if err != nil {
			return coreai.Config{}, err
		}
		if len(rows) == 0 {
			return coreai.FromSettings(nil, fb), nil
		}
		var m map[string]any
		if json.Unmarshal([]byte(rows[0]), &m) != nil {
			return coreai.FromSettings(nil, fb), nil // 内容损坏：按未保存处理
		}
		return coreai.FromSettings(m, fb), nil
	}
}

type handler struct {
	gw *coreai.Gateway
}

// scopePerm 是各筛选页面对应的列表权限。
var scopePerm = map[string]string{"user": "user:list", "notice": "notice:list", "operLog": "operLog:list"}

func (h *handler) status(c *gin.Context) {
	// 前端据 enabled 隐藏入口，所以未启用也返回 200 + enabled=false；其余接口未启用时返回 AI_DISABLED。
	response.OK(c, h.gw.Status(c.Request.Context()))
}

func (h *handler) filter(c *gin.Context) {
	var req struct {
		Scope string `json:"scope"`
		Text  string `json:"text"`
	}
	if !bind(c, &req) {
		return
	}
	if perm, ok := scopePerm[req.Scope]; ok && !allowed(c, perm) {
		response.Fail(c, response.Forbidden("error.forbidden"))
		return
	}
	res, err := h.gw.Filter(c.Request.Context(), caller(c), req.Scope, req.Text)
	if err != nil {
		fail(c, err)
		return
	}
	response.OK(c, res)
}

func (h *handler) translate(c *gin.Context) {
	var req struct {
		Text   string   `json:"text"`
		Texts  []string `json:"texts"` // 批量；与 text 二选一
		From   string   `json:"from"`
		To     string   `json:"to"`
		Format string   `json:"format"`
	}
	if !bind(c, &req) {
		return
	}
	if req.Format == "" {
		req.Format = "text"
	}
	batch := len(req.Texts) > 0
	texts := req.Texts
	if !batch {
		texts = []string{req.Text}
	}
	out, err := h.gw.Translate(c.Request.Context(), caller(c), coreai.TranslateRequest{Texts: texts, From: req.From, To: req.To, Format: req.Format})
	if err != nil {
		fail(c, err)
		return
	}
	if batch {
		response.OK(c, gin.H{"texts": out})
		return
	}
	response.OK(c, gin.H{"text": out[0]})
}

// bind 限制请求体大小后解析 JSON。
func bind(c *gin.Context, v any) bool {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 256<<10)
	return response.BindJSON(c, v)
}

func caller(c *gin.Context) coreai.Caller {
	cl := auth.ClaimsFrom(c)
	if cl == nil {
		return coreai.Caller{}
	}
	return coreai.Caller{UserID: strconv.FormatInt(int64(cl.UserID), 10), TenantID: strconv.FormatInt(int64(cl.TenantID), 10)}
}

// allowed 判断当前用户是否拥有权限点；超管直通。
func allowed(c *gin.Context, perm string) bool {
	cl := auth.ClaimsFrom(c)
	if cl == nil {
		return false
	}
	if cl.Super {
		return true
	}
	svc := auth.Default()
	if svc == nil || svc.Provider() == nil {
		return false
	}
	u, err := svc.Profile(c.Request.Context(), cl)
	return err == nil && auth.HasPerm(u.Perms, perm)
}

// fail 把网关错误映射成统一响应；上游细节不外泄（Wrap 的错误只进日志，且已不含响应体）。
func fail(c *gin.Context, err error) {
	var e *response.Error
	switch {
	case errors.Is(err, coreai.ErrDisabled):
		e = response.New(http.StatusServiceUnavailable, "error.ai_disabled").WithMsg("AI is not enabled")
		e.Reason = "AI_DISABLED"
	case errors.Is(err, coreai.ErrRateLimited):
		c.Header("Retry-After", "60")
		e = response.New(http.StatusTooManyRequests, "error.ai_rate_limited").WithMsg("Too many AI requests, please try again later")
	case errors.Is(err, coreai.ErrInputTooLong):
		e = response.BadRequest("error.bad_request").WithMsg("Input is too long")
	case errors.Is(err, coreai.ErrBadInput):
		e = response.BadRequest("error.bad_request")
	case errors.Is(err, coreai.ErrTimeout):
		e = response.New(http.StatusGatewayTimeout, "error.ai_timeout").WithMsg("AI service timed out, please try again")
	case errors.Is(err, coreai.ErrBadOutput):
		e = response.New(http.StatusBadGateway, "error.ai_bad_output").WithMsg("AI returned an unusable result, please try again")
	case errors.Is(err, coreai.ErrUpstream):
		e = response.New(http.StatusBadGateway, "error.ai_unavailable").WithMsg("AI service is temporarily unavailable")
	default:
		response.Fail(c, err) // 配置读取失败等：500，细节只进日志
		return
	}
	response.Fail(c, e.Wrap(err))
}
