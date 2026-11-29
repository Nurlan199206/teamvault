// Package auth holds helpers shared by authentication code.
package auth

import "strings"

// NormalizeUsername lower-cases and strips a "DOMAIN\" prefix.
func NormalizeUsername(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndex(s, `\`); i >= 0 {
		s = s[i+1:]
	}
	return strings.ToLower(s)
}
