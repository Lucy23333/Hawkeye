package security

import (
	"strings"
	"testing"
)

func TestPasswordStorage(t *testing.T) {
	const password = "example-passphrase"
	hash := HashPassword(password)
	if !strings.HasPrefix(hash, "pbkdf2-sha256$") || !IsHashedPassword(hash) || !VerifyPassword(hash, password) || VerifyPassword(hash, "wrong") {
		t.Fatal("password verification")
	}
	legacy := "sha256$test$" + passwordDigest(password, "test")
	if !VerifyPassword(legacy, password) || VerifyPassword(legacy, "bad") {
		t.Fatal("legacy password verification")
	}
	for _, malformed := range []string{"pbkdf2-sha256$x", "sha256$broken", "sha256$$", "pbkdf2-sha256$$"} {
		if VerifyPassword(malformed, malformed) {
			t.Fatal("malformed verifier accepted")
		}
	}
}
