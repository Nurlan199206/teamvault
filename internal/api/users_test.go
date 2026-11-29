package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"teamvault/internal/store/memstore"
)

type client struct {
	t   *testing.T
	srv *httptest.Server
	c   *http.Client
}

func newClient(t *testing.T, srv *httptest.Server) *client {
	jar, _ := cookiejar.New(nil)
	return &client{t: t, srv: srv, c: &http.Client{Jar: jar}}
}

func (c *client) do(method, path string, body any) (int, map[string]any) {
	c.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, c.srv.URL+path, rd)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(csrfHeader, "test")
	resp, err := c.c.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	if len(raw) > 0 && raw[0] == '{' {
		json.Unmarshal(raw, &out)
	} else if len(raw) > 0 && raw[0] == '[' {
		var arr []any
		json.Unmarshal(raw, &arr)
		out = map[string]any{"list": arr}
	}
	return resp.StatusCode, out
}

func (c *client) login(user, pw string) (int, map[string]any) {
	return c.do("POST", "/api/auth/login", map[string]string{"username": user, "password": pw})
}

func newTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	st := memstore.New()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	if err := EnsureBootstrapAdmin(context.Background(), st, "admin", "admin", log); err != nil {
		t.Fatal(err)
	}
	// Second call must be a no-op (setting is stored).
	if err := EnsureBootstrapAdmin(context.Background(), st, "admin", "other", log); err != nil {
		t.Fatal(err)
	}
	static := fstest.MapFS{"index.html": {Data: []byte("<html></html>")}}
	srv := httptest.NewServer(New(st, Config{}, static, log).Handler())
	t.Cleanup(srv.Close)
	return srv
}

func userField(m map[string]any, k string) any {
	u, _ := m["user"].(map[string]any)
	return u[k]
}

func TestLocalAdminFlow(t *testing.T) {
	srv := newTestServer(t)
	a := newClient(t, srv)

	if code, _ := a.login("admin", "wrong"); code != http.StatusUnauthorized {
		t.Fatalf("wrong password: %d", code)
	}
	code, me := a.login("admin", "admin")
	if code != http.StatusOK || userField(me, "must_change_password") != true || userField(me, "is_admin") != true {
		t.Fatalf("login admin/admin: %d %v", code, me)
	}

	// Everything except /api/me, logout and password change is blocked until the password is changed.
	if code, _ := a.do("GET", "/api/secrets", nil); code != http.StatusForbidden {
		t.Fatalf("secrets before change: %d", code)
	}
	if code, _ := a.do("GET", "/api/admin/users", nil); code != http.StatusForbidden {
		t.Fatalf("admin before change: %d", code)
	}
	if code, _ := a.do("GET", "/api/me", nil); code != http.StatusOK {
		t.Fatalf("me before change: %d", code)
	}

	// Password policy.
	for _, bad := range []map[string]string{
		{"old_password": "admin", "new_password": "short"},
		{"old_password": "admin", "new_password": "my-admin-password"},
		{"old_password": "nope", "new_password": "a good long password"},
	} {
		if code, _ := a.do("PUT", "/api/auth/password", bad); code == http.StatusOK {
			t.Fatalf("bad change accepted: %v", bad)
		}
	}
	code, me = a.do("PUT", "/api/auth/password", map[string]string{"old_password": "admin", "new_password": "a good long password"})
	if code != http.StatusOK || userField(me, "must_change_password") != false {
		t.Fatalf("change password: %d %v", code, me)
	}
	if code, _ := a.do("GET", "/api/secrets", nil); code != http.StatusOK {
		t.Fatalf("secrets after change: %d", code)
	}
	if code, _ := newClient(t, srv).login("admin", "admin"); code != http.StatusUnauthorized {
		t.Fatalf("old password still works: %d", code)
	}

	// Admin creates a local user.
	if code, _ := a.do("POST", "/api/admin/users", map[string]any{"username": "Bad Name!", "password": "long enough pw 1"}); code != http.StatusBadRequest {
		t.Fatalf("bad username: %d", code)
	}
	code, created := a.do("POST", "/api/admin/users", map[string]any{"username": "ivan", "display_name": "Ivan", "password": "temporary pass 1"})
	if code != http.StatusCreated || created["must_change_password"] != true {
		t.Fatalf("create user: %d %v", code, created)
	}
	if code, _ := a.do("POST", "/api/admin/users", map[string]any{"username": "ivan", "password": "temporary pass 1"}); code != http.StatusConflict {
		t.Fatalf("duplicate: %d", code)
	}
	ivanID := created["id"].(string)

	// Ivan logs in with the temporary password and must change it.
	iv := newClient(t, srv)
	if code, me := iv.login("ivan", "temporary pass 1"); code != http.StatusOK || userField(me, "must_change_password") != true {
		t.Fatalf("ivan login: %d %v", code, me)
	}
	if code, _ := iv.do("PUT", "/api/auth/password", map[string]string{"old_password": "temporary pass 1", "new_password": "my own secret 42"}); code != http.StatusOK {
		t.Fatalf("ivan change: %d", code)
	}
	if code, _ := iv.do("GET", "/api/admin/users", nil); code != http.StatusForbidden {
		t.Fatalf("non-admin sees admin api: %d", code)
	}

	// Disable: session dies, login refused.
	if code, _ := a.do("PUT", "/api/admin/users/"+ivanID, map[string]any{"display_name": "Ivan", "disabled": true}); code != http.StatusOK {
		t.Fatalf("disable: %d", code)
	}
	if code, _ := iv.do("GET", "/api/me", nil); code != http.StatusUnauthorized {
		t.Fatalf("disabled session alive: %d", code)
	}
	if code, _ := iv.login("ivan", "my own secret 42"); code != http.StatusForbidden {
		t.Fatalf("disabled login: %d", code)
	}
	a.do("PUT", "/api/admin/users/"+ivanID, map[string]any{"display_name": "Ivan", "disabled": false})

	// Reset: temporary password, must change again, old one stops working.
	if code, _ := a.do("POST", "/api/admin/users/"+ivanID+"/password", map[string]string{"password": "another temp 22"}); code != http.StatusOK {
		t.Fatalf("reset: %d", code)
	}
	if code, _ := iv.login("ivan", "my own secret 42"); code != http.StatusUnauthorized {
		t.Fatalf("old password after reset: %d", code)
	}
	if code, me := iv.login("ivan", "another temp 22"); code != http.StatusOK || userField(me, "must_change_password") != true {
		t.Fatalf("login after reset: %d %v", code, me)
	}

	// Without a forced change: a 6-character password is enough and the user goes straight in,
	// both for a new account and for a reset.
	if code, _ := a.do("POST", "/api/admin/users", map[string]any{"username": "petr", "password": "12345"}); code != http.StatusBadRequest {
		t.Fatalf("5 characters accepted: %d", code)
	}
	code, petr := a.do("POST", "/api/admin/users", map[string]any{"username": "petr", "password": "abc123", "must_change_password": false})
	if code != http.StatusCreated || petr["must_change_password"] != false {
		t.Fatalf("create without forced change: %d %v", code, petr)
	}
	pt := newClient(t, srv)
	if code, me := pt.login("petr", "abc123"); code != http.StatusOK || userField(me, "must_change_password") != false {
		t.Fatalf("petr login: %d %v", code, me)
	}
	if code, _ := a.do("POST", "/api/admin/users/"+petr["id"].(string)+"/password", map[string]any{"password": "xyz789", "must_change_password": false}); code != http.StatusOK {
		t.Fatalf("reset without forced change: %d", code)
	}
	if code, me := pt.login("petr", "xyz789"); code != http.StatusOK || userField(me, "must_change_password") != false {
		t.Fatalf("petr login after reset: %d %v", code, me)
	}

	// Admin cannot lock themselves out.
	_, meA := a.do("GET", "/api/me", nil)
	adminID := userField(meA, "id")
	if code, _ := a.do("PUT", "/api/admin/users/"+adminID.(string), map[string]any{"is_admin": false}); code != http.StatusBadRequest {
		t.Fatalf("self demote: %d", code)
	}

}

