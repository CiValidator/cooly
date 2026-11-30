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
	"cloudflare.com",
}

var loopback = []string{"127.0.0.1", "localhost", "::1", "41987", "41988"}

// List is an ordered, de-duplicated NO_PROXY entry set.
type List []string

// String joins the entries the way a NO_PROXY value is written.
func (l List) String() string { return strings.Join(l, ",") }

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
		if err := json.Unmarshal(raw, &doc); err != nil {
			loadErr = fmt.Errorf("parse %s: %w", configPath, err)
		} else {
			for _, key := range []string{"providers", "provider"} {
				block, ok := doc[key].(map[string]any)
				if !ok {
					continue
				}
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
