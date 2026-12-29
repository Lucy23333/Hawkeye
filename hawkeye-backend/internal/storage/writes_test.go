package storage

import (
	"errors"
	"os"
	"testing"
)

func TestInterruptedWrite(t *testing.T) {
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer os.Chdir(dir)
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	must(EnsureUploadDirs())
	const a = "20261226-010203.123456000_0123456789abcdef0123456789abcdef_evidence.jpg"
	const b = "20261226-010204.123456000_0123456789abcdef0123456789abcdef_evidence.jpg"
	must(StageImage(a, []byte("committed")))
	must(StageImage(b, []byte("orphan")))
	must(os.WriteFile(journal(b)+".part", []byte("partial"), 0600))
	must(os.WriteFile(ImagePath("legacy.jpg"), []byte("ignore"), 0600))
	if err = RecoverWrites(func(name string) (bool, error) { return false, errors.New("db down") }); err == nil || !HasImage(a) || !HasImage(b) {
		t.Fatal("ambiguous outcome")
	}
	for i := 0; i < 2; i++ {
		must(RecoverWrites(func(name string) (bool, error) { return name == a, nil }))
	}
	if !HasImage(a) || HasImage(b) || !HasImage("legacy.jpg") {
		t.Fatal("wrong images after recovery")
	}
	for _, f := range []string{journal(a), journal(b), journal(b) + ".part"} {
		if _, e := os.Stat(f); !os.IsNotExist(e) {
			t.Fatal("pending debris", f)
		}
	}
	if err := StageImage(a, []byte("overwrite")); err == nil {
		t.Fatal("overwriting committed image")
	}
}