func TestUnknownUser(t *testing.T) {
	c := newClient(t, newTestServer(t))
	if code, _ := c.login("someone", "whatever"); code != http.StatusUnauthorized {
		t.Fatalf("unknown user: %d", code)
	}
}

func TestGroupsAdmin(t *testing.T) {
	srv := newTestServer(t)
	a := newClient(t, srv)
	a.login("admin", "admin")
	a.do("PUT", "/api/auth/password", map[string]string{"old_password": "admin", "new_password": "a good long password"})
	_, u := a.do("POST", "/api/admin/users", map[string]any{"username": "petr", "password": "temporary pass 1"})
	petrID := u["id"].(string)

	if code, _ := a.do("POST", "/api/admin/groups", map[string]string{"name": "  "}); code != http.StatusBadRequest {
		t.Fatalf("empty group name: %d", code)
	}
	code, g := a.do("POST", "/api/admin/groups", map[string]string{"name": "DevOps"})
	if code != http.StatusCreated {
		t.Fatalf("create group: %d", code)
	}
	if code, _ := a.do("POST", "/api/admin/groups", map[string]string{"name": "DevOps"}); code != http.StatusConflict {
		t.Fatalf("duplicate group: %d", code)
	}
	gid := g["id"].(string)
	if code, _ := a.do("PUT", "/api/admin/groups/"+gid+"/members/"+petrID, nil); code != http.StatusOK {
		t.Fatalf("add member: %d", code)
	}
	a.do("PUT", "/api/admin/groups/"+gid+"/members/"+petrID, nil) // idempotent
	_, m := a.do("GET", "/api/admin/groups/"+gid+"/members", nil)
	if l := m["list"].([]any); len(l) != 1 || l[0].(map[string]any)["username"] != "petr" {
		t.Fatalf("members: %v", m)
	}
	// The member sees the group in the share list.
	p := newClient(t, srv)
	p.login("petr", "temporary pass 1")
	p.do("PUT", "/api/auth/password", map[string]string{"old_password": "temporary pass 1", "new_password": "own password 77"})
	_, gs := p.do("GET", "/api/groups", nil)
	found := false
	for _, x := range gs["list"].([]any) {
		if x.(map[string]any)["name"] == "DevOps" && x.(map[string]any)["is_member"] == true {
			found = true
		}
	}
	if !found {
		t.Fatalf("petr is not a member in /api/groups: %v", gs)
	}
	if code, _ := p.do("GET", "/api/admin/groups", nil); code != http.StatusForbidden {
		t.Fatalf("non-admin groups admin api: %d", code)
	}
	if code, _ := a.do("DELETE", "/api/admin/groups/"+gid+"/members/"+petrID, nil); code != http.StatusOK {
		t.Fatalf("remove member: %d", code)
	}
	_, m = a.do("GET", "/api/admin/groups/"+gid+"/members", nil)
	if len(m["list"].([]any)) != 0 {
		t.Fatalf("member not removed: %v", m)
	}
	if code, _ := a.do("DELETE", "/api/admin/groups/"+gid, nil); code != http.StatusOK {
		t.Fatalf("delete group: %d", code)
	}
	if code, _ := a.do("GET", "/api/admin/groups/"+gid+"/members", nil); code != http.StatusNotFound {
		t.Fatalf("deleted group still there: %d", code)
	}
}
