//go:build !darwin && !linux

package storage

import "os"

// Directory fsync and free-space probes are not portable. File data is
// always synced and every write/close/rename result is checked.
func syncDirectory(*os.File) error { return nil }
func FreeBytes() (int64, error)    { return -1, nil }
