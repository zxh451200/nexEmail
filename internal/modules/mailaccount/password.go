package mailaccount

import (
	"errors"
	"time"

	"go.uber.org/zap"

	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/core/secret"
	"nexemail/pkg/idgen"

	"context"
)

// ListPasswords 返回某邮箱的口令台账（只有标签与对象 id，没有明文也没有密文）。
func (s *Service) ListPasswords(ctx context.Context, accountID idgen.ID) ([]PasswordView, error) {
	if _, err := s.get(ctx, accountID); err != nil {
		return nil, err
	}
	var rows []MailAppPassword
	if err := s.db.WithContext(ctx).Where("account_id = ?", int64(accountID)).
		Order("id DESC").Find(&rows).Error; err != nil {
		return nil, response.Internal().Wrap(err)
	}
	out := make([]PasswordView, len(rows))
	for i := range rows {
		out[i] = rows[i].toPasswordView()
	}
	return out, nil
}

// IssuePassword 再签发一把应用专用口令。
// 返回的 IssuedPassword.Password 是明文，只在这一次响应里出现一次；台账里只存密文。
func (s *Service) IssuePassword(ctx context.Context, accountID idgen.ID, f PasswordForm) (*IssuedPassword, error) {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return nil, err
	}
	if m.StalwartPrincipalID == "" {
		return nil, response.Conflict("error.conflict").WithMsg("邮箱尚未开通，无法签发口令")
	}
	if !isEnabled(m.Status) {
		return nil, response.Conflict("error.conflict").WithMsg("邮箱已停用，先启用再签发口令")
	}
	gw, err := s.gateway()
	if err != nil {
		return nil, err
	}
	label := orDefault(f.Label, "应用专用口令")
	expire := f.ExpireDays
	if expire < 0 {
		expire = DefaultPasswordExpireDays
	}
	password, appPasswordID, err := gw.CreateAppPassword(ctx, m.StalwartPrincipalID, label, expire)
	if err != nil {
		err = upstreamErr(err)
		s.recordSync(ctx, SyncKindPassword, accountID.String(), err)
		return nil, err
	}
	defer func() { password = "" }()
	cipherText, err := secret.Encrypt(password)
	if err != nil {
		return nil, response.Internal().Wrap(err)
	}
	row := &MailAppPassword{
		AccountID:     m.ID,
		Label:         label,
		CredCipher:    cipherText,
		AppPasswordID: appPasswordID,
	}
	if err := s.db.WithContext(ctx).Create(row).Error; err != nil {
		err = response.Internal().Wrap(err)
		s.recordSync(ctx, SyncKindPassword, accountID.String(), err)
		return nil, err
	}
	s.recordSync(ctx, SyncKindPassword, accountID.String(), nil)
	v := row.toPasswordView()
	s.log.Info("mailaccount: 已签发应用专用口令",
		zap.Int64("accountId", int64(m.ID)), zap.String("appPasswordId", appPasswordID))
	return &IssuedPassword{PasswordView: v, Password: password}, nil
}

// RevokePassword 吊销一把口令：先让上游删掉，再把台账置为已吊销。
// 被吊销的口令如果是账号当前使用的那把，凭据取用会失败——这是期望行为（用户得重新拿新口令）。
func (s *Service) RevokePassword(ctx context.Context, accountID, passwordID idgen.ID) error {
	var row MailAppPassword
	err := s.db.WithContext(ctx).Where("id = ? AND account_id = ?", int64(passwordID), int64(accountID)).
		First(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.NotFound("error.not_found")
		}
		return response.Internal().Wrap(err)
	}
	if row.Revoked {
		return nil // 幂等
	}
	gw, err := s.gateway()
	if err != nil {
		return err
	}
	if row.AppPasswordID != "" {
		if err := gw.RevokeAppPassword(ctx, row.AppPasswordID); err != nil {
			wrapped := upstreamErr(err)
			s.recordSync(ctx, SyncKindPassword, accountID.String(), wrapped)
			return wrapped
		}
	}
	if err := s.db.WithContext(ctx).Model(&MailAppPassword{}).Where("id = ?", int64(row.ID)).
		Updates(map[string]any{"revoked": true, "updated_at": time.Now().UTC()}).Error; err != nil {
		return response.Internal().Wrap(err)
	}
	s.recordSync(ctx, SyncKindPassword, accountID.String(), nil)
	s.log.Info("mailaccount: 已吊销应用专用口令",
		zap.Int64("accountId", int64(accountID)), zap.Int64("passwordId", int64(row.ID)))
	return nil
}
