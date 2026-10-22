package mail

// 稍后处理：邮件移到 Snoozed 邮箱，到点由 worker 移回收件箱。
// 只改 Go 与 JMAP 调用；Rust 邮件服务器不动，正文与凭据都不进本地库。

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/auth"
	"nexemail/core/database"
	"nexemail/core/response"
	"nexemail/core/tenant"
	"nexemail/pkg/idgen"
)

const (
	snoozePending  = "pending"
	snoozeSending  = "sending"
	snoozeDone     = "done"
	snoozeFailed   = "failed"
	snoozeCanceled = "canceled"

	snoozeInterval = 15 * time.Second
	snoozeBatch    = 20
	snoozeMaxAhead = 90 * 24 * time.Hour
	snoozeMinAhead = time.Minute
	snoozeBatchMax = 50
)

type snoozeRow struct {
	database.TenantModel
	UserID    idgen.ID  `gorm:"column:user_id"`
	AccountID string    `gorm:"column:account_id"`
	EmailID   string    `gorm:"column:email_id"`
	Subject   string    `gorm:"column:subject"`
	WakeAt    time.Time `gorm:"column:wake_at"`
	InboxID   string    `gorm:"column:inbox_id"`
	SnoozedID string    `gorm:"column:snoozed_id"`
	Status    string    `gorm:"column:status"`
	LastError string    `gorm:"column:last_error"`
}

func (snoozeRow) TableName() string { return "mail_snooze" }

type snoozeView struct {
	ID      string `json:"id"`
	Subject string `json:"subject"`
	WakeAt  string `json:"wakeAt"`
	Status  string `json:"status"`
	EmailID string `json:"emailId"`
	Error   string `json:"error,omitempty"`
}

type snoozeItem struct {
	EmailID string `json:"emailId"`
	Subject string `json:"subject"`
}

type snoozeForm struct {
	AccountID string       `json:"accountId"`
	Items     []snoozeItem `json:"items"`
	WakeAt    string       `json:"wakeAt"`
}

type snoozeService struct {
	db  *gorm.DB
	log *zap.Logger
	acc accounts
	jm  scheduledCaller
}

func newSnoozeService(db *gorm.DB, log *zap.Logger, acc accounts, jm scheduledCaller) *snoozeService {
	if log == nil {
		log = zap.NewNop()
	}
	return &snoozeService{db: db, log: log, acc: acc, jm: jm}
}

func (s *snoozeService) Start(onClose func(func())) {
	if s == nil || s.db == nil || s.acc == nil || s.jm == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer cancel()
		s.recoverStale(ctx)
		t := time.NewTicker(snoozeInterval)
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
				s.log.Warn("mail: 稍后处理 worker 停止超时")
			}
		})
	}
}

func (s *snoozeService) recoverStale(ctx context.Context) {
	wctx := tenant.Skip(ctx)
	if err := s.db.WithContext(wctx).Model(&snoozeRow{}).
		Where("status = ? AND updated_at < ?", snoozeSending, time.Now().Add(-10*time.Minute)).
		Updates(map[string]any{"status": snoozeFailed, "last_error": "worker 重启，任务未完成"}).Error; err != nil {
		s.log.Warn("mail: 恢复稍后处理任务失败", zap.Error(err))
	}
}

func (s *snoozeService) processDue(ctx context.Context) {
	wctx := tenant.Skip(ctx)
	var rows []snoozeRow
	if err := s.db.WithContext(wctx).
		Where("status = ? AND wake_at <= ?", snoozePending, time.Now()).
		Order("wake_at asc").Limit(snoozeBatch).Find(&rows).Error; err != nil {
		s.log.Warn("mail: 读取到期稍后处理失败", zap.Error(err))
		return
	}
	for i := range rows {
		row := rows[i]
		claim := s.db.WithContext(wctx).Model(&snoozeRow{}).
			Where("id = ? AND status = ?", row.ID, snoozePending).Update("status", snoozeSending)
		if claim.Error != nil || claim.RowsAffected != 1 {
			continue
		}
		err := s.restore(wctx, row)
		updates := map[string]any{"status": snoozeDone, "last_error": ""}
		if err != nil {
			updates["status"] = snoozeFailed
			updates["last_error"] = clipRunes(err.Error(), 500)
			s.log.Warn("mail: 稍后处理移回失败", zap.Int64("task", int64(row.ID)), zap.String("reason", clipRunes(err.Error(), 200)))
		}
		_ = s.db.WithContext(wctx).Model(&snoozeRow{}).Where("id = ?", row.ID).Updates(updates).Error
	}
}

