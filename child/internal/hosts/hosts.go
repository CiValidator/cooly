// Package hosts decides which hosts never enter the lane. It reads the provider
// baseURLs once per launch and matches them, plus loopback, exactly.
package hosts

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/CiValidator/cooly/child/internal/protocol"
)

// Bypass is the frozen host set from one launch. A zero value matches nothing.
type Bypass struct {
	exact  map[string]bool
	suffix []string
}

var loopback = []string{"localhost", "127.0.0.1", "::1"}

// Load reads providers.*.settings.baseURL (top-level provider also accepted).
// An unreadable file or no provider host is an error: the caller must refuse.
func Load(configPath string) (Bypass, error) {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return Bypass{}, fmt.Errorf("read %s: %w", configPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return Bypass{}, fmt.Errorf("parse %s: %w", configPath, err)
	}

	bp := Bypass{exact: make(map[string]bool, 16)}
	found, added := false, 0
	for _, key := range []string{"providers", "provider"} {
		block, ok := doc[key].(map[string]any)
		if !ok {
			continue
		}
		found = true
		for _, entry := range block {
			fields, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			host := hostFromURL(baseURL(fields))
			if host != "" && bp.add(host) {
				added++
			}
		}
	}
	if !found {
		return Bypass{}, fmt.Errorf("%s: no providers block", configPath)
	}
	if added == 0 {
		return Bypass{}, fmt.Errorf("%s: no provider baseURL host", configPath)
	}

	for _, h := range loopback {
		bp.add(h)
		for _, p := range []int{protocol.ProxyPort, protocol.ControlPort} {
			bp.add(net.JoinHostPort(h, strconv.Itoa(p)))
		}
	}
	return bp, nil
}

// ShouldBypass reports whether hostport is a provider or loopback host.
func (b Bypass) ShouldBypass(hostport string) bool {
	n := Normalise(hostport)
	if n == "" {
		return false
	}
	if b.exact[n] {
		return true
	}
	host := hostOnly(n)
	if host == "" {
		return false
	}
	if b.exact[host] {
		return true
	}
	for _, s := range b.suffix {
		if host == s || strings.HasSuffix(host, "."+s) {
			return true
		}
	}
	return false
}

// IsOpenCodeHost reports whether host is OpenCode's own allowance traffic.
func (b Bypass) IsOpenCodeHost(host string) bool {
	h := hostOnly(Normalise(host))
	if h == "opencode.ai" {
		return true
	}
	return strings.HasSuffix(h, ".opencode.ai") || strings.HasSuffix(h, ".opencode.com")
}

// Normalise lowercases host[:port] and strips brackets and a trailing dot.
func Normalise(hostport string) string {
	s := strings.TrimSpace(hostport)
	if s == "" {
		return ""
	}
	if host, port, err := net.SplitHostPort(s); err == nil {
		return net.JoinHostPort(trimHost(host), port)
	}
	return trimHost(s)
}

func trimHost(h string) string {
	return strings.TrimSuffix(strings.ToLower(strings.Trim(h, "[]")), ".")
}

func hostOnly(n string) string {
	if host, _, err := net.SplitHostPort(n); err == nil {
		return strings.Trim(host, "[]")
	}
	return strings.Trim(n, "[]")
}

func (b *Bypass) add(raw string) bool {
	h := Normalise(raw)
	if h == "" {
		return false
	}
	if strings.HasPrefix(h, "*.") {
		s := strings.TrimPrefix(h, "*.")
		if s == "" {
			return false
		}
		for _, x := range b.suffix {
			if x == s {
				return false
			}
		}
		b.suffix = append(b.suffix, s)
		return true
	}
	if b.exact[h] {
		return false
	}
	b.exact[h] = true
	return true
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
