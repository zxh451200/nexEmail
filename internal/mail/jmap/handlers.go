package jmap

import (
	"bufio"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"nexemail/core/auth"
	"nexemail/core/response"
)

// 上游响应里允许透传给浏览器的头。其余（含上游自己的鉴权/内部头）一律不带出。
var passthroughHeaders = []string{"Content-Type", "Content-Disposition", "Content-Length"}

// Handler 把 Proxy 接到 Gin 上，并在每个入口做「当前登录用户 → accountId」的归属校验。
type Handler struct {
	px  *Proxy
	log *zap.Logger
}

func NewHandler(px *Proxy, log *zap.Logger) *Handler { return &Handler{px: px, log: log} }

// claims 取当前登录用户；未登录直接 401。
func (h *Handler) claims(c *gin.Context) (*auth.Claims, bool) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return nil, false
	}
	return cl, true
}

// resolveOne 校验单个 accountId 归属并取出凭据。
// 失败一律归到同一个错误（不区分「不存在 / 不属于你 / 已停用 / 未开通」），避免这里变成账号存在性探测器。
func (h *Handler) resolveOne(c *gin.Context, userID int64, accountID string) (string, bool) {
	if accountID == "" {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return "", false
	}
	cred, err := h.px.res.CredentialFor(c.Request.Context(), userID, accountID)
	if err != nil {
		if err == ErrNotConfigured || err == ErrUpstream {
			h.log.Warn("mail: upstream unavailable", zap.String("account", accountID))
			response.Fail(c, response.Unavailable("error.unavailable"))
			return "", false
		}
		// 台账自己读不出来（DB 故障）不是「没权限」：报 403 会把排错方向整个带偏。
		var re *response.Error
		if errors.As(err, &re) && re.Code >= 500 {
			h.log.Warn("mail: credential lookup failed", zap.String("account", accountID), zap.Error(err))
			response.Fail(c, response.Unavailable("error.unavailable"))
			return "", false
		}
		// 归属不成立、账号停用、凭据不可解密都归到 403，且不区分——避免枚举。
		h.log.Info("mail: credential denied", zap.String("account", accountID), zap.Int64("user", userID))
		response.Fail(c, response.Forbidden("error.forbidden"))
		return "", false
	}
	return cred, true
}

// resolveAll 校验请求涉及的**每一个** accountId，并要求它们落到同一把凭据上。
// 一次 JMAP 批处理只能带一个 Authorization，所以跨多个邮箱的请求在数据面一律拒（一期不做多账号）。
// 只验第一个 id 等于把越权判定外包给上游 ACL，那是不能接受的。
func (h *Handler) resolveAll(c *gin.Context, userID int64, accountIDs []string) (string, bool) {
	cred := ""
	for _, id := range accountIDs {
		got, ok := h.resolveOne(c, userID, id)
		if !ok {
			return "", false
		}
		if cred == "" {
			cred = got
			continue
		}
		if got != cred {
			h.log.Info("mail: cross-account batch refused", zap.Strings("accounts", accountIDs))
			response.Fail(c, response.BadRequest("error.bad_request"))
			return "", false
		}
	}
	return cred, true
}

// Session GET /mail/session?accountId= —— accountId 可省，省略时用该用户的第一个已开通邮箱。
func (h *Handler) Session(c *gin.Context) {
	cl, ok := h.claims(c)
	if !ok {
		return
	}
	accountID := c.Query("accountId")
	if accountID == "" {
		if h.px.pick == nil {
			response.Fail(c, response.BadRequest("error.bad_request"))
			return
		}
		picked, err := h.px.pick.FirstAccountFor(c.Request.Context(), int64(cl.UserID))
		if err != nil || picked == "" {
			h.log.Info("mail: no mailbox for user", zap.Int64("user", int64(cl.UserID)))
			// 「你没绑定邮箱」与「你没权限/查询失败」不是一回事，以前两句都回 error.forbidden，
			// 结果连复核的人都会把它当成权限问题（真实发生：安全复核要去看代码才知道 403 是哪一条）。
			// 前者说的是调用者自己，不泄露任何别人的存在性，可以明说；其余一律保持笼统。
			// 判据只有这两种：picker 明确给 ErrNoMailbox，或者无错却返回空 id。
			// 不能写成 `picked == "" || ...`：越权与数据库失败同样带空 id，那样会把它们都说成「你没邮箱」。
			if errors.Is(err, ErrNoMailbox) || (err == nil && picked == "") {
				response.Fail(c, response.Forbidden("error.no_mailbox_bound"))
				return
			}
			response.Fail(c, response.Forbidden("error.forbidden"))
			return
		}
		accountID = picked
	}
	cred, ok := h.resolveOne(c, int64(cl.UserID), accountID)
	if !ok {
		return
	}
	doc, err := h.px.SessionFor(c.Request.Context(), cred)
	if err != nil {
		h.failUpstream(c, err)
		return
	}
	// 只回这个账号能看到的视图：不改上游文档内容，只改写取址，避免把别人的账号条目顺手带出去。
	response.OK(c, RewriteForBrowser(doc))
}

