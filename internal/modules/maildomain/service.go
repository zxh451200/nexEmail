package maildomain

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/internal/mail/dnscheck"
	"nexemail/pkg/idgen"
)

// ZoneRecords 是可选注入的上游能力：读某个域登记的 DNS 记录（实测来源是 Stalwart x:Domain/get 的
// dnsZoneFile）。真实实现是 *stalwart.Client；没配管理面时不注入，体检退回「按人工填写的 selector 查」。
type ZoneRecords interface {
	DomainDNSRecords(ctx context.Context, domain string) (string, error)
}

// Service 是 Maildomain 的业务层：只经 gorm 参数化查询，租户隔离由 TenantModel 自动追加。
type Service struct {
	db   *gorm.DB
	log  *zap.Logger
	zone ZoneRecords
	// serverIP 是发信出口 IP（部署级配置），只喂给体检的 PTR 项；空则该单项按提示跳过。
	serverIP string
	// check 是体检的执行入口，默认 dnscheck.CheckOpt（真解析器）。
	// 留成注入点是因为「服务到底把哪个 selector、哪个出口 IP 交给了体检」
	// 只有换掉解析器才能在不联网的情况下断言。
	check checkFunc
}

// checkFunc 与 dnscheck.CheckOpt 同签名。
type checkFunc func(ctx context.Context, domain, dkimSelector string, opt dnscheck.Options) ([]dnscheck.Item, error)

func NewService(db *gorm.DB, opts ...Option) *Service {
	s := &Service{db: db, log: zap.NewNop(), check: dnscheck.CheckOpt}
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

// WithZoneRecords 注入上游 DNS 记录来源（实测能拿到权威 DKIM selector）。
func WithZoneRecords(zr ZoneRecords) Option {
	return func(s *Service) {
		s.zone = zr
	}
}

// WithServerIP 注入发信出口 IP，让体检的 PTR 项真的去反查。
// 不注入时 PTR 会明确回报「未提供出口 IP，已跳过」——绝不猜一个 IP 去查，
// 那样给出的通过/缺失都是假信号，比缺这一项更糟。
func WithServerIP(ip string) Option {
	return func(s *Service) {
		s.serverIP = strings.TrimSpace(ip)
	}
}

// WithChecker 替换体检执行入口（仅测试注入；nil 保持默认）。
func WithChecker(fn checkFunc) Option {
	return func(s *Service) {
		if fn != nil {
			s.check = fn
		}
	}
}

// badReq 的参数是 i18n key（文案在 config/locales/<lang>.yaml），不再是硬码中文。
func badReq(key string, args ...any) error { return response.BadRequest(key, args...) }

// zoneSelectorRe 匹配 dnsZoneFile 里形如 `v1-rsa-20261017._domainkey.spike.test. IN TXT (...)` 的行首 selector。
var zoneSelectorRe = regexp.MustCompile(`(?m)^([A-Za-z0-9][A-Za-z0-9_-]*)\._domainkey\b`)

// dkimSelectorFromZone 从 dnsZoneFile 里挑一个 DKIM selector 用于体检：
// 优先 RSA（多数检查工具与老客户端默认看 RSA），否则退到第一个（可能是 ed25519）；
// 一个都没有就返回空串，让调用方按 default 查 —— 绝不自己编一个 selector 出来。
func dkimSelectorFromZone(zone string) string {
	var first string
	for _, m := range zoneSelectorRe.FindAllStringSubmatch(zone, -1) {
		name := m[1]
		if first == "" {
			first = name
		}
		if strings.Contains(strings.ToLower(name), "rsa") && !strings.Contains(strings.ToLower(name), "ed25519") {
			return name
		}
	}
	return first
}

// resolveSelector 决定这次体检按哪个 selector 查：表单里填了就以人工填写为准（那是管理员的判断），
// 没填且能问到上游时从 dnsZoneFile 里取真实在用的那个，两边都没有就交给 dnscheck 按 default 查。
func (s *Service) resolveSelector(ctx context.Context, domain, stored string) string {
	if sel := strings.TrimSpace(stored); sel != "" {
		return sel
	}
	if s.zone == nil {
		return ""
	}
	zone, err := s.zone.DomainDNSRecords(ctx, domain)
	if err != nil {
		s.log.Warn("maildomain: 读不到上游 DNS 记录，DKIM 只能按 default 查",
			zap.String("domain", domain), zap.Error(err))
		return ""
	}
	sel := dkimSelectorFromZone(zone)
	if sel == "" {
		s.log.Warn("maildomain: 上游 DNS 记录里没有 DKIM 记录，按 default 查", zap.String("domain", domain))
		return ""
	}
	s.log.Info("maildomain: 从上游 DNS 记录解析出 DKIM selector",
		zap.String("domain", domain), zap.String("selector", sel))
	return sel
}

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
	items, err := s.check(ctx, m.Domain, s.resolveSelector(ctx, m.Domain, m.DkimSelector),
		dnscheck.Options{ServerIP: s.serverIP})
	if err != nil {
		return nil, badReq("error.domain_invalid_check", err.Error())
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
