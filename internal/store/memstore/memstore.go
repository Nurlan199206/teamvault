// Package memstore is an in-memory Store used by tests and the dev server.
// It mirrors the semantics of the Postgres implementation. Not for production.
package memstore

import (
	"context"
	"sort"
	"sync"
	"time"

	"teamvault/internal/store"
)

type accessKey struct{ secret, ptype, pid string }
type memberKey struct{ group, user string }

type secretRow struct {
	id, data, createdBy string
	version             int
	created, updated    time.Time
}

type groupRow struct {
	id, name, publicKey string
	created             time.Time
}

type sessionRow struct {
	store.Session
}

type Mem struct {
	mu        sync.Mutex
	users     map[string]*store.User
	sessions  map[string]sessionRow
	groups    map[string]*groupRow
	members   map[memberKey]bool
	groupKeys map[memberKey]string
	secrets   map[string]*secretRow
	access    map[accessKey]store.Access
	settings  map[string]string
	recovery  map[string]*store.RecoveryRequest
	seq       int64
}

func New() *Mem {
	return &Mem{
		users: map[string]*store.User{}, sessions: map[string]sessionRow{}, groups: map[string]*groupRow{},
		members: map[memberKey]bool{}, groupKeys: map[memberKey]string{}, secrets: map[string]*secretRow{},
		access: map[accessKey]store.Access{}, settings: map[string]string{}, recovery: map[string]*store.RecoveryRequest{},
	}
}

var _ store.Store = (*Mem)(nil)

// ---------- users ----------

func (m *Mem) byName(username string) *store.User {
	for _, u := range m.users {
		if u.Username == username {
			return u
		}
	}
	return nil
}

func (m *Mem) GetUser(_ context.Context, id string) (store.User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if u, ok := m.users[id]; ok {
		return *u, nil
	}
	return store.User{}, store.ErrNotFound
}

func (m *Mem) GetUserByUsername(_ context.Context, username string) (store.User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if u := m.byName(username); u != nil {
		return *u, nil
	}
	return store.User{}, store.ErrNotFound
}

func (m *Mem) ListUsers(_ context.Context) ([]store.User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]store.User, 0, len(m.users))
	for _, u := range m.users {
		out = append(out, *u)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Username < out[j].Username })
	return out, nil
}

func (m *Mem) CreateUser(_ context.Context, u store.User, passwordHash string) (store.User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.byName(u.Username) != nil {
		return store.User{}, store.ErrConflict
	}
	nu := &store.User{ID: store.NewID(), Username: u.Username, DisplayName: u.DisplayName, Email: u.Email,
		IsAdmin: u.IsAdmin, CreatedAt: time.Now(), PasswordHash: passwordHash,
		MustChangePassword: u.MustChangePassword}
	m.users[nu.ID] = nu
	return *nu, nil
}

func (m *Mem) UpdateUser(_ context.Context, id, displayName string, isAdmin, disabled bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	u, ok := m.users[id]
	if !ok {
		return store.ErrNotFound
	}
	u.DisplayName, u.IsAdmin, u.Disabled = displayName, isAdmin, disabled
	return nil
}

func (m *Mem) SetPassword(_ context.Context, userID, hash string, mustChange bool, key *store.WrappedKey) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	u, ok := m.users[userID]
	if !ok {
		return store.ErrNotFound
	}
	if key != nil && !u.HasKeys() {
		return store.ErrConflict
	}
	u.PasswordHash, u.MustChangePassword = hash, mustChange
	if key != nil {
		u.EncryptedPrivateKey, u.KDFSalt, u.KDFIterations = key.EncryptedPrivateKey, key.KDFSalt, key.KDFIterations
	}
	return nil
}

func (m *Mem) TouchLogin(_ context.Context, userID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if u, ok := m.users[userID]; ok {
		now := time.Now()
		u.LastLoginAt = &now
	}
	return nil
}

func pub(u *store.User) store.PublicUser {
	return store.PublicUser{ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, Email: u.Email, PublicKey: u.PublicKey}
}

func (m *Mem) ListPublicUsers(_ context.Context) ([]store.PublicUser, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.PublicUser{}
	for _, u := range m.users {
		if u.HasKeys() && !u.Disabled {
			out = append(out, pub(u))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Username < out[j].Username })
	return out, nil
}

