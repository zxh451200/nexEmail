package mailaccount

import (
	"context"
	"strings"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/core/secret"
	"nexemail/core/tenant"
	syncworker "nexemail/internal/mail/sync"
	"nexemail/pkg/idgen"
)

// 开通流程的默认参数。
const (
	// DefaultAppPasswordLabel 是开通时自动建的那把口令的标签。
	DefaultAppPasswordLabel = "默认口令"
	// DefaultPasswordExpireDays = 0 表示不过期：内部自用，宁可长期有效也不要哪天突然收不到信。
	DefaultPasswordExpireDays = 0
)

// Provision 在 Stalwart 侧建好域/账号并签发一把应用专用口令，明文只加密落库、不回传。
// 成功与失败都会写 mail_sync_log（detail 不含任何凭据），failed 的记录由补偿 worker 重试。
func (s *Service) Provision(ctx context.Context, accountID idgen.ID) error {
	err := s.doProvision(ctx, accountID)
	s.recordSync(ctx, SyncKindProvision, accountID.String(), err)
	return err
}

// RetryFromLog 是补偿 worker 的入口（签名与 internal/mail/sync 的 Retry 一致）。
// 已经开通完成的账号直接返回 nil，避免反复轮换凭据。
func (s *Service) RetryFromLog(ctx context.Context, tk syncworker.Task) error {
	if tk.Kind == SyncKindAlias {
		// 别名变更失败：重推该账号的本地全量列表即可收敛（上游是整数组替换语义）。
		id, err := aliasAccountFromTarget(tk.Target)
		if err != nil {
			return err
		}
		return s.ReconcileAliases(tenant.With(ctx, idgen.ID(tk.TenantID)), id)
	}
	if tk.Kind == SyncKindScim {
		// 目录同步失败：以本地状态为准重推一次，幂等可反复执行。
		id, err := idgen.Parse(tk.Target)
		if err != nil || id == 0 {
			return badReq("同步日志的 target 不是合法账号 ID")
		}
		return s.SetPrincipalActive(tenant.With(ctx, idgen.ID(tk.TenantID)), id)
	}
	if tk.Kind != SyncKindProvision {
		return syncworker.ErrNoRetry // 口令一类失败只能人工重来，不自动补偿
	}
	id, err := idgen.Parse(tk.Target)
	if err != nil || id == 0 {
		return badReq("同步日志的 target 不是合法账号 ID")
	}
	// worker 跑在 tenant.Skip 的 context 上，这里按日志行自己的租户还原隔离范围。
	cctx := tenant.With(ctx, idgen.ID(tk.TenantID))
	m, err := s.get(cctx, id)
	if err != nil {
		return err
	}
	if m.isProvisioned() {
		return nil
	}
	err = s.doProvision(cctx, id)
	if err != nil {
		return err
	}
	s.log.Info("mailaccount: 补偿开通完成", zap.Int64("accountId", int64(id)))
	return nil
}

// doProvision 是真正的开通步骤序列。
func (s *Service) doProvision(ctx context.Context, accountID idgen.ID) error {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return err
	}
	if m.isProvisioned() {
		return response.Conflict("error.conflict").
			WithMsg("该邮箱已开通；要更换凭据请在「应用专用口令」里签发新口令并吊销旧的")
	}
	domain := domainOf(m.Email)
	if domain == "" {
		return badReq("email 缺少域名部分，无法开通")
	}
	gw, err := s.gateway()
	if err != nil {
		return err
	}
	display := orDefault(m.DisplayName, m.Email[:strings.Index(m.Email, "@")])

	// 1) 域（= 租户）先就位。
	domainID, err := gw.EnsureDomain(ctx, domain)
	if err != nil {
		return upstreamErr(err)
	}
	// 2) 账号。
	stAccountID, principalID, err := gw.EnsureAccount(ctx, domainID, m.Email, display)
	if err != nil {
		return upstreamErr(err)
	}
	// 3) 配额：失败不阻断开通（配额只影响容量体验），只记 warning。
	if m.QuotaMb > 0 {
		if err := gw.SetQuota(ctx, principalID, m.QuotaMb); err != nil {
			s.log.Warn("mailaccount: 设置配额失败（不影响开通）",
				zap.String("principalId", principalID), zap.Error(err))
		}
	}
	// 4) 应用专用口令：明文只在这一次存在，随即加密。
	password, appPasswordID, err := gw.CreateAppPassword(ctx, principalID, DefaultAppPasswordLabel, DefaultPasswordExpireDays)
	if err != nil {
		return upstreamErr(err)
	}
	defer func() { password = "" }() // 早点放开引用（不指望 GC，只是别继续漂在栈上）
	// secret.Default() 在 router 启动时才初始化：每次现取，绝不缓存。
	cipherText, err := secret.Encrypt(password)
	if err != nil {
		return response.Internal().Wrap(err)
	}

	// 5) 落库：账号行 + 一条默认口令台账。
	now := time.Now().UTC()
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Transaction 的 tx 不继承 WithContext 的 ctx：这里显式带上，
		// 否则租户条件与 BeforeCreate 的租户填充都会失去上下文（框架的 tenant 插件按 ctx 生效）。
		tx = tx.WithContext(ctx)
		if e := tx.Model(&Mailaccount{}).Where("id = ?", int64(m.ID)).Updates(map[string]any{
			"stalwart_domain_id":    domainID,
			"stalwart_account_id":   stAccountID,
			"stalwart_principal_id": principalID,
			"cred_cipher":           cipherText,
			"last_sync_at":          now,
		}).Error; e != nil {
			return e
		}
		row := &MailAppPassword{
			AccountID:     m.ID,
			Label:         DefaultAppPasswordLabel,
			CredCipher:    cipherText,
			AppPasswordID: appPasswordID,
		}
		return tx.Create(row).Error
	})
	if err != nil {
		return response.Internal().Wrap(err)
	}
	return nil
}

// recordSync 写一条 mail_sync_log。写台账本身失败只记日志，不影响主流程返回值。
func (s *Service) recordSync(ctx context.Context, kind, target string, err error) {
	if err != nil && isClientErr(err) {
		return // 参数/权限问题不进补偿队列
	}
	rec := &MailSyncLog{Kind: kind, Target: target, Attempts: 0}
	if err == nil {
		rec.Status, rec.Detail = SyncStatusSuccess, "完成"
	} else {
		rec.Status, rec.Detail = SyncStatusFailed, safeDetail(err)
	}
	if e := s.db.WithContext(ctx).Create(rec).Error; e != nil {
		s.log.Warn("mailaccount: 写同步日志失败", zap.String("kind", kind), zap.Error(e))
	}
}
