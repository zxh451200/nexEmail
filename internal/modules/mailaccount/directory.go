package mailaccount

import (
	"context"
	"errors"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core"
	"nexemail/core/event"
	"nexemail/core/response"
	"nexemail/core/secret"
	"nexemail/core/tenant"
	"nexemail/pkg/idgen"
)

// 目录同步：NexAdmin 的用户状态变化 → Stalwart 侧对应邮箱能否登录。
//
// 三条刻意的决定：
//  1. 只处理**已经有 mailaccount 行**的用户。否则每个内部系统账号（机器人、临时工、只读审计员）
//     都会凭空多出一个邮箱。
//  2. 用户被删除时**停用而不是删号**。删账号会连带销毁邮箱里的邮件，这必须是人的决定。
//  3. 停用 = 清空凭据（实测：credentials 置空后 Basic 立刻 401，而账号、别名与邮件都还在）。
//     社区版一个邮箱只有一把口令，所以启用就是把台账里那把口令原样写回——
//     副作用是停用期间换过的口令会失效，这是上游限制，不是这里的实现选择。

// isNotProvisioned 判断这条同步动作没得推：行还没开通过（没有域/账号 id）。
// 这不是失败，跳过就行。
func isNotProvisioned(err error) bool {
	return errors.Is(err, errNotProvisioned)
}

// errNotProvisioned 是「尚未开通，跳过」的哨兵。
var errNotProvisioned = errors.New("mailaccount: 该邮箱尚未开通")

// SetPrincipalActive 把一个邮箱账号的**本地状态**推到邮件服务（启用=写回口令，停用=清空凭据）。
// 行还没开通（没有域/账号 id）时跳过而不是失败 —— 那不是错误，是「还没轮到它」。
func (s *Service) SetPrincipalActive(ctx context.Context, accountID idgen.ID) error {
	var m Mailaccount
	q := s.db.WithContext(ctx).Where("id = ?", int64(accountID)).First(&m)
	if errors.Is(q.Error, gorm.ErrRecordNotFound) {
		return response.NotFound("error.not_found")
	}
	if q.Error != nil {
		return response.Internal().Wrap(q.Error)
	}
	return s.pushPrincipal(ctx, &m, isEnabled(m.Status))
}

// SyncUserRows 按本地状态把该用户名下所有邮箱推一遍。返回推送数与跳过数。
func (s *Service) SyncUserRows(ctx context.Context, userID int64) (pushed, skipped int, err error) {
	var rows []Mailaccount
	if e := s.db.WithContext(ctx).Where("user_id = ?", userID).Find(&rows).Error; e != nil {
		return 0, 0, response.Internal().Wrap(e)
	}
	for _, p := range planPrincipalPush(rows) {
		if e := s.pushPrincipal(ctx, p.row, p.active); e != nil {
			if isNotProvisioned(e) {
				skipped++
				s.log.Warn("mailaccount: 目录同步跳过该账号",
					zap.Int64("accountId", int64(p.row.ID)), zap.String("email", p.row.Email))
				continue
			}
			// 失败要能自愈：落 sync 日志，由补偿 worker 重试。
			// e 来自 pushPrincipal，已经是「打过码并且自带这一轮用过的凭据」的错误
			// （见 gateway.go 的 s.upstreamErr / scrubbedError），所以这里手上没有口令也不需要口令，
			// recordSync 会从错误链上把凭据清单续回来再打一次码。
			s.recordSync(ctx, SyncKindPrincipal, p.row.ID.String(), e)
			err = e
			continue
		}
		pushed++
	}
	return pushed, skipped, err
}

// pushPlan 是一条待推送项。
type pushPlan struct {
	row    *Mailaccount
	active bool
}

// planPrincipalPush 决定「哪些行要推、推成什么状态」：
// 从未开通的行（没有 stalwart id）不推，其它以**本地 status 为准**——
// 这样补偿重试是幂等的，也避免上游状态反过来覆盖后台的人工决定。
func planPrincipalPush(rows []Mailaccount) []pushPlan {
	out := make([]pushPlan, 0, len(rows))
	for i := range rows {
		r := &rows[i]
		if r.StalwartAccountID == "" && r.StalwartPrincipalID == "" {
			continue
		}
		out = append(out, pushPlan{row: r, active: isEnabled(r.Status)})
	}
	return out
}

