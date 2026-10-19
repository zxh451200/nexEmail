package mailaccount

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"nexemail/core/response"
	syncworker "nexemail/internal/mail/sync"
	"nexemail/pkg/idgen"
)

// SyncKindAlias 是 mail_sync_log 里别名变更的类型。
const SyncKindAlias = "alias"

// 上游（Stalwart x:Account.aliases）是**整数组替换**语义，所以任何变更都走
// 「锁住行 → 算出期望的全量列表 → 先推上游 → 成功才改本地台账」这一条路径。
//
// 三件事都由这条路径保证：
//   - 并发新增不会互相覆盖（读-改-写在同一个事务里，且对 mailaccount 行加锁）；
//   - 「上游成功、本地写失败」的孤儿别名会落 mail_sync_log，由补偿器重推全量列表收敛掉；
//   - 长度上限与列宽一致（VARCHAR(255)），不会出现推成功后插入报 1406 的静默丢台账。
const maxAliasLen = 255

// AliasView 是别名台账的对外形状（不含任何凭据）。
type AliasView struct {
	ID    idgen.ID `json:"id"`
	Alias string   `json:"alias"`
}

// AliasForm 是新增别名的请求体。
type AliasForm struct {
	Alias string `json:"alias" binding:"required,max=255"`
}

// normalizeAlias 校验并规范化别名。只做形状校验，不查 DNS —— 能不能收信由 Stalwart 决定。
func normalizeAlias(raw string) (string, error) {
	a := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case a == "":
		return "", badReq("error.alias_empty")
	case len(a) > maxAliasLen:
		return "", badReq("error.alias_too_long")
	case domainOf(a) == "":
		return "", badReq("error.alias_not_email")
	}
	return a, nil
}

// ListAliases 读本地台账。
func (s *Service) ListAliases(ctx context.Context, accountID idgen.ID) ([]AliasView, error) {
	var rows []MailAlias
	err := s.db.WithContext(ctx).Where("account_id = ?", int64(accountID)).Order("id ASC").Find(&rows).Error
	if err != nil {
		return nil, response.Internal().Wrap(err)
	}
	out := make([]AliasView, 0, len(rows))
	for _, r := range rows {
		out = append(out, AliasView{ID: r.ID, Alias: r.Alias})
	}
	return out, nil
}

// AddAlias 新增一个别名。
func (s *Service) AddAlias(ctx context.Context, accountID idgen.ID, raw string) (*AliasView, error) {
	alias, err := normalizeAlias(raw)
	if err != nil {
		return nil, err
	}
	var created AliasView
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		m, err := lockAccount(tx, accountID)
		if err != nil {
			return err
		}
		if m.StalwartAccountID == "" {
			return badReq("error.alias_add_unprovisioned")
		}
		if alias == strings.ToLower(m.Email) {
			return badReq("error.alias_same_as_primary")
		}
		if domainOf(alias) != domainOf(m.Email) {
			return badReq("error.alias_same_domain")
		}
		// 唯一索引是 (tenant_id, alias)：跨账号重复也必须在这里就拒掉，
		// 否则上游已经被改过、插入才失败，只能靠补偿收敛。
		var taken int64
		if err := tx.Model(&MailAlias{}).Where("alias = ?", alias).Count(&taken).Error; err != nil {
			return response.Internal().Wrap(err)
		}
		if taken > 0 {
			return response.Conflict("error.alias_taken")
		}
		rows, err := aliasRowsOf(tx, m.ID)
		if err != nil {
			return err
		}
		list := append(aliasNames(rows), alias)
		if err := s.pushAliases(ctx, m, list); err != nil {
			s.recordSync(ctx, SyncKindAlias, aliasSyncTarget(m.ID), err)
			return err
		}
		row := &MailAlias{AccountID: m.ID, Alias: alias}
		if err := tx.Create(row).Error; err != nil {
			// 上游已经改成了，本地写不进去 → 留一条待补偿记录，别留静默孤儿。
			s.recordSync(ctx, SyncKindAlias, aliasSyncTarget(m.ID), err)
			if isDuplicateKey(err) {
				return response.Conflict("error.alias_taken")
			}
			return response.Internal().Wrap(err)
		}
		created = AliasView{ID: row.ID, Alias: row.Alias}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &created, nil
}

// DeleteAlias 删除一个别名：先推剩余列表，成功才删本地行。
func (s *Service) DeleteAlias(ctx context.Context, accountID, aliasID idgen.ID) error {
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		m, err := lockAccount(tx, accountID)
		if err != nil {
			return err
		}
		var row MailAlias
		q := tx.Where("id = ? AND account_id = ?", int64(aliasID), int64(m.ID)).First(&row)
		if errors.Is(q.Error, gorm.ErrRecordNotFound) {
			return response.NotFound("error.not_found")
		}
		if q.Error != nil {
			return response.Internal().Wrap(q.Error)
		}
		rows, err := aliasRowsOf(tx, m.ID)
		if err != nil {
			return err
		}
		keep := make([]string, 0, len(rows))
		for _, name := range aliasNames(rows) {
			if name != row.Alias {
				keep = append(keep, name)
			}
		}
		if err := s.pushAliases(ctx, m, keep); err != nil {
			s.recordSync(ctx, SyncKindAlias, aliasSyncTarget(m.ID), err)
			return err
		}
		if err := tx.Delete(&row).Error; err != nil {
			s.recordSync(ctx, SyncKindAlias, aliasSyncTarget(m.ID), err)
			return response.Internal().Wrap(err)
		}
		return nil
	})
}

