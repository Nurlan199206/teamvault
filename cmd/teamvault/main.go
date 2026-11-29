// Command teamvault is the production server: PostgreSQL + local accounts.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"

	"teamvault/internal/api"
	"teamvault/internal/store"
	"teamvault/web"
)

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envBool(key string, def bool) bool {
	v := strings.ToLower(env(key, strconv.FormatBool(def)))
	return v == "1" || v == "true" || v == "yes"
}

func envDuration(key string, def time.Duration) time.Duration {
	d, err := time.ParseDuration(env(key, def.String()))
	if err != nil {
		return def
	}
	return d
}

// envSecret reads KEY or, if KEY_FILE is set, the contents of that file (Docker secrets).
func envSecret(key string) string {
	if f := os.Getenv(key + "_FILE"); f != "" {
		b, err := os.ReadFile(f)
		if err == nil {
			return strings.TrimSpace(string(b))
		}
	}
	return os.Getenv(key)
}

func main() {
	listen := env("LISTEN_ADDR", ":8080")
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck(listen))
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := run(log, listen); err != nil {
		log.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger, listen string) error {
	dsn := envSecret("DATABASE_URL")
	if dsn == "" {
		return errors.New("DATABASE_URL is required")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(20)
	db.SetMaxIdleConns(5)
	db.SetConnMaxLifetime(30 * time.Minute)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Wait for the database (docker-compose start order).
	for i := 0; ; i++ {
		pctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		err = db.PingContext(pctx)
		cancel()
		if err == nil {
			break
		}
		if i >= 30 || ctx.Err() != nil {
			return fmt.Errorf("database not reachable: %w", err)
		}
		log.Info("waiting for database", "err", err)
		time.Sleep(2 * time.Second)
	}
	if err := store.Migrate(ctx, db); err != nil {
		return fmt.Errorf("migrate: %w", err)
	}
	st := store.NewPostgres(db)

	// On the first start create an admin (default admin/admin) that must change its password.
	if envBool("LOCAL_ADMIN_BOOTSTRAP", true) {
		pw := envSecret("LOCAL_ADMIN_PASSWORD")
		if pw == "" {
			pw = "admin"
		}
		if err := api.EnsureBootstrapAdmin(ctx, st, env("LOCAL_ADMIN_USERNAME", "admin"), pw, log); err != nil {
			return fmt.Errorf("bootstrap admin: %w", err)
		}
	}

	srv := api.New(st, api.Config{
		CookieSecure: envBool("COOKIE_SECURE", true),
		SessionTTL:   envDuration("SESSION_TTL", 12*time.Hour),
		TrustProxy:   envBool("TRUST_PROXY", false),
	}, web.Dist(), log)
	go srv.RunJanitor(ctx)

	hs := &http.Server{
		Addr:              listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       2 * time.Minute,
		WriteTimeout:      2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		hs.Shutdown(sctx)
	}()
	log.Info("teamvault listening", "addr", listen)
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func healthcheck(listen string) int {
	addr := listen
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	c := &http.Client{Timeout: 3 * time.Second}
	resp, err := c.Get("http://" + addr + "/healthz")
	if err != nil || resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
