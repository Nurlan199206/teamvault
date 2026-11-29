package store

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Postgres implements Store on top of database/sql (driver: pgx stdlib).
type Postgres struct {
	db *sql.DB
}

func NewPostgres(db *sql.DB) *Postgres { return &Postgres{db: db} }

// Migrate applies embedded migrations. Safe to run from several replicas at once.
func Migrate(ctx context.Context, db *sql.DB) error {
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `SELECT pg_advisory_lock(726200101)`); err != nil {
		return fmt.Errorf("advisory lock: %w", err)
	}
	defer conn.ExecContext(context.Background(), `SELECT pg_advisory_unlock(726200101)`)

	if _, err := conn.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		return err
	}
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		return err
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	for _, name := range names {
		var exists bool
		if err := conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = $1)`, name).Scan(&exists); err != nil {
			return err
		}
		if exists {
			continue
		}
		body, err := migrationsFS.ReadFile("migrations/" + name)
		if err != nil {
			return err
		}
		tx, err := conn.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		for _, stmt := range splitSQL(string(body)) {
			if _, err := tx.ExecContext(ctx, stmt); err != nil {
				tx.Rollback()
				return fmt.Errorf("migration %s: %w", name, err)
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations (version) VALUES ($1)`, name); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

// splitSQL splits a migration into statements on ';' at end of line, dropping comments.
// Migrations must not contain dollar-quoted bodies.
func splitSQL(s string) []string {
	var out []string
	var cur strings.Builder
	for _, line := range strings.Split(s, "\n") {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "--") {
			continue
		}
		cur.WriteString(line)
		cur.WriteString("\n")
		if strings.HasSuffix(t, ";") {
			out = append(out, strings.TrimSpace(cur.String()))
			cur.Reset()
		}
	}
	if strings.TrimSpace(cur.String()) != "" {
		out = append(out, strings.TrimSpace(cur.String()))
	}
	return out
}

func (p *Postgres) withTx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	tx, err := p.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

func notFound(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// ---------- users ----------

const userCols = `id, username, display_name, email, is_admin,
	COALESCE(public_key, ''), COALESCE(encrypted_private_key, ''), COALESCE(kdf_salt, ''),
	COALESCE(kdf_iterations, 0), COALESCE(escrow, ''), COALESCE(escrow_key_id, ''),
	created_at, last_login_at, COALESCE(password_hash, ''), must_change_password, disabled`

func scanUser(row interface{ Scan(...any) error }) (User, error) {
	var u User
	var last sql.NullTime
	err := row.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Email, &u.IsAdmin,
		&u.PublicKey, &u.EncryptedPrivateKey, &u.KDFSalt, &u.KDFIterations, &u.Escrow, &u.EscrowKeyID,
		&u.CreatedAt, &last, &u.PasswordHash, &u.MustChangePassword, &u.Disabled)
	if err != nil {
		return u, notFound(err)
	}
	if last.Valid {
		t := last.Time
		u.LastLoginAt = &t
	}
	return u, nil
}

func (p *Postgres) GetUser(ctx context.Context, id string) (User, error) {
	return scanUser(p.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id = $1`, id))
}

func (p *Postgres) GetUserByUsername(ctx context.Context, username string) (User, error) {
	return scanUser(p.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE username = $1`, username))
}

