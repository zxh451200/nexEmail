package mail

import (
	"context"
	"strings"
	"testing"

	"go.uber.org/zap"
)

func TestEnsureMailboxesFindsInboxAndCreatesSnoozed(t *testing.T) {
	caller := &fakeJmapCaller{
		status: 200,
		responses: [][]byte{
			[]byte(`{"methodResponses":[["Mailbox/get",{"list":[{"id":"inbox-1","name":"Inbox","role":"inbox"}]},"c1"]]}`),
			[]byte(`{"methodResponses":[["Mailbox/set",{"created":{"new":{"id":"snoozed-1"}}},"c1"]]}`),
		},
	}
	svc := newSnoozeService(nil, zap.NewNop(), fakeScheduledAccounts{}, caller)
	inbox, snoozed, err := svc.ensureMailboxes(context.Background(), "u:p", "acct")
	if err != nil {
		t.Fatalf("ensureMailboxes: %v", err)
	}
	if inbox != "inbox-1" || snoozed != "snoozed-1" {
		t.Fatalf("got inbox=%q snoozed=%q", inbox, snoozed)
	}
	if len(caller.calls) != 2 || !strings.Contains(string(caller.calls[1]), `"name":"Snoozed"`) {
		t.Fatalf("snoozed mailbox not created: %s", string(caller.calls[1]))
	}
}

func TestSnoozeMoveRequiresUpdatedEvidence(t *testing.T) {
	ok := &fakeJmapCaller{
		status:    200,
		responses: [][]byte{[]byte(`{"methodResponses":[["Email/set",{"updated":{"e1":null}},"c1"]]}`)},
	}
	svc := newSnoozeService(nil, zap.NewNop(), fakeScheduledAccounts{}, ok)
	if err := svc.move(context.Background(), "u:p", "acct", "e1", "snoozed-1"); err != nil {
		t.Fatalf("move: %v", err)
	}
	bad := &fakeJmapCaller{
		status:    200,
		responses: [][]byte{[]byte(`{"methodResponses":[["Email/set",{"updated":{},"notUpdated":{"e1":{"type":"notFound"}}},"c1"]]}`)},
	}
	svc = newSnoozeService(nil, zap.NewNop(), fakeScheduledAccounts{}, bad)
	if err := svc.move(context.Background(), "u:p", "acct", "e1", "snoozed-1"); err == nil {
		t.Fatal("want notUpdated error")
	}
}
