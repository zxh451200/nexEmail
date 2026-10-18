package mailaccount

import (
	"context"
	"errors"
	"strings"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/internal/mail/settings"
	"nexemail/pkg/idgen"
)

// Service 是 Mailaccount 的业务层：只经 gorm 参数化查询，租户隔离由 TenantModel 自动追加。
// gw 是 Stalwart 管理面（只在开通/口令/目录/别名流程里用），cfg 是邮箱运行期配置；
// 两者由模块注册时注入，NewService(db) 的调用形状保持不变。
type Service struct {
	db  *gorm.DB
	gw  Gateway
	cfg *settings.Config
	log *zap.Logger
}

func NewService(db *gorm.DB, opts ...Option) *Service {
	s := &Service{db: db, log: zap.NewNop()}
	for _, o := range opts {
		o(s)
	}
	return s
}

// badReq 把校验失败包成 400。参数是 **i18n key**（文案在 config/locales/<lang>.yaml），
// 不再是硬码中文：以前这里写 `BadRequest("error.bad_request").WithMsg("中文")`，
// 而 WithMsg 会顶掉本地化结果，英文会话的管理员就收到一句中文拒绝原因。
func badReq(key string, args ...any) error { return response.BadRequest(key, args...) }

func ids64(ids []idgen.ID) []int64 {
	out := make([]int64, len(ids))
	for i, v := range ids {
		out[i] = int64(v)
	}
	return out
}

// toView 是模型 → DTO 的唯一映射。白名单里只有对象 id 与业务字段，
// 绝对不放 CredCipher（密文）或任何明文口令。
func toView(m *Mailaccount) View {
	return View{
		ID:                m.ID,
		Email:             m.Email,
		UserID:            m.UserID,
		DisplayName:       m.DisplayName,
		QuotaMb:           m.QuotaMb,
		Status:            m.Status,
		LastSyncAt:        m.LastSyncAt,
		StalwartAccountId: m.StalwartAccountID,
		StalwartDomainId:  m.StalwartDomainID,
		Provisioned:       m.isProvisioned(),
		CreatedAt:         m.CreatedAt,
		UpdatedAt:         m.UpdatedAt,
	}
}

// apply 把请求体写到模型上。凭据列（cred_cipher / stalwart_*）不由表单控制，只由开通流程写。
func (f Form) apply(m *Mailaccount) error {
	m.Email = strings.ToLower(strings.TrimSpace(f.Email))
	m.UserID = f.UserID
	m.DisplayName = strings.TrimSpace(f.DisplayName)
	m.QuotaMb = f.QuotaMb
	m.Status = strings.TrimSpace(f.Status)
	tLastSyncAt, err := parseTime(f.LastSyncAt)
	if err != nil {
		return badReq("error.last_sync_bad")
	}
	m.LastSyncAt = tLastSyncAt
	return nil
}

func (s *Service) get(ctx context.Context, id idgen.ID) (*Mailaccount, error) {
	var m Mailaccount
	err := s.db.WithContext(ctx).First(&m, "id = ?", int64(id)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, response.NotFound("error.not_found")
	}
	return &m, err
}

// List 分页列表，支持关键字与筛选；按 id 倒序（新的在前）。
func (s *Service) List(ctx context.Context, q ListQuery) ([]View, int64, error) {
	base := s.db.WithContext(ctx).Model(&Mailaccount{})
	if kw := strings.TrimSpace(q.Keyword); kw != "" {
		like := likeArg(kw)
		base = base.Where("(email LIKE ? OR display_name LIKE ? OR status LIKE ?)", like, like, like)
	}
	for col, v := range q.Filters {
		base = base.Where(col+" = ?", v)
	}
	base = base.Session(&gorm.Session{})
	var total int64
	if err := base.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []Mailaccount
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
	var m Mailaccount
	prevStatus := ""
	if id != 0 {
		cur, err := s.get(ctx, id)
		if err != nil {
			return nil, err
		}
		m = *cur
		prevStatus = m.Status
	}
	if err := f.apply(&m); err != nil {
		return nil, err
	}
	if dom := domainOf(m.Email); dom == "" {
		return nil, badReq("error.email_format")
	}
	db := s.db.WithContext(ctx)
	if id == 0 {
		if err := db.Create(&m).Error; err != nil {
			return nil, err
		}
	} else if err := db.Save(&m).Error; err != nil {
		return nil, err
	}
	// 状态变了就把「能不能登录」推给邮件服务：管理员在表单里停用邮箱，必须真的挡住 webmail
	// 和第三方客户端；只在用户事件路径上推是不够的，那样这一行的停用形同没生效。
	// 上游推失败时本地改动已经落下——回一条错误让操作者知道「还没同步过去」，
	// 同时记一条待补偿台账，由 worker 以本地状态为准重推。
	if id != 0 && prevStatus != m.Status {
		if e := s.pushPrincipal(ctx, &m, isEnabled(m.Status)); e != nil && !isNotProvisioned(e) {
			// e 出自 pushPrincipal：启用路径上它已经把「当前生效的邮箱口令」当作打码参数用过
			// （s.upstreamErr 会把它挂在错误链上），所以这里既不传口令也不会漏打码，
			// 返回给 PUT /mailaccounts/:id 的那条响应同样干净。
			s.recordSync(ctx, SyncKindPrincipal, m.ID.String(), e)
			s.log.Warn("mailaccount: 状态变更未同步到邮件服务",
				zap.Int64("accountId", int64(m.ID)), zap.String("status", m.Status))
			return nil, e
		}
	}
	v := toView(&m)
	return &v, nil
}

// Delete 删除（不存在的 ID 忽略）。口令台账一起清掉，避免留下无主的密文行。
// 注意：Stalwart 侧的账号/口令不会因为这里删除而行删除，下线请走停用（清空登录凭据），需要时再重置口令。
func (s *Service) Delete(ctx context.Context, ids []idgen.ID) error {
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("account_id IN ?", ids64(ids)).Delete(&MailAppPassword{}).Error; err != nil {
			return err
		}
		if err := tx.Where("account_id IN ?", ids64(ids)).Delete(&MailAlias{}).Error; err != nil {
			return err
		}
		return tx.Where("id IN ?", ids64(ids)).Delete(&Mailaccount{}).Error
	})
}
