package mailaccount

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"fmt"
	"nexemail/core/response"
	"nexemail/core/secret"
	"nexemail/core/tenant"
	syncworker "nexemail/internal/mail/sync"
	"nexemail/pkg/idgen"
)

// 开通流程的默认参数。
const (
	// DefaultPasswordLabel 是台账里代表「当前邮箱口令」那条记录的标签。
	DefaultPasswordLabel = "邮箱口令"
)

// generateMailPassword 生成一把邮箱口令：16 字节（128 bit）base64url。
// 字符集只有 A-Za-z0-9-_，为的是能在命令行、邮件客户端与配置文件里原样粘贴，不需要转义。
func generateMailPassword() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", response.Internal().Wrap(err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// Provision 在 Stalwart 侧建好域与账号，口令由本模块生成后加密落库、不回传。
// 成功与失败都会写 mail_sync_log（detail 不含任何凭据），failed 的记录由补偿 worker 重试。
func (s *Service) Provision(ctx context.Context, accountID idgen.ID) error {
	// 台账走的是 safeDetail(err, secrets...)：万一上游把提交进去的口令回显在 detail 里，
	// 也不能让它落进 mail_sync_log（这个表后台是可读的）。
	var generated string
	err := s.doProvision(ctx, accountID, &generated)
	s.recordSync(ctx, SyncKindProvision, accountID.String(), err, generated)
	return err
}

// retryContext 用日志行自带的租户新建一个干净的 ctx。
//
// 不能直接在 worker 传进来的 ctx 上叠 tenant.With：那个 ctx 带着 tenant.Skip，
// 而框架的租户插件是先看 Skip 再看租户（core/database/model.go 的 tenantScope），
// 叠上去等于没加——补偿路径的读写不受租户过滤，而且新建的 mail_sync_log 会以 tenant_id=0 落库。
// 代价是丢掉 worker 的取消信号；上游调用本来就按 settings 的超时逐次限时，补偿是后台任务，可接受。
func retryContext(tenantID int64) context.Context {
	return tenant.With(context.Background(), idgen.ID(tenantID))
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
		return s.ReconcileAliases(retryContext(tk.TenantID), id)
	}
	if tk.Kind == SyncKindPrincipal {
		// 目录同步失败：以本地状态为准重推一次，幂等可反复执行。
		id, err := idgen.Parse(tk.Target)
		if err != nil || id == 0 {
			return badReq("error.sync_target_bad")
		}
		return s.SetPrincipalActive(retryContext(tk.TenantID), id)
	}
	if tk.Kind != SyncKindProvision {
		return syncworker.ErrNoRetry // 口令一类失败只能人工重来，不自动补偿
	}
	id, err := idgen.Parse(tk.Target)
	if err != nil || id == 0 {
		return badReq("error.sync_target_bad")
	}
	cctx := retryContext(tk.TenantID)
	m, err := s.get(cctx, id)
	if err != nil {
		return err
	}
	if m.isProvisioned() {
		return nil
	}
	err = s.doProvision(cctx, id, nil)
	if err != nil {
		return err
	}
	s.log.Info("mailaccount: 补偿开通完成", zap.Int64("accountId", int64(id)))
	return nil
}

