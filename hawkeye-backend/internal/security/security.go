package security

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"strings"
)

const (
	legacyPrefix   = "sha256"
	passwordPrefix = "pbkdf2-sha256"
	iterations     = 600_000
)

func NewToken(size int) string {
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		return ""
	}
	return hex.EncodeToString(b)
}

func HashPassword(password string) string {
	salt := make([]byte, 16)
	rand.Read(salt)
	sum, err := pbkdf2.Key(sha256.New, password, salt, iterations, 32)
	if err != nil {
		panic("cannot generate password verifier")
	}
	return fmt.Sprintf("%s$%x$%x", passwordPrefix, salt, sum)
}

func VerifyPassword(stored, password string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 3 || parts[1] == "" {
		return false
	}
	switch parts[0] {
	case passwordPrefix:
		salt, err := hex.DecodeString(parts[1])
		if err != nil || len(salt) != 16 {
			return false
		}
		expected, err := hex.DecodeString(parts[2])
		if err != nil || len(expected) != 32 {
			return false
		}
		got, err := pbkdf2.Key(sha256.New, password, salt, iterations, 32)
		return err == nil && subtle.ConstantTimeCompare(expected, got) == 1
	case legacyPrefix:
		return subtle.ConstantTimeCompare([]byte(passwordDigest(password, parts[1])), []byte(parts[2])) == 1
	}
	return false
}

func IsHashedPassword(value string) bool {
	return strings.HasPrefix(value, passwordPrefix+"$") || strings.HasPrefix(value, legacyPrefix+"$")
}

// Read pre-upgrade salted verifiers without rewriting an existing administrator.
func passwordDigest(password string, salt string) string {
	data := []byte(salt + ":" + password)
	for i := 0; i < 120000; i++ {
		sum := sha256.Sum256(data)
		data = sum[:]
	}
	return hex.EncodeToString(data)
}
