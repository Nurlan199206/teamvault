// Command devserver runs TeamVault with an in-memory store and fixed test users.
// For local UI development and automated tests only — data is lost on restart.
//
//	go run ./cmd/devserver            # http://localhost:8080
//
// Users (password = "pass"): alice (admin; groups devops, finance), bob (devops),
// carol (finance), dave (devops). Plus admin / admin, which must change its password at first login.
// POST /dev/password {"username":"bob","password":"new"} sets a password without the key being
// re-encrypted, like an admin reset (but without the forced change).
package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"

	"teamvault/internal/api"
	"teamvault/internal/auth/localpw"
	"teamvault/internal/store"
	"teamvault/internal/store/memstore"
	"teamvault/web"
)

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func seed(ctx context.Context, st store.Store) {
	groups := map[string]string{}
	for _, name := range []string{"devops", "finance"} {
		groups[name] = must(st.CreateGroup(ctx, name)).ID
	}
	users := []struct {
		name, display string
		admin         bool
		groups        []string
	}{
		{"alice", "Alice Admin", true, []string{"devops", "finance"}},
		{"bob", "Bob Builder", false, []string{"devops"}},
		{"carol", "Carol Counter", false, []string{"finance"}},
		{"dave", "Dave Devops", false, []string{"devops"}},
	}
	hash := must(localpw.Hash("pass")) // test password, bypasses the policy on purpose
	for _, u := range users {
		nu := must(st.CreateUser(ctx, store.User{Username: u.name, DisplayName: u.display, IsAdmin: u.admin}, hash))
		for _, g := range u.groups {
			if err := st.AddGroupMember(ctx, groups[g], nu.ID); err != nil {
				panic(err)
			}
		}
	}
}

func main() {
	addr := os.Getenv("LISTEN_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	ctx := context.Background()
	st := memstore.New()
	if err := api.EnsureBootstrapAdmin(ctx, st, "admin", "admin", log); err != nil {
		log.Error("bootstrap admin", "err", err)
		os.Exit(1)
	}
	seed(ctx, st)
	srv := api.New(st, api.Config{CookieSecure: false}, web.Dist(), log)

	mux := http.NewServeMux()
	mux.HandleFunc("POST /dev/password", func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Username, Password string }
		if json.NewDecoder(r.Body).Decode(&req) != nil {
			http.Error(w, "bad json", 400)
			return
		}
		u, err := st.GetUserByUsername(r.Context(), req.Username)
		if err != nil {
			http.Error(w, "no such user", 404)
			return
		}
		if err := st.SetPassword(r.Context(), u.ID, must(localpw.Hash(req.Password)), false, nil); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.Write([]byte("ok"))
	})
	mux.Handle("/", srv.Handler())

	log.Warn("DEV SERVER: in-memory storage, test users, no TLS", "addr", addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Error("server", "err", err)
		os.Exit(1)
	}
}