// DisableUserAccounts 用户被删除时调用：本地行先停用，再推目录。
func (s *Service) DisableUserAccounts(ctx context.Context, userID int64) (int, error) {
	updated := s.db.WithContext(ctx).Model(&Mailaccount{}).
		Where("user_id = ? AND status <> ?", userID, StatusDisabled).
		Update("status", StatusDisabled)
	if updated.Error != nil {
		return 0, response.Internal().Wrap(updated.Error)
	}
	_, _, err := s.SyncUserRows(ctx, userID)
	if err != nil {
		s.log.Warn("mailaccount: 用户删除后的目录同步未全部完成",
			zap.Int64("user", userID), zap.Int64("rows", updated.RowsAffected), zap.Error(err))
	}
	return int(updated.RowsAffected), err
}

// pushPrincipal 用管理面对象把本地状态推上去：
// 启用 → 把台账里当前口令写回凭据（幂等，可反复重放）；停用 → 清空凭据，邮箱与邮件都保留。
func (s *Service) pushPrincipal(ctx context.Context, m *Mailaccount, active bool) error {
	if s.cfg == nil || !s.cfg.Ready() {
		// 这套部署根本没接邮件服务：目录同步整条静默跳过，
		// 而不是每个用户事件都往补偿队列塞一条注定失败的台账。
		return errNotProvisioned
	}
	if m.StalwartAccountID == "" || m.StalwartDomainID == "" {
		return errNotProvisioned
	}
	gw, err := s.gateway()
	if err != nil {
		return err
	}
	if !active {
		if err := gw.DisableLogin(ctx, m.StalwartDomainID, m.StalwartAccountID); err != nil {
			// 只记打码后的那条：上游原文（Error.Detail）是上游控制的字符串，
			// 日志也不是可以拿它当"调试输出"的地方。
			wrapped := s.upstreamErr(err)
			s.log.Warn("mailaccount: 停用邮箱凭据失败",
				zap.Int64("accountId", int64(m.ID)), zap.Error(wrapped))
			return wrapped
		}
		s.log.Info("mailaccount: 邮箱已停用（登录关闭，邮件保留）", zap.Int64("accountId", int64(m.ID)))
		return nil
	}
	if m.CredCipher == "" {
		return errNotProvisioned
	}
	plain, err := secret.Decrypt(m.CredCipher)
	if err != nil || plain == "" {
		// 主密钥换过或台账坏了：宁可报错也不要向上游写一把空口令。日志里没有凭据。
		s.log.Warn("mailaccount: 目录同步取不到当前口令", zap.Int64("accountId", int64(m.ID)), zap.Error(err))
		return response.Unavailable("error.unavailable").WithMsg("无法取回该邮箱的当前口令，请重新开通或重置口令")
	}
	defer func() { plain = "" }()
	if err := gw.SetCredential(ctx, m.StalwartDomainID, m.StalwartAccountID, plain); err != nil {
		// 这里的凭据是**当前生效的那把邮箱口令**（不是新签发的），它已经作为参数发给了上游，
		// 而实测上游会把提交进去的字段原样回显在 Detail 里 → 必须把 plain 交给打码出口，
		// 否则它会顺着响应体（PUT /mailaccounts/:id）、mail_sync_log.detail 与 worker 的
		// detail（internal/mail/sync 的 nextState 直接写 err.Error()）三条路出去。
		wrapped := s.upstreamErr(err, plain)
		s.log.Warn("mailaccount: 目录同步失败",
			zap.Int64("accountId", int64(m.ID)), zap.Bool("active", active), zap.Error(wrapped))
		return wrapped
	}
	s.log.Info("mailaccount: 目录状态已同步", zap.Int64("accountId", int64(m.ID)), zap.Bool("active", active))
	return nil
}

// installDirectorySync 订阅用户事件。事件总线队列满即丢、无持久化，
// 所以真正的正确性靠「查询时以本地状态为准 + sync 日志补偿」，这里只是加速器。
func installDirectorySync(d *core.Deps, svc *Service) {
	handler := func(e event.Event) {
		data, ok := e.Data.(event.UserData)
		if !ok {
			return
		}
		// 订阅者跑在总线自己的协程里，没有请求上下文：按事件载荷自带的租户建一个。
		ctx := tenant.With(context.Background(), data.TenantID)
		switch e.Name {
		case event.UserUpdated:
			if _, _, err := svc.SyncUserRows(ctx, int64(data.ID)); err != nil {
				d.Log.Warn("mail: 用户更新目录同步有失败项", zap.Int64("user", int64(data.ID)), zap.Error(err))
			}
		case event.UserDeleted:
			if _, err := svc.DisableUserAccounts(ctx, int64(data.ID)); err != nil {
				d.Log.Warn("mail: 用户删除停用失败", zap.Int64("user", int64(data.ID)), zap.Error(err))
			}
		case event.UserCreated:
			// 新建用户不等于新建邮箱：只有后台显式建了 mailaccount 行才会开通。
		}
	}
	event.Subscribe(event.SubscriberFunc(handler))
}
