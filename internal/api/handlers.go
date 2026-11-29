package api

import (
	"errors"
	"fmt"
	"net/http"
	"time"

	"teamvault/internal/auth"
	"teamvault/internal/auth/localpw"
	"teamvault/internal/store"
)

// ---------- auth ----------

type loginReq struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req loginReq
	if !readJSON(w, r, &req, 16<<10) {
		return
	}
	username := auth.NormalizeUsername(req.Username)
	ip := s.clientIP(r)
	keyUser, keyIP := "u:"+username, "ip:"+ip
	if s.limiter.blocked(keyUser) || s.limiter.blocked(keyIP) {
		writeErr(w, http.StatusTooManyRequests, "too many attempts, try again later")
		return
	}
	if username == "" || req.Password == "" || len(username) > 256 || len(req.Password) > 1024 {
		writeErr(w, http.StatusUnauthorized, "invalid username or password")
		return
	}
	u, ok := s.checkLogin(w, r, username, req.Password, keyUser, keyIP)
	if !ok {
		return
	}
	s.limiter.reset(keyUser)

	token := newToken()
	exp := time.Now().Add(s.cfg.SessionTTL)
	if err := s.store.CreateSession(r.Context(), store.Session{TokenHash: hashToken(token), UserID: u.ID, ExpiresAt: exp},
		ip, truncate(r.UserAgent(), 512)); err != nil {
		s.storeErr(w, err)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: token, Path: "/", Expires: exp,
		HttpOnly: true, Secure: s.cfg.CookieSecure, SameSite: http.SameSiteStrictMode})
	s.writeMe(w, r, u)
}

func (s *Server) loginFailed(w http.ResponseWriter, r *http.Request, username, keyUser, keyIP string) {
	s.limiter.fail(keyUser)
	s.limiter.fail(keyIP)
	writeErr(w, http.StatusUnauthorized, "invalid username or password")
}

// dummyHash is verified for unknown usernames so that the response time does not reveal them.
var dummyHash, _ = localpw.Hash("timing equalizer")

func (s *Server) checkLogin(w http.ResponseWriter, r *http.Request, username, password, keyUser, keyIP string) (*store.User, bool) {
	u, err := s.store.GetUserByUsername(r.Context(), username)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		s.storeErr(w, err)
		return nil, false
	}
	if err != nil || u.PasswordHash == "" {
		localpw.Verify(dummyHash, password)
		s.loginFailed(w, r, username, keyUser, keyIP)
		return nil, false
	}
	if !localpw.Verify(u.PasswordHash, password) {
		s.loginFailed(w, r, username, keyUser, keyIP)
		return nil, false
	}
	if u.Disabled {
		s.limiter.fail(keyUser)
		writeErr(w, http.StatusForbidden, "account disabled")
		return nil, false
	}
	if err := s.store.TouchLogin(r.Context(), u.ID); err != nil {
		s.storeErr(w, err)
		return nil, false
	}
	return &u, true
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request, u *store.User) {
	if c, err := r.Cookie(sessionCookie); err == nil {
		s.store.DeleteSession(r.Context(), hashToken(c.Value))
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: s.cfg.CookieSecure, SameSite: http.SameSiteStrictMode})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type keysDTO struct {
	PublicKey           string `json:"public_key"`
	EncryptedPrivateKey string `json:"encrypted_private_key"`
	KDFSalt             string `json:"kdf_salt"`
	KDFIterations       int    `json:"kdf_iterations"`
	EscrowKeyID         string `json:"escrow_key_id"`
}

type orgDTO struct {
	RecoveryPublicKey string `json:"recovery_public_key"`
	RecoveryKeyID     string `json:"recovery_key_id"`
}

type recoveryDTO struct {
	ID                  string `json:"id"`
	Status              string `json:"status"`
	EphemeralPrivateEnc string `json:"ephemeral_private_enc,omitempty"`
	KDFSalt             string `json:"kdf_salt,omitempty"`
	KDFIterations       int    `json:"kdf_iterations,omitempty"`
	SealedPrivateKey    string `json:"sealed_private_key,omitempty"`
}

type meDTO struct {
	User     *store.User  `json:"user"`
	Keys     *keysDTO     `json:"keys"`
	Org      orgDTO       `json:"org"`
	Recovery *recoveryDTO `json:"recovery"`
}

func (s *Server) orgInfo(r *http.Request) (orgDTO, error) {
	var o orgDTO
	pk, err := s.store.GetSetting(r.Context(), store.SettingRecoveryPublicKey)
	if errors.Is(err, store.ErrNotFound) {
		return o, nil
	}
	if err != nil {
		return o, err
	}
	o.RecoveryPublicKey = pk
	o.RecoveryKeyID, err = s.store.GetSetting(r.Context(), store.SettingRecoveryKeyID)
	return o, err
}

