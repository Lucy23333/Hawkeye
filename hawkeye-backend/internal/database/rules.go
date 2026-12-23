package database

import (
	"database/sql"
	"fmt"
)

// Upgrade existing dev volumes and legacy installations without rewriting tags.
func EnsureRuleSchema(db *sql.DB) error {
	if db == nil {
		return fmt.Errorf("database unavailable")
	}
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='events' AND COLUMN_NAME='rule_detail'").Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		if _, err := db.Exec("ALTER TABLE events ADD COLUMN rule_detail JSON NULL"); err != nil {
			return err
		}
	}
	return nil
}
