package mailaccount

import (
	"context"

	"go.uber.org/zap"

	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/core/secret"
	"nexemail/pkg/idgen"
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

// IssuePassword 轮换邮箱口令：生成新口令 → 写回上游那一把唯一凭据 → 加密落库 →
// 明文只在本次响应里出现一次，台账只存密文。
//
// 实测（社区版 0.16.26）每个账号只允许一把 Password，且 x:AppPassword 建不出来，
// 所以这个动作是**换掉**当前口令而不是**再加一把**：轮换后所有第三方客户端都要用新口令重新登录。
// 界面文案必须与这句话一致，否则用户会以为旧口令还能用。
func (s *Service) IssuePassword(ctx context.Context, accountID idgen.ID, f PasswordForm) (*IssuedPassword, error) {
	m, err := s.get(ctx, accountID)
	if err != nil {
		return nil, err
	}
	if m.StalwartAccountID == "" || m.StalwartDomainID == "" {
		return nil, response.Conflict("error.conflict").WithMsg("邮箱尚未开通，无法重置口令")
	}
	if !isEnabled(m.Status) {
		return nil, response.Conflict("error.conflict").WithMsg("邮箱已停用，先启用再重置口令")
	}
	gw, err := s.gateway()
	if err != nil {
		return nil, err
	}
	// 实测（0.16.26 社区版）：`credentials.0.expiresAt` 写得进去、也回读得到，但**上游根本不强制**——
	// 把过期时间设成两天前，邮箱照样能 Basic 登录拿到 200。
	// 所以这里必须明确拒绝，而不是接住 ExpireDays 存进台账：那会让人以为口令几天后自动失效，
	// 真实风险是口令早已泄了却还在用。要失效请重置口令或停用邮箱（两者都实测有效）。
	if f.ExpireDays > 0 {
		return nil, response.Conflict("error.conflict").WithMsg(
			"邮件服务不会强制执行口令过期时间（实测设为已过期仍能登录），因此不支持按天数过期；" +
				"要停止访问请重置口令或停用该邮箱")
	}
	password, err := generateMailPassword()
	if err != nil {
		return nil, err
	}
	defer func() { password = "" }()

	if err := gw.SetCredential(ctx, m.StalwartDomainID, m.StalwartAccountID, password); err != nil {
		// 唯一出口：响应体（handler）、台账与日志都从这条 wrapped 拿文本，所以口令必须交给它。
		wrapped := s.upstreamErr(err, password)
		s.recordSync(ctx, SyncKindPassword, accountID.String(), wrapped, password)
		return nil, wrapped
	}
	cipherText, err := secret.Encrypt(password)
	if err != nil {
		return nil, response.Internal().Wrap(err)
	}
	row := &MailAppPassword{
		AccountID:  m.ID,
		Label:      orDefault(f.Label, DefaultPasswordLabel),
		CredCipher: cipherText,
		// 上游不回填 credentialId（update 的响应只有 updated:{id:null}），所以这列留空。
		AppPasswordID: "",
	}
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		tx = tx.WithContext(ctx)
		// 一个账号只有一把口令：把此前的台账行都标成已失效，保证「最多一条未失效」这条不变式，
		// 也让 mock 与真库给出同一份语义。
		if e := tx.Model(&MailAppPassword{}).
			Where("account_id = ? AND revoked = ?", int64(m.ID), false).
			Update("revoked", true).Error; e != nil {
			return e
		}
		if e := tx.Create(row).Error; e != nil {
			return e
		}
		// 当前生效的凭据永远以 mailaccount.cred_cipher 为准；台账行只是历史与展示。
		return tx.Model(&Mailaccount{}).Where("id = ?", int64(m.ID)).
			Update("cred_cipher", cipherText).Error
	})
	if err != nil {
		e := response.Internal().Wrap(err)
		s.recordSync(ctx, SyncKindPassword, accountID.String(), e, password)
		return nil, e
	}
	s.recordSync(ctx, SyncKindPassword, accountID.String(), nil)
	v := row.toPasswordView()
	s.log.Info("mailaccount: 已重置邮箱口令", zap.Int64("accountId", int64(m.ID)))
	return &IssuedPassword{PasswordView: v, Password: password}, nil
}

// RevokePassword 在这个上游版本做不到：社区版一个账号只有一把口令，没有可单独吊销的第二把。
// 想停止访问就走 IssuePassword（重置口令）或把邮箱停用（清空凭据），两者都已实测有效。
func (s *Service) RevokePassword(ctx context.Context, accountID, passwordID idgen.ID) error {
	return response.Conflict("error.conflict").WithMsg(
		"当前邮件服务每个邮箱只支持一把口令，无法单独吊销；要停止访问请重置口令或停用该邮箱")
}
