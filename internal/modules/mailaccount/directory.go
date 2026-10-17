package mailaccount

import (
	"context"
	"errors"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core"
	"nexemail/core/event"
	"nexemail/core/response"
	"nexemail/core/tenant"
	"nexemail/internal/mail/scim"
	"nexemail/pkg/idgen"
)

// 目录同步：NexAdmin 的用户状态变化 → Stalwart 侧对应邮箱的启用/停用。
//
// 两条刻意的决定：
//  1. 只处理**已经有 mailaccount 行**的用户。否则每个内部系统账号（机器人、临时工、只读审计员）
//     都会凭空多出一个邮箱。
//  2. 用户被删除时**停用而不是删号**。删 principal 会连带销毁邮箱里的邮件，这必须是人的决定；
//     这里只把本地行与 Stalwart 账号一起停用，并留一条日志供人工复核。

// isPrincipalMissing 判断上游说「目录里没这个账号」，这种情况不算失败。
func isPrincipalMissing(err error) bool {
	return errors.Is(err, scim.ErrNoPrincipal) || errors.Is(err, scim.ErrDisabled)
}

// SetPrincipalActive 把一个邮箱账号的**本地状态**推到 Stalwart 目录。
// 账号从未开通（SCIM 里查不到）时静默跳过 —— 那不是错误，是「还没轮到它」。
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
			if isPrincipalMissing(e) {
				skipped++
				// 跳过必须留痕：真实例上若 SCIM 查不到该 userName，
				// 会出现「本地已停用、邮箱还在收发」的空档，没有警告就没人发现。
				s.log.Warn("mailaccount: 目录同步跳过该账号",
					zap.Int64("accountId", int64(p.row.ID)), zap.String("email", p.row.Email), zap.Error(e))
				continue
			}
			// 失败要能自愈：落 sync 日志，由补偿 worker 重试。
			s.recordSync(ctx, SyncKindScim, p.row.ID.String(), e)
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

func (s *Service) pushPrincipal(ctx context.Context, m *Mailaccount, active bool) error {
	if s.ps == nil || !s.ps.Ready() {
		return scim.ErrDisabled
	}
	if err := s.ps.SetActive(ctx, m.Email, active); err != nil {
		s.log.Warn("mailaccount: 目录同步失败",
			zap.Int64("accountId", int64(m.ID)), zap.Bool("active", active), zap.Error(err))
		return err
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
