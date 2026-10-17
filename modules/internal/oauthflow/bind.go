package oauthflow

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"nexemail/core/cache"
	"nexemail/pkg/oauth"
)

// 待绑定令牌：第三方身份在本地匹配不上账号时，把身份暂存 10 分钟并发一个随机令牌给前端；
// 用户输入已有账号的用户名密码后凭它完成绑定。令牌一次性，累计输错 5 次作废；身份本身从不回传给前端。

type bindRec struct {
	Identity oauth.Identity `json:"id"`
	Tries    int            `json:"n"`
	Exp      int64          `json:"e"`
}

func bindKey(token string) string { return stateKey("bind:" + token) }

// NewBindToken 暂存身份并返回令牌。
func (f *Flow) NewBindToken(ctx context.Context, id *oauth.Identity) (string, error) {
	tok, err := oauth.RandomToken(24)
	if err != nil {
		return "", err
	}
	raw, _ := json.Marshal(bindRec{Identity: *id, Exp: time.Now().Add(BindTokenTTL).Unix()})
	if err := f.cache.Set(ctx, bindKey(tok), string(raw), BindTokenTTL); err != nil {
		return "", err
	}
	return tok, nil
}

// LookupBindToken 读取令牌对应的身份并记一次尝试；超过 MaxBindTries 次即作废。
// 无论成败，调用方都应在绑定成功后调用 DropBindToken。
func (f *Flow) LookupBindToken(ctx context.Context, token string) (*oauth.Identity, error) {
	if strings.TrimSpace(token) == "" {
		return nil, ErrBindToken
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	raw, err := f.cache.Get(ctx, bindKey(token))
	if errors.Is(err, cache.ErrNotFound) {
		return nil, ErrBindToken
	}
	if err != nil {
		return nil, err
	}
	var rec bindRec
	if json.Unmarshal([]byte(raw), &rec) != nil {
		return nil, ErrBindToken
	}
	rec.Tries++
	remain := time.Until(time.Unix(rec.Exp, 0))
	if rec.Tries > MaxBindTries || remain <= 0 {
		_ = f.cache.Del(ctx, bindKey(token))
		return nil, ErrBindToken
	}
	nb, _ := json.Marshal(rec)
	if err := f.cache.Set(ctx, bindKey(token), string(nb), remain); err != nil {
		return nil, err
	}
	id := rec.Identity
	return &id, nil
}

// DropBindToken 作废令牌。
func (f *Flow) DropBindToken(ctx context.Context, token string) error {
	return f.cache.Del(ctx, bindKey(token))
}
