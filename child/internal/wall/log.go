package wall

import (
	"bytes"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// tailBytes is how much of the log is inspected; walls are recent by nature.
const tailBytes = 256 << 10

// retryWallFloor is the shortest retry_after treated as a wall on its own.
const retryWallFloor = 10 * time.Minute

var markerPatterns = []struct {
	re     *regexp.Regexp
	rank   int
	marker string
}{
	{regexp.MustCompile(`freeusagelimiterror`), 3, "FreeUsageLimitError"},
	{regexp.MustCompile(`session_message\.data\.finish\s*[=:]\s*"?error`), 2, "session_message.data.finish = error"},
	{regexp.MustCompile(`provider(?:\.|-)free-limit`), 2, "provider.free-limit"},
	{regexp.MustCompile(`usage limit|rate limit|limit reached|quota exceeded|out of quota|too many requests`), 1, ""},
}

var (
	retryRE   = regexp.MustCompile(`retry_after"?\s*[:=]\s*"?((?:[0-9]+(?:h|m|s))+|[0-9]+(?:\.[0-9]+)?)`)
	accountRE = regexp.MustCompile(`(?i)(?:^|[\s"{,])account(?:_id)?"?\s*[:=]\s*"?([A-Za-z0-9_.@:-]+)`)
	stampRE   = regexp.MustCompile(`\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?`)
)

var stampLayouts = []string{
	time.RFC3339Nano,
	"2006-01-02T15:04:05.999999999Z07:00",
	"2006-01-02T15:04:05.999999999Z0700",
	"2006-01-02T15:04:05Z0700",
	"2006-01-02 15:04:05.999999999",
	"2006-01-02T15:04:05.999999999",
	"2006-01-02 15:04:05",
	"2006-01-02T15:04:05",
}

// FromLog inspects the last 256 KB of an OpenCode log and reports a wall.
func FromLog(path string) (Signal, error) {
	b, err := readTail(path)
	if err != nil {
		return Signal{}, err
	}
	return scan(b), nil
}

// scan matches limit markers over text already reduced to the tail window.
func scan(b []byte) Signal {
	text := string(b)
	lower := strings.ToLower(text)
	var sig Signal
	best, bestPos := 0, -1
	for _, p := range markerPatterns {
		loc := p.re.FindStringIndex(lower)
		if loc == nil {
			continue
		}
		if p.rank > best || (p.rank == best && (bestPos < 0 || loc[0] < bestPos)) {
			best, bestPos = p.rank, loc[0]
			sig.Marker = p.marker
			if sig.Marker == "" {
				sig.Marker = strings.TrimSpace(lower[loc[0]:loc[1]])
			}
		}
	}
	dur, hasDur := retryAfter(lower)
	// A long retry_after with no limit wording still describes a wall.
	if best == 0 && hasDur && dur >= retryWallFloor {
		best, sig.Marker = 1, "retry_after"
	}
	if best == 0 {
		return Signal{}
	}
	sig.Wall = true
	if m := accountRE.FindStringSubmatch(text); m != nil && len(m) > 1 {
		sig.Account = m[1]
	}
	if hasDur {
		if ts, ok := stampNear(text, bestPos); ok {
			sig.RetryAt = ts.Add(dur).UTC().Format(time.RFC3339)
		}
	}
	return sig
}

// retryAfter parses the first retry_after value as seconds or a Go duration.
func retryAfter(lower string) (time.Duration, bool) {
	m := retryRE.FindStringSubmatch(lower)
	if m == nil || len(m) < 2 {
		return 0, false
	}
	raw := m[1]
	if f, err := strconv.ParseFloat(raw, 64); err == nil {
		if f < 0 {
			return 0, false
		}
		return time.Duration(f * float64(time.Second)), true
	}
	if d, err := time.ParseDuration(raw); err == nil && d >= 0 {
		return d, true
	}
	return 0, false
}

// stampNear prefers the timestamp on the marker's line, else the last one.
func stampNear(text string, pos int) (time.Time, bool) {
	locs := stampRE.FindAllStringIndex(text, -1)
	if len(locs) == 0 {
		return time.Time{}, false
	}
	var chosen string
	if pos < 0 {
		chosen = text[locs[len(locs)-1][0]:locs[len(locs)-1][1]]
	} else {
		for _, loc := range locs {
			if loc[1] <= pos {
				chosen = text[loc[0]:loc[1]]
			} else if chosen == "" {
				chosen = text[loc[0]:loc[1]]
			}
		}
	}
	if chosen == "" {
		return time.Time{}, false
	}
	return parseInstant(chosen)
}

// readTail reads at most the final window and drops a leading partial line.
func readTail(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	offset := int64(0)
	if size := st.Size(); size > tailBytes {
		offset = size - tailBytes
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return nil, err
		}
	}
	b, err := io.ReadAll(io.LimitReader(f, tailBytes))
	if err != nil {
		return nil, err
	}
	if offset > 0 {
		if i := bytes.IndexByte(b, '\n'); i >= 0 {
			b = b[i+1:]
		}
	}
	return b, nil
}
