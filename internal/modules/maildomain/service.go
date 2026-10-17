package maildomain

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/internal/mail/dnscheck"
	"nexemail/pkg/idgen"
)

// Service 是 Maildomain 的业务层：只经 gorm 参数化查询，租户隔离由 TenantModel 自动追加。
type Service struct {
	db  *gorm.DB
	log *zap.Logger
}

func NewService(db *gorm.DB, opts ...Option) *Service {
	s := &Service{db: db, log: zap.NewNop()}
	for _, o := range opts {
		o(s)
	}
	return s
}

// Option 是 NewService 的注入项。
type Option func(*Service)

// WithLogger 注入日志。
func WithLogger(l *zap.Logger) Option {
	return func(s *Service) {
		if l != nil {
			s.log = l
		}
	}
}

func badReq(msg string) error { return response.BadRequest("error.bad_request").WithMsg(msg) }

func ids64(ids []idgen.ID) []int64 {
	out := make([]int64, len(ids))
	for i, v := range ids {
		out[i] = int64(v)
	}
	return out
}

func toView(m *Maildomain) View {
	return View{
		ID:           m.ID,
		Domain:       m.Domain,
		DkimSelector: m.DkimSelector,
		CheckedAt:    m.CheckedAt,
		CheckResult:  m.CheckResult,
		Remark:       m.Remark,
		CreatedAt:    m.CreatedAt,
		UpdatedAt:    m.UpdatedAt,
	}
}

// apply 把请求体写到模型上。
func (f Form) apply(m *Maildomain) error {
	m.Domain = strings.TrimSpace(f.Domain)
	m.DkimSelector = strings.TrimSpace(f.DkimSelector)
	tCheckedAt, err := parseTime(f.CheckedAt)
	if err != nil {
		return badReq("invalid checkedAt")
	}
	m.CheckedAt = tCheckedAt
	m.CheckResult = f.CheckResult
	m.Remark = f.Remark
	return nil
}

func (s *Service) get(ctx context.Context, id idgen.ID) (*Maildomain, error) {
	var m Maildomain
	err := s.db.WithContext(ctx).First(&m, "id = ?", int64(id)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, response.NotFound("error.not_found")
	}
	return &m, err
}

// List 分页列表，支持关键字与筛选；按 id 倒序（新的在前）。
func (s *Service) List(ctx context.Context, q ListQuery) ([]View, int64, error) {
	base := s.db.WithContext(ctx).Model(&Maildomain{})
	if kw := strings.TrimSpace(q.Keyword); kw != "" {
		like := likeArg(kw)
		base = base.Where("(domain LIKE ? OR dkim_selector LIKE ?)", like, like)
	}
	for col, v := range q.Filters {
		base = base.Where(col+" = ?", v)
	}
	base = base.Session(&gorm.Session{})
	var total int64
	if err := base.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []Maildomain
	err := base.Order("id DESC").
		Offset((q.Page - 1) * q.PageSize).Limit(q.PageSize).Find(&rows).Error
	if err != nil {
		return nil, 0, err
	}
	out := make([]View, len(rows))
	for i := range rows {
		out[i] = toView(&rows[i])
	}
	return out, total, nil
}

// Get 返回详情。
func (s *Service) Get(ctx context.Context, id idgen.ID) (*View, error) {
	m, err := s.get(ctx, id)
	if err != nil {
		return nil, err
	}
	v := toView(m)
	return &v, nil
}

// Save 新增（id 为 0）或修改。
func (s *Service) Save(ctx context.Context, id idgen.ID, f Form) (*View, error) {
	var m Maildomain
	if id != 0 {
		cur, err := s.get(ctx, id)
		if err != nil {
			return nil, err
		}
		m = *cur
	}
	if err := f.apply(&m); err != nil {
		return nil, err
	}
	db := s.db.WithContext(ctx)
	if id == 0 {
		if err := db.Create(&m).Error; err != nil {
			return nil, err
		}
	} else if err := db.Save(&m).Error; err != nil {
		return nil, err
	}
	v := toView(&m)
	return &v, nil
}

// Delete 删除（不存在的 ID 忽略）。
func (s *Service) Delete(ctx context.Context, ids []idgen.ID) error {
	return s.db.WithContext(ctx).Where("id IN ?", ids64(ids)).Delete(&Maildomain{}).Error
}

// ---- DNS 体检 ----

// Check 对域名做一次 DNS 体检（MX / SPF / DKIM / DMARC / MTA-STS / TLSRPT / PTR），
// 结果以 JSON 存进 check_result、时间写 checked_at，并把条目原样返回给前端。
// 体检不接触任何凭据，响应里也就不会有任何凭据。
func (s *Service) Check(ctx context.Context, id idgen.ID) ([]dnscheck.Item, error) {
	m, err := s.get(ctx, id)
	if err != nil {
		return nil, err
	}
	items, err := dnscheck.Check(ctx, m.Domain, m.DkimSelector)
	if err != nil {
		return nil, badReq("域名无效，无法体检：" + err.Error())
	}
	raw, jerr := json.Marshal(items)
	if jerr != nil {
		return nil, response.Internal().Wrap(jerr)
	}
	now := time.Now().UTC()
	m.CheckedAt = &now
	m.CheckResult = string(raw)
	if err := s.db.WithContext(ctx).Save(m).Error; err != nil {
		return nil, response.Internal().Wrap(err)
	}
	ok, missing := dnscheck.Summary(items)
	s.log.Info("maildomain: DNS 体检完成",
		zap.String("domain", m.Domain), zap.Int("passed", ok), zap.Strings("missing", missing))
	return items, nil
}