func (m *Mem) SetUserKeys(_ context.Context, userID string, k store.UserKeys, reset bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	u, ok := m.users[userID]
	if !ok || (!reset && u.HasKeys()) {
		return store.ErrConflict
	}
	if reset {
		for ak := range m.access {
			if ak.ptype == store.PrincipalUser && ak.pid == userID {
				delete(m.access, ak)
			}
		}
		for mk := range m.groupKeys {
			if mk.user == userID {
				delete(m.groupKeys, mk)
			}
		}
		for id := range m.secrets {
			has := false
			for ak := range m.access {
				if ak.secret == id {
					has = true
					break
				}
			}
			if !has {
				delete(m.secrets, id)
			}
		}
	}
	u.PublicKey, u.EncryptedPrivateKey, u.KDFSalt, u.KDFIterations = k.PublicKey, k.EncryptedPrivateKey, k.KDFSalt, k.KDFIterations
	u.Escrow, u.EscrowKeyID = k.Escrow, k.EscrowKeyID
	return nil
}

func (m *Mem) UpdatePrivateKey(_ context.Context, userID, encPriv, salt string, iterations int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	u, ok := m.users[userID]
	if !ok || !u.HasKeys() {
		return store.ErrNotFound
	}
	u.EncryptedPrivateKey, u.KDFSalt, u.KDFIterations = encPriv, salt, iterations
	return nil
}

func (m *Mem) UpdateEscrow(_ context.Context, userID, escrow, keyID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if u, ok := m.users[userID]; ok {
		u.Escrow, u.EscrowKeyID = escrow, keyID
	}
	return nil
}

// ---------- sessions ----------

func (m *Mem) CreateSession(_ context.Context, s store.Session, _, _ string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sessions[s.TokenHash] = sessionRow{s}
	return nil
}

func (m *Mem) GetSession(_ context.Context, h string) (store.Session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[h]
	if !ok || !s.ExpiresAt.After(time.Now()) {
		return store.Session{}, store.ErrNotFound
	}
	return s.Session, nil
}

func (m *Mem) DeleteSession(_ context.Context, h string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.sessions, h)
	return nil
}

func (m *Mem) DeleteExpiredSessions(_ context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for h, s := range m.sessions {
		if !s.ExpiresAt.After(time.Now()) {
			delete(m.sessions, h)
		}
	}
	return nil
}

func (m *Mem) DeleteUserSessions(_ context.Context, userID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for h, s := range m.sessions {
		if s.UserID == userID {
			delete(m.sessions, h)
		}
	}
	return nil
}

// ---------- groups ----------

func (m *Mem) groupByName(name string) *groupRow {
	for _, g := range m.groups {
		if g.name == name {
			return g
		}
	}
	return nil
}

func (m *Mem) CreateGroup(_ context.Context, name string) (store.Group, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.groupByName(name) != nil {
		return store.Group{}, store.ErrConflict
	}
	g := &groupRow{id: store.NewID(), name: name, created: time.Now()}
	m.groups[g.id] = g
	return m.groupView(g, ""), nil
}

func (m *Mem) DeleteGroup(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.groups[id]; !ok {
		return store.ErrNotFound
	}
	delete(m.groups, id)
	for mk := range m.members {
		if mk.group == id {
			delete(m.members, mk)
			delete(m.groupKeys, mk)
		}
	}
	for ak := range m.access {
		if ak.ptype == store.PrincipalGroup && ak.pid == id {
			delete(m.access, ak)
		}
	}
	for sid := range m.secrets {
		has := false
		for ak := range m.access {
			if ak.secret == sid {
				has = true
				break
			}
		}
		if !has {
			delete(m.secrets, sid)
		}
	}
	return nil
}

func (m *Mem) AddGroupMember(_ context.Context, groupID, userID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.groups[groupID] != nil && m.users[userID] != nil {
		m.members[memberKey{groupID, userID}] = true
	}
	return nil
}

func (m *Mem) RemoveGroupMember(_ context.Context, groupID, userID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	mk := memberKey{groupID, userID}
	delete(m.members, mk)
	delete(m.groupKeys, mk)
	return nil
}

