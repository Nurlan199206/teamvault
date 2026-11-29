package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"teamvault/internal/auth"
	"teamvault/internal/auth/localpw"
	"teamvault/internal/store"
)

// Paths a user who must change their password may still call.
var mustChangeAllowed = map[string]bool{
	"/api/me":            true,
	"/api/auth/logout":   true,
	"/api/auth/password": true,
}

var localUsernameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

func passwordPolicyErr(w http.ResponseWriter, err error) {
	writeErr(w, http.StatusBadRequest, err.Error())
}

// ---------- own password ----------

type changePasswordReq struct {
	OldPassword         string `json:"old_password"`
	NewPassword         string `json:"new_password"`
	EncryptedPrivateKey string `json:"encrypted_private_key"`
	KDFSalt             string `json:"kdf_salt"`
	KDFIterations       int    `json:"kdf_iterations"`
}

// handleChangePassword changes a local user's own password. If the user has a key pair, the browser
// re-encrypts the private key with the new password and sends it along, so both change atomically.
// Right after an admin reset the old key cannot be opened with the temporary password; then the key
// is left as is and the user goes through the usual "password does not fit the key" flow.
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req changePasswordReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	keyUser := "u:" + u.Username
	if s.limiter.blocked(keyUser) {
		writeErr(w, http.StatusTooManyRequests, "too many attempts, try again later")
		return
	}
	if len(req.OldPassword) > localpw.MaxLength || !localpw.Verify(u.PasswordHash, req.OldPassword) {
		s.limiter.fail(keyUser)
		writeErr(w, http.StatusForbidden, "current password is wrong")
		return
	}
	if err := localpw.Check(u.Username, req.NewPassword); err != nil {
		passwordPolicyErr(w, err)
		return
	}
	if req.NewPassword == req.OldPassword {
		passwordPolicyErr(w, localpw.ErrSame)
		return
	}
	var key *store.WrappedKey
	switch {
	case req.EncryptedPrivateKey != "":
		if !u.HasKeys() || !validWrapped(req.EncryptedPrivateKey, req.KDFSalt, req.KDFIterations) {
			writeErr(w, http.StatusBadRequest, "invalid key material")
			return
		}
		key = &store.WrappedKey{EncryptedPrivateKey: req.EncryptedPrivateKey, KDFSalt: req.KDFSalt, KDFIterations: req.KDFIterations}
	case u.HasKeys() && !u.MustChangePassword:
		writeErr(w, http.StatusBadRequest, "re-encrypted private key is required")
		return
	}
	hash, err := localpw.Hash(req.NewPassword)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	if err := s.store.SetPassword(r.Context(), u.ID, hash, false, key); err != nil {
		s.storeErr(w, err)
		return
	}
	s.limiter.reset(keyUser)
	// Log out every other session; this one gets a fresh token.
	if err := s.store.DeleteUserSessions(r.Context(), u.ID); err != nil {
		s.storeErr(w, err)
		return
	}
	token := newToken()
	exp := time.Now().Add(s.cfg.SessionTTL)
	if err := s.store.CreateSession(r.Context(), store.Session{TokenHash: hashToken(token), UserID: u.ID, ExpiresAt: exp},
		s.clientIP(r), truncate(r.UserAgent(), 512)); err != nil {
		s.storeErr(w, err)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: token, Path: "/", Expires: exp,
		HttpOnly: true, Secure: s.cfg.CookieSecure, SameSite: http.SameSiteStrictMode})
	nu, err := s.store.GetUser(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	s.writeMe(w, r, &nu)
}

// ---------- admin: users ----------

type adminUserDTO struct {
	ID                 string     `json:"id"`
	Username           string     `json:"username"`
	DisplayName        string     `json:"display_name"`
	IsAdmin            bool       `json:"is_admin"`
	Disabled           bool       `json:"disabled"`
	MustChangePassword bool       `json:"must_change_password"`
	HasKeys            bool       `json:"has_keys"`
	CreatedAt          time.Time  `json:"created_at"`
	LastLoginAt        *time.Time `json:"last_login_at"`
}

func toAdminUser(u store.User) adminUserDTO {
	return adminUserDTO{ID: u.ID, Username: u.Username, DisplayName: u.DisplayName,
		IsAdmin: u.IsAdmin, Disabled: u.Disabled, MustChangePassword: u.MustChangePassword, HasKeys: u.HasKeys(),
		CreatedAt: u.CreatedAt, LastLoginAt: u.LastLoginAt}
}

