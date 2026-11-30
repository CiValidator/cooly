// Package wall detects a provider usage wall from OpenCode's log and from a
// plain export of the client state. It never rotates, probes or writes.
package wall

import "time"

// Signal is one wall observation. The zero value means no wall was seen.
type Signal struct {
	Wall    bool   `json:"wall"`
	Marker  string `json:"marker,omitempty"`
	Account string `json:"account,omitempty"`
	RetryAt string `json:"retry_at,omitempty"`
}

// Merge combines two observations. Wall wins from either side, the more
// specific marker and the earlier retry instant win, and an account fills.
func Merge(a, b Signal) Signal {
	return Signal{
		Wall:    a.Wall || b.Wall,
		Marker:  pickMarker(a.Marker, b.Marker),
		Account: firstNonEmpty(a.Account, b.Account),
		RetryAt: earlierInstant(a.RetryAt, b.RetryAt),
	}
}

func pickMarker(a, b string) string {
	if markerRank(b) > markerRank(a) {
		return b
	}
	return a
}

func markerRank(m string) int {
	switch m {
	case "FreeUsageLimitError":
		return 3
	case "session_message.data.finish = error", "provider.free-limit":
		return 2
	case "":
		return 0
	default:
		return 1
	}
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func earlierInstant(a, b string) string {
	if a == "" {
		return b
	}
	if b == "" {
		return a
	}
	ta, oka := parseInstant(a)
	tb, okb := parseInstant(b)
	if !oka || !okb {
		return firstNonEmpty(a, b)
	}
	if tb.Before(ta) {
		return b
	}
	return a
}

func parseInstant(s string) (time.Time, bool) {
	for _, layout := range stampLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}
