package mailaccount

import (
	"context"
	"errors"
	"strings"

	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/pkg/idgen"
)

// SyncKindAlias 是 mail_sync_log 里别名变更的类型。
const SyncKindAlias = "alias"

// AliasView 是别名台账的对外形状（不含任何凭据）。
type AliasView struct {
	ID    idgen.ID `json:"id"`
	Alias string   `json:"alias"`
}

// AliasForm 是新增别名的请求体。
type AliasForm struct {
	Alias string `json:"alias" binding:"required,max=320"`
}

// normalizeAlias 校验并规范化别名。只做形状校验，不查 DNS —— 能不能收信由 Stalwart 决定。
func normalizeAlias(raw string) (string, error) {
	a := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case a == "":
		return "", badReq("别名不能为空")
	case len(a) > 320:
		return "", badReq("别名过长")
	case domainOf(a) == "":
		return "", badReq("别名必须是完整邮箱地址")
	}
	return a, nil
}

// ListAliases 读本地台账。
func (s *Service) ListAliases(ctx context.Context, accountID idgen.ID) ([]AliasView, error) {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return nil, err
	}
	rows, err := s.aliasRows(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	out := make([]AliasView, 0, len(rows))
	for _, r := range rows {
		out = append(out, AliasView{ID: r.ID, Alias: r.Alias})
	}
	return out, nil
}

// AddAlias 先把全量列表推到 Stalwart，成功才写本地台账。
// 反过来会留下一个永远收不到信的别名，台账就不可信了。
func (s *Service) AddAlias(ctx context.Context, accountID idgen.ID, raw string) (*AliasView, error) {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return nil, err
	}
	alias, err := normalizeAlias(raw)
	if err != nil {
		return nil, err
	}
	if m.StalwartPrincipalID == "" {
		return nil, badReq("账号尚未开通，无法添加别名")
	}
	if alias == strings.ToLower(m.Email) {
		return nil, badReq("别名与主地址相同")
	}
	if domainOf(alias) != domainOf(m.Email) {
		return nil, badReq("别名必须与邮箱同域")
	}
	rows, err := s.aliasRows(ctx, m.ID)
	if err != nil {
		return nil, err
	}
	list := aliasNames(rows)
	for _, have := range list {
		if have == alias {
			return nil, response.Conflict("error.conflict").WithMsg("别名已存在")
		}
	}
	list = append(list, alias)

	pushErr := s.pushAliases(ctx, m, list)
	s.recordSync(ctx, SyncKindAlias, alias, pushErr)
	if pushErr != nil {
		return nil, pushErr
	}
	row := &MailAlias{AccountID: m.ID, Alias: alias}
	if err := s.db.WithContext(ctx).Create(row).Error; err != nil {
		return nil, response.Internal().Wrap(err)
	}
	return &AliasView{ID: row.ID, Alias: row.Alias}, nil
}

// DeleteAlias 同上：先推剩余列表，成功才删本地行。
func (s *Service) DeleteAlias(ctx context.Context, accountID, aliasID idgen.ID) error {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return err
	}
	var row MailAlias
	q := s.db.WithContext(ctx).Where("id = ? AND account_id = ?", int64(aliasID), int64(m.ID)).First(&row)
	if errors.Is(q.Error, gorm.ErrRecordNotFound) {
		return response.NotFound("error.not_found")
	}
	if q.Error != nil {
		return response.Internal().Wrap(q.Error)
	}
	rows, err := s.aliasRows(ctx, m.ID)
	if err != nil {
		return err
	}
	keep := make([]string, 0, len(rows))
	for _, name := range aliasNames(rows) {
		if name != row.Alias {
			keep = append(keep, name)
		}
	}
	pushErr := s.pushAliases(ctx, m, keep)
	s.recordSync(ctx, SyncKindAlias, row.Alias, pushErr)
	if pushErr != nil {
		return pushErr
	}
	if err := s.db.WithContext(ctx).Delete(&row).Error; err != nil {
		return response.Internal().Wrap(err)
	}
	return nil
}

func (s *Service) aliasRows(ctx context.Context, accountID idgen.ID) ([]MailAlias, error) {
	var rows []MailAlias
	if err := s.db.WithContext(ctx).Where("account_id = ?", int64(accountID)).Order("id ASC").Find(&rows).Error; err != nil {
		return nil, response.Internal().Wrap(err)
	}
	return rows, nil
}

// pushAliases 全量覆盖上游别名列表；未配置管理面时明确失败，不静默只改本地。
func (s *Service) pushAliases(ctx context.Context, m *Mailaccount, list []string) error {
	if s.gw == nil {
		return response.Unavailable("error.unavailable").WithMsg(NotConfiguredMsg)
	}
	if err := s.gw.SetAliases(ctx, m.StalwartPrincipalID, list); err != nil {
		return response.Unavailable("error.unavailable").Wrap(err)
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
