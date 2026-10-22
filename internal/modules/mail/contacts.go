package mail

// 本租户/用户的通讯录台账。
// 刻意不复用 Stalwart 的 JMAP Contacts：实测该版本 ContactCard/get 读不回 emails/phones，
// 所以企业通讯录落在本地库，只供本系统补全与维护；不改 Rust 邮件服务器。

import (
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"nexemail/core/auth"
	"nexemail/core/database"
	"nexemail/core/response"
	"nexemail/pkg/idgen"
)

type mailContact struct {
	database.TenantModel
	UserID  idgen.ID `gorm:"column:user_id"`
	Name    string   `gorm:"column:name"`
	Email   string   `gorm:"column:email"`
	Phone   string   `gorm:"column:phone"`
	Company string   `gorm:"column:company"`
	Notes   string   `gorm:"column:notes"`
}

func (mailContact) TableName() string { return "mail_contact" }

type contactForm struct {
	Name    string `json:"name"`
	Email   string `json:"email"`
	Phone   string `json:"phone"`
	Company string `json:"company"`
	Notes   string `json:"notes"`
}

type contactView struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Email   string `json:"email"`
	Phone   string `json:"phone"`
	Company string `json:"company"`
	Notes   string `json:"notes"`
}

type contactService struct{ db *gorm.DB }

func newContactService(db *gorm.DB) *contactService { return &contactService{db: db} }

func (s *contactService) List(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	limit, err := strconv.Atoi(c.DefaultQuery("limit", "50"))
	if err != nil || limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	q := s.db.WithContext(c.Request.Context()).Where("user_id = ?", cl.UserID)
	if kw := strings.TrimSpace(c.Query("keyword")); kw != "" {
		like := "%" + kw + "%"
		q = q.Where("name LIKE ? OR email LIKE ? OR company LIKE ?", like, like, like)
	}
	var rows []mailContact
	if err := q.Order("name asc, id asc").Limit(limit).Find(&rows).Error; err != nil {
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	out := make([]contactView, 0, len(rows))
	for i := range rows {
		out = append(out, contactToView(&rows[i]))
	}
	response.OK(c, out)
}

func (s *contactService) Create(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	var f contactForm
	if err := c.ShouldBindJSON(&f); err != nil || !normalizeContact(&f) {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	row := &mailContact{UserID: cl.UserID, Name: f.Name, Email: f.Email, Phone: f.Phone, Company: f.Company, Notes: f.Notes}
	if err := s.db.WithContext(c.Request.Context()).Create(row).Error; err != nil {
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	response.OK(c, contactToView(row))
}

func (s *contactService) Update(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	var f contactForm
	if err := c.ShouldBindJSON(&f); err != nil || !normalizeContact(&f) {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	res := s.db.WithContext(c.Request.Context()).Model(&mailContact{}).
		Where("id = ? AND user_id = ?", id, cl.UserID).
		Updates(map[string]any{"name": f.Name, "email": f.Email, "phone": f.Phone, "company": f.Company, "notes": f.Notes})
	if res.Error != nil {
		response.Fail(c, response.Internal().Wrap(res.Error))
		return
	}
	if res.RowsAffected == 0 {
		// MySQL 的 affected rows 在“值没变”时也是 0；先确认记录还在，不能把 no-op 当 404。
		var n int64
		if err := s.db.WithContext(c.Request.Context()).Model(&mailContact{}).
			Where("id = ? AND user_id = ?", id, cl.UserID).Count(&n).Error; err != nil {
			response.Fail(c, response.Internal().Wrap(err))
			return
		}
		if n == 0 {
			response.Fail(c, response.NotFound("error.not_found"))
			return
		}
	}
	response.OK(c, gin.H{"id": c.Param("id")})
}

func (s *contactService) Delete(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	res := s.db.WithContext(c.Request.Context()).Where("id = ? AND user_id = ?", id, cl.UserID).Delete(&mailContact{})
	if res.Error != nil {
		response.Fail(c, response.Internal().Wrap(res.Error))
		return
	}
	if res.RowsAffected != 1 {
		response.Fail(c, response.NotFound("error.not_found"))
		return
	}
	response.OK(c, gin.H{"id": c.Param("id")})
}

func normalizeContact(f *contactForm) bool {
	f.Name = clipRunes(strings.TrimSpace(f.Name), 120)
	f.Email = clipRunes(strings.TrimSpace(f.Email), 255)
	f.Phone = clipRunes(strings.TrimSpace(f.Phone), 64)
	f.Company = clipRunes(strings.TrimSpace(f.Company), 160)
	f.Notes = clipRunes(strings.TrimSpace(f.Notes), 2000)
	if f.Name == "" && f.Email == "" {
		return false
	}
	if f.Email != "" && (!strings.Contains(f.Email, "@") || strings.HasPrefix(f.Email, "@") || strings.HasSuffix(f.Email, "@")) {
		return false
	}
	return true
}

func contactToView(row *mailContact) contactView {
	return contactView{
		ID:      strconv.FormatInt(int64(row.ID), 10),
		Name:    row.Name,
		Email:   row.Email,
		Phone:   row.Phone,
		Company: row.Company,
		Notes:   row.Notes,
	}
}
