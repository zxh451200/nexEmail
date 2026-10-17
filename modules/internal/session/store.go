// Package session 记录“在线会话”，供 online（在线用户/强退）、profile（登录设备）、message 共用。
//
// core 的登录流程没有给模块留钩子，所以会话是“被动登记”的：已登录用户访问挂了 Middleware 的接口时，
// 按 用户+IP+UA 生成稳定的会话 ID 写进 core/cache。强退时把该会话最近一次见到的 access / refresh
// 令牌吊销（写入 core/auth 使用的吊销 key）。
// 限制：会话索引是“读-改-写”一个 key，进程内加锁；多实例同时写同一租户可能丢更新（会话信息只用于展示和强退）。
package session

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"sync"
	"time"

	"nexemail/core/auth"
	"nexemail/core/cache"
	"nexemail/pkg/idgen"
)

// Session 是一个在线会话。
type Session struct {
	ID           string    `json:"id"`
	UserID       idgen.ID  `json:"userId"`
	Username     string    `json:"username"`
	Nickname     string    `json:"nickname"`
	Device       string    `json:"device"`
	Browser      string    `json:"browser"`
	OS           string    `json:"os"`
	IP           string    `json:"ip"`
	LoginAt      time.Time `json:"loginAt"`
	LastActiveAt time.Time `json:"lastActiveAt"`
	AccessJTI    string    `json:"accessJti"`
	RefreshJTI   string    `json:"refreshJti"`
}

type touch struct {
	at  time.Time
	jti string
}

// Store 是会话存储。
type Store struct {
	cache   cache.Cache
	ttl     time.Duration
	mu      sync.Mutex
	touched map[string]touch // 进程内节流：同一会话 30 秒内不重复写缓存
}

var (
	shared *Store
	once   sync.Once
)

// Shared 返回进程内唯一的 Store；ttl 取 refresh token 有效期（超过它的会话必然已失效）。
func Shared(c cache.Cache, ttl time.Duration) *Store {
	once.Do(func() { shared = &Store{cache: c, ttl: ttl, touched: map[string]touch{}} })
	return shared
}

// SID 生成稳定的会话 ID（十进制字符串，token 刷新后不变）。
func SID(uid idgen.ID, ip, ua string) string {
	h := sha256.Sum256([]byte(uid.String() + "|" + ip + "|" + ua))
	return strconv.FormatUint(binary.BigEndian.Uint64(h[:8])>>1, 10)
}

func indexKey(ctx context.Context) string { return cache.Key(ctx, "online", "sessions") }

func (s *Store) load(ctx context.Context) (map[string]Session, error) {
	raw, err := s.cache.Get(ctx, indexKey(ctx))
	if errors.Is(err, cache.ErrNotFound) {
		return map[string]Session{}, nil
	}
	if err != nil {
		return nil, err
	}
	m := map[string]Session{}
	if json.Unmarshal([]byte(raw), &m) != nil {
		return map[string]Session{}, nil // 内容损坏就重建，会话只是展示用
	}
	return m, nil
}

// save 写回前顺手清掉超过 ttl 没活动的会话。
func (s *Store) save(ctx context.Context, m map[string]Session) error {
	now := time.Now()
	for id, ses := range m {
		if now.Sub(ses.LastActiveAt) > s.ttl {
			delete(m, id)
			delete(s.touched, id)
		}
	}
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return s.cache.Set(ctx, indexKey(ctx), string(b), s.ttl)
}

func (s *Store) known(sid string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.touched[sid]
	return ok
}

// Touch 登记/刷新当前请求所属的会话。nick 只在首次见到该会话时调用（可能查库）。
func (s *Store) Touch(ctx context.Context, cl *auth.Claims, ip, ua string, nick func() string) error {
	sid := SID(cl.UserID, ip, ua)
	nickname := ""
	if !s.known(sid) {
		nickname = nick()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if t, ok := s.touched[sid]; ok && t.jti == cl.ID && time.Since(t.at) < 30*time.Second {
		return nil
	}
	m, err := s.load(ctx)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	cur, ok := m[sid]
	if !ok {
		device, browser, os := ParseUA(ua)
		cur = Session{ID: sid, UserID: cl.UserID, Username: cl.Username, Nickname: nickname,
			Device: device, Browser: browser, OS: os, IP: ip, LoginAt: now}
	}
	if cur.Nickname == "" {
		cur.Nickname = nickname
	}
	cur.LastActiveAt, cur.AccessJTI, cur.RefreshJTI = now, cl.ID, cl.RID
	m[sid] = cur
	s.touched[sid] = touch{at: time.Now(), jti: cl.ID}
	return s.save(ctx, m)
}

// List 返回当前租户的在线会话，最近活跃的在前；userID 非 0 时只返回该用户的。
func (s *Store) List(ctx context.Context, userID idgen.ID) ([]Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.load(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Session, 0, len(m))
	for _, ses := range m {
		if time.Since(ses.LastActiveAt) > s.ttl || (userID != 0 && ses.UserID != userID) {
			continue
		}
		out = append(out, ses)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].LastActiveAt.After(out[j].LastActiveAt) })
	return out, nil
}

// revoke 吊销会话最近一次见到的令牌（key 约定与 core/auth 的吊销 key 一致）。
func (s *Store) revoke(ctx context.Context, ses Session) error {
	for _, jti := range []string{ses.AccessJTI, ses.RefreshJTI} {
		if jti == "" {
			continue
		}
		if err := s.cache.Set(ctx, cache.GlobalKey("auth", "revoked", jti), "1", s.ttl); err != nil {
			return err
		}
	}
	return nil
}

// Kick 强制下线一个会话；会话不存在返回 (nil, false)。userID 非 0 时要求会话属于该用户。
func (s *Store) Kick(ctx context.Context, sid string, userID idgen.ID) (*Session, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.load(ctx)
	if err != nil {
		return nil, false, err
	}
	ses, ok := m[sid]
	if !ok || (userID != 0 && ses.UserID != userID) {
		return nil, false, nil
	}
	if err := s.revoke(ctx, ses); err != nil {
		return nil, true, err
	}
	delete(m, sid)
	delete(s.touched, sid)
	return &ses, true, s.save(ctx, m)
}

// KickUser 下线某用户除 exceptSID 外的全部会话（改密码后使用）。
func (s *Store) KickUser(ctx context.Context, userID idgen.ID, exceptSID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.load(ctx)
	if err != nil {
		return err
	}
	for id, ses := range m {
		if ses.UserID != userID || id == exceptSID {
			continue
		}
		if err := s.revoke(ctx, ses); err != nil {
			return err
		}
		delete(m, id)
		delete(s.touched, id)
	}
	return s.save(ctx, m)
}
