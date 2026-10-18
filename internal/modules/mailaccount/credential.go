package mailaccount

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/response"
	"nexemail/core/secret"
	"nexemail/pkg/idgen"
)

// lastTouch 给 last_used_at 的写入做节流：webmail 每个 JMAP 请求都会取一次凭据，
// 每次都写库会把这张表写热，所以一分钟内同一个账号只记一次。
var lastTouch sync.Map

// CredentialFor 按「用户 + Stalwart 账号 id」取该邮箱的明文凭据，供 webmail 代理登录上游。
//
// 安全边界（三行缺一不可，改动前先想清楚）：
//  1. 归属校验：行上的 user_id 必须就是请求者；
//  2. 状态校验：停用账号一律不给凭据；
//  3. 错误信息统一、且绝不包含凭据（明文或密文都不行）。
//
// 返回的明文只应由调用方立刻用于一次上游请求，不落库、不写日志、不进响应体。
func (s *Service) CredentialFor(ctx context.Context, userID int64, stalwartAccountID string) (string, error) {
	if strings.TrimSpace(stalwartAccountID) == "" {
		return "", response.BadRequest("error.bad_request")
	}
	var m Mailaccount
	// 查询条件里就带上 user_id：上游的账号 id 很短（实测是 "d"、"b" 这种），
	// 而 stalwart_account_id 上没有唯一索引（未开通的行存的是空串，不能加唯一）。
	// 只按对象 id 取 First 会让「同 id 的两行」里 id 最小的那行永远赢，另一个人恒被拒。
	// 归属与状态仍在下面显式校验（纵深防御，也保证拒绝文案完全一致）。
	err := s.db.WithContext(ctx).
		Where("stalwart_account_id = ? AND user_id = ?", stalwartAccountID, userID).First(&m).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", deniedCredential()
	}
	if err != nil {
		return "", response.Internal().Wrap(err)
	}
	// 归属校验
	if int64(m.UserID) != userID {
		return "", deniedCredential()
	}
	// 状态校验
	if !isEnabled(m.Status) {
		return "", deniedCredential()
	}
	if m.CredCipher == "" {
		return "", deniedCredential()
	}
	// secret 的 Default 在 router 启动时才就绪：每次现取，不在 init/Register 里缓存。
	plain, err := secret.Decrypt(m.CredCipher)
	if err != nil || plain == "" {
		// 解密失败可能是主密钥换过：只给统一提示，细节进日志（日志里没有凭据）。
		s.log.Warn("mailaccount: 凭据解密失败", zap.Int64("accountId", int64(m.ID)), zap.Error(err))
		return "", deniedCredential()
	}
	s.touchUsed(ctx, m.ID)
	// 实测数据面只认 Basic，所以凭据的形式是 `邮箱地址:口令`：
	// 代理不解开它，只 base64 进 Authorization 头（见 internal/mail/jmap 的 basicHeader）。
	return m.Email + ":" + plain, nil
}

// deniedCredential 是统一的拒绝：不区分「不存在 / 不属于你 / 已停用 / 未开通」，
// 免得这个接口变成账号存在性探测器。文案里没有任何凭据痕迹。
func deniedCredential() error {
	return response.Forbidden("error.forbidden").WithMsg("邮箱不存在、不属于当前用户或已停用")
}

// AccountsForUser 返回该用户名下所有启用邮箱（View 白名单，不含任何凭据列）。
func (s *Service) AccountsForUser(ctx context.Context, userID int64) ([]View, error) {
	var rows []Mailaccount
	if err := s.db.WithContext(ctx).Where("user_id = ?", userID).Order("id DESC").Find(&rows).Error; err != nil {
		return nil, response.Internal().Wrap(err)
	}
	out := make([]View, 0, len(rows))
	for i := range rows {
		if !isEnabled(rows[i].Status) {
			continue
		}
		out = append(out, toView(&rows[i]))
	}
	return out, nil
}

// recipientScanRows 是补全一次最多**扫描**的行数（不是返回条数）：
// 补全发生在输入框里，不该因为租户变大就退化成全表读；超出的部分靠关键词收敛。
const recipientScanRows = 200

// Recipient 是收件人补全返回的一条目录项。
type Recipient struct {
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
}

// Recipients 给 webmail 的收件人补全用：本租户内已启用且已开通的邮箱地址。
// 刻意不复用后台 GET /users：那条路由要 user:list，而「会用邮箱」与「能翻后台用户表」是两回事——
// 只有邮箱权限的人也该能把邮件发给同事，反过来也不该因为他能发信就看到用户表。
// 返回里只有显示名与地址：没有用户 id、没有凭据、没有配额。
func (s *Service) Recipients(ctx context.Context, keyword string, limit int) ([]Recipient, error) {
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	var rows []Mailaccount
	q := s.db.WithContext(ctx).Order("id DESC").Limit(recipientScanRows)
	if kw := likeKeyword(keyword); kw != "" {
		like := "%" + kw + "%"
		q = q.Where("LOWER(email) LIKE ? OR LOWER(display_name) LIKE ?", like, like)
	}
	if err := q.Find(&rows).Error; err != nil {
		return nil, response.Internal().Wrap(err)
	}
	out := make([]Recipient, 0, limit)
	for i := range rows {
		m := &rows[i]
		if !isEnabled(m.Status) || !m.isProvisioned() {
			continue
		}
		out = append(out, Recipient{Email: m.Email, DisplayName: m.DisplayName})
		if len(out) == limit {
			break
		}
	}
	return out, nil
}

// likeKeyword 把搜索词整成可以直接拼进 LIKE 的样子：小写、去首尾空白、丢掉 % _ 与反斜杠。
// 不丢 % 与 _ 的话，在补全框里输入一个 % 就等于「导出全租户邮箱」，而这条接口只是给人名用的。
// 反斜杠也要丢：MySQL 的 LIKE 默认把 `\` 当转义符（不写 ESCAPE 也生效），留着它就能把下一个字符
// 转成字面量，两个引擎还会因此行为分叉。
// 不用 ESCAPE 子句是因为它跨引擎不兼容：MySQL 里 '\\' 是一个反斜杠，
// Postgres 在 standard_conforming_strings 下是两个字面字符，直接报错。
func likeKeyword(s string) string {
	return strings.NewReplacer("%", "", "_", "", `\`, "").Replace(strings.ToLower(strings.TrimSpace(s)))
}

// touchUsed 异步节流更新 last_used_at；失败只记 warning。
func (s *Service) touchUsed(ctx context.Context, id idgen.ID) {
	if v, ok := lastTouch.Load(id); ok && time.Since(v.(time.Time)) < time.Minute {
		return
	}
	lastTouch.Store(id, time.Now())
	go func() {
		cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := s.db.WithContext(cctx).Model(&Mailaccount{}).
			Where("id = ?", int64(id)).
			Update("last_used_at", time.Now().UTC()).Error; err != nil {
			s.log.Warn("mailaccount: 更新 last_used_at 失败", zap.Int64("accountId", int64(id)), zap.Error(err))
		}
	}()
}
