package mailaccount

import (
	"strings"

	"github.com/gin-gonic/gin"

	"nexemail/core/response"
	logmod "nexemail/modules/log"
	"nexemail/pkg/idgen"
)

// Handler 是 HTTP 层，只做参数解析和响应。
type Handler struct{ svc *Service }

func NewHandler(svc *Service) *Handler { return &Handler{svc: svc} }

func paramID(c *gin.Context) (idgen.ID, bool) {
	id, err := idgen.Parse(c.Param("id"))
	if err != nil || id == 0 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return 0, false
	}
	return id, true
}

func respond(c *gin.Context, data any, err error) {
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, data)
}

// List GET /mailaccounts
func (h *Handler) List(c *gin.Context) {
	page, size := response.ParsePage(c)
	filters := map[string]any{}
	if v := c.Query("userId"); v != "" {
		id, err := idgen.Parse(v)
		if err != nil {
			response.Fail(c, response.BadRequest("error.bad_request"))
			return
		}
		filters["user_id"] = int64(id)
	}
	q := ListQuery{Keyword: strings.TrimSpace(c.Query("keyword")), Filters: filters, Page: page, PageSize: size}
	list, total, err := h.svc.List(c.Request.Context(), q)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.Page(c, list, total, page, size)
}

// Get GET /mailaccounts/:id
func (h *Handler) Get(c *gin.Context) {
	if id, ok := paramID(c); ok {
		v, err := h.svc.Get(c.Request.Context(), id)
		respond(c, v, err)
	}
}

func (h *Handler) save(c *gin.Context, id idgen.ID) {
	var f Form
	if !response.BindJSON(c, &f) {
		return
	}
	v, err := h.svc.Save(c.Request.Context(), id, f)
	respond(c, v, err)
}

// Create POST /mailaccounts
func (h *Handler) Create(c *gin.Context) { h.save(c, 0) }

// Update PUT /mailaccounts/:id
func (h *Handler) Update(c *gin.Context) {
	if id, ok := paramID(c); ok {
		h.save(c, id)
	}
}

// Delete DELETE /mailaccounts/:id
func (h *Handler) Delete(c *gin.Context) {
	if id, ok := paramID(c); ok {
		respond(c, nil, h.svc.Delete(c.Request.Context(), []idgen.ID{id}))
	}
}

func parseIDs(list []string) ([]idgen.ID, bool) {
	var ids []idgen.ID
	for _, s := range list {
		if s = strings.TrimSpace(s); s == "" {
			continue
		}
		id, err := idgen.Parse(s)
		if err != nil {
			return nil, false
		}
		ids = append(ids, id)
	}
	return ids, true
}

// DeleteBatch DELETE /mailaccounts?ids=1,2,3
func (h *Handler) DeleteBatch(c *gin.Context) {
	ids, ok := parseIDs(strings.Split(c.Query("ids"), ","))
	if !ok || len(ids) == 0 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	respond(c, nil, h.svc.Delete(c.Request.Context(), ids))
}

// ---- 开通与口令（写操作都要审计）----

const auditModule = "邮箱账号"

// audit 必须在请求时才取 logmod.Default()：业务模块的 init 早于内置模块，
// 在 Register 里缓存会拿到 nil（写法照 modules/system/backup/handler.go）。
func audit(typ string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if s := logmod.Default(); s != nil {
			s.Middleware(auditModule, typ)(c)
			return
		}
		c.Next()
	}
}

// Provision POST /mailaccounts/:id/provision —— 在 Stalwart 侧开通过这个邮箱。
// 响应里只有账号 id：开通时生成的口令直接加密落库，绝不从这条接口回传。
func (h *Handler) Provision(c *gin.Context) {
	id, ok := paramID(c)
	if !ok {
		return
	}
	err := h.svc.Provision(c.Request.Context(), id)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, gin.H{"accountId": id, "provisioned": true})
}

// ListPasswords GET /mailaccounts/:id/passwords —— 台账，不含明文也不含密文。
func (h *Handler) ListPasswords(c *gin.Context) {
	id, ok := paramID(c)
	if !ok {
		return
	}
	list, err := h.svc.ListPasswords(c.Request.Context(), id)
	respond(c, list, err)
}

// IssuePassword POST /mailaccounts/:id/passwords —— 重置邮箱口令。
// 实测：社区版每个邮箱只有一把凭据，所以这一步是**换掉**而不是**再加一把**。
// 明文只出现在这一次响应里，前端提示用户抄走后不再可见。
func (h *Handler) IssuePassword(c *gin.Context) {
	id, ok := paramID(c)
	if !ok {
		return
	}
	var f PasswordForm
	if !response.BindJSON(c, &f) {
		return
	}
	issued, err := h.svc.IssuePassword(c.Request.Context(), id, f)
	respond(c, issued, err)
}

// RevokePassword DELETE /mailaccounts/:id/passwords/:pid —— 恒 409：
// 社区版没有第二把可单独吊销的凭据，要停止访问走「重置口令」或「停用邮箱」。
func (h *Handler) RevokePassword(c *gin.Context) {
	id, ok := paramID(c)
	if !ok {
		return
	}
	pid, err := idgen.Parse(c.Param("pid"))
	if err != nil || pid == 0 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	respond(c, gin.H{"revoked": true}, h.svc.RevokePassword(c.Request.Context(), id, pid))
}

// ListAliases GET /mailaccounts/:id/aliases
func (h *Handler) ListAliases(c *gin.Context) {
	id, ok := paramID(c)
	if !ok {
		return
	}
	list, err := h.svc.ListAliases(c.Request.Context(), id)
	respond(c, list, err)
}

// AddAlias POST /mailaccounts/:id/aliases —— 先推上游，成功才落台账。
func (h *Handler) AddAlias(c *gin.Context) {
	id, ok := paramID(c)
	if !ok {
		return
	}
	var f AliasForm
	if !response.BindJSON(c, &f) {
		return
	}
	view, err := h.svc.AddAlias(c.Request.Context(), id, f.Alias)
	respond(c, view, err)
}

// DeleteAlias DELETE /mailaccounts/:id/aliases/:aid
func (h *Handler) DeleteAlias(c *gin.Context) {
	id, ok := paramID(c)
	if !ok {
		return
	}
	aid, err := idgen.Parse(c.Param("aid"))
	if err != nil || aid == 0 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	respond(c, gin.H{"deleted": true}, h.svc.DeleteAlias(c.Request.Context(), id, aid))
}