func (s *snoozeService) credential(ctx context.Context, row snoozeRow) (string, error) {
	return s.acc.CredentialFor(ctx, int64(row.UserID), row.AccountID)
}

func (s *snoozeService) restore(ctx context.Context, row snoozeRow) error {
	cred, err := s.credential(ctx, row)
	if err != nil {
		return errors.New("凭据解析失败")
	}
	return s.move(ctx, cred, row.AccountID, row.EmailID, row.InboxID)
}

func (s *snoozeService) Create(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	var f snoozeForm
	if err := c.ShouldBindJSON(&f); err != nil {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	f.AccountID = strings.TrimSpace(f.AccountID)
	if f.AccountID == "" || len(f.AccountID) > 64 || len(f.Items) == 0 || len(f.Items) > snoozeBatchMax {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	at, err := time.Parse(time.RFC3339, f.WakeAt)
	if err != nil || at.Before(time.Now().Add(snoozeMinAhead)) || at.After(time.Now().Add(snoozeMaxAhead)) {
		response.Fail(c, response.BadRequest("error.bad_request"))
		return
	}
	seen := map[string]bool{}
	for i := range f.Items {
		f.Items[i].EmailID = strings.TrimSpace(f.Items[i].EmailID)
		if f.Items[i].EmailID == "" || len(f.Items[i].EmailID) > 128 || seen[f.Items[i].EmailID] {
			response.Fail(c, response.BadRequest("error.bad_request"))
			return
		}
		seen[f.Items[i].EmailID] = true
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
	cred, err := s.acc.CredentialFor(c.Request.Context(), int64(cl.UserID), f.AccountID)
	if err != nil {
		response.Fail(c, err)
		return
	}
	inboxID, snoozedID, err := s.ensureMailboxes(c.Request.Context(), cred, f.AccountID)
	if err != nil {
		response.Fail(c, response.Unavailable("error.unavailable"))
		return
	}
	moved := make([]string, 0, len(f.Items))
	for _, item := range f.Items {
		if err := s.move(c.Request.Context(), cred, f.AccountID, item.EmailID, snoozedID); err != nil {
			for _, id := range moved {
				_ = s.move(c.Request.Context(), cred, f.AccountID, id, inboxID)
			}
			response.Fail(c, response.Unavailable("error.unavailable"))
			return
		}
		moved = append(moved, item.EmailID)
	}
	rows := make([]snoozeRow, 0, len(f.Items))
	for _, item := range f.Items {
		rows = append(rows, snoozeRow{
			UserID: cl.UserID, AccountID: f.AccountID, EmailID: item.EmailID,
			Subject: clipRunes(strings.TrimSpace(item.Subject), 200),
			WakeAt: at.UTC(), InboxID: inboxID, SnoozedID: snoozedID, Status: snoozePending,
		})
	}
	if err := s.db.WithContext(c.Request.Context()).Create(&rows).Error; err != nil {
		for _, id := range moved {
			_ = s.move(c.Request.Context(), cred, f.AccountID, id, inboxID)
		}
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	out := make([]snoozeView, 0, len(rows))
	for i := range rows {
		out = append(out, snoozeToView(&rows[i]))
	}
	response.OK(c, out)
}

func (s *snoozeService) List(c *gin.Context) {
	cl := auth.ClaimsFrom(c)
	if cl == nil || cl.UserID == 0 {
		response.Fail(c, response.Unauthorized("error.unauthorized"))
		return
	}
	var rows []snoozeRow
	err := s.db.WithContext(c.Request.Context()).
		Where("user_id = ? AND status IN ?", cl.UserID, []string{snoozePending, snoozeSending, snoozeFailed}).
		Order("wake_at asc").Limit(50).Find(&rows).Error
	if err != nil {
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	out := make([]snoozeView, 0, len(rows))
	for i := range rows {
		out = append(out, snoozeToView(&rows[i]))
	}
	response.OK(c, out)
}

func (s *snoozeService) Cancel(c *gin.Context) {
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
	var row snoozeRow
	err = s.db.WithContext(c.Request.Context()).Where("id = ? AND user_id = ?", id, cl.UserID).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		response.Fail(c, response.NotFound("error.not_found"))
		return
	}
	if err != nil {
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	if row.Status != snoozePending {
		response.Fail(c, response.Conflict("error.conflict"))
		return
	}
	if err := s.restore(c.Request.Context(), row); err != nil {
		// 移回失败时保留 pending，让 worker 继续按原时间处理。
		response.Fail(c, response.Unavailable("error.unavailable"))
		return
	}
	if err := s.db.WithContext(c.Request.Context()).Model(&snoozeRow{}).
		Where("id = ? AND status = ?", row.ID, snoozePending).
		Update("status", snoozeCanceled).Error; err != nil {
		response.Fail(c, response.Internal().Wrap(err))
		return
	}
	response.OK(c, gin.H{"id": c.Param("id")})
}

func (s *snoozeService) ensureMailboxes(ctx context.Context, cred, accountID string) (inboxID, snoozedID string, err error) {
	args, err := s.jmapCall(ctx, cred, accountID, "Mailbox/get", map[string]any{
		"properties": []string{"id", "name", "role"},
	})
	if err != nil {
		return "", "", err
	}
	list, _ := args["list"].([]any)
	for _, raw := range list {
		m, _ := raw.(map[string]any)
		if m == nil {
			continue
		}
		role := strings.ToLower(strings.TrimSpace(stringOf(m["role"])))
		name := strings.ToLower(strings.TrimSpace(stringOf(m["name"])))
		if role == "inbox" {
			inboxID = stringOf(m["id"])
		}
		if name == "snoozed" {
			snoozedID = stringOf(m["id"])
		}
	}
	if inboxID == "" {
		return "", "", errors.New("no inbox")
	}
	if snoozedID != "" {
		return inboxID, snoozedID, nil
	}
	created, err := s.jmapCall(ctx, cred, accountID, "Mailbox/set", map[string]any{
		"create": map[string]any{"new": map[string]any{"name": "Snoozed", "role": nil}},
	})
	if err != nil {
		return "", "", err
	}
	if obj, _ := created["created"].(map[string]any); obj != nil {
		if item, _ := obj["new"].(map[string]any); item != nil {
			snoozedID = stringOf(item["id"])
		}
	}
	if snoozedID == "" {
		return "", "", errors.New("snoozed mailbox not created")
	}
	return inboxID, snoozedID, nil
}

func (s *snoozeService) move(ctx context.Context, cred, accountID, emailID, mailboxID string) error {
	args, err := s.jmapCall(ctx, cred, accountID, "Email/set", map[string]any{
		"update": map[string]any{emailID: map[string]any{
			"mailboxIds": map[string]bool{mailboxID: true},
		}},
	})
	if err != nil {
		return err
	}
	if updated, _ := args["updated"].(map[string]any); updated != nil {
		if _, ok := updated[emailID]; ok {
			return nil
		}
	}
	if not, _ := args["notUpdated"].(map[string]any); not != nil {
		if item, _ := not[emailID].(map[string]any); item != nil {
			if typ := stringOf(item["type"]); typ != "" {
				return errors.New(typ)
			}
		}
	}
	return errors.New("email not updated")
}

func (s *snoozeService) jmapCall(ctx context.Context, cred, accountID, method string, args map[string]any) (map[string]any, error) {
	callArgs := map[string]any{"accountId": accountID}
	for k, v := range args {
		callArgs[k] = v
	}
	body, err := json.Marshal(map[string]any{
		"using": []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"},
		"methodCalls": []any{
			[]any{method, callArgs, "c1"},
		},
	})
	if err != nil {
		return nil, err
	}
	status, data, err := s.jm.Call(ctx, cred, body)
	if err != nil {
		return nil, err
	}
	if status/100 != 2 {
		return nil, errors.New("upstream http error")
	}
	var out struct {
		MethodResponses []json.RawMessage `json:"methodResponses"`
	}
	if err := json.Unmarshal(data, &out); err != nil || len(out.MethodResponses) == 0 {
		return nil, errors.New("invalid jmap response")
	}
	var entry []json.RawMessage
	if err := json.Unmarshal(out.MethodResponses[0], &entry); err != nil || len(entry) < 2 {
		return nil, errors.New("invalid jmap method response")
	}
	var name string
	_ = json.Unmarshal(entry[0], &name)
	var result map[string]any
	if err := json.Unmarshal(entry[1], &result); err != nil {
		return nil, errors.New("invalid jmap arguments")
	}
	if name == "error" {
		return nil, errors.New(stringOf(result["type"]))
	}
	return result, nil
}

func snoozeToView(row *snoozeRow) snoozeView {
	return snoozeView{
		ID:      strconv.FormatInt(int64(row.ID), 10),
		Subject: row.Subject,
		WakeAt:  row.WakeAt.UTC().Format(time.RFC3339),
		Status:  row.Status,
		EmailID: row.EmailID,
		Error:   row.LastError,
	}
}

func stringOf(v any) string {
	s, _ := v.(string)
	return s
}
