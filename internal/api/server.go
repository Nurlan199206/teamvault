// Package api is the HTTP JSON API plus static SPA hosting.
package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"

	"teamvault/internal/store"
)

const (
	sessionCookie  = "tv_session"
	csrfHeader     = "X-Requested-With"
	maxBody        = 1 << 20  // 1 MiB
	maxImportBody  = 64 << 20 // 64 MiB
	maxSecretData  = 128 << 10
	maxSealedKey   = 16 << 10
	minKDFIter     = 100_000
	maxImportItems = 20_000
)

type Config struct {
	CookieSecure bool
	SessionTTL   time.Duration
	TrustProxy   bool // take client IP from X-Forwarded-For / X-Real-IP
}

type Server struct {
	store   store.Store
	cfg     Config
	static  fs.FS
	log     *slog.Logger
	limiter *limiter
}

func New(st store.Store, cfg Config, static fs.FS, log *slog.Logger) *Server {
	if cfg.SessionTTL == 0 {
		cfg.SessionTTL = 12 * time.Hour
	}
	return &Server{store: st, cfg: cfg, static: static, log: log, limiter: newLimiter(10, 15*time.Minute)}
}

// RunJanitor periodically removes expired sessions.
func (s *Server) RunJanitor(ctx context.Context) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := s.store.DeleteExpiredSessions(ctx); err != nil {
				s.log.Error("session cleanup", "err", err)
			}
			s.limiter.cleanup()
		}
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })

	mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	mux.Handle("POST /api/auth/logout", s.authed(s.handleLogout))
	mux.Handle("PUT /api/auth/password", s.authed(s.handleChangePassword))
	mux.Handle("GET /api/me", s.authed(s.handleMe))

	mux.Handle("POST /api/keys/setup", s.authed(s.handleKeySetup))
	mux.Handle("PUT /api/keys/private", s.authed(s.handleKeyRewrap))
	mux.Handle("PUT /api/keys/escrow", s.authed(s.handleKeyEscrow))
	mux.Handle("POST /api/recovery", s.authed(s.handleRecoveryRequest))

	mux.Handle("GET /api/users", s.authed(s.handleUsers))
	mux.Handle("GET /api/groups", s.authed(s.handleGroups))
	mux.Handle("GET /api/groups/keys", s.authed(s.handleMyGroupKeys))
	mux.Handle("GET /api/groups/pending", s.authed(s.handlePendingGrants))
	mux.Handle("GET /api/groups/{id}/members", s.authed(s.handleGroupMembers))
	mux.Handle("POST /api/groups/{id}/init", s.authed(s.handleGroupInit))
	mux.Handle("POST /api/groups/{id}/grants", s.authed(s.handleGroupGrants))

	mux.Handle("GET /api/secrets", s.authed(s.handleListSecrets))
	mux.Handle("POST /api/secrets", s.authed(s.handleCreateSecret))
	mux.Handle("POST /api/secrets/import", s.authed(s.handleImport))
	mux.Handle("GET /api/secrets/{id}", s.authed(s.handleGetSecret))
	mux.Handle("PUT /api/secrets/{id}", s.authed(s.handleUpdateSecret))
	mux.Handle("PUT /api/secrets/{id}/share", s.authed(s.handleShareSecret))
	mux.Handle("DELETE /api/secrets/{id}", s.authed(s.handleDeleteSecret))
	mux.Handle("GET /api/secrets/{id}/access", s.authed(s.handleSecretAccess))

	mux.Handle("GET /api/admin/users", s.admin(s.handleAdminUsers))
	mux.Handle("POST /api/admin/users", s.admin(s.handleAdminCreateUser))
	mux.Handle("PUT /api/admin/users/{id}", s.admin(s.handleAdminUpdateUser))
	mux.Handle("POST /api/admin/users/{id}/password", s.admin(s.handleAdminResetPassword))
	mux.Handle("GET /api/admin/groups", s.admin(s.handleAdminGroups))
	mux.Handle("POST /api/admin/groups", s.admin(s.handleAdminCreateGroup))
	mux.Handle("DELETE /api/admin/groups/{id}", s.admin(s.handleAdminDeleteGroup))
	mux.Handle("GET /api/admin/groups/{id}/members", s.admin(s.handleAdminGroupMembers))
	mux.Handle("PUT /api/admin/groups/{id}/members/{user}", s.admin(s.handleAdminAddMember))
	mux.Handle("DELETE /api/admin/groups/{id}/members/{user}", s.admin(s.handleAdminRemoveMember))
	mux.Handle("POST /api/admin/recovery-key", s.admin(s.handleSetRecoveryKey))
	mux.Handle("GET /api/admin/recovery", s.admin(s.handleListRecovery))
	mux.Handle("POST /api/admin/recovery/{id}/approve", s.admin(s.handleApproveRecovery))
	mux.Handle("POST /api/admin/recovery/{id}/reject", s.admin(s.handleRejectRecovery))

	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { writeErr(w, http.StatusNotFound, "not found") })
	mux.Handle("/", s.spa())

	return s.securityHeaders(s.csrf(mux))
}

// ---------- middleware ----------

