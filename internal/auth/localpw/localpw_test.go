package localpw

import (
	"strings"
	"testing"
)

func TestHashVerify(t *testing.T) {
	h, err := Hash("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(h, "$argon2id$v=19$m=19456,t=2,p=1$") {
		t.Fatalf("unexpected format: %s", h)
	}
	if !Verify(h, "correct horse battery") {
		t.Error("right password rejected")
	}
	if Verify(h, "correct horse batterY") {
		t.Error("wrong password accepted")
	}
	h2, _ := Hash("correct horse battery")
	if h == h2 {
		t.Error("salt is not random")
	}
	for _, bad := range []string{"", "plain", "$argon2id$v=19$m=0,t=2,p=1$AAAA$AAAA", "$bcrypt$x$y$z$w"} {
		if Verify(bad, "x") {
			t.Errorf("malformed hash %q accepted", bad)
		}
	}
}

func TestCheck(t *testing.T) {
	cases := map[string]error{
		"short":              ErrTooShort,
		"xx-Admin-1234":      ErrUsername,
		"long enough pass 1": nil,
	}
	for pw, want := range cases {
		if got := Check("admin", pw); got != want {
			t.Errorf("Check(%q) = %v, want %v", pw, got, want)
		}
	}
}
