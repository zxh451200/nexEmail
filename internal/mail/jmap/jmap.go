// Package jmap 是 NexAdmin 到 Stalwart 的 JMAP 信封代理。
//
// 它刻意不重新建模 JMAP 方法：浏览器原样构造 methodCalls，代理只做三件事——
// 校验 accountId 归属、注入服务端保管的凭据、原样转发与回传。
// Stalwart 私有的 x: 管理对象不属于本包（见 internal/mail/stalwart），
// 代理会显式拒绝它们，避免管理面从浏览器可达。
package jmap

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"
)

// SessionPath 是 JMAP session resource 的固定路径（RFC 8620 §2.2）。
const SessionPath = "/.well-known/jmap"

// 数据面入口：浏览器只认这三个相对路径，凭据从不出现在其中。
const (
	ProxyAPIPath     = "/api/v1/mail/jmap"
	ProxyUploadPath  = "/api/v1/mail/blob/{accountId}"
	ProxyDownloadURL = "/api/v1/mail/blob/{accountId}/{blobId}?type={type}&name={name}"
)

// Resolver 把「NexAdmin 用户 + Stalwart accountId」换成可用的凭据。
// 归属不成立或账号停用时必须返回错误，代理据此拒绝转发。
type Resolver interface {
	CredentialFor(ctx context.Context, userID int64, accountID string) (string, error)
}

// AccountPicker 在浏览器没指定 accountId 时选出该用户的默认邮箱。
// 一期不做多账号切换，只用来让「进邮箱页」这一步不需要前端先猜。
type AccountPicker interface {
	FirstAccountFor(ctx context.Context, userID int64) (string, error)
}

// Options 是代理的边界参数。
type Options struct {
	Timeout time.Duration
	// MaxCall 是单次 JMAP 请求体的上限（字节）。正文与附件走 blob，不进这里。
	MaxCall int64
	// MaxBlob 是单个附件的大小上限（字节）。
	MaxBlob int64
	// Blocked 判断某个文件名是否命中危险扩展名黑名单；nil 表示不拦。
	Blocked func(name string) bool
	// Picker 让「GET /mail/session」在不带 accountId 时也能工作；nil 表示必须显式带。
	Picker AccountPicker
}

type Proxy struct {
	base string
	hc   *http.Client
	res  Resolver
	pick AccountPicker
	opts Options

	mu   sync.Mutex
	sess map[string]*session
}

// session 缓存的是上游 session 文档与从中取出的三个端点模板。
// 按凭据散列缓存 60 秒：口令轮换后自然失效，不需要显式清理。
type session struct {
	doc       map[string]any
	api       string
	upload    string
	download  string
	expiresAt time.Time
}

const sessionTTL = 60 * time.Second

func NewProxy(baseURL string, res Resolver, opts Options) *Proxy {
	if opts.Timeout <= 0 {
		opts.Timeout = 30 * time.Second
	}
	if opts.MaxCall <= 0 {
		opts.MaxCall = 4 << 20
	}
	return &Proxy{
		base: strings.TrimRight(baseURL, "/"),
		hc: &http.Client{
			Timeout:       opts.Timeout,
			CheckRedirect: sameHostRedirect(strings.TrimRight(baseURL, "/")),
		},
		res:  res,
		pick: opts.Picker,
		opts: opts,
		sess: map[string]*session{},
	}
}

// SessionFor 取上游 session 文档（含端点模板），按凭据短期缓存。
func (p *Proxy) SessionFor(ctx context.Context, cred string) (map[string]any, error) {
	s, err := p.session(ctx, cred)
	if err != nil {
		return nil, err
	}
	return s.doc, nil
}

func (p *Proxy) session(ctx context.Context, cred string) (*session, error) {
	if p.base == "" {
		return nil, ErrNotConfigured
	}
	key := hash(cred)

	p.mu.Lock()
	if s, ok := p.sess[key]; ok && time.Now().Before(s.expiresAt) {
		p.mu.Unlock()
		return s, nil
	}
	p.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.base+SessionPath, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+cred)
	req.Header.Set("Accept", "application/json")

	resp, err := p.hc.Do(req)
	if err != nil {
		return nil, ErrUpstream
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, ErrUpstream
	}

	var doc map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		return nil, ErrUpstream
	}
	api, _ := doc["apiUrl"].(string)
	upload, _ := doc["uploadUrl"].(string)
	download, _ := doc["downloadUrl"].(string)
	if api == "" {
		return nil, ErrUpstream
	}

	s := &session{
		doc:       doc,
		api:       api,
		upload:    upload,
		download:  download,
		expiresAt: time.Now().Add(sessionTTL),
	}
	p.mu.Lock()
	p.evictLocked()
	p.sess[key] = s
	p.mu.Unlock()
	return s, nil
}

// evictLocked 清掉过期项，避免缓存随账号数无界增长。调用方必须持锁。
func (p *Proxy) evictLocked() {
	now := time.Now()
	for k, s := range p.sess {
		if now.After(s.expiresAt) {
			delete(p.sess, k)
		}
	}
}

func hash(cred string) string {
	sum := sha256.Sum256([]byte(cred))
	return hex.EncodeToString(sum[:])
}
