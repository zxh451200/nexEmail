package core

import (
	"bytes"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// WithStatic 提供前端构建产物（根目录含 index.html 的文件系统，通常来自 web.Dist()）。
// 传 nil 等同于不设置：未命中的请求仍返回 JSON 404（开发模式用 vite dev server）。
func WithStatic(fsys fs.FS) Option { return func(a *App) { a.static = fsys } }

const (
	cacheImmutable = "public, max-age=31536000, immutable"
	cacheNoCache   = "no-cache"
	cacheShort     = "public, max-age=3600"
)

// noCacheFiles 是必须每次向服务端校验的根目录文件：
// sw.js 若被长缓存，浏览器永远拿不到新版 Service Worker（站点无法更新）；manifest 与离线页同理需及时生效。
// sw.js 位于站点根，默认作用域即 "/"，无需 Service-Worker-Allowed 头。
var noCacheFiles = map[string]bool{"sw.js": true, "manifest.webmanifest": true, "offline.html": true}

// staticHandler 返回 NoRoute 用的静态资源处理器：
//   - /api/ 下与非 GET/HEAD 请求不处理（返回 false），交给原有 JSON 404 / 503；
//   - /healthz 及其子路径不回退（子路径一律 404，/healthz 本身是注册路由不会走到这里）；
//   - 命中文件直接返回；带扩展名但不存在的资源（如 /assets/x.js）返回 404，避免把 HTML 当 JS 缓存；
//   - 其余路径（/login、/sso/authorize 等前端路由）回退 index.html。
//
// 缓存：assets/ 下是 vite 带 hash 的产物 → immutable；index.html 与其他文件 → no-cache / 短缓存。
func staticHandler(fsys fs.FS) func(c *gin.Context) bool {
	if fsys == nil {
		return func(*gin.Context) bool { return false }
	}
	index, err := fs.ReadFile(fsys, "index.html")
	if err != nil {
		return func(*gin.Context) bool { return false }
	}
	serveIndex := func(c *gin.Context) {
		c.Header("Cache-Control", cacheNoCache)
		c.Data(http.StatusOK, "text/html; charset=utf-8", index)
	}
	return func(c *gin.Context) bool {
		m := c.Request.Method
		if m != http.MethodGet && m != http.MethodHead {
			return false
		}
		p := c.Request.URL.Path
		if p == "/api" || strings.HasPrefix(p, "/api/") || p == "/healthz" || strings.HasPrefix(p, "/healthz/") {
			return false
		}
		name := strings.TrimPrefix(path.Clean("/"+p), "/")
		if name == "" || name == "index.html" {
			serveIndex(c)
			return true
		}
		if st, err := fs.Stat(fsys, name); err == nil && !st.IsDir() {
			raw, err := fs.ReadFile(fsys, name)
			if err != nil {
				return false
			}
			cc := cacheShort
			if strings.HasPrefix(name, "assets/") {
				cc = cacheImmutable
			} else if noCacheFiles[name] {
				cc = cacheNoCache
			}
			if name == "manifest.webmanifest" { // 标准库 mime 表不含该扩展名，显式声明避免被嗅探成 text/plain
				c.Header("Content-Type", "application/manifest+json")
			}
			c.Header("Cache-Control", cc)
			http.ServeContent(c.Writer, c.Request, name, time.Time{}, bytes.NewReader(raw))
			return true
		}
		if path.Ext(name) != "" { // 缺失的静态资源
			return false
		}
		serveIndex(c)
		return true
	}
}