func (s *Server) writeMe(w http.ResponseWriter, r *http.Request, u *store.User) {
	resp := meDTO{User: u}
	if u.HasKeys() {
		resp.Keys = &keysDTO{PublicKey: u.PublicKey, EncryptedPrivateKey: u.EncryptedPrivateKey,
			KDFSalt: u.KDFSalt, KDFIterations: u.KDFIterations, EscrowKeyID: u.EscrowKeyID}
	}
	org, err := s.orgInfo(r)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	resp.Org = org
	rec, err := s.store.ActiveRecoveryRequest(r.Context(), u.ID)
	switch {
	case err == nil:
		d := &recoveryDTO{ID: rec.ID, Status: rec.Status}
		if rec.Status == store.RecoveryApproved {
			d.EphemeralPrivateEnc, d.KDFSalt, d.KDFIterations, d.SealedPrivateKey =
				rec.EphemeralPrivateEnc, rec.KDFSalt, rec.KDFIterations, rec.SealedPrivateKey
		}
		resp.Recovery = d
	case !errors.Is(err, store.ErrNotFound):
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request, u *store.User) { s.writeMe(w, r, u) }

// ---------- keys ----------

type keySetupReq struct {
	PublicKey           string `json:"public_key"`
	EncryptedPrivateKey string `json:"encrypted_private_key"`
	KDFSalt             string `json:"kdf_salt"`
	KDFIterations       int    `json:"kdf_iterations"`
	Escrow              string `json:"escrow"`
	EscrowKeyID         string `json:"escrow_key_id"`
	Reset               bool   `json:"reset"`
}

func validWrapped(encPriv, salt string, iter int) bool {
	return encPriv != "" && len(encPriv) < 16<<10 && salt != "" && len(salt) < 256 && iter >= minKDFIter && iter <= 10_000_000
}

func (s *Server) checkEscrow(r *http.Request, escrow, escrowKeyID string) (string, error) {
	org, err := s.orgInfo(r)
	if err != nil {
		return "", err
	}
	if org.RecoveryKeyID == "" {
		return "", nil // no organization recovery key configured: escrow not possible
	}
	if escrow == "" || escrowKeyID != org.RecoveryKeyID || len(escrow) > maxSealedKey {
		return "", fmt.Errorf("escrow for recovery key %s is required", org.RecoveryKeyID)
	}
	return escrow, nil
}

func (s *Server) handleKeySetup(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req keySetupReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	if !validPublicKey(req.PublicKey) || !validWrapped(req.EncryptedPrivateKey, req.KDFSalt, req.KDFIterations) {
		writeErr(w, http.StatusBadRequest, "invalid key material")
		return
	}
	if req.Reset != u.HasKeys() {
		writeErr(w, http.StatusConflict, "keys already exist (use reset) or nothing to reset")
		return
	}
	escrow, err := s.checkEscrow(r, req.Escrow, req.EscrowKeyID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	keyIDValue := ""
	if escrow != "" {
		keyIDValue = req.EscrowKeyID
	}
	err = s.store.SetUserKeys(r.Context(), u.ID, store.UserKeys{PublicKey: req.PublicKey, EncryptedPrivateKey: req.EncryptedPrivateKey,
		KDFSalt: req.KDFSalt, KDFIterations: req.KDFIterations, Escrow: escrow, EscrowKeyID: keyIDValue}, req.Reset)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	if req.Reset {
	} else {
	}
	nu, _ := s.store.GetUser(r.Context(), u.ID)
	s.writeMe(w, r, &nu)
}

type rewrapReq struct {
	EncryptedPrivateKey string `json:"encrypted_private_key"`
	KDFSalt             string `json:"kdf_salt"`
	KDFIterations       int    `json:"kdf_iterations"`
	RecoveryID          string `json:"recovery_id"`
}

func (s *Server) handleKeyRewrap(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req rewrapReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	if !validWrapped(req.EncryptedPrivateKey, req.KDFSalt, req.KDFIterations) {
		writeErr(w, http.StatusBadRequest, "invalid key material")
		return
	}
	if req.RecoveryID != "" {
		rec, err := s.store.GetRecoveryRequest(r.Context(), req.RecoveryID)
		if err != nil || rec.UserID != u.ID || rec.Status != store.RecoveryApproved {
			writeErr(w, http.StatusBadRequest, "invalid recovery request")
			return
		}
	}
	if err := s.store.UpdatePrivateKey(r.Context(), u.ID, req.EncryptedPrivateKey, req.KDFSalt, req.KDFIterations); err != nil {
		s.storeErr(w, err)
		return
	}
	if req.RecoveryID != "" {
		if err := s.store.SetRecoveryStatus(r.Context(), req.RecoveryID, store.RecoveryApproved, store.RecoveryCompleted, "", ""); err != nil {
			s.storeErr(w, err)
			return
		}
	} else {
	}
	nu, _ := s.store.GetUser(r.Context(), u.ID)
	s.writeMe(w, r, &nu)
}

type escrowReq struct {
	Escrow      string `json:"escrow"`
	EscrowKeyID string `json:"escrow_key_id"`
}

func (s *Server) handleKeyEscrow(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req escrowReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	if !u.HasKeys() {
		writeErr(w, http.StatusConflict, "no keys")
		return
	}
	escrow, err := s.checkEscrow(r, req.Escrow, req.EscrowKeyID)
	if err != nil || escrow == "" {
		writeErr(w, http.StatusBadRequest, "invalid escrow")
		return
	}
	if err := s.store.UpdateEscrow(r.Context(), u.ID, escrow, req.EscrowKeyID); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type recoveryReq struct {
	EphemeralPublicKey  string `json:"ephemeral_public_key"`
	EphemeralPrivateEnc string `json:"ephemeral_private_enc"`
	KDFSalt             string `json:"kdf_salt"`
	KDFIterations       int    `json:"kdf_iterations"`
}

func (s *Server) handleRecoveryRequest(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req recoveryReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	if !u.HasKeys() {
		writeErr(w, http.StatusConflict, "no keys to recover")
		return
	}
	if !validPublicKey(req.EphemeralPublicKey) || !validWrapped(req.EphemeralPrivateEnc, req.KDFSalt, req.KDFIterations) {
		writeErr(w, http.StatusBadRequest, "invalid key material")
		return
	}
	rr := store.RecoveryRequest{ID: store.NewID(), UserID: u.ID, EphemeralPublicKey: req.EphemeralPublicKey,
		EphemeralPrivateEnc: req.EphemeralPrivateEnc, KDFSalt: req.KDFSalt, KDFIterations: req.KDFIterations}
	if err := s.store.CreateRecoveryRequest(r.Context(), rr); err != nil {
		s.storeErr(w, err)
		return
	}
	s.writeMe(w, r, u)
}

// ---------- users & groups ----------

func (s *Server) handleUsers(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.ListPublicUsers(r.Context())
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGroups(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.ListGroups(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleMyGroupKeys(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.MyGroupKeys(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handlePendingGrants(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.PendingGroupGrants(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGroupMembers(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.ListGroupMembers(r.Context(), r.PathValue("id"))
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

type groupInitReq struct {
	PublicKey string             `json:"public_key"`
	Grants    []store.GroupGrant `json:"grants"`
}

func validGrants(g []store.GroupGrant) bool {
	if len(g) == 0 || len(g) > 10_000 {
		return false
	}
	for _, x := range g {
		if x.UserID == "" || x.Sealed == "" || len(x.Sealed) > maxSealedKey {
			return false
		}
	}
	return true
}

func (s *Server) handleGroupInit(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req groupInitReq
	if !readJSON(w, r, &req, 16<<20) {
		return
	}
	if !validPublicKey(req.PublicKey) || !validGrants(req.Grants) {
		writeErr(w, http.StatusBadRequest, "invalid group key")
		return
	}
	gid := r.PathValue("id")
	if err := s.store.InitGroupKey(r.Context(), gid, req.PublicKey, req.Grants); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type grantsReq struct {
	Grants []store.GroupGrant `json:"grants"`
}

func (s *Server) handleGroupGrants(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req grantsReq
	if !readJSON(w, r, &req, 16<<20) {
		return
	}
	if !validGrants(req.Grants) {
		writeErr(w, http.StatusBadRequest, "invalid grants")
		return
	}
	gid := r.PathValue("id")
	mine, err := s.store.MyGroupKeys(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	has := false
	for _, k := range mine {
		if k.GroupID == gid {
			has = true
		}
	}
	if !has {
		writeErr(w, http.StatusForbidden, "you do not hold this group's key")
		return
	}
	if err := s.store.AddGroupGrants(r.Context(), gid, req.Grants); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// ---------- secrets ----------

type principals struct {
	users  map[string]bool // users with keys
	groups map[string]bool // groups with a key pair
}

func (s *Server) loadPrincipals(r *http.Request, u *store.User) (*principals, error) {
	users, err := s.store.ListPublicUsers(r.Context())
	if err != nil {
		return nil, err
	}
	groups, err := s.store.ListGroups(r.Context(), u.ID)
	if err != nil {
		return nil, err
	}
	p := &principals{users: map[string]bool{}, groups: map[string]bool{}}
	for _, x := range users {
		p.users[x.ID] = true
	}
	for _, g := range groups {
		if g.PublicKey != "" {
			p.groups[g.ID] = true
		}
	}
	return p, nil
}

// validateAccess checks an access list. If creator is set, it must contain the creator as owner.
func (p *principals) validateAccess(list []store.Access, creator string) error {
	if len(list) == 0 || len(list) > 5000 {
		return errors.New("access list is empty or too long")
	}
	seen := map[string]bool{}
	owners, creatorOwner := 0, false
	for _, a := range list {
		k := a.PrincipalType + ":" + a.PrincipalID
		if seen[k] {
			return errors.New("duplicate principal")
		}
		seen[k] = true
		if a.Permission < store.PermRead || a.Permission > store.PermOwner {
			return errors.New("bad permission")
		}
		if a.SealedKey == "" || len(a.SealedKey) > maxSealedKey {
			return errors.New("bad sealed key")
		}
		switch a.PrincipalType {
		case store.PrincipalUser:
			if !p.users[a.PrincipalID] {
				return errors.New("unknown user or user without keys")
			}
		case store.PrincipalGroup:
			if !p.groups[a.PrincipalID] {
				return errors.New("unknown group or group without key")
			}
		default:
			return errors.New("bad principal type")
		}
		if a.Permission == store.PermOwner {
			owners++
			if a.PrincipalType == store.PrincipalUser && a.PrincipalID == creator {
				creatorOwner = true
			}
		}
	}
	if owners == 0 {
		return errors.New("at least one owner is required")
	}
	if creator != "" && !creatorOwner {
		return errors.New("creator must be an owner")
	}
	return nil
}

func validData(d string) bool { return d != "" && len(d) <= maxSecretData }

func (s *Server) handleListSecrets(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.ListSecrets(r.Context(), u.ID)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGetSecret(w http.ResponseWriter, r *http.Request, u *store.User) {
	v, err := s.store.GetSecret(r.Context(), u.ID, r.PathValue("id"))
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

type secretReq struct {
	Data    string         `json:"data"`
	Version int            `json:"version"`
	Access  []store.Access `json:"access"`
}

func (s *Server) handleCreateSecret(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req secretReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	if !validData(req.Data) {
		writeErr(w, http.StatusBadRequest, "invalid data")
		return
	}
	p, err := s.loadPrincipals(r, u)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	if err := p.validateAccess(req.Access, u.ID); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	id := store.NewID()
	if err := s.store.CreateSecrets(r.Context(), []store.NewSecret{{ID: id, Data: req.Data, CreatedBy: u.ID, Access: req.Access}}); err != nil {
		s.storeErr(w, err)
		return
	}
	v, err := s.store.GetSecret(r.Context(), u.ID, id)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, v)
}

type importReq struct {
	Source string      `json:"source"`
	Items  []secretReq `json:"items"`
}

func (s *Server) handleImport(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req importReq
	if !readJSON(w, r, &req, maxImportBody) {
		return
	}
	if len(req.Items) == 0 || len(req.Items) > maxImportItems {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("1..%d items per request", maxImportItems))
		return
	}
	p, err := s.loadPrincipals(r, u)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	items := make([]store.NewSecret, 0, len(req.Items))
	for i, it := range req.Items {
		if !validData(it.Data) {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("item %d: invalid data", i))
			return
		}
		if err := p.validateAccess(it.Access, u.ID); err != nil {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("item %d: %v", i, err))
			return
		}
		items = append(items, store.NewSecret{ID: store.NewID(), Data: it.Data, CreatedBy: u.ID, Access: it.Access})
	}
	if err := s.store.CreateSecrets(r.Context(), items); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]int{"imported": len(items)})
}

// permission returns the caller's effective permission on a secret (0 = none).
func (s *Server) permission(r *http.Request, u *store.User, id string) (store.SecretView, int, error) {
	v, err := s.store.GetSecret(r.Context(), u.ID, id)
	if errors.Is(err, store.ErrNotFound) {
		return v, 0, nil
	}
	return v, v.Permission, err
}

func (s *Server) requirePerm(w http.ResponseWriter, r *http.Request, u *store.User, need int) (string, bool) {
	id := r.PathValue("id")
	_, perm, err := s.permission(r, u, id)
	if err != nil {
		s.storeErr(w, err)
		return id, false
	}
	if perm == 0 {
		writeErr(w, http.StatusNotFound, "not found")
		return id, false
	}
	if perm < need {
		writeErr(w, http.StatusForbidden, "insufficient permission")
		return id, false
	}
	return id, true
}

func (s *Server) handleUpdateSecret(w http.ResponseWriter, r *http.Request, u *store.User) {
	id, ok := s.requirePerm(w, r, u, store.PermUpdate)
	if !ok {
		return
	}
	var req secretReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	if !validData(req.Data) {
		writeErr(w, http.StatusBadRequest, "invalid data")
		return
	}
	if _, err := s.store.UpdateSecretData(r.Context(), id, req.Data, req.Version); err != nil {
		s.storeErr(w, err)
		return
	}
	v, err := s.store.GetSecret(r.Context(), u.ID, id)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (s *Server) handleShareSecret(w http.ResponseWriter, r *http.Request, u *store.User) {
	id, ok := s.requirePerm(w, r, u, store.PermOwner)
	if !ok {
		return
	}
	var req secretReq
	if !readJSON(w, r, &req, 16<<20) {
		return
	}
	if !validData(req.Data) {
		writeErr(w, http.StatusBadRequest, "invalid data")
		return
	}
	p, err := s.loadPrincipals(r, u)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	if err := p.validateAccess(req.Access, ""); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := s.store.ShareSecret(r.Context(), id, req.Data, req.Version, req.Access); err != nil {
		s.storeErr(w, err)
		return
	}
	v, err := s.store.GetSecret(r.Context(), u.ID, id)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true}) // caller removed own access
		return
	}
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (s *Server) handleDeleteSecret(w http.ResponseWriter, r *http.Request, u *store.User) {
	id, ok := s.requirePerm(w, r, u, store.PermOwner)
	if !ok {
		return
	}
	if err := s.store.DeleteSecret(r.Context(), id); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleSecretAccess(w http.ResponseWriter, r *http.Request, u *store.User) {
	id, ok := s.requirePerm(w, r, u, store.PermRead)
	if !ok {
		return
	}
	list, err := s.store.ListSecretAccess(r.Context(), id)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

type recoveryKeyReq struct {
	PublicKey string `json:"public_key"`
	Replace   bool   `json:"replace"`
}

func (s *Server) handleSetRecoveryKey(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req recoveryKeyReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	id, err := keyID(req.PublicKey)
	if err != nil || len(req.PublicKey) > 4096 {
		writeErr(w, http.StatusBadRequest, "invalid public key")
		return
	}
	org, err := s.orgInfo(r)
	if err != nil {
		s.storeErr(w, err)
		return
	}
	if org.RecoveryKeyID != "" && !req.Replace {
		writeErr(w, http.StatusConflict, "recovery key already set")
		return
	}
	if err := s.store.SetSetting(r.Context(), store.SettingRecoveryPublicKey, req.PublicKey); err != nil {
		s.storeErr(w, err)
		return
	}
	if err := s.store.SetSetting(r.Context(), store.SettingRecoveryKeyID, id); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, orgDTO{RecoveryPublicKey: req.PublicKey, RecoveryKeyID: id})
}

func (s *Server) handleListRecovery(w http.ResponseWriter, r *http.Request, u *store.User) {
	list, err := s.store.ListPendingRecoveryRequests(r.Context())
	if err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

type approveReq struct {
	SealedPrivateKey string `json:"sealed_private_key"`
}

func (s *Server) handleApproveRecovery(w http.ResponseWriter, r *http.Request, u *store.User) {
	var req approveReq
	if !readJSON(w, r, &req, maxBody) {
		return
	}
	if req.SealedPrivateKey == "" || len(req.SealedPrivateKey) > maxSealedKey {
		writeErr(w, http.StatusBadRequest, "invalid sealed key")
		return
	}
	id := r.PathValue("id")
	if _, err := s.store.GetRecoveryRequest(r.Context(), id); err != nil {
		s.storeErr(w, err)
		return
	}
	if err := s.store.SetRecoveryStatus(r.Context(), id, store.RecoveryPending, store.RecoveryApproved, req.SealedPrivateKey, u.ID); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleRejectRecovery(w http.ResponseWriter, r *http.Request, u *store.User) {
	id := r.PathValue("id")
	if _, err := s.store.GetRecoveryRequest(r.Context(), id); err != nil {
		s.storeErr(w, err)
		return
	}
	if err := s.store.SetRecoveryStatus(r.Context(), id, store.RecoveryPending, store.RecoveryRejected, "", u.ID); err != nil {
		s.storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