func (p *Postgres) ListUsers(ctx context.Context) ([]User, error) {
	rows, err := p.db.QueryContext(ctx, `SELECT `+userCols+` FROM users ORDER BY username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []User{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (p *Postgres) CreateUser(ctx context.Context, u User, passwordHash string) (User, error) {
	id := NewID()
	res, err := p.db.ExecContext(ctx, `
		INSERT INTO users (id, username, display_name, email, is_admin, password_hash, must_change_password)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (username) DO NOTHING`,
		id, u.Username, u.DisplayName, u.Email, u.IsAdmin, passwordHash, u.MustChangePassword)
	if err != nil {
		return User{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return User{}, ErrConflict
	}
	return p.GetUser(ctx, id)
}

func (p *Postgres) UpdateUser(ctx context.Context, id, displayName string, isAdmin, disabled bool) error {
	res, err := p.db.ExecContext(ctx, `
		UPDATE users SET display_name = $2, is_admin = $3, disabled = $4 WHERE id = $1`, id, displayName, isAdmin, disabled)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (p *Postgres) SetPassword(ctx context.Context, userID, hash string, mustChange bool, key *WrappedKey) error {
	return p.withTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE users SET password_hash = $2, must_change_password = $3 WHERE id = $1`, userID, hash, mustChange)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrNotFound
		}
		if key == nil {
			return nil
		}
		res, err = tx.ExecContext(ctx, `
			UPDATE users SET encrypted_private_key = $2, kdf_salt = $3, kdf_iterations = $4
			WHERE id = $1 AND public_key IS NOT NULL`, userID, key.EncryptedPrivateKey, key.KDFSalt, key.KDFIterations)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrConflict
		}
		return nil
	})
}

func (p *Postgres) TouchLogin(ctx context.Context, userID string) error {
	_, err := p.db.ExecContext(ctx, `UPDATE users SET last_login_at = now() WHERE id = $1`, userID)
	return err
}

func (p *Postgres) ListPublicUsers(ctx context.Context) ([]PublicUser, error) {
	rows, err := p.db.QueryContext(ctx, `
		SELECT id, username, display_name, email, public_key
		FROM users WHERE public_key IS NOT NULL AND NOT disabled ORDER BY username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PublicUser{}
	for rows.Next() {
		var u PublicUser
		if err := rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Email, &u.PublicKey); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (p *Postgres) SetUserKeys(ctx context.Context, userID string, k UserKeys, reset bool) error {
	return p.withTx(ctx, func(tx *sql.Tx) error {
		if reset {
			if _, err := tx.ExecContext(ctx, `DELETE FROM secret_access WHERE principal_type = 'user' AND principal_id = $1`, userID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM group_keys WHERE user_id = $1`, userID); err != nil {
				return err
			}
			// Secrets nobody can open any more are garbage.
			if _, err := tx.ExecContext(ctx, `DELETE FROM secrets s WHERE NOT EXISTS (SELECT 1 FROM secret_access a WHERE a.secret_id = s.id)`); err != nil {
				return err
			}
		}
		q := `UPDATE users SET public_key = $2, encrypted_private_key = $3, kdf_salt = $4,
			kdf_iterations = $5, escrow = $6, escrow_key_id = $7 WHERE id = $1`
		if !reset {
			q += ` AND public_key IS NULL`
		}
		res, err := tx.ExecContext(ctx, q, userID, k.PublicKey, k.EncryptedPrivateKey, k.KDFSalt, k.KDFIterations, k.Escrow, k.EscrowKeyID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrConflict
		}
		return nil
	})
}

