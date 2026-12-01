// Package hosts builds the NO_PROXY list from OpenCode provider baseURLs.
// An unreadable config is not fatal; the built-in host still bypasses.
package hosts

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os"
	"sort"
	"strings"
)

// Builtins are always bypassed even when the config cannot be read: provider
// and OpenCode hosts must never depend on the lane.
var builtins = []string{
	"api.tokenrouter.com",
	"opencode.ai",
	"api.opencode.ai",
	"zen.opencode.ai",
	"models.opencode.ai",
	"www.cloudflare.com",
}

var loopback = []string{"127.0.0.1", "localhost", "::1", "41987", "41988"}

// List is an ordered, de-duplicated NO_PROXY entry set.
type List []string

// String joins the entries the way a NO_PROXY value is written.
func (l List) String() string { return strings.Join(l, ",") }

// stripJSONC removes comments and trailing commas, both of which OpenCode
// accepts and encoding/json does not. String contents are copied verbatim.
func stripJSONC(raw []byte) []byte {
	nextSignificant := func(from int) byte {
		j := from
		for {
			for j < len(raw) && (raw[j] == ' ' || raw[j] == '\t' || raw[j] == '\r' || raw[j] == '\n') {
				j++
			}
			if j+1 < len(raw) && raw[j] == '/' && raw[j+1] == '/' {
				for j < len(raw) && raw[j] != '\n' {
					j++
				}
				continue
			}
			if j+1 < len(raw) && raw[j] == '/' && raw[j+1] == '*' {
				j += 2
				for j+1 < len(raw) && !(raw[j] == '*' && raw[j+1] == '/') {
					j++
				}
				j += 2
				continue
			}
			break
		}
		if j < len(raw) {
			return raw[j]
		}
		return 0
	}
	out := make([]byte, 0, len(raw))
	inStr := false
	esc := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inStr {
			out = append(out, ch)
			if esc {
				esc = false
			} else if ch == '\\' {
				esc = true
			} else if ch == '"' {
				inStr = false
			}
			continue
		}
		if ch == '"' {
			inStr = true
			out = append(out, ch)
			continue
		}
		if ch == '/' && i+1 < len(raw) {
			switch raw[i+1] {
			case '/':
				for i < len(raw) && raw[i] != '\n' {
					i++
				}
				out = append(out, '\n')
				continue
			case '*':
				i += 2
				for i+1 < len(raw) && !(raw[i] == '*' && raw[i+1] == '/') {
					i++
				}
				i++
				continue
			}
		}
		if ch == ',' {
			next := nextSignificant(i + 1)
			if next == '}' || next == ']' {
				continue
			}
		}
		out = append(out, ch)
	}
	return out
}

// Load reads providers.*.settings.baseURL and returns the bypass list. The
// returned error describes the config problem but the list is still usable.
func Load(configPath string) (List, error) {
	var loadErr error
	set := make(map[string]bool, 16)
	var entries []string
	add := func(host string) {
		if host == "" || set[host] {
			return
		}
		set[host] = true
		entries = append(entries, host)
	}

	raw, err := os.ReadFile(configPath)
	if err != nil {
		loadErr = fmt.Errorf("read %s: %w", configPath, err)
	} else {
		var doc map[string]any
		if err := json.Unmarshal(stripJSONC(raw), &doc); err != nil {
			loadErr = fmt.Errorf("parse %s: %w", configPath, err)
		} else {
			block, ok := doc["providers"].(map[string]any)
			if ok {
				for _, value := range block {
					fields, ok := value.(map[string]any)
					if !ok {
						continue
					}
					add(hostFromURL(baseURL(fields)))
				}
			}
		}
	}
	sort.Strings(entries)
	for _, h := range builtins {
		add(h)
	}
	for _, h := range loopback {
		add(h)
	}
	return List(entries), loadErr
}

func baseURL(fields map[string]any) string {
	for _, key := range []string{"settings", "options"} {
		block, ok := fields[key].(map[string]any)
		if !ok {
			continue
		}
		for _, name := range []string{"baseURL", "baseUrl"} {
			if v, ok := block[name].(string); ok && strings.TrimSpace(v) != "" {
				return v
			}
		}
	}
	return ""
}

func hostFromURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		return Normalise(u.Host)
	}
	if !strings.Contains(raw, "://") {
		first := strings.SplitN(raw, "/", 2)[0]
		if first != "" && !strings.ContainsAny(first, "?#") {
			return Normalise(first)
		}
	}
	return ""
}

// Normalise lowercases host[:port] and strips brackets and a trailing dot.
func Normalise(hostport string) string {
	s := strings.TrimSpace(hostport)
	if s == "" {
		return ""
	}
	if host, port, err := net.SplitHostPort(s); err == nil {
		h := strings.TrimSuffix(strings.ToLower(strings.Trim(host, "[]")), ".")
		return net.JoinHostPort(h, port)
	}
	return strings.TrimSuffix(strings.ToLower(strings.Trim(s, "[]")), ".")
}