// doProvision 是真正的开通步骤序列。
//
// 实测决定了这个形状：社区版一个账号只有一把 Password 凭据，且 x:AppPassword 建不出来，
// 所以口令在这里生成、随创建请求一次性提交、立刻加密落库；不再有「签发/吊销应用口令」这一步。
func (s *Service) doProvision(ctx context.Context, accountID idgen.ID, outSecret *string) error {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return err
	}
	if m.isProvisioned() {
		return response.Conflict("error.already_provisioned")
	}
	domain := domainOf(m.Email)
	if domain == "" {
		return badReq("error.provision_domain_missing")
	}
	gw, err := s.gateway()
	if err != nil {
		return err
	}

	password, err := generateMailPassword()
	if err != nil {
		return err
	}
	defer func() { password = "" }() // 不指望 GC，只是别让明文继续在栈上漂
	if outSecret != nil {
		// 交回给调用方做「写台账前的打码」用；除此之外没有任何地方读它。
		*outSecret = password
	}

	// 1) 域（= 租户）先就位。
	domainID, err := gw.EnsureDomain(ctx, domain)
	if err != nil {
		return s.upstreamErr(err, password)
	}
	// 2) 账号 + 初始口令一起创建（上游不接受「先建号再补口令」）。
	stAccountID, err := gw.EnsureAccount(ctx, domainID, m.Email, password)
	if err != nil {
		return s.upstreamErr(err, password)
	}
	// 3) 把这次生成的口令显式写回上游凭据。EnsureAccount 命中已存在的账号时**故意不换口令**
	//    （幂等，也不该覆盖别人的凭据），少了这一步就会有这种状态：上游建号成功、本地落库失败，
	//    重试时新生成一把口令存进密文列，上游却还是旧的那把 —— webmail 从此恒 401。
	if err := gw.SetCredential(ctx, domainID, stAccountID, password); err != nil {
		return s.upstreamErr(err, password)
	}
	// 配额不下发：实测这一版管理面没有可写的配额属性，quota_mb 只是本地台账。
	// secret.Default() 在 router 启动时才初始化：每次现取，绝不缓存。
	cipherText, err := secret.Encrypt(password)
	if err != nil {
		return response.Internal().Wrap(err)
	}

	// 3) 落库。principal 列写同一个 id：实测普通账号的管理对象 id 就是它的 JMAP accountId，
	//    留着这一列只为兼容已有台账。
	now := time.Now().UTC()
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Transaction 的 tx 不继承 WithContext 的 ctx：这里显式带上，
		// 否则租户条件与 BeforeCreate 的租户填充都会失去上下文（框架的 tenant 插件按 ctx 生效）。
		tx = tx.WithContext(ctx)
		res := tx.Model(&Mailaccount{}).Where("id = ?", int64(m.ID)).Updates(map[string]any{
			"stalwart_domain_id":    domainID,
			"stalwart_account_id":   stAccountID,
			"stalwart_principal_id": stAccountID,
			"cred_cipher":           cipherText,
			"last_sync_at":          now,
		})
		if res.Error != nil {
			return res.Error
		}
		// 上游已经建号成功，这里却没落上库，是这条链上最贵的一种半成功：
		// 台账里没有凭据，webmail 会恒 401，而接口却回了 provisioned:true。
		// RowsAffected=0 说明行被并发删了或不在本租户范围——必须报错，不能当成功。
		if res.RowsAffected != 1 {
			return fmt.Errorf("mailaccount: 开通落库未命中行（id=%d, rows=%d）", int64(m.ID), res.RowsAffected)
		}
		return nil
	})
	if err != nil {
		return response.Internal().Wrap(err)
	}
	return nil
}

// recordSync 写一条 mail_sync_log。写台账本身失败只记日志，不影响主流程返回值。
//
// secrets 是「这一次流程手上经手过的明文口令」；recordSync 还自动续上两层，所以调用点
// 离口令很远（SyncUserRows / Save）也不会漏掉打码参数：
//   - err 自带的凭据清单（s.upstreamErr 打码时留下的 secretCarrier）；
//   - 部署级管理凭据（s.guardSecrets）。
//
// detail 是后台可读的表，走的是 safeDetail → safeText 这唯一一条打码出口。
func (s *Service) recordSync(ctx context.Context, kind, target string, err error, secrets ...string) {
	if err != nil && isClientErr(err) {
		return // 参数/权限/冲突类问题不进补偿队列，也不值得占一行
	}
	rec := &MailSyncLog{Kind: kind, Target: target, Attempts: 0}
	if err == nil {
		rec.Status, rec.Detail = SyncStatusSuccess, "完成"
	} else {
		rec.Status, rec.Detail = SyncStatusFailed, safeDetail(err, s.guardSecrets(secrets...)...)
	}
	if e := s.db.WithContext(ctx).Create(rec).Error; e != nil {
		s.log.Warn("mailaccount: 写同步日志失败", zap.String("kind", kind), zap.Error(e))
	}
}