func (p *Postgres) UpdatePrivateKey(ctx context.Context, userID, encPriv, salt string, iterations int) error {
	res, err := p.db.ExecContext(ctx, `
		UPDATE users SET encrypted_private_key = $2, kdf_salt = $3, kdf_iterations = $4
		WHERE id = $1 AND public_key IS NOT NULL`, userID, encPriv, salt, iterations)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (p *Postgres) UpdateEscrow(ctx context.Context, userID, escrow, keyID string) error {
	_, err := p.db.ExecContext(ctx, `UPDATE users SET escrow = $2, escrow_key_id = $3 WHERE id = $1`, userID, escrow, keyID)
	return err
}

// ---------- sessions ----------

func (p *Postgres) CreateSession(ctx context.Context, s Session, ip, ua string) error {
	_, err := p.db.ExecContext(ctx, `
		INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent) VALUES ($1, $2, $3, $4, $5)`,
		s.TokenHash, s.UserID, s.ExpiresAt, ip, ua)
	return err
}

func (p *Postgres) GetSession(ctx context.Context, tokenHash string) (Session, error) {
	s := Session{TokenHash: tokenHash}
	err := p.db.QueryRowContext(ctx, `
		SELECT user_id, expires_at FROM sessions WHERE token_hash = $1 AND expires_at > now()`, tokenHash).
		Scan(&s.UserID, &s.ExpiresAt)
	return s, notFound(err)
}

func (p *Postgres) DeleteSession(ctx context.Context, tokenHash string) error {
	_, err := p.db.ExecContext(ctx, `DELETE FROM sessions WHERE token_hash = $1`, tokenHash)
	return err
}

func (p *Postgres) DeleteExpiredSessions(ctx context.Context) error {
	_, err := p.db.ExecContext(ctx, `DELETE FROM sessions WHERE expires_at <= now()`)
	return err
}

func (p *Postgres) DeleteUserSessions(ctx context.Context, userID string) error {
	_, err := p.db.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = $1`, userID)
	return err
}

// ---------- groups ----------

func (p *Postgres) CreateGroup(ctx context.Context, name string) (Group, error) {
	id := NewID()
	res, err := p.db.ExecContext(ctx, `INSERT INTO groups (id, name) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, id, name)
	if err != nil {
		return Group{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Group{}, ErrConflict
	}
	return p.GetGroup(ctx, id)
}

func (p *Postgres) DeleteGroup(ctx context.Context, id string) error {
	return p.withTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM secret_access WHERE principal_type = 'group' AND principal_id = $1`, id); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM groups WHERE id = $1`, id) // members and keys cascade
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrNotFound
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM secrets s WHERE NOT EXISTS (SELECT 1 FROM secret_access a WHERE a.secret_id = s.id)`)
		return err
	})
}

func (p *Postgres) AddGroupMember(ctx context.Context, groupID, userID string) error {
	_, err := p.db.ExecContext(ctx, `
		INSERT INTO group_members (group_id, user_id)
		SELECT g.id, u.id FROM groups g, users u WHERE g.id = $1 AND u.id = $2
		ON CONFLICT DO NOTHING`, groupID, userID)
	return err
}

func (p *Postgres) RemoveGroupMember(ctx context.Context, groupID, userID string) error {
	// group_keys rows cascade from the membership.
	_, err := p.db.ExecContext(ctx, `DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, groupID, userID)
	return err
}

