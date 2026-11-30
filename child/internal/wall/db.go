package wall

import (
	"errors"
	"io/fs"
	"regexp"
	"strings"
	"time"
)

var fieldRE = regexp.MustCompile(`(?:^|[{,])\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*[:=]\s*"?([^",}\n]*)`)

// FromDB reads a journal-like plain export of the client state; the real
// SQLite read of drafts.sqlite lands with the guard phase and absence is no wall.
func FromDB(path string) (Signal, error) {
	b, err := readTail(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return Signal{}, nil
		}
		return Signal{}, err
	}
	sig := scan(b)
	fields := map[string]string{}
	for _, line := range strings.Split(string(b), "\n") {
		m := fieldRE.FindAllStringSubmatch(strings.TrimSpace(line), -1)
		for _, pair := range m {
			fields[strings.ToLower(pair[1])] = strings.Trim(strings.TrimSpace(pair[2]), `"'`)
		}
	}
	switch strings.ToLower(fields["wall"]) {
	case "true", "1", "yes", "on":
		sig.Wall = true
		if sig.Marker == "" {
			sig.Marker = "wall"
		}
	case "false", "0", "no", "off":
		sig.Wall = false
		sig.Marker = ""
	}
	if v := fields["marker"]; v != "" {
		sig.Wall = true
		sig.Marker = v
	}
	if v := firstNonEmpty(fields["account"], fields["account_id"]); v != "" {
		sig.Account = v
	}
	if v := firstNonEmpty(fields["retry_at"], fields["wall_pause_until"]); v != "" {
		if t, ok := parseInstant(v); ok {
			sig.Wall = true
			sig.RetryAt = t.UTC().Format(time.RFC3339)
		}
	}
	if v := fields["retry_after"]; v != "" {
		if dur, ok := retryAfter(strings.ToLower("retry_after=" + v)); ok {
			base := firstNonEmpty(fields["seen_at"], fields["time"])
			if base == "" {
				base = firstNonEmpty(fields["ts"], fields["at"])
			}
			if t, ok := parseInstant(base); ok {
				sig.Wall = true
				sig.RetryAt = t.Add(dur).UTC().Format(time.RFC3339)
			}
		}
	}
	return sig, nil
}
