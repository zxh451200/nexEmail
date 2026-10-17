package config

import (
	"strings"

	"github.com/gin-gonic/gin"

	"nexemail/core/response"
	"nexemail/pkg/idgen"
)

// Handler 是参数与设置页的 HTTP 层。
type Handler struct{ svc *Service }

func pathID(c *gin.Context) (idgen.ID, bool) {
	id, err := idgen.Parse(c.Param("id"))
	if err != nil {
		response.Fail(c, response.BadRequest("error.bad_request").Wrap(err))
		return 0, false
	}
	return id, true
}

func done(c *gin.Context, err error) {
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, nil)
}

// List GET /configs
func (h *Handler) List(c *gin.Context) {
	var q ListQuery
	if !response.BindQuery(c, &q) {
		return
	}
	page, size := response.ParsePage(c)
	list, total, err := h.svc.List(c.Request.Context(), q, page, size)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.Page(c, list, total, page, size)
}

// Get GET /configs/:id
func (h *Handler) Get(c *gin.Context) {
	id, ok := pathID(c)
	if !ok {
		return
	}
	v, err := h.svc.Get(c.Request.Context(), id)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// Create POST /configs
func (h *Handler) Create(c *gin.Context) {
	var in Input
	if !response.BindJSON(c, &in) {
		return
	}
	v, err := h.svc.Create(c.Request.Context(), in)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// Update PUT /configs/:id
func (h *Handler) Update(c *gin.Context) {
	id, ok := pathID(c)
	if !ok {
		return
	}
	var in Input
	if !response.BindJSON(c, &in) {
		return
	}
	v, err := h.svc.Update(c.Request.Context(), id, in)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// DeleteOne DELETE /configs/:id
func (h *Handler) DeleteOne(c *gin.Context) {
	if id, ok := pathID(c); ok {
		done(c, h.svc.Delete(c.Request.Context(), []idgen.ID{id}))
	}
}

// DeleteMany DELETE /configs?ids=1,2
func (h *Handler) DeleteMany(c *gin.Context) {
	var ids []idgen.ID
	for _, s := range strings.Split(c.Query("ids"), ",") {
		if s = strings.TrimSpace(s); s == "" {
			continue
		}
		id, err := idgen.Parse(s)
		if err != nil {
			response.Fail(c, response.BadRequest("error.bad_request").Wrap(err))
			return
		}
		ids = append(ids, id)
	}
	done(c, h.svc.Delete(c.Request.Context(), ids))
}

// GetUpload GET /configs/upload 与 GET /config/upload（后者供上传组件读取，登录即可）
func (h *Handler) GetUpload(c *gin.Context) {
	v, err := h.svc.Upload(c.Request.Context())
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// SaveUpload PUT /configs/upload
func (h *Handler) SaveUpload(c *gin.Context) {
	var in UploadSettings
	if !response.BindJSON(c, &in) {
		return
	}
	v, err := h.svc.SaveUpload(c.Request.Context(), in)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// UploadTypes GET /configs/upload-types
func (h *Handler) UploadTypes(c *gin.Context) { response.OK(c, uploadTypeOptions) }

// RefreshCache POST /configs/refresh-cache：参数每次直接读库，没有进程内缓存，所以这里无事可做。
func (h *Handler) RefreshCache(c *gin.Context) { response.OK(c, nil) }

// ---- 设置页 ----

// Settings GET /settings
func (h *Handler) Settings(c *gin.Context) {
	v, err := h.svc.AllSettings(c.Request.Context())
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// PublicSettings GET /settings/public（匿名）
func (h *Handler) PublicSettings(c *gin.Context) {
	v, err := h.svc.Public(c.Request.Context())
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// SaveSection PUT /settings/:section
func (h *Handler) SaveSection(c *gin.Context) {
	var body map[string]any
	if !response.BindJSON(c, &body) {
		return
	}
	v, err := h.svc.SaveSection(c.Request.Context(), c.Param("section"), body)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}

// TestSection POST /settings/:section/test
func (h *Handler) TestSection(c *gin.Context) {
	var body map[string]any
	if !response.BindJSON(c, &body) {
		return
	}
	v, err := h.svc.TestSection(c.Request.Context(), c.Param("section"), body)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, v)
}