func (p *Postgres) ListAllGroupMembers(ctx context.Context, groupID string) ([]PublicUser, error) {
	rows, err := p.db.QueryContext(ctx, `
		SELECT u.id, u.username, u.display_name, u.email, COALESCE(u.public_key, '')
		FROM group_members m JOIN users u ON u.id = m.user_id
		WHERE m.group_id = $1 ORDER BY u.username`, groupID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PublicUser{}
	for rows.Next() {
		var u PublicUser
		if err := rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Email, &u.PublicKey); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

const groupSelect = `
	SELECT g.id, g.name, COALESCE(g.public_key, ''),
		(SELECT count(*) FROM group_members m WHERE m.group_id = g.id),
		(SELECT count(*) FROM group_members m JOIN users u ON u.id = m.user_id
			WHERE m.group_id = g.id AND u.public_key IS NOT NULL),
		EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = $1)
	FROM groups g`

func scanGroup(row interface{ Scan(...any) error }) (Group, error) {
	var g Group
	err := row.Scan(&g.ID, &g.Name, &g.PublicKey, &g.MemberCount, &g.MembersWithKeys, &g.IsMember)
	return g, notFound(err)
}

func (p *Postgres) ListGroups(ctx context.Context, userID string) ([]Group, error) {
	rows, err := p.db.QueryContext(ctx, groupSelect+` ORDER BY g.name`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Group{}
	for rows.Next() {
		g, err := scanGroup(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (p *Postgres) GetGroup(ctx context.Context, id string) (Group, error) {
	return scanGroup(p.db.QueryRowContext(ctx, groupSelect+` WHERE g.id = $2`, "", id))
}

func (p *Postgres) ListGroupMembers(ctx context.Context, groupID string) ([]PublicUser, error) {
	rows, err := p.db.QueryContext(ctx, `
		SELECT u.id, u.username, u.display_name, u.email, u.public_key
		FROM group_members m JOIN users u ON u.id = m.user_id
		WHERE m.group_id = $1 AND u.public_key IS NOT NULL ORDER BY u.username`, groupID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PublicUser{}
	for rows.Next() {
		var u PublicUser
		if err := rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Email, &u.PublicKey); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (p *Postgres) MyGroupKeys(ctx context.Context, userID string) ([]GroupKey, error) {
	rows, err := p.db.QueryContext(ctx, `SELECT group_id, sealed_private_key FROM group_keys WHERE user_id = $1`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []GroupKey{}
	for rows.Next() {
		var k GroupKey
		if err := rows.Scan(&k.GroupID, &k.Sealed); err != nil {
			return nil, err
		}
		out = append(out, k)
	}
	return out, rows.Err()
}

func insertGrants(ctx context.Context, tx *sql.Tx, groupID string, grants []GroupGrant) error {
	for _, g := range grants {
		var member bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2)`,
			groupID, g.UserID).Scan(&member); err != nil {
			return err
		}
		if !member {
			return ErrInvalid
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO group_keys (group_id, user_id, sealed_private_key) VALUES ($1, $2, $3)
			ON CONFLICT (group_id, user_id) DO NOTHING`, groupID, g.UserID, g.Sealed); err != nil {
			return err
		}
	}
	return nil
}

func (p *Postgres) InitGroupKey(ctx context.Context, groupID, publicKey string, grants []GroupGrant) error {
	return p.withTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE groups SET public_key = $2 WHERE id = $1 AND public_key IS NULL`, groupID, publicKey)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			var exists bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM groups WHERE id = $1)`, groupID).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				return ErrNotFound
			}
			return ErrConflict
		}
		return insertGrants(ctx, tx, groupID, grants)
	})
}

func (p *Postgres) PendingGroupGrants(ctx context.Context, userID string) ([]PendingGrant, error) {
	rows, err := p.db.QueryContext(ctx, `
		SELECT m.group_id, m.user_id, u.public_key
		FROM group_members m
		JOIN users u ON u.id = m.user_id AND u.public_key IS NOT NULL
		JOIN group_keys mine ON mine.group_id = m.group_id AND mine.user_id = $1
		LEFT JOIN group_keys gk ON gk.group_id = m.group_id AND gk.user_id = m.user_id
		WHERE gk.user_id IS NULL`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PendingGrant{}
	for rows.Next() {
		var g PendingGrant
		if err := rows.Scan(&g.GroupID, &g.UserID, &g.PublicKey); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (p *Postgres) AddGroupGrants(ctx context.Context, groupID string, grants []GroupGrant) error {
	return p.withTx(ctx, func(tx *sql.Tx) error { return insertGrants(ctx, tx, groupID, grants) })
}

// ---------- secrets ----------

const secretRowsSelect = `
	SELECT s.id, s.data, s.version,
		(SELECT count(*) FROM secret_access x WHERE x.secret_id = s.id),
		s.created_at, s.updated_at, a.principal_type, a.principal_id, a.permission, a.sealed_key
	FROM secret_access a JOIN secrets s ON s.id = a.secret_id
	WHERE ((a.principal_type = 'user' AND a.principal_id = $1)
		OR (a.principal_type = 'group' AND EXISTS (
			SELECT 1 FROM group_members m WHERE m.group_id = a.principal_id AND m.user_id = $1)))`

func (p *Postgres) querySecrets(ctx context.Context, q string, args ...any) ([]SecretView, error) {
	rows, err := p.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	m := map[string]*SecretView{}
	var order []string
	for rows.Next() {
		var (
			id, data, ptype, pid, sealed string
			version, perm, accessCount   int
			created, updated             time.Time
		)
		if err := rows.Scan(&id, &data, &version, &accessCount, &created, &updated, &ptype, &pid, &perm, &sealed); err != nil {
			return nil, err
		}
		AggregateSecretRow(m, &order, id, data, version, accessCount, created, updated, ptype, pid, perm, sealed)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]SecretView, 0, len(order))
	for _, id := range order {
		out = append(out, *m[id])
	}
	return out, nil
}

func (p *Postgres) ListSecrets(ctx context.Context, userID string) ([]SecretView, error) {
	return p.querySecrets(ctx, secretRowsSelect+` ORDER BY s.created_at, s.id`, userID)
}

func (p *Postgres) GetSecret(ctx context.Context, userID, secretID string) (SecretView, error) {
	list, err := p.querySecrets(ctx, secretRowsSelect+` AND s.id = $2`, userID, secretID)
	if err != nil {
		return SecretView{}, err
	}
	if len(list) == 0 {
		return SecretView{}, ErrNotFound
	}
	return list[0], nil
}

func insertAccess(ctx context.Context, tx *sql.Tx, secretID string, access []Access) error {
	for _, a := range access {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO secret_access (secret_id, principal_type, principal_id, permission, sealed_key)
			VALUES ($1, $2, $3, $4, $5)`, secretID, a.PrincipalType, a.PrincipalID, a.Permission, a.SealedKey); err != nil {
			return err
		}
	}
	return nil
}

func (p *Postgres) CreateSecrets(ctx context.Context, items []NewSecret) error {
	return p.withTx(ctx, func(tx *sql.Tx) error {
		for _, it := range items {
			if _, err := tx.ExecContext(ctx, `INSERT INTO secrets (id, data, version, created_by) VALUES ($1, $2, 1, $3)`,
				it.ID, it.Data, it.CreatedBy); err != nil {
				return err
			}
			if err := insertAccess(ctx, tx, it.ID, it.Access); err != nil {
				return err
			}
		}
		return nil
	})
}

func bumpVersion(ctx context.Context, tx *sql.Tx, secretID, data string, expected int) (int, error) {
	var v int
	err := tx.QueryRowContext(ctx, `
		UPDATE secrets SET data = $2, version = version + 1, updated_at = now()
		WHERE id = $1 AND version = $3 RETURNING version`, secretID, data, expected).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		var exists bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM secrets WHERE id = $1)`, secretID).Scan(&exists); err != nil {
			return 0, err
		}
		if !exists {
			return 0, ErrNotFound
		}
		return 0, ErrConflict
	}
	return v, err
}

func (p *Postgres) UpdateSecretData(ctx context.Context, secretID, data string, expected int) (int, error) {
	var v int
	err := p.withTx(ctx, func(tx *sql.Tx) error {
		var err error
		v, err = bumpVersion(ctx, tx, secretID, data, expected)
		return err
	})
	return v, err
}

func (p *Postgres) ShareSecret(ctx context.Context, secretID, data string, expected int, access []Access) (int, error) {
	var v int
	err := p.withTx(ctx, func(tx *sql.Tx) error {
		var err error
		if v, err = bumpVersion(ctx, tx, secretID, data, expected); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM secret_access WHERE secret_id = $1`, secretID); err != nil {
			return err
		}
		return insertAccess(ctx, tx, secretID, access)
	})
	return v, err
}

func (p *Postgres) DeleteSecret(ctx context.Context, secretID string) error {
	res, err := p.db.ExecContext(ctx, `DELETE FROM secrets WHERE id = $1`, secretID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (p *Postgres) ListSecretAccess(ctx context.Context, secretID string) ([]AccessInfo, error) {
	rows, err := p.db.QueryContext(ctx, `
		SELECT a.principal_type, a.principal_id, a.permission,
			COALESCE(CASE WHEN a.principal_type = 'user'
				THEN (SELECT COALESCE(NULLIF(u.display_name, ''), u.username) FROM users u WHERE u.id = a.principal_id)
				ELSE (SELECT g.name FROM groups g WHERE g.id = a.principal_id) END, '?')
		FROM secret_access a WHERE a.secret_id = $1
		ORDER BY a.permission DESC, a.principal_type, a.principal_id`, secretID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AccessInfo{}
	for rows.Next() {
		var a AccessInfo
		if err := rows.Scan(&a.PrincipalType, &a.PrincipalID, &a.Permission, &a.Name); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// ---------- settings ----------

func (p *Postgres) GetSetting(ctx context.Context, key string) (string, error) {
	var v string
	err := p.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = $1`, key).Scan(&v)
	return v, notFound(err)
}

func (p *Postgres) SetSetting(ctx context.Context, key, value string) error {
	_, err := p.db.ExecContext(ctx, `
		INSERT INTO settings (key, value) VALUES ($1, $2)
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, key, value)
	return err
}

// ---------- recovery ----------

const recoverySelect = `
	SELECT r.id, r.user_id, u.username, u.display_name, r.status, r.ephemeral_public_key,
		r.ephemeral_private_enc, r.kdf_salt, r.kdf_iterations, r.sealed_private_key,
		COALESCE(u.escrow, ''), COALESCE(u.escrow_key_id, ''), r.created_at
	FROM recovery_requests r JOIN users u ON u.id = r.user_id`

func scanRecovery(row interface{ Scan(...any) error }) (RecoveryRequest, error) {
	var r RecoveryRequest
	err := row.Scan(&r.ID, &r.UserID, &r.Username, &r.DisplayName, &r.Status, &r.EphemeralPublicKey,
		&r.EphemeralPrivateEnc, &r.KDFSalt, &r.KDFIterations, &r.SealedPrivateKey,
		&r.Escrow, &r.EscrowKeyID, &r.CreatedAt)
	return r, notFound(err)
}

func (p *Postgres) CreateRecoveryRequest(ctx context.Context, r RecoveryRequest) error {
	return p.withTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			UPDATE recovery_requests SET status = 'cancelled', updated_at = now()
			WHERE user_id = $1 AND status IN ('pending', 'approved')`, r.UserID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO recovery_requests (id, user_id, status, ephemeral_public_key, ephemeral_private_enc, kdf_salt, kdf_iterations)
			VALUES ($1, $2, 'pending', $3, $4, $5, $6)`,
			r.ID, r.UserID, r.EphemeralPublicKey, r.EphemeralPrivateEnc, r.KDFSalt, r.KDFIterations)
		return err
	})
}

func (p *Postgres) GetRecoveryRequest(ctx context.Context, id string) (RecoveryRequest, error) {
	return scanRecovery(p.db.QueryRowContext(ctx, recoverySelect+` WHERE r.id = $1`, id))
}

func (p *Postgres) ActiveRecoveryRequest(ctx context.Context, userID string) (RecoveryRequest, error) {
	return scanRecovery(p.db.QueryRowContext(ctx, recoverySelect+`
		WHERE r.user_id = $1 AND r.status IN ('pending', 'approved')
		ORDER BY r.created_at DESC LIMIT 1`, userID))
}

func (p *Postgres) ListPendingRecoveryRequests(ctx context.Context) ([]RecoveryRequest, error) {
	rows, err := p.db.QueryContext(ctx, recoverySelect+` WHERE r.status = 'pending' ORDER BY r.created_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RecoveryRequest{}
	for rows.Next() {
		r, err := scanRecovery(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (p *Postgres) SetRecoveryStatus(ctx context.Context, id, from, to, sealed, adminID string) error {
	res, err := p.db.ExecContext(ctx, `
		UPDATE recovery_requests SET status = $3,
			sealed_private_key = CASE WHEN $4 = '' THEN sealed_private_key ELSE $4 END,
			approved_by = CASE WHEN $5 = '' THEN approved_by ELSE $5 END,
			updated_at = now()
		WHERE id = $1 AND status = $2`, id, from, to, sealed, adminID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrConflict
	}
	return nil
}

var _ Store = (*Postgres)(nil)
