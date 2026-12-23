package database

import (
	"database/sql"
	"fmt"
	"strings"
)

// Match the existing parent key, including legacy unsigned installations.
// The type interpolated into DDL is selected from constants, never from input.
func EnsureTaskSchema(db *sql.DB) error {
	var typ, column, engine string
	err := db.QueryRow(`SELECT c.DATA_TYPE,c.COLUMN_TYPE,t.ENGINE FROM information_schema.COLUMNS c
 JOIN information_schema.TABLES t USING(TABLE_SCHEMA,TABLE_NAME)
 WHERE c.TABLE_SCHEMA=DATABASE() AND c.TABLE_NAME='events' AND c.COLUMN_NAME='id'`).Scan(&typ, &column, &engine)
	if err != nil {
		return err
	}
	if engine != "InnoDB" || (typ != "int" && typ != "bigint") {
		return fmt.Errorf("events must use InnoDB and an integer primary key")
	}
	if strings.Contains(column, "unsigned") {
		typ += " unsigned"
	}
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS event_tasks (
 event_id ` + typ + ` NOT NULL, kind VARCHAR(12) NOT NULL,
 state VARCHAR(12) NOT NULL, attempts INT NOT NULL DEFAULT 0,
 due BIGINT NOT NULL DEFAULT 0, lease VARCHAR(48) NOT NULL DEFAULT '',
 destination BINARY(32) NOT NULL,
 PRIMARY KEY(event_id,kind), KEY ready(kind,state,due,event_id),
 FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
 ) ENGINE=InnoDB`,
		`CREATE TABLE IF NOT EXISTS event_history (
 seq BIGINT AUTO_INCREMENT PRIMARY KEY,event_id ` + typ + ` NOT NULL,
 at_sec BIGINT NOT NULL,kind VARCHAR(12) NOT NULL,state VARCHAR(24) NOT NULL,
 attempt INT NOT NULL DEFAULT 0,reason VARCHAR(64) NOT NULL DEFAULT '',
 KEY by_event(event_id,seq),FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
 ) ENGINE=InnoDB`,
	} {
		if _, err = db.Exec(q); err != nil {
			return err
		}
	}
	return nil
}
