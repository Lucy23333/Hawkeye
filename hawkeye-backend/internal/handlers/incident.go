package handlers

import (
	"database/sql"
	"encoding/json"
	"errors"

	"hawkeye/internal/rules"
)

// A capture remains the unit of evidence, delivery and deletion. Multiple
// captures may share an incident ID, review status and notification peak.
const incidentSQL = "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(rule_detail,'$.incident_id')) AS UNSIGNED),id)"

func lockDevice(tx *sql.Tx, device string) error {
	var ignored string
	err := tx.QueryRow("SELECT id FROM devices WHERE id=? FOR UPDATE", device).Scan(&ignored)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	} // historical event without a device row
	return err
}

func previousAlert(tx *sql.Tx, device string, d rules.Decision) (*rules.Decision, string, error) {
	if d.Status != "alert" || d.Policy == nil || d.Policy.MergeSeconds == 0 || d.Observation == nil || d.Observation.Episode == "" {
		return nil, "open", nil
	}
	// Serialize with both other admissions and dispositions, before the first
	// consistent read. The receipt lock is taken earlier by the upload handler.
	if err := lockDevice(tx, device); err != nil {
		return nil, "", err
	}
	var raw []byte
	var state string
	err := tx.QueryRow(`SELECT rule_detail,COALESCE(status,'open') FROM events
 WHERE device_id=? AND BINARY device_id=? AND JSON_UNQUOTE(JSON_EXTRACT(rule_detail,'$.status'))='alert'
 AND JSON_UNQUOTE(JSON_EXTRACT(rule_detail,'$.observation.episode_id'))=?
 ORDER BY id DESC LIMIT 1`, device, device, d.Observation.Episode).Scan(&raw, &state)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "open", nil
	}
	if err != nil {
		return nil, "", err
	}
	if state == "closed" {
		return nil, "open", nil
	}
	var prev rules.Decision
	if err = json.Unmarshal(raw, &prev); err != nil {
		return nil, "", err
	}
	return &prev, state, nil
}

// Only correct the old zero placeholder on read. Keep unrelated legacy keys.
func readRule(raw []byte) json.RawMessage {
	var head struct {
		Source string
		Schema int `json:"schema_version"`
	}
	if json.Unmarshal(raw, &head) == nil && head.Schema == 0 && (head.Source == "manual" || head.Source == "legacy") {
		var fields map[string]json.RawMessage
		if json.Unmarshal(raw, &fields) == nil {
			fields["people"] = json.RawMessage("null")
			raw, _ = json.Marshal(fields)
		}
	}
	return raw
}

// The ID of the first capture remains stable even if that evidence is deleted.
// Old records and devices without grouping never need a group lookup.
func incidentMembers(tx *sql.Tx, id int64, device string, incident int64, detail []byte) ([]int64, error) {
	var d rules.Decision
	if json.Unmarshal(detail, &d) != nil || d.Observation == nil || d.Observation.Episode == "" || d.Policy == nil || d.Policy.MergeSeconds == 0 {
		return []int64{id}, nil
	}
	rows, err := tx.Query("SELECT id FROM events WHERE device_id=? AND BINARY device_id=? AND "+incidentSQL+"=? ORDER BY id", device, device, incident)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var cur int64
		if err := rows.Scan(&cur); err != nil {
			return nil, err
		}
		ids = append(ids, cur)
	}
	if len(ids) == 0 {
		return nil, errors.New("missing incident")
	}
	return ids, rows.Err()
}
