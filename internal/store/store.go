// Package store defines the persistence layer. The server never sees plaintext
// secrets: everything in Data / SealedKey / *PrivateKey fields is ciphertext
// produced in the browser.
package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"time"
)

var (
	ErrNotFound = errors.New("not found")
	ErrConflict = errors.New("conflict")
	ErrInvalid  = errors.New("invalid")
)

// Permissions on a secret.
const (
	PermRead   = 1 // view
	PermUpdate = 2 // view + edit content
	PermOwner  = 3 // view + edit + share + delete
)

const (
	PrincipalUser  = "user"
	PrincipalGroup = "group"
)

// Recovery request statuses.
const (
	RecoveryPending   = "pending"
	RecoveryApproved  = "approved"
	RecoveryCompleted = "completed"
	RecoveryRejected  = "rejected"
	RecoveryCancelled = "cancelled"
)

// Setting keys.
const (
	SettingRecoveryPublicKey = "recovery_public_key"
	SettingRecoveryKeyID     = "recovery_key_id"
	SettingBootstrapAdmin    = "bootstrap_admin_created"
)

type User struct {
	ID                  string     `json:"id"`
	Username            string     `json:"username"`
	DisplayName         string     `json:"display_name"`
	Email               string     `json:"email"`
	IsAdmin             bool       `json:"is_admin"`
	PublicKey           string     `json:"-"`
	EncryptedPrivateKey string     `json:"-"`
	KDFSalt             string     `json:"-"`
	KDFIterations       int        `json:"-"`
	Escrow              string     `json:"-"`
	EscrowKeyID         string     `json:"-"`
	CreatedAt           time.Time  `json:"created_at"`
	LastLoginAt         *time.Time `json:"last_login_at"`
	PasswordHash        string     `json:"-"`
	MustChangePassword  bool       `json:"must_change_password"`
	Disabled            bool       `json:"disabled"`
}

func (u User) HasKeys() bool { return u.PublicKey != "" }

// WrappedKey is the user's private key encrypted with a key derived from the login password.
type WrappedKey struct {
	EncryptedPrivateKey string
	KDFSalt             string
	KDFIterations       int
}

type UserKeys struct {
	PublicKey           string
	EncryptedPrivateKey string
	KDFSalt             string
	KDFIterations       int
	Escrow              string
	EscrowKeyID         string
}

type PublicUser struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Email       string `json:"email"`
	PublicKey   string `json:"public_key"`
}

type Session struct {
	TokenHash string
	UserID    string
	ExpiresAt time.Time
}

type Group struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	PublicKey       string `json:"public_key"`
	MemberCount     int    `json:"member_count"`
	MembersWithKeys int    `json:"members_with_keys"`
	IsMember        bool   `json:"is_member"`
}

type GroupKey struct {
	GroupID string `json:"group_id"`
	Sealed  string `json:"sealed_private_key"`
}

type GroupGrant struct {
	UserID string `json:"user_id"`
	Sealed string `json:"sealed_private_key"`
}

type PendingGrant struct {
	GroupID   string `json:"group_id"`
	UserID    string `json:"user_id"`
	PublicKey string `json:"public_key"`
}

type Access struct {
	PrincipalType string `json:"principal_type"`
	PrincipalID   string `json:"principal_id"`
	Permission    int    `json:"permission"`
	SealedKey     string `json:"sealed_key"`
}

type KeyRef struct {
	PrincipalType string `json:"principal_type"`
	PrincipalID   string `json:"principal_id"`
	SealedKey     string `json:"sealed_key"`
}