func (m *Mem) ListAllGroupMembers(_ context.Context, groupID string) ([]store.PublicUser, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.PublicUser{}
	for mk := range m.members {
		if mk.group == groupID {
			if u := m.users[mk.user]; u != nil {
				out = append(out, pub(u))
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Username < out[j].Username })
	return out, nil
}

func (m *Mem) groupView(g *groupRow, userID string) store.Group {
	v := store.Group{ID: g.id, Name: g.name, PublicKey: g.publicKey}
	for mk := range m.members {
		if mk.group != g.id {
			continue
		}
		v.MemberCount++
		if u := m.users[mk.user]; u != nil && u.HasKeys() {
			v.MembersWithKeys++
		}
		if mk.user == userID {
			v.IsMember = true
		}
	}
	return v
}

func (m *Mem) ListGroups(_ context.Context, userID string) ([]store.Group, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.Group{}
	for _, g := range m.groups {
		out = append(out, m.groupView(g, userID))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (m *Mem) GetGroup(_ context.Context, id string) (store.Group, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	g, ok := m.groups[id]
	if !ok {
		return store.Group{}, store.ErrNotFound
	}
	return m.groupView(g, ""), nil
}

func (m *Mem) ListGroupMembers(_ context.Context, groupID string) ([]store.PublicUser, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.PublicUser{}
	for mk := range m.members {
		if mk.group == groupID {
			if u := m.users[mk.user]; u != nil && u.HasKeys() {
				out = append(out, pub(u))
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Username < out[j].Username })
	return out, nil
}

func (m *Mem) MyGroupKeys(_ context.Context, userID string) ([]store.GroupKey, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.GroupKey{}
	for mk, s := range m.groupKeys {
		if mk.user == userID {
			out = append(out, store.GroupKey{GroupID: mk.group, Sealed: s})
		}
	}
	return out, nil
}

func (m *Mem) addGrants(groupID string, grants []store.GroupGrant) error {
	for _, g := range grants {
		if !m.members[memberKey{groupID, g.UserID}] {
			return store.ErrInvalid
		}
	}
	for _, g := range grants {
		k := memberKey{groupID, g.UserID}
		if _, ok := m.groupKeys[k]; !ok {
			m.groupKeys[k] = g.Sealed
		}
	}
	return nil
}

func (m *Mem) InitGroupKey(_ context.Context, groupID, publicKey string, grants []store.GroupGrant) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	g, ok := m.groups[groupID]
	if !ok {
		return store.ErrNotFound
	}
	if g.publicKey != "" {
		return store.ErrConflict
	}
	for _, gr := range grants {
		if !m.members[memberKey{groupID, gr.UserID}] {
			return store.ErrInvalid
		}
	}
	g.publicKey = publicKey
	return m.addGrants(groupID, grants)
}

func (m *Mem) PendingGroupGrants(_ context.Context, userID string) ([]store.PendingGrant, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.PendingGrant{}
	for mk := range m.members {
		if _, mine := m.groupKeys[memberKey{mk.group, userID}]; !mine {
			continue
		}
		u := m.users[mk.user]
		if u == nil || !u.HasKeys() {
			continue
		}
		if _, has := m.groupKeys[mk]; has {
			continue
		}
		out = append(out, store.PendingGrant{GroupID: mk.group, UserID: mk.user, PublicKey: u.PublicKey})
	}
	return out, nil
}

func (m *Mem) AddGroupGrants(_ context.Context, groupID string, grants []store.GroupGrant) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.addGrants(groupID, grants)
}

// ---------- secrets ----------

func (m *Mem) visible(userID string, a store.Access) bool {
	if a.PrincipalType == store.PrincipalUser {
		return a.PrincipalID == userID
	}
	return m.members[memberKey{a.PrincipalID, userID}]
}

func (m *Mem) collect(userID, only string) []store.SecretView {
	views := map[string]*store.SecretView{}
	var order []string
	// deterministic order: by created, id
	ids := make([]string, 0, len(m.secrets))
	for id := range m.secrets {
		if only == "" || id == only {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool {
		a, b := m.secrets[ids[i]], m.secrets[ids[j]]
		if !a.created.Equal(b.created) {
			return a.created.Before(b.created)
		}
		return a.id < b.id
	})
	for _, id := range ids {
		s := m.secrets[id]
		count := 0
		for ak := range m.access {
			if ak.secret == id {
				count++
			}
		}
		for ak, a := range m.access {
			if ak.secret != id || !m.visible(userID, a) {
				continue
			}
			store.AggregateSecretRow(views, &order, s.id, s.data, s.version, count, s.created, s.updated,
				a.PrincipalType, a.PrincipalID, a.Permission, a.SealedKey)
		}
	}
	out := make([]store.SecretView, 0, len(order))
	for _, id := range order {
		out = append(out, *views[id])
	}
	return out
}

func (m *Mem) ListSecrets(_ context.Context, userID string) ([]store.SecretView, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.collect(userID, ""), nil
}

func (m *Mem) GetSecret(_ context.Context, userID, secretID string) (store.SecretView, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.secrets[secretID]; !ok {
		return store.SecretView{}, store.ErrNotFound
	}
	l := m.collect(userID, secretID)
	if len(l) == 0 {
		return store.SecretView{}, store.ErrNotFound
	}
	return l[0], nil
}

func (m *Mem) CreateSecrets(_ context.Context, items []store.NewSecret) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for i, it := range items {
		t := now.Add(time.Duration(i) * time.Microsecond)
		m.secrets[it.ID] = &secretRow{id: it.ID, data: it.Data, createdBy: it.CreatedBy, version: 1, created: t, updated: t}
		for _, a := range it.Access {
			m.access[accessKey{it.ID, a.PrincipalType, a.PrincipalID}] = a
		}
	}
	return nil
}

func (m *Mem) bump(secretID, data string, expected int) (int, error) {
	s, ok := m.secrets[secretID]
	if !ok {
		return 0, store.ErrNotFound
	}
	if s.version != expected {
		return 0, store.ErrConflict
	}
	s.version++
	s.data = data
	s.updated = time.Now()
	return s.version, nil
}

func (m *Mem) UpdateSecretData(_ context.Context, secretID, data string, expected int) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.bump(secretID, data, expected)
}

func (m *Mem) ShareSecret(_ context.Context, secretID, data string, expected int, access []store.Access) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, err := m.bump(secretID, data, expected)
	if err != nil {
		return 0, err
	}
	for ak := range m.access {
		if ak.secret == secretID {
			delete(m.access, ak)
		}
	}
	for _, a := range access {
		m.access[accessKey{secretID, a.PrincipalType, a.PrincipalID}] = a
	}
	return v, nil
}