// ReconcileAliases 把本地台账原样重推给上游，是 kind=alias 补偿动作的实现。
// 因为上游是整数组替换，重推一次就同时收敛「本地有上游没有」和「上游有本地没有」两种漂移。
func (s *Service) ReconcileAliases(ctx context.Context, accountID idgen.ID) error {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return err
	}
	if m.StalwartAccountID == "" {
		return badReq("error.alias_sync_unprovisioned")
	}
	rows, err := s.aliasRows(ctx, m.ID)
	if err != nil {
		return err
	}
	return s.pushAliases(ctx, m, aliasNames(rows))
}

// aliasSyncTarget 是台账里定位一次别名变更的 target：只到账号粒度，因为补偿单位是全量重推。
func aliasSyncTarget(accountID idgen.ID) string {
	return "alias:" + strconv.FormatInt(int64(accountID), 10)
}

// aliasAccountFromTarget 从 target 里取回账号 id；不带 alias: 前缀或解析不出 ID
// 就没有可重放的补偿动作，直接交回 ErrNoRetry，别让 worker 反复重试一条永远修不好的记录。
func aliasAccountFromTarget(target string) (idgen.ID, error) {
	rest, ok := strings.CutPrefix(target, "alias:")
	if !ok {
		return 0, syncworker.ErrNoRetry
	}
	id, err := strconv.ParseInt(rest, 10, 64)
	if err != nil || id <= 0 {
		return 0, syncworker.ErrNoRetry
	}
	return idgen.ID(id), nil
}

// isDuplicateKey 判断唯一索引冲突。驱动不一定开了 TranslateError，所以按错误文本兜底。
func isDuplicateKey(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return true
	}
	msg := strings.ToUpper(err.Error())
	return strings.Contains(msg, "1062") || strings.Contains(msg, "23505") || strings.Contains(msg, "UNIQUE")
}

func (s *Service) aliasRows(ctx context.Context, accountID idgen.ID) ([]MailAlias, error) {
	return aliasRowsOf(s.db.WithContext(ctx), accountID)
}

func aliasRowsOf(tx *gorm.DB, accountID idgen.ID) ([]MailAlias, error) {
	var rows []MailAlias
	if err := tx.Where("account_id = ?", int64(accountID)).Order("id ASC").Find(&rows).Error; err != nil {
		return nil, response.Internal().Wrap(err)
	}
	return rows, nil
}

// lockAccount 在事务里锁住账号行，把同一账号的别名变更串行化。
// 锁会横跨一次上游调用（秒级）：这是刻意的取舍——宁可慢，也不要两个请求互相覆盖全量列表。
func lockAccount(tx *gorm.DB, accountID idgen.ID) (*Mailaccount, error) {
	var m Mailaccount
	q := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", int64(accountID)).First(&m)
	if errors.Is(q.Error, gorm.ErrRecordNotFound) {
		return nil, response.NotFound("error.not_found")
	}
	if q.Error != nil {
		return nil, response.Internal().Wrap(q.Error)
	}
	return &m, nil
}

// pushAliases 全量覆盖上游别名列表；未配置管理面时明确失败，不静默只改本地。
//
// 实测（0.16.26）决定了这里的转换：上游要的是**本地部分**（给完整地址报 "Invalid email local part"），
// 每条还要自带 domainId；并且是整表替换，所以传进来的必须是期望的完整列表。
func (s *Service) pushAliases(ctx context.Context, m *Mailaccount, list []string) error {
	if s.gw == nil {
		return response.Unavailable("error.mail_not_configured")
	}
	if m.StalwartDomainID == "" || m.StalwartAccountID == "" {
		return badReq("error.alias_sync_unprovisioned")
	}
	locals := make([]string, 0, len(list))
	for _, a := range list {
		if i := strings.Index(a, "@"); i > 0 {
			locals = append(locals, a[:i])
		}
	}
	if err := s.gw.SetAliases(ctx, m.StalwartDomainID, m.StalwartAccountID, locals); err != nil {
		// 这里刻意保持**通用** 503，不学 gateway.upstreamErr 那样把上游原文拼进响应：
		// Wrap(err) 只进日志，调用方拿到的是「邮箱服务暂时不可用」。
		// 别名这条路上没有做过 safeText 打码，把它改成回显就是在没有打码保证的前提下
		// 扩大上游文本的外泄面（Stalwart 的错误串可能带配置片段）。
		// 要改成回显，先让这里也走 safeText 再说。
		// Wrap 的东西会顺框架的 c.Errors 进请求日志与 sys_oper_log，所以这里必须给打码后的文本；
		// redacted 保留错误链，errors.Is 判定不受影响。
		return response.Unavailable("error.unavailable").Wrap(s.redacted(err))
	}
	return nil
}

func aliasNames(rows []MailAlias) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.Alias)
	}
	return out
}
