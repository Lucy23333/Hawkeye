package storage

import (
	"os"
	"path/filepath"
)

const UploadDir = "./uploads"

func EnsureUploadDirs() error {
	for _, path := range []string{UploadDir, ImagePath("avatars")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			return err
		}
		st, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !st.IsDir() {
			return &os.PathError{Op: "unsafe directory", Path: path, Err: os.ErrInvalid}
		}
	}
	return nil
}

func ImagePath(filename string) string {
	return filepath.Join(UploadDir, filename)
}

func ReadImage(filename string) ([]byte, error) {
	if !HasImage(filename) {
		return nil, os.ErrNotExist
	}
	return os.ReadFile(ImagePath(filename))
}
