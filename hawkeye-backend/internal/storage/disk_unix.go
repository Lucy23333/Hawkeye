//go:build darwin || linux

package storage

import (
	"os"
	"syscall"
)

func syncDirectory(dir *os.File) error { return dir.Sync() }
func FreeBytes() (int64, error) {
	var fs syscall.Statfs_t
	if err := syscall.Statfs(UploadDir, &fs); err != nil {
		return -1, err
	}
	return int64(fs.Bavail) * int64(fs.Bsize), nil
}
