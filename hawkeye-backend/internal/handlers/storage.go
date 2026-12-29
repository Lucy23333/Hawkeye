package handlers

import "hawkeye/internal/storage"

func storageStatus() (string, int64) {
	free, err := storage.FreeBytes()
	switch {
	case err != nil:
		return "unavailable", -1
	case free < 0:
		return "unknown", -1
	case free < 64<<20:
		return "low", free
	default:
		return "ok", free
	}
}