type SecretView struct {
	ID          string    `json:"id"`
	Data        string    `json:"data"`
	Version     int       `json:"version"`
	Permission  int       `json:"permission"`
	AccessCount int       `json:"access_count"` // total principals with access (to show "shared")
	Keys        []KeyRef  `json:"keys"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

type NewSecret struct {
	ID        string
	Data      string
	CreatedBy string
	Access    []Access
}

type AccessInfo struct {
	PrincipalType string `json:"principal_type"`
	PrincipalID   string `json:"principal_id"`
	Name          string `json:"name"`
	Permission    int    `json:"permission"`
}

type RecoveryRequest struct {
	ID                  string    `json:"id"`
	UserID              string    `json:"user_id"`
	Username            string    `json:"username"`
	DisplayName         string    `json:"display_name"`
	Status              string    `json:"status"`
	EphemeralPublicKey  string    `json:"ephemeral_public_key"`
	EphemeralPrivateEnc string    `json:"ephemeral_private_enc"`
	KDFSalt             string    `json:"kdf_salt"`
	KDFIterations       int       `json:"kdf_iterations"`
	SealedPrivateKey    string    `json:"sealed_private_key"`
	Escrow              string    `json:"escrow"`
	EscrowKeyID         string    `json:"escrow_key_id"`
	CreatedAt           time.Time `json:"created_at"`
}

type Store interface {
	// Users
	GetUser(ctx context.Context, id string) (User, error)
	GetUserByUsername(ctx context.Context, username string) (User, error)
	ListUsers(ctx context.Context) ([]User, error)
	// CreateUser fails with ErrConflict if the username is taken.
	CreateUser(ctx context.Context, u User, passwordHash string) (User, error)
	UpdateUser(ctx context.Context, id, displayName string, isAdmin, disabled bool) error
	// SetPassword sets a user's password hash. If key is not nil, the wrapped private key
	// is replaced in the same transaction (password change by the user).
	SetPassword(ctx context.Context, userID, hash string, mustChange bool, key *WrappedKey) error
	TouchLogin(ctx context.Context, userID string) error
	ListPublicUsers(ctx context.Context) ([]PublicUser, error)
	// SetUserKeys stores a new key pair. Without reset it fails with ErrConflict if keys exist.
	// With reset it also drops all of the user's direct secret access and group keys.
	SetUserKeys(ctx context.Context, userID string, k UserKeys, reset bool) error
	UpdatePrivateKey(ctx context.Context, userID, encPriv, salt string, iterations int) error
	UpdateEscrow(ctx context.Context, userID, escrow, keyID string) error

	// Sessions
	CreateSession(ctx context.Context, s Session, ip, userAgent string) error
	GetSession(ctx context.Context, tokenHash string) (Session, error)
	DeleteSession(ctx context.Context, tokenHash string) error
	DeleteExpiredSessions(ctx context.Context) error
	DeleteUserSessions(ctx context.Context, userID string) error

	// Groups (managed by admins)
	CreateGroup(ctx context.Context, name string) (Group, error) // ErrConflict if the name is taken
	// DeleteGroup removes the group, its memberships, keys and access to secrets.
	// Secrets nobody can open any more are deleted.
	DeleteGroup(ctx context.Context, id string) error
	AddGroupMember(ctx context.Context, groupID, userID string) error
	// RemoveGroupMember also drops the member's copy of the group key.
	RemoveGroupMember(ctx context.Context, groupID, userID string) error
	ListAllGroupMembers(ctx context.Context, groupID string) ([]PublicUser, error) // incl. members without keys
	ListGroups(ctx context.Context, userID string) ([]Group, error)
	GetGroup(ctx context.Context, id string) (Group, error)
	ListGroupMembers(ctx context.Context, groupID string) ([]PublicUser, error) // members with keys only
	MyGroupKeys(ctx context.Context, userID string) ([]GroupKey, error)
	InitGroupKey(ctx context.Context, groupID, publicKey string, grants []GroupGrant) error
	PendingGroupGrants(ctx context.Context, userID string) ([]PendingGrant, error)
	AddGroupGrants(ctx context.Context, groupID string, grants []GroupGrant) error

	// Secrets
	ListSecrets(ctx context.Context, userID string) ([]SecretView, error)
	GetSecret(ctx context.Context, userID, secretID string) (SecretView, error)
	CreateSecrets(ctx context.Context, items []NewSecret) error
	UpdateSecretData(ctx context.Context, secretID, data string, expectedVersion int) (int, error)
	ShareSecret(ctx context.Context, secretID, data string, expectedVersion int, access []Access) (int, error)
	DeleteSecret(ctx context.Context, secretID string) error
	ListSecretAccess(ctx context.Context, secretID string) ([]AccessInfo, error)

	// Settings
	GetSetting(ctx context.Context, key string) (string, error)
	SetSetting(ctx context.Context, key, value string) error

	// Recovery
	CreateRecoveryRequest(ctx context.Context, r RecoveryRequest) error
	GetRecoveryRequest(ctx context.Context, id string) (RecoveryRequest, error)
	ActiveRecoveryRequest(ctx context.Context, userID string) (RecoveryRequest, error)
	ListPendingRecoveryRequests(ctx context.Context) ([]RecoveryRequest, error)
	SetRecoveryStatus(ctx context.Context, id, fromStatus, toStatus, sealed, adminID string) error
}

// NewID returns a random UUIDv4 string.
func NewID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

// AggregateSecretRow folds one access row into the per-secret view map.
func AggregateSecretRow(m map[string]*SecretView, order *[]string, id, data string, version, accessCount int,
	created, updated time.Time, ptype, pid string, perm int, sealed string) {
	v, ok := m[id]
	if !ok {
		v = &SecretView{ID: id, Data: data, Version: version, AccessCount: accessCount, CreatedAt: created, UpdatedAt: updated}
		m[id] = v
		*order = append(*order, id)
	}
	if perm > v.Permission {
		v.Permission = perm
	}
	v.Keys = append(v.Keys, KeyRef{PrincipalType: ptype, PrincipalID: pid, SealedKey: sealed})
}
