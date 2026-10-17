package core

import (
	"strings"

	"github.com/gin-gonic/gin"

	"nexemail/core/auth"
	"nexemail/core/cache"
	"nexemail/core/config"
	"nexemail/core/database"
	"nexemail/core/i18n"
	"nexemail/core/metrics"
	"nexemail/core/middleware"
	"nexemail/core/openapi"
	"nexemail/core/response"
	"nexemail/core/secret"
	"nexemail/core/setup"
	"nexemail/pkg/idgen"
)

// Perm 是普通 Gin 中间件：要求登录并拥有权限点，同时把权限点登记到框架。
func Perm(code string) gin.HandlerFunc {
	auth.RegisterPerm(code)
	return middleware.Perm(code)
}

func (a *App) newEngine() *gin.Engine {
	e := gin.New()
	_ = e.SetTrustedProxies(nil) // ClientIP 取对端地址，不信任转发头
	e.Use(metrics.Middleware(), middleware.Recovery(a.log), middleware.Logger(a.log), middleware.CORS(!a.cfg.IsProduction(), a.cfg.Server.CORSOrigins...), middleware.I18n(i18n.Default()))
	return e
}

// commonRoutes 是两种模式都有的公开路由：/healthz、系统状态、语言清单。
func (a *App) commonRoutes(e *gin.Engine, api *gin.RouterGroup, pingDB func() error) {
	registerHealth(e, pingDB)
	a.registerMetricsRoute(e)
	a.registerShutdown(e)
	api.GET("/system/status", func(c *gin.Context) {
		response.OK(c, gin.H{"initialized": a.initialized.Load()})
	})
	api.GET("/i18n/languages", func(c *gin.Context) {
		response.OK(c, i18n.Default().Languages())
	})
}

// buildSetup 装配“未初始化”模式：只有向导、状态和健康检查，其余 /api 一律 503 NOT_INITIALIZED。
func (a *App) buildSetup(r *setup.Runner) *gin.Engine {
	e := a.newEngine()
	api := e.Group("/api/v1")
	a.commonRoutes(e, api, nil)
	// 向导阶段没有正式缓存，限流计数放一个进程内的 memory cache。
	if sc, err := cache.New(config.Cache{Driver: "memory"}); err == nil {
		a.addCloser(func() { _ = sc.Close() })
		r.Register(api.Group("/setup", middleware.RateLimitRule(sc, a.log, a.cfg.RateLimit, "setup", middleware.ByIP())))
	} else {
		r.Register(api.Group("/setup"))
	}
	serve := staticHandler(a.static)
	e.NoRoute(func(c *gin.Context) {
		if serve(c) {
			return
		}
		if strings.HasPrefix(c.Request.URL.Path, "/api/") {
			response.Fail(c, response.NotInitialized())
			return
		}
		response.Fail(c, response.NotFound("error.not_found"))
	})
	return e
}

// buildFull 装配完整路由：连库、缓存、鉴权，再逐个注册模块。
// 向导路由在这里根本不注册，所以已初始化后 /setup/* 一律 404。
func (a *App) buildFull() (*gin.Engine, error) {
	cfg := a.cfg
	if err := idgen.Init(int64(cfg.Database.NodeID)); err != nil {
		return nil, err
	}
	db, err := database.Open(cfg.Database)
	if err != nil {
		return nil, err
	}
	a.addCloser(func() { _ = database.Close(db) })
	if err := a.prepareData(db); err != nil { // 迁移 + 补种出厂数据，升级后重启即可用
		return nil, err
	}
	ch, err := cache.New(cfg.Cache)
	if err != nil {
		return nil, err
	}
	a.addCloser(func() { _ = ch.Close() })
	ch = metrics.WrapCache(ch) // 命中 / 错误计数；仍实现 cache.Counter
	a.registerMetricSources(db)
	if err := secret.InitDefault(cfg.DataDir); err != nil { // 静态加密主密钥：NEXADMIN_SECRET_KEY 或 data/secret.key
		return nil, err
	}
	svc, err := auth.NewService(cfg, ch)
	if err != nil {
		return nil, err
	}
	if a.provider != nil {
		svc.SetProvider(a.provider)
	}
	auth.SetDefault(svc)

	resolver := a.resolver
	if resolver == nil {
		resolver = middleware.DefaultTenantResolver(a.lookup)
	}

	e := a.newEngine()
	api := e.Group("/api/v1")
	api.Use(middleware.ParseToken(svc), openapi.Authenticate(openapi.Options{
		Store: openapi.GormStore{DB: db}, Cache: ch, Log: a.log,
		Limiter: middleware.NewLimiter(ch, a.log, "openapi-sign", cfg.RateLimit.Rule("openapi_sign").Limit, cfg.RateLimit.Rule("openapi_sign").Window),
	}), middleware.Tenant(resolver))
	a.commonRoutes(e, api, func() error {
		sqlDB, err := db.DB()
		if err != nil {
			return err
		}
		return sqlDB.Ping()
	})

	h := &auth.Handler{Svc: svc, Cfg: cfg}
	rl := func(rule string, key middleware.KeyFunc) gin.HandlerFunc {
		return middleware.RateLimitRule(ch, a.log, cfg.RateLimit, rule, key)
	}
	api.POST("/auth/login", rl("login", middleware.ByIPAndPath()), h.Login)
	api.GET("/auth/captcha", rl("captcha", middleware.ByIPAndPath()), h.Captcha)
	api.POST("/auth/refresh", h.Refresh)
	api.GET("/auth/methods", h.Methods)
	api.POST("/auth/logout", middleware.RequireLogin(), h.Logout)
	api.GET("/auth/me", middleware.RequireLogin(), h.Me)

	deps := &Deps{
		Config: cfg, DB: db, Cache: ch, Auth: svc, Log: a.log,
		Public: api,
		Admin:  api.Group("/admin", middleware.RequireSuper(), middleware.SkipTenant()),
	}
	deps.OnClose = a.addCloser
	protected := api.Group("", middleware.RequireLogin())
	mods, err := a.activeModules()
	if err != nil {
		return nil, err
	}
	for _, m := range mods {
		m.Register(protected, deps)
	}

	serve := staticHandler(a.static)
	e.NoRoute(func(c *gin.Context) {
		if serve(c) {
			return
		}
		response.Fail(c, response.NotFound("error.not_found"))
	})
	return e, nil
}