// Call POST /mail/jmap —— 信封转发，不解析业务语义。
func (h *Handler) Call(c *gin.Context) {
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, h.px.opts.MaxCall+1))
	if err != nil {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	if int64(len(body)) > h.px.opts.MaxCall {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	req, err := ParseRequest(body)
	if err != nil {
		// 管理面方法与推送订阅都回 403 并记 warning：前者是越权尝试，
		// 后者是本项目主动关掉的能力（它会让上游去访问请求里给的 URL）。
		// 错误串里不含请求内容，可以安全落日志。
		if err == ErrAdminMethod || err == ErrPushDisabled {
			h.log.Warn("mail: method through data proxy denied",
				zap.String("reason", err.Error()), zap.Int("bytes", len(body)))
			response.Fail(c, response.Forbidden("error.forbidden"))
			return
		}
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	cl, ok := h.claims(c)
	if !ok {
		return
	}
	cred, ok := h.resolveAll(c, int64(cl.UserID), req.AccountIDs)
	if !ok {
		return
	}
	s, err := h.px.session(c.Request.Context(), cred)
	if err != nil {
		h.failUpstream(c, err)
		return
	}

	up, err := http.NewRequestWithContext(c.Request.Context(), http.MethodPost, s.api, strings.NewReader(string(body)))
	if err != nil {
		response.Fail(c, response.Internal())
		return
	}
	up.Header.Set("Authorization", basicHeader(cred))
	up.Header.Set("Content-Type", "application/json")
	up.Header.Set("Accept", "application/json")

	h.log.Info("mail: jmap call",
		zap.Strings("methods", req.Methods),
		zap.Strings("accounts", req.AccountIDs),
		zap.Int64("bytes", int64(len(body))))

	h.forward(c, up)
}

// Upload POST /mail/blob/:accountId?type=&name= —— 裸 body 流式转发，不经 JSON。
func (h *Handler) Upload(c *gin.Context) {
	cl, ok := h.claims(c)
	if !ok {
		return
	}
	cred, ok := h.resolveOne(c, int64(cl.UserID), c.Param("accountId"))
	if !ok {
		return
	}
	mime := c.Query("type")
	if mime == "" {
		// 与「文件类型被禁」「体积超限」区分开：这三条以前都回 error.bad_request，
		// 用户看到同一句话，既不知道该改文件名还是该压缩附件。
		response.Fail(c, response.BadRequest("error.attachment_type"))
		return
	}
	name := c.Query("name")
	if h.px.opts.Blocked != nil && h.px.opts.Blocked(name) {
		h.log.Info("mail: blocked attachment", zap.String("name", name), zap.String("type", mime))
		response.Fail(c, response.BadRequest("error.attachment_blocked"))
		return
	}
	// 必须有可信的 ContentLength：分块传输时长度未知，LimitReader 只会把包截短而不报错，
	// 等于静默上传半截附件。宁可拒掉，让前端明确失败。
	if c.Request.ContentLength < 0 {
		h.log.Info("mail: attachment length unknown", zap.Int64("contentLength", c.Request.ContentLength),
			zap.String("name", name))
		response.Fail(c, response.BadRequest("error.attachment_unknown_size"))
		return
	}
	if c.Request.ContentLength == 0 {
		response.Fail(c, response.BadRequest("error.attachment_empty"))
		return
	}
	if c.Request.ContentLength > h.px.opts.MaxBlob {
		h.log.Info("mail: attachment size refused",
			zap.Int64("contentLength", c.Request.ContentLength),
			zap.Int64("maxBlob", h.px.opts.MaxBlob),
			zap.String("name", name))
		response.Fail(c, response.BadRequest("error.attachment_too_large"))
		return
	}
	h.log.Info("mail: attachment upload",
		zap.String("name", name), zap.String("type", mime),
		zap.Int64("bytes", c.Request.ContentLength), zap.Int64("user", int64(cl.UserID)))
	s, err := h.px.session(c.Request.Context(), cred)
	if err != nil {
		h.failUpstream(c, err)
		return
	}
	if s.upload == "" {
		response.Fail(c, response.Unavailable("error.unavailable"))
		return
	}
	target := Expand(s.upload, map[string]string{"accountId": c.Param("accountId")})

	up, err := http.NewRequestWithContext(c.Request.Context(), http.MethodPost, target,
		io.LimitReader(c.Request.Body, h.px.opts.MaxBlob+1))
	if err != nil {
		response.Fail(c, response.Internal())
		return
	}
	up.Header.Set("Authorization", basicHeader(cred))
	up.Header.Set("Content-Type", mime)

	h.forward(c, up)
}

// Download GET /mail/blob/:accountId/:blobId?type=&name=
func (h *Handler) Download(c *gin.Context) {
	cl, ok := h.claims(c)
	if !ok {
		return
	}
	cred, ok := h.resolveOne(c, int64(cl.UserID), c.Param("accountId"))
	if !ok {
		return
	}
	s, err := h.px.session(c.Request.Context(), cred)
	if err != nil {
		h.failUpstream(c, err)
		return
	}
	if s.download == "" {
		response.Fail(c, response.Unavailable("error.unavailable"))
		return
	}
	target := Expand(s.download, map[string]string{
		"accountId": c.Param("accountId"),
		"blobId":    c.Param("blobId"),
		"type":      c.DefaultQuery("type", "application/octet-stream"),
		"name":      path.Base(c.DefaultQuery("name", "attachment")),
	})
	up, err := http.NewRequestWithContext(c.Request.Context(), http.MethodGet, target, nil)
	if err != nil {
		response.Fail(c, response.Internal())
		return
	}
	up.Header.Set("Authorization", basicHeader(cred))

	h.forward(c, up)
}

// forward 把上游状态码、少量安全头与响应体原样带回。
//
// 目的主机必须是运维用 NEXADMIN_MAIL_URL 配的那一台：session 文档里的端点由上游自报，
// 不能让它把带凭据的请求引到别处去。
func (h *Handler) forward(c *gin.Context, up *http.Request) {
	if hostOf(up.URL.String()) != hostOf(h.px.base) {
		h.log.Warn("mail: off-host jmap target refused", zap.String("host", hostOf(up.URL.String())))
		response.Fail(c, response.Unavailable("error.unavailable"))
		return
	}
	resp, err := h.px.hc.Do(up)
	if err != nil {
		h.log.Warn("mail: upstream request failed")
		response.Fail(c, response.Unavailable("error.unavailable"))
		return
	}
	defer resp.Body.Close()

	if resp.Body == nil {
		c.Status(resp.StatusCode)
		return
	}
	// 先探一个字节再落状态码：一旦把 200 写出去，后面 body 读失败就只能给客户端
	// 半截响应，而它会把它当成一次正常回包。探不到就直接报 502，别发一个空壳 200。
	br := bufio.NewReader(resp.Body)
	if _, err := br.Peek(1); err != nil {
		h.log.Error("mail: upstream body unreadable before headers", zap.Error(err))
		response.Fail(c, response.Unavailable("error.unavailable"))
		return
	}
	for _, k := range passthroughHeaders {
		if v := resp.Header.Get(k); v != "" {
			c.Header(k, v)
		}
	}
	c.Status(resp.StatusCode)
	if _, err := io.Copy(c.Writer, br); err != nil {
		// 中途断流没法回收已发出的状态码；至少把 Content-Length 透传出去，
		// 让客户端能凭长度不符发现"这不是完整响应"，同时按错误级别留痕。
		h.log.Error("mail: response copy failed mid-stream", zap.Error(err))
	}
}

func (h *Handler) failUpstream(c *gin.Context, err error) {
	switch err {
	case ErrNotConfigured:
		h.log.Warn("mail: NEXADMIN_MAIL_URL is not set")
		response.Fail(c, response.Unavailable("error.unavailable"))
	case ErrUpstream:
		response.Fail(c, response.Unavailable("error.unavailable"))
	default:
		response.Fail(c, response.Internal())
	}
}

// sameHostRedirect 阻止代理把带凭据的请求重定向到别的主机：base URL 由运维用环境变量
// 设定，是唯一可信目的地；跨主机跳转一律当作配置错误处理。
func sameHostRedirect(base string) func(*http.Request, []*http.Request) error {
	want := hostOf(base)
	return func(req *http.Request, via []*http.Request) error {
		if hostOf(req.URL.String()) != want {
			return http.ErrUseLastResponse
		}
		return nil
	}
}

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Host
}
