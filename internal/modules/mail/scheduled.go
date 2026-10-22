package mail

// 定时发送：草稿始终存在 Stalwart 里，本模块只存「哪个用户、哪封草稿、什么时候、用哪个身份发」。
// 到点由 worker 通过现有 JMAP 代理提交；不修改 Rust 邮件服务器，也不在本地保存邮件正文。
//
// 可靠性边界：worker 用数据库条件更新抢占任务，多实例只有一个会处理同一条。
// 进程重启时把超过 10 分钟仍处于 sending 的任务标成 failed，不自动重试——
// 上游可能已经收下提交，重试会重复发信；失败原因不写凭据。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/auth"
	"nexemail/core/database"
	"nexemail/core/response"
	"nexemail/core/tenant"
	logmod "nexemail/modules/log"
	"nexemail/pkg/idgen"
	"nexemail/internal/mail/jmap"
)

const (
	scheduledPending  = "pending"
	scheduledSending  = "sending"
	scheduledSent     = "sent"
	scheduledFailed   = "failed"
	scheduledCanceled = "canceled"

	scheduledInterval = 15 * time.Second
	scheduledBatch    = 20
	scheduledMaxAhead = 90 * 24 * time.Hour
	scheduledMinAhead = 5 * time.Second
)

type scheduledSend struct {
	database.TenantModel
	UserID        idgen.ID  `gorm:"column:user_id"`
	AccountID     string    `gorm:"column:account_id"`
	DraftEmailID  string    `gorm:"column:draft_email_id"`
	IdentityID    string    `gorm:"column:identity_id"`
	SentMailboxID string    `gorm:"column:sent_mailbox_id"`
	Subject       string    `gorm:"column:subject"`
	SendAt        time.Time `gorm:"column:send_at"`
	Status        string    `gorm:"column:status"`
	LastError     string    `gorm:"column:last_error"`
}

func (scheduledSend) TableName() string { return "mail_scheduled_send" }

type scheduledView struct {
	ID           string `json:"id"`
	Subject      string `json:"subject"`
	SendAt       string `json:"sendAt"`
	Status       string `json:"status"`
	DraftEmailID string `json:"draftEmailId"`
	Error        string `json:"error,omitempty"`
}

type scheduledForm struct {
	AccountID     string `json:"accountId"`
	DraftEmailID  string `json:"draftEmailId"`
	IdentityID    string `json:"identityId"`
	SentMailboxID string `json:"sentMailboxId"`
	Subject       string `json:"subject"`
	SendAt        string `json:"sendAt"`
}

type scheduledCaller interface {
	Call(ctx context.Context, cred string, body []byte) (int, []byte, error)
}

type scheduledService struct {
	db  *gorm.DB
	log *zap.Logger
	acc accounts
	jm  scheduledCaller
}

func newScheduledService(db *gorm.DB, log *zap.Logger, acc accounts, jm scheduledCaller) *scheduledService {
	if log == nil {
		log = zap.NewNop()
	}
	return &scheduledService{db: db, log: log, acc: acc, jm: jm}
}

// Start 起后台轮询；db/凭据解析/JMAP 调用任一缺失就不启动。
func (s *scheduledService) Start(onClose func(func())) {
	if s == nil || s.db == nil || s.acc == nil || s.jm == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer cancel()
		s.recoverStale(ctx)
		t := time.NewTicker(scheduledInterval)
		defer t.Stop()
		for {
			s.processDue(ctx)
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	if onClose != nil {
		onClose(func() {
			cancel()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				s.log.Warn("mail: 定时发送 worker 停止超时")
			}
		})
	}
}

func (s *scheduledService) recoverStale(ctx context.Context) {
	wctx := tenant.Skip(ctx)
	res := s.db.WithContext(wctx).Model(&scheduledSend{}).
		Where("status = ? AND updated_at < ?", scheduledSending, time.Now().Add(-10*time.Minute)).
		Updates(map[string]any{"status": scheduledFailed, "last_error": "worker 重启，任务未完成"})
	if res.Error != nil {
		s.log.Warn("mail: 恢复定时发送任务失败", zap.Error(res.Error))
	}
}