func (s *Server) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		if s.cfg.CookieSecure {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

// csrf: state-changing API calls must carry a custom header (cannot be sent cross-site
// without a CORS preflight, which we never allow) and, if present, a same-origin Origin.
func (s *Server) csrf(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") && r.Method != http.MethodGet && r.Method != http.MethodHead {
			if r.Header.Get(csrfHeader) == "" {
				writeErr(w, http.StatusForbidden, "missing CSRF header")
				return
			}
			if o := r.Header.Get("Origin"); o != "" {
				u, err := url.Parse(o)
				if err != nil || !strings.EqualFold(u.Host, r.Host) {
					writeErr(w, http.StatusForbidden, "cross-origin request")
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

type userHandler func(w http.ResponseWriter, r *http.Request, u *store.User)

func (s *Server) currentUser(r *http.Request) (*store.User, string, error) {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return nil, "", store.ErrNotFound
	}
	h := hashToken(c.Value)
	sess, err := s.store.GetSession(r.Context(), h)
	if err != nil {
		return nil, "", err
	}
	u, err := s.store.GetUser(r.Context(), sess.UserID)
	if err != nil {
		return nil, "", err
	}
	if u.Disabled {
		return nil, "", store.ErrNotFound
	}
	return &u, h, nil
}

func (s *Server) authed(h userHandler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, _, err := s.currentUser(r)
		if err != nil {
			if !errors.Is(err, store.ErrNotFound) {
				s.log.Error("session lookup", "err", err)
			}
			writeErr(w, http.StatusUnauthorized, "not authenticated")
			return
		}
		if u.MustChangePassword && !mustChangeAllowed[r.URL.Path] {
			writeErr(w, http.StatusForbidden, "password change required")
			return
		}
		h(w, r, u)
	})
}

func (s *Server) admin(h userHandler) http.Handler {
	return s.authed(func(w http.ResponseWriter, r *http.Request, u *store.User) {
		if !u.IsAdmin {
			writeErr(w, http.StatusForbidden, "admin only")
			return
		}
		h(w, r, u)
	})
}

// ---------- static SPA ----------

func (s *Server) spa() http.Handler {
	files := http.FileServer(http.FS(s.static))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if p == "" {
			p = "index.html"
		}
		if _, err := fs.Stat(s.static, p); err != nil {
			p = "index.html" // client-side routes
		}
		if strings.HasPrefix(p, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path = "/" + p
		if p == "index.html" {
			r2.URL.Path = "/"
		}
		files.ServeHTTP(w, r2)
	})
}

// ---------- helpers ----------

type apiError struct {
	Error string `json:"error"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	if v != nil {
		json.NewEncoder(w).Encode(v)
	}
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, apiError{Error: msg})
}

func readJSON(w http.ResponseWriter, r *http.Request, v any, limit int64) bool {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(v); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeErr(w, http.StatusRequestEntityTooLarge, "request too large")
		} else {
			writeErr(w, http.StatusBadRequest, "invalid JSON")
		}
		return false
	}
	if _, err := dec.Token(); err != io.EOF {
		writeErr(w, http.StatusBadRequest, "invalid JSON")
		return false
	}
	return true
}

// storeErr maps store errors to HTTP responses.
func (s *Server) storeErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, "not found")
	case errors.Is(err, store.ErrConflict):
		writeErr(w, http.StatusConflict, "conflict: data changed, reload and retry")
	case errors.Is(err, store.ErrInvalid):
		writeErr(w, http.StatusBadRequest, "invalid request")
	default:
		s.log.Error("store", "err", err)
		writeErr(w, http.StatusInternalServerError, "internal error")
	}
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			return strings.TrimSpace(strings.Split(xff, ",")[0])
		}
		if xr := r.Header.Get("X-Real-IP"); xr != "" {
			return strings.TrimSpace(xr)
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func newToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func hashToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

// keyID is the fingerprint of an SPKI public key (base64): first 32 hex chars of SHA-256.
// The browser computes the same value.
func keyID(spkiB64 string) (string, error) {
	der, err := base64.StdEncoding.DecodeString(spkiB64)
	if err != nil || len(der) < 64 {
		return "", errors.New("bad public key")
	}
	h := sha256.Sum256(der)
	return hex.EncodeToString(h[:])[:32], nil
}

func validPublicKey(spkiB64 string) bool {
	_, err := keyID(spkiB64)
	return err == nil && len(spkiB64) < 4096
}

// ---------- login rate limiter ----------

type limiter struct {
	mu     sync.Mutex
	max    int
	window time.Duration
	hits   map[string]*hit
}

type hit struct {
	n     int
	start time.Time
}

func newLimiter(max int, window time.Duration) *limiter {
	return &limiter{max: max, window: window, hits: map[string]*hit{}}
}

func (l *limiter) blocked(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	h, ok := l.hits[key]
	if !ok || time.Since(h.start) > l.window {
		return false
	}
	return h.n >= l.max
}

func (l *limiter) fail(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	h, ok := l.hits[key]
	if !ok || time.Since(h.start) > l.window {
		l.hits[key] = &hit{n: 1, start: time.Now()}
		return
	}
	h.n++
}

func (l *limiter) reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.hits, key)
}

func (l *limiter) cleanup() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for k, h := range l.hits {
		if time.Since(h.start) > l.window {
			delete(l.hits, k)
		}
	}
}