func (m *Mem) DeleteSecret(_ context.Context, secretID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.secrets[secretID]; !ok {
		return store.ErrNotFound
	}
	delete(m.secrets, secretID)
	for ak := range m.access {
		if ak.secret == secretID {
			delete(m.access, ak)
		}
	}
	return nil
}

func (m *Mem) ListSecretAccess(_ context.Context, secretID string) ([]store.AccessInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.AccessInfo{}
	for ak, a := range m.access {
		if ak.secret != secretID {
			continue
		}
		name := "?"
		if a.PrincipalType == store.PrincipalUser {
			if u := m.users[a.PrincipalID]; u != nil {
				name = u.DisplayName
				if name == "" {
					name = u.Username
				}
			}
		} else if g := m.groups[a.PrincipalID]; g != nil {
			name = g.name
		}
		out = append(out, store.AccessInfo{PrincipalType: a.PrincipalType, PrincipalID: a.PrincipalID, Name: name, Permission: a.Permission})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Permission != out[j].Permission {
			return out[i].Permission > out[j].Permission
		}
		return out[i].PrincipalType+out[i].PrincipalID < out[j].PrincipalType+out[j].PrincipalID
	})
	return out, nil
}

// ---------- settings ----------

func (m *Mem) GetSetting(_ context.Context, key string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.settings[key]
	if !ok {
		return "", store.ErrNotFound
	}
	return v, nil
}

func (m *Mem) SetSetting(_ context.Context, key, value string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings[key] = value
	return nil
}

// ---------- recovery ----------

func (m *Mem) fill(r store.RecoveryRequest) store.RecoveryRequest {
	if u := m.users[r.UserID]; u != nil {
		r.Username, r.DisplayName, r.Escrow, r.EscrowKeyID = u.Username, u.DisplayName, u.Escrow, u.EscrowKeyID
	}
	return r
}

func (m *Mem) CreateRecoveryRequest(_ context.Context, r store.RecoveryRequest) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, ex := range m.recovery {
		if ex.UserID == r.UserID && (ex.Status == store.RecoveryPending || ex.Status == store.RecoveryApproved) {
			ex.Status = store.RecoveryCancelled
		}
	}
	r.Status = store.RecoveryPending
	r.CreatedAt = time.Now()
	m.recovery[r.ID] = &r
	return nil
}

func (m *Mem) GetRecoveryRequest(_ context.Context, id string) (store.RecoveryRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.recovery[id]
	if !ok {
		return store.RecoveryRequest{}, store.ErrNotFound
	}
	return m.fill(*r), nil
}

func (m *Mem) ActiveRecoveryRequest(_ context.Context, userID string) (store.RecoveryRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var best *store.RecoveryRequest
	for _, r := range m.recovery {
		if r.UserID == userID && (r.Status == store.RecoveryPending || r.Status == store.RecoveryApproved) {
			if best == nil || r.CreatedAt.After(best.CreatedAt) {
				best = r
			}
		}
	}
	if best == nil {
		return store.RecoveryRequest{}, store.ErrNotFound
	}
	return m.fill(*best), nil
}

func (m *Mem) ListPendingRecoveryRequests(_ context.Context) ([]store.RecoveryRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []store.RecoveryRequest{}
	for _, r := range m.recovery {
		if r.Status == store.RecoveryPending {
			out = append(out, m.fill(*r))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (m *Mem) SetRecoveryStatus(_ context.Context, id, from, to, sealed, adminID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.recovery[id]
	if !ok || r.Status != from {
		return store.ErrConflict
	}
	r.Status = to
	if sealed != "" {
		r.SealedPrivateKey = sealed
	}
	_ = adminID
	return nil
}
