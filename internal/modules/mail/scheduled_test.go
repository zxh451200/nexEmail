package mail

import (
	"context"
	"strings"
	"testing"

	"go.uber.org/zap"

	"nexemail/internal/modules/mailaccount"
	"nexemail/pkg/idgen"
)

type fakeScheduledAccounts struct{}

func (fakeScheduledAccounts) CredentialFor(context.Context, int64, string) (string, error) {
	return "u@test:pw", nil
}
func (fakeScheduledAccounts) AccountsForUser(context.Context, int64) ([]mailaccount.View, error) {
	return nil, nil
}
func (fakeScheduledAccounts) Recipients(context.Context, string, int) ([]mailaccount.Recipient, error) {
	return nil, nil
}

type fakeJmapCaller struct {
	calls     [][]byte
	responses [][]byte
	status    int
	err       error
}

func (f *fakeJmapCaller) Call(_ context.Context, _ string, body []byte) (int, []byte, error) {
	f.calls = append(f.calls, append([]byte(nil), body...))
	var resp []byte
	if len(f.responses) > 0 {
		resp = f.responses[0]
		f.responses = f.responses[1:]
	}
	return f.status, resp, f.err
}

func TestScheduledSubmitBuildsSubmissionThenMove(t *testing.T) {
	caller := &fakeJmapCaller{
		status: 200,
		responses: [][]byte{
			[]byte(`{"methodResponses":[["EmailSubmission/set",{"created":{"auto":{"id":"s1"}},"notCreated":{}},"s"]]}`),
			[]byte(`{"methodResponses":[["Email/set",{"updated":{"draft-1":null},"notUpdated":{}},"m"]]}`),
		},
	}
	svc := newScheduledService(nil, zap.NewNop(), fakeScheduledAccounts{}, caller)
	err := svc.submit(context.Background(), scheduledSend{
		UserID: idgen.ID(7), AccountID: "acct", DraftEmailID: "draft-1",
		IdentityID: "id-1", SentMailboxID: "sent-1",
	})
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	if len(caller.calls) != 2 {
		t.Fatalf("want 2 JMAP calls, got %d", len(caller.calls))
	}
	first := string(caller.calls[0])
	second := string(caller.calls[1])
	if !strings.Contains(first, "EmailSubmission/set") || !strings.Contains(first, `"emailId":"draft-1"`) {
		t.Fatalf("first call not a submission of the draft: %s", first)
	}
	if !strings.Contains(second, "Email/set") || !strings.Contains(second, `"sent-1":true`) {
		t.Fatalf("second call does not move to sent: %s", second)
	}
}

func TestScheduledSubmitStopsWhenRejected(t *testing.T) {
	caller := &fakeJmapCaller{
		status: 200,
		responses: [][]byte{
			[]byte(`{"methodResponses":[["EmailSubmission/set",{"created":{},"notCreated":{"auto":{"type":"forbiddenFrom"}}},"s"]]}`),
		},
	}
	svc := newScheduledService(nil, zap.NewNop(), fakeScheduledAccounts{}, caller)
	err := svc.submit(context.Background(), scheduledSend{
		UserID: idgen.ID(7), AccountID: "acct", DraftEmailID: "draft-1",
		IdentityID: "id-1", SentMailboxID: "sent-1",
	})
	if err == nil {
		t.Fatal("want rejection error")
	}
	if len(caller.calls) != 1 {
		t.Fatalf("must not try to move after rejection, calls=%d", len(caller.calls))
	}
}

func TestCheckSubmissionOutcomes(t *testing.T) {
	cases := []struct {
		name    string
		body    string
		wantErr bool
	}{
		{
			name: "created",
			body: `{"methodResponses":[["EmailSubmission/set",{"created":{"auto":{"id":"s1"}},"notCreated":{}},"s"]]}`,
		},
		{
			name:    "notCreated",
			body:    `{"methodResponses":[["EmailSubmission/set",{"created":{},"notCreated":{"auto":{"type":"forbiddenFrom"}}},"s"]]}`,
			wantErr: true,
		},
		{
			name:    "methodError",
			body:    `{"methodResponses":[["error",{"type":"serverFail"},"s"]]}`,
			wantErr: true,
		},
		{
			name:    "missingResponse",
			body:    `{"methodResponses":[]}`,
			wantErr: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := checkSubmission([]byte(tc.body))
			if (err != nil) != tc.wantErr {
				t.Fatalf("checkSubmission(%s) err=%v, wantErr=%v", tc.name, err, tc.wantErr)
			}
		})
	}
}

func TestClipRunes(t *testing.T) {
	if got := clipRunes("张三abc", 3); got != "张三a" {
		t.Fatalf("clipRunes = %q", got)
	}
	if got := clipRunes("abc", 10); got != "abc" {
		t.Fatalf("clipRunes = %q", got)
	}
}
