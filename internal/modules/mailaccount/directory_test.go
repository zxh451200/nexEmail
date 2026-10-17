package mailaccount

import (
	"errors"
	"testing"

	"nexemail/internal/mail/scim"
	"nexemail/pkg/idgen"
)

func acct(id int64, email, status, stalwartID string) Mailaccount {
	m := Mailaccount{Email: email, Status: status}
	m.ID = idgen.ID(id)
	m.StalwartAccountID = stalwartID
	return m
}

// 推送计划决定「谁会被推、推成什么状态」，是目录同步唯一需要判对的业务规则。
func TestPlanPrincipalPush(t *testing.T) {
	rows := []Mailaccount{
		acct(1, "a@x.example", "enabled", "prin-a"),
		acct(2, "b@x.example", "disabled", "prin-b"),
		acct(3, "c@x.example", "enabled", ""),  // 从未开通
		acct(4, "d@x.example", "", "prin-d"),   // 状态空 = 启用
		acct(5, "e@x.example", "正常", "prin-e"), // 兼容中文状态值
	}
	plan := planPrincipalPush(rows)
	if len(plan) != 4 {
		t.Fatalf("plan 长度 = %d，期望 4（未开通的 c 要被跳过）：%+v", len(plan), plan)
	}
	for _, p := range plan {
		if p.row.Email == "c@x.example" {
			t.Fatal("未开通的行被排进推送计划")
		}
		want := p.row.Email != "b@x.example"
		if p.active != want {
			t.Errorf("%s active = %v, 期望 %v（以本地状态为准）", p.row.Email, p.active, want)
		}
	}
}

// 补偿重试必须幂等：同一个计划重跑两次，结果一致。
func TestPlanPrincipalPushIsIdempotent(t *testing.T) {
	rows := []Mailaccount{acct(1, "a@x.example", "disabled", "prin-a")}
	first := planPrincipalPush(rows)
	second := planPrincipalPush(rows)
	if len(first) != len(second) || first[0].active != second[0].active || first[0].row.Email != second[0].row.Email {
		t.Fatalf("两次计划不一致: %+v vs %+v", first, second)
	}
}

// 「账号不存在」与「客户端没配」都不算失败；其它错误才算。
func TestIsPrincipalMissing(t *testing.T) {
	if !isPrincipalMissing(scim.ErrNoPrincipal) {
		t.Error("ErrNoPrincipal 应算缺失")
	}
	if !isPrincipalMissing(scim.ErrDisabled) {
		t.Error("ErrDisabled 应算缺失（没配服务不是失败）")
	}
	if isPrincipalMissing(errors.New("上游 500")) {
		t.Error("真错误不该被吞成缺失")
	}
}