func (s *scheduledService) processDue(ctx context.Context) {
	wctx := tenant.Skip(ctx)
	var rows []scheduledSend
	if err := s.db.WithContext(wctx).
		Where("status = ? AND send_at <= ?", scheduledPending, time.Now()).
		Order("send_at asc").Limit(scheduledBatch).Find(&rows).Error; err != nil {
		s.log.Warn("mail: 读取到期定时发送失败", zap.Error(err))
		return
	}
	for i := range rows {
		row := rows[i]
		claim := s.db.WithContext(wctx).Model(&scheduledSend{}).
			Where("id = ? AND status = ?", row.ID, scheduledPending).
			Update("status", scheduledSending)
		if claim.Error != nil || claim.RowsAffected != 1 {
			continue
		}
		err := s.submit(wctx, row)
		updates := map[string]any{"status": scheduledSent, "last_error": ""}
		if err != nil {
			updates["status"] = scheduledFailed
			updates["last_error"] = clipRunes(err.Error(), 500)
			s.log.Warn("mail: 定时发送失败", zap.Int64("task", int64(row.ID)), zap.String("reason", clipRunes(err.Error(), 200)))
		}
		if uerr := s.db.WithContext(wctx).Model(&scheduledSend{}).Where("id = ?", row.ID).Updates(updates).Error; uerr != nil {
			s.log.Warn("mail: 定时发送状态写回失败", zap.Int64("task", int64(row.ID)), zap.Error(uerr))
		}
	}
}

func (s *scheduledService) submit(ctx context.Context, row scheduledSend) error {
	cred, err := s.acc.CredentialFor(ctx, int64(row.UserID), row.AccountID)
	if err != nil {
		return fmt.Errorf("凭据解析失败")
	}
	body, err := json.Marshal(map[string]any{
		"using": []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"},
		"methodCalls": []any{
			[]any{"EmailSubmission/set", map[string]any{
				"accountId": row.AccountID,
				"create": map[string]any{"auto": map[string]any{
					"identityId": row.IdentityID,
					"emailId":    row.DraftEmailID,
				}},
			}, "s"},
		},
	})
	if err != nil {
		return fmt.Errorf("组装提交请求失败")
	}
	status, data, err := s.jm.Call(ctx, cred, body)
	if err != nil {
		return fmt.Errorf("邮件服务不可用")
	}
	if status/100 != 2 {
		return fmt.Errorf("邮件服务返回 HTTP %d", status)
	}
	if err := checkSubmission(data); err != nil {
		return err
	}
	if row.SentMailboxID != "" {
		if err := s.moveToSent(ctx, cred, row); err != nil {
			// 提交已经成功，搬草稿只是收尾；不能因为收尾失败把任务标成未发送。
			s.log.Warn("mail: 定时发送已提交，但草稿搬移失败",
				zap.Int64("task", int64(row.ID)), zap.String("reason", clipRunes(err.Error(), 200)))
		}
	}
	return nil
}

func (s *scheduledService) moveToSent(ctx context.Context, cred string, row scheduledSend) error {
	body, err := json.Marshal(map[string]any{
		"using": []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"},
		"methodCalls": []any{
			[]any{"Email/set", map[string]any{
				"accountId": row.AccountID,
				"update": map[string]any{row.DraftEmailID: map[string]any{
					"mailboxIds": map[string]bool{row.SentMailboxID: true},
				}},
			}, "m"},
		},
	})
	if err != nil {
		return err
	}
	status, data, err := s.jm.Call(ctx, cred, body)
	if err != nil {
		return err
	}
	if status/100 != 2 {
		return fmt.Errorf("HTTP %d", status)
	}
	var out struct {
		MethodResponses []json.RawMessage `json:"methodResponses"`
	}
	if json.Unmarshal(data, &out) != nil || len(out.MethodResponses) == 0 {
		return fmt.Errorf("响应无法解析")
	}
	var entry []json.RawMessage
	if json.Unmarshal(out.MethodResponses[0], &entry) != nil || len(entry) < 2 {
		return fmt.Errorf("响应形状不对")
	}
	var name string
	_ = json.Unmarshal(entry[0], &name)
	if name == "error" {
		return fmt.Errorf("邮件服务拒绝搬移")
	}
	var args struct {
		Updated    map[string]json.RawMessage `json:"updated"`
		NotUpdated map[string]json.RawMessage `json:"notUpdated"`
	}
	if json.Unmarshal(entry[1], &args) != nil || len(args.NotUpdated) > 0 || len(args.Updated) == 0 {
		return fmt.Errorf("草稿没有搬进已发送")
	}
	return nil
}

