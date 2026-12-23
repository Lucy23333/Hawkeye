// Package analysis converts model responses into bounded, non-sensitive outcomes.
package analysis

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"strings"
)

type Result struct{ Text, Failure string }

func Classify(status int, data []byte, err error) Result {
	if err != nil {
		var ne net.Error
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
			return Result{Failure: "timeout"}
		}
		return Result{Failure: "network"}
	}
	switch {
	case status == 401 || status == 403:
		return Result{Failure: "auth"}
	case status == 429:
		return Result{Failure: "rate_limit"}
	case status == 404:
		return Result{Failure: "model_or_endpoint"}
	case status >= 500:
		return Result{Failure: "upstream"}
	case status < 200 || status >= 300:
		return Result{Failure: "request_rejected"}
	}
	var response struct {
		Choices []struct{ Message struct{ Content string } }
	}
	if json.Unmarshal(data, &response) != nil || len(response.Choices) == 0 {
		return Result{Failure: "invalid_response"}
	}
	text := strings.TrimSpace(response.Choices[0].Message.Content)
	if text == "" || len(text) > 16000 {
		return Result{Failure: "invalid_response"}
	}
	return Result{Text: text}
}

// Simulate exercises the same response parser without opening any connection.
func Simulate(name string) (Result, bool) {
	switch name {
	case "success":
		return Classify(200, []byte(`{"choices":[{"message":{"content":"模拟分析：未发现烟火，人员情况以本地检测为准。"}}]}`), nil), true
	case "401":
		return Classify(401, nil, nil), true
	case "403":
		return Classify(403, nil, nil), true
	case "429":
		return Classify(429, nil, nil), true
	case "503":
		return Classify(503, nil, nil), true
	case "timeout":
		return Classify(0, nil, context.DeadlineExceeded), true
	case "invalid":
		return Classify(200, []byte("{"), nil), true
	case "empty":
		return Classify(200, []byte(`{"choices":[{"message":{"content":""}}]}`), nil), true
	}
	return Result{}, false
}
