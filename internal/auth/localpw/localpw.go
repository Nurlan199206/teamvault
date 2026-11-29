// Package localpw hashes and verifies passwords of local (non-AD) accounts with Argon2id.
//
// The hash is unrelated to the browser-side key derivation (PBKDF2 with its own salt),
// so the stored hash does not help to decrypt a user's private key.
package localpw

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

// OWASP recommended Argon2id parameters: 19 MiB, 2 iterations, 1 thread.
const (
	memoryKiB = 19 * 1024
	timeCost  = 2
	threads   = 1
	saltLen   = 16
	keyLen    = 32
)

const (
	MinLength = 6
	MaxLength = 1024
)

var b64 = base64.RawStdEncoding

// Hash returns an encoded Argon2id hash: $argon2id$v=19$m=...,t=...,p=...$salt$hash
func Hash(password string) (string, error) {
	salt := make([]byte, saltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, timeCost, memoryKiB, threads, keyLen)
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, memoryKiB, timeCost, threads, b64.EncodeToString(salt), b64.EncodeToString(key)), nil
}

// Verify reports whether password matches the encoded hash.
func Verify(encoded, password string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false
	}
	var m, t uint32
	var p uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &m, &t, &p); err != nil || m == 0 || m > 1<<20 || t == 0 || t > 100 || p == 0 {
		return false
	}
	salt, err := b64.DecodeString(parts[4])
	if err != nil {
		return false
	}
	want, err := b64.DecodeString(parts[5])
	if err != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, t, m, p, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

var (
	ErrTooShort = fmt.Errorf("password must be at least %d characters", MinLength)
	ErrTooLong  = errors.New("password is too long")
	ErrSame     = errors.New("new password must differ from the current one")
	ErrUsername = errors.New("password must not contain the username")
)

// Check enforces the password policy for local accounts.
func Check(username, password string) error {
	n := utf8.RuneCountInString(password)
	switch {
	case n < MinLength:
		return ErrTooShort
	case len(password) > MaxLength:
		return ErrTooLong
	case username != "" && strings.Contains(strings.ToLower(password), strings.ToLower(username)):
		return ErrUsername
	}
	return nil
}