func checkSubmission(data []byte) error {
	var out struct {
		MethodResponses []json.RawMessage `json:"methodResponses"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return fmt.Errorf("邮件服务响应无法解析")
	}
	for _, raw := range out.MethodResponses {
		var entry []json.RawMessage
		if json.Unmarshal(raw, &entry) != nil || len(entry) < 2 {
			continue
		}
		var name string
		_ = json.Unmarshal(entry[0], &name)
		if name == "error" {
			var e struct {
				Type string `json:"type"`
			}
			_ = json.Unmarshal(entry[1], &e)
			return fmt.Errorf("邮件服务拒绝提交：%s", clipRunes(e.Type, 80))
		}
		if name != "EmailSubmission/set" {
			continue
		}
		var args struct {
			Created    map[string]json.RawMessage `json:"created"`
			NotCreated map[string]struct {
				Type string `json:"type"`
			} `json:"notCreated"`
		}
		if err := json.Unmarshal(entry[1], &args); err != nil {
			return fmt.Errorf("提交响应无法解析")
		}
		if len(args.NotCreated) > 0 {
			for _, v := range args.NotCreated {
				return fmt.Errorf("邮件服务拒绝提交：%s", clipRunes(v.Type, 80))
			}
		}
		if len(args.Created) == 0 {
			return fmt.Errorf("邮件服务没有返回提交证据")
		}
		return nil
	}
	return fmt.Errorf("邮件服务没有返回提交结果")
}

func (s *scheduledService) Create(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	var f scheduledForm
	if err := c.ShouldBindJSON(&f); err != nil {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	f.AccountID = strings.TrimSpace(f.AccountID)
	f.DraftEmailID = strings.TrimSpace(f.DraftEmailID)
	f.IdentityID = strings.TrimSpace(f.IdentityID)
	f.SentMailboxID = strings.TrimSpace(f.SentMailboxID)
	if f.AccountID == "" || f.DraftEmailID == "" || f.IdentityID == "" ||
		len(f.AccountID) > 64 || len(f.DraftEmailID) > 128 || len(f.IdentityID) > 128 || len(f.SentMailboxID) > 128 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	at, err := time.Parse(time.RFC3339, f.SendAt)
	if err != nil || at.Before(time.Now().Add(scheduledMinAhead)) || at.After(time.Now().Add(scheduledMaxAhead)) {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	list, err := s.acc.AccountsForUser(c.Request.Context(), int64(cl.UserID))
	if err != nil {
		response.Fail(c, err)
		return
	}
	owned := false
	for _, a := range list {
		if a.StalwartAccountId == f.AccountID && a.Provisioned {
			owned = true
			break
		}
	}
	if !owned {
		response.Fail(c, response.Forbidden("error.mail_access_denied"))
		return
	}
	row := &scheduledSend{
		UserID:        cl.UserID,
		AccountID:     f.AccountID,
		DraftEmailID:  f.DraftEmailID,
		IdentityID:    f.IdentityID,
		SentMailboxID: f.SentMailboxID,
		Subject:       clipRunes(strings.TrimSpace(f.Subject), 200),
		SendAt:        at.UTC(),
		Status:        scheduledPending,
	}
	if err := s.db.WithContext(c.Request.Context()).Create(row).Error; err != nil {
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	response.OK(c, scheduledToView(row))
}

func (s *scheduledService) List(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	var rows []scheduledSend
	err := s.db.WithContext(c.Request.Context()).
		Where("user_id = ? AND status IN ?", cl.UserID, []string{scheduledPending, scheduledSending, scheduledFailed}).
		Order("send_at asc").Limit(50).Find(&rows).Error
	if err != nil {
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	out := make([]scheduledView, 0, len(rows))
	for i := range rows {
		out = append(out, scheduledToView(&rows[i]))
	}
	response.OK(c, out)
}

func (s *scheduledService) Cancel(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	res := s.db.WithContext(c.Request.Context()).Model(&scheduledSend{}).
		Where("id = ? AND user_id = ? AND status = ?", id, cl.UserID, scheduledPending).
		Update("status", scheduledCanceled)
	if res.Error != nil {
		response.Fail(c, response.Internal().Wrap(res.Error))
		return
	}
	if res.RowsAffected != 1 {
		var row scheduledSend
		err := s.db.WithContext(c.Request.Context()).Where("id = ? AND user_id = ?", id, cl.UserID).First(&row).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			response.Fail(c, response.NotFound("error.not_found"))
			return
		}
		response.Fail(c, response.Conflict("error.conflict"))
		return
	}
	response.OK(c, gin.H{"id": c.Param("id")})
}

func scheduledAudit(typ string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if s := logmod.Default(); s != nil {
			s.Middleware("邮箱", typ)(c)
			return
		}
		c.Next()
	}
}

func scheduledToView(row *scheduledSend) scheduledView {
	return scheduledView{
		ID:           strconv.FormatInt(int64(row.ID), 10),
		Subject:      row.Subject,
		SendAt:       row.SendAt.UTC().Format(time.RFC3339),
		Status:       row.Status,
		DraftEmailID: row.DraftEmailID,
		Error:        row.LastError,
	}
}

func clipRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	return string(r[:n])
}

// 编译期确认 *jmap.Proxy 满足 worker 的调用接口。
var _ scheduledCaller = (*jmap.Proxy)(nil)