func (s *Server) handleAdminUsers(w http.ResponseWriter, r *http.Request, _ *store.User) {
	list, err := s.store.ListUsers(r.Context())
	if err != nil {
		s.storeErr(w, err)
		return
	}
	out := make([]adminUserDTO, 0, len(list))
	for _, u := range list {
		out = append(out, toAdminUser(u))
	}
	writeJSON(w, http.StatusOK, out)
}

type createUserReq struct {
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Password    string `json:"password"`
	IsAdmin     bool   `json:"is_admin"`
	// MustChangePassword: the user has to change the password at first login. Default true.
	MustChangePassword *bool `json:"must_change_password"`
}

// boolOr returns *b, or def when the field was not sent.
func boolOr(b *bool, def bool) bool {
	if b == nil {
		return def
	}
	return *b
}

func (s *Server) handleAdminCreateUser(w http.ResponseWriter, r *http.Request, admin *store.User) {
	var req createUserReq
	if !readJSON(w, r, &req, 16<<10) {
		return
	}
	username := auth.NormalizeUsername(req.Username)
	if !localUsernameRe.MatchString(username) {
		writeErr(w, http.StatusBadRequest, "invalid username: use a-z, 0-9, '.', '_', '-'")
		return
	}
	display := truncate(strings.TrimSpace(req.DisplayName), 200)
	if err := localpw.Check(username, req.Password); err != nil {
		passwordPolicyErr(w, err)
		return
	}
	hash, err := localpw.Hash(req.Password)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	u, err := s.store.CreateUser(r.Context(), store.User{Username: username, DisplayName: display,
		IsAdmin: req.IsAdmin, MustChangePassword: boolOr(req.MustChangePassword, true)}, hash)
	if errors.Is(err, store.ErrConflict) {
		writeErr(w, http.StatusConflict, "username is already taken")
		return
	}
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, toAdminUser(u))
}

type updateUserReq struct {
	DisplayName string `json:"display_name"`
	IsAdmin     bool   `json:"is_admin"`
	Disabled    bool   `json:"disabled"`
}

func (s *Server) targetUser(w http.ResponseWriter, r *http.Request, param string) (*store.User, bool) {
	u, err := s.store.GetUser(r.Context(), r.PathValue(param))
	if err != nil {
		s.storeErr(w, err)
		return nil, false
	}
	return &u, true
}

func (s *Server) handleAdminUpdateUser(w http.ResponseWriter, r *http.Request, admin *store.User) {
	var req updateUserReq
	if !readJSON(w, r, &req, 16<<10) {
		return
	}
	u, ok := s.targetUser(w, r, "id")
	if !ok {
		return
	}
	if u.ID == admin.ID && (req.Disabled || !req.IsAdmin) {
		writeErr(w, http.StatusBadRequest, "you cannot disable yourself or remove your own admin rights")
		return
	}
	display := truncate(strings.TrimSpace(req.DisplayName), 200)
	if err := s.store.UpdateUser(r.Context(), u.ID, display, req.IsAdmin, req.Disabled); err != nil {
		s.storeErr(w, err)
		return
	}
	if req.Disabled {
		if err := s.store.DeleteUserSessions(r.Context(), u.ID); err != nil {
			s.storeErr(w, err)
			return
		}
	}
	nu, err := s.store.GetUser(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toAdminUser(nu))
}

type resetPasswordReq struct {
	Password           string `json:"password"`
	MustChangePassword *bool  `json:"must_change_password"` // default true
}

// handleAdminResetPassword sets a new password (by default one that must be changed at next login) and
// logs the user out everywhere. The user's private key stays encrypted with the old password.
func (s *Server) handleAdminResetPassword(w http.ResponseWriter, r *http.Request, admin *store.User) {
	var req resetPasswordReq
	if !readJSON(w, r, &req, 16<<10) {
		return
	}
	u, ok := s.targetUser(w, r, "id")
	if !ok {
		return
	}
	if u.ID == admin.ID {
		writeErr(w, http.StatusBadRequest, "change your own password from the user menu")
		return
	}
	if err := localpw.Check(u.Username, req.Password); err != nil {
		passwordPolicyErr(w, err)
		return
	}
	hash, err := localpw.Hash(req.Password)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	if err := s.store.SetPassword(r.Context(), u.ID, hash, boolOr(req.MustChangePassword, true), nil); err != nil {
		s.storeErr(w, err)
		return
	}
	if err := s.store.DeleteUserSessions(r.Context(), u.ID); err != nil {
		s.storeErr(w, err)
		return
	}
	nu, err := s.store.GetUser(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toAdminUser(nu))
}

// ---------- bootstrap ----------

// EnsureBootstrapAdmin creates the initial admin once (the first start on an empty database).
// The account must change its password at first login. If it is later disabled, nothing is recreated.
func EnsureBootstrapAdmin(ctx context.Context, st store.Store, username, password string, log *slog.Logger) error {
	if _, err := st.GetSetting(ctx, store.SettingBootstrapAdmin); err == nil {
		return nil
	} else if !errors.Is(err, store.ErrNotFound) {
		return err
	}
	username = auth.NormalizeUsername(username)
	if !localUsernameRe.MatchString(username) {
		return errors.New("invalid bootstrap admin username")
	}
	if password == "" {
		return errors.New("bootstrap admin password is empty")
	}
	hash, err := localpw.Hash(password)
	if err != nil {
		return err
	}
	_, err = st.CreateUser(ctx, store.User{Username: username, DisplayName: "Administrator", IsAdmin: true,
		MustChangePassword: true}, hash)
	switch {
	case err == nil:
		log.Warn("created initial admin account; log in and change its password now", "username", username)
	case errors.Is(err, store.ErrConflict):
		log.Info("initial admin not created: username already exists", "username", username)
	default:
		return err
	}
	return st.SetSetting(ctx, store.SettingBootstrapAdmin, time.Now().UTC().Format(time.RFC3339))
}

// ---------- admin: groups ----------

func (s *Server) handleAdminGroups(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.ListGroups(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

type createGroupReq struct {
	Name string `json:"name"`
}

func (s *Server) handleAdminCreateGroup(w http.ResponseWriter, r *http.Request, admin *store.User) {
	var req createGroupReq
	if !readJSON(w, r, &req, 16<<10) {
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" || len([]rune(name)) > 100 {
		writeErr(w, http.StatusBadRequest, "group name must be 1-100 characters")
		return
	}
	g, err := s.store.CreateGroup(r.Context(), name)
	if errors.Is(err, store.ErrConflict) {
		writeErr(w, http.StatusConflict, "group already exists")
		return
	}
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, g)
}

func (s *Server) targetGroup(w http.ResponseWriter, r *http.Request) (*store.Group, bool) {
	g, err := s.store.GetGroup(r.Context(), r.PathValue("id"))
	if err != nil {
		s.storeErr(w, err)
		return nil, false
	}
	return &g, true
}

func (s *Server) handleAdminDeleteGroup(w http.ResponseWriter, r *http.Request, admin *store.User) {
	g, ok := s.targetGroup(w, r)
	if !ok {
		return
	}
	if err := s.store.DeleteGroup(r.Context(), g.ID); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleAdminGroupMembers(w http.ResponseWriter, r *http.Request, _ *store.User) {
	g, ok := s.targetGroup(w, r)
	if !ok {
		return
	}
	list, err := s.store.ListAllGroupMembers(r.Context(), g.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleAdminAddMember(w http.ResponseWriter, r *http.Request, admin *store.User) {
	s.changeMember(w, r, admin, true)
}

func (s *Server) handleAdminRemoveMember(w http.ResponseWriter, r *http.Request, admin *store.User) {
	s.changeMember(w, r, admin, false)
}

// changeMember adds or removes a group member. A new member gets the group key from the next member
// who opens the vault (the key is sealed in their browser). A removed member loses their copy of the key.
func (s *Server) changeMember(w http.ResponseWriter, r *http.Request, admin *store.User, add bool) {
	g, ok := s.targetGroup(w, r)
	if !ok {
		return
	}
	u, ok := s.targetUser(w, r, "user")
	if !ok {
		return
	}
	var err error
	if add {
		err = s.store.AddGroupMember(r.Context(), g.ID, u.ID)
	} else {
		err = s.store.RemoveGroupMember(r.Context(), g.ID, u.ID)
	}
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
