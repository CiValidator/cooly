// Package warp wraps warp-cli. Exit codes are never trusted; every state
// change is confirmed by a status readback.
package warp

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	// StatusTimeout bounds one status read.
	StatusTimeout = 8 * time.Second
	// ChangeTimeout bounds one connect or disconnect.
	ChangeTimeout = 10 * time.Second
	// VerifyWindow is how long a change is given to appear in status.
	VerifyWindow = 10 * time.Second
	// PollInterval is the status read cadence during a verify window.
	PollInterval = time.Second
)

// The status values callers may see.
const (
	Connected    = "Connected"
	Disconnected = "Disconnected"
	Connecting   = "Connecting"
	Reconnecting = "Reconnecting"
	NotRunning   = "NotRunning"
	Unknown      = "Unknown"
)

// Path returns warp-cli from PATH first, then the Cloudflare WARP install folder.
func Path() (string, error) {
	if p, err := exec.LookPath("warp-cli"); err == nil {
		return p, nil
	}
	root := os.Getenv("ProgramFiles")
	if root == "" {
		root = `C:\Program Files`
	}
	p := filepath.Join(root, "Cloudflare", "Cloudflare WARP", "warp-cli.exe")
	if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
		return p, nil
	}
	return "", fmt.Errorf("warp: warp-cli not found in PATH or %s", p)
}

// Status reports one of the six values. Unrecognised output is Unknown. The
// whole read, including both output forms, shares one 8 s bound.
func Status(ctx context.Context) (string, error) {
	path, err := Path()
	if err != nil {
		return Unknown, err
	}
	ctx, cancel := context.WithTimeout(ctx, StatusTimeout)
	defer cancel()
	if out, _ := execCmd(ctx, path, "--json", "status"); out != "" {
		if s, ok := parseJSON(out); ok {
			return s, nil
		}
	}
	out, runErr := execCmd(ctx, path, "status")
	if s, ok := parse(out); ok {
		return s, nil
	}
	if runErr != nil && out == "" {
		if ctx.Err() != nil {
			return Unknown, ctx.Err()
		}
		return NotRunning, nil
	}
	return Unknown, nil
}

// Connect runs connect once and waits for Connected by readback.
func Connect(ctx context.Context) error {
	path, err := Path()
	if err != nil {
		return err
	}
	_, runErr := run(ctx, ChangeTimeout, path, "connect")
	if _, err := poll(ctx, Connected); err != nil {
		if runErr != nil {
			return fmt.Errorf("%w (connect: %v)", err, runErr)
		}
		return err
	}
	return nil
}

// Disconnect runs disconnect once, then polls until Disconnected or the window
// closes. It returns the last status seen.
func Disconnect(ctx context.Context) (string, error) {
	path, err := Path()
	if err != nil {
		return Unknown, err
	}
	_, runErr := run(ctx, ChangeTimeout, path, "disconnect")
	last, err := poll(ctx, Disconnected)
	if err == nil {
		return Disconnected, nil
	}
	if runErr != nil {
		return last, fmt.Errorf("%w (disconnect: %v)", err, runErr)
	}
	return last, err
}

// run executes warp-cli directly, never through a shell, under one timeout.
func run(ctx context.Context, timeout time.Duration, path string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return execCmd(ctx, path, args...)
}

func execCmd(ctx context.Context, path string, args ...string) (string, error) {
	b, err := exec.CommandContext(ctx, path, args...).CombinedOutput()
	return strings.TrimSpace(string(b)), err
}

// poll reads status every second until want appears or the verify window closes.
func poll(ctx context.Context, want string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, VerifyWindow)
	defer cancel()
	last := Unknown
	var lastErr error
	for {
		last, lastErr = Status(ctx)
		if lastErr == nil && last == want {
			return last, nil
		}
		select {
		case <-ctx.Done():
			if lastErr == nil {
				lastErr = ctx.Err()
			}
			return last, fmt.Errorf("warp: want %s, last %s: %w", want, last, lastErr)
		case <-time.After(PollInterval):
		}
	}
}

func parseJSON(out string) (string, bool) {
	i, j := strings.Index(out, "{"), strings.LastIndex(out, "}")
	if i < 0 || j <= i {
		return Unknown, false
	}
	var v struct {
		Connected *bool  `json:"connected"`
		Status    string `json:"status"`
		Text      string `json:"text"`
		State     string `json:"state"`
	}
	if err := json.Unmarshal([]byte(out[i:j+1]), &v); err != nil {
		return Unknown, false
	}
	// This build answers with a boolean, where the word "connected" also appears
	// in `"connected": false`; the boolean is the fact.
	if v.Connected != nil {
		if *v.Connected {
			return Connected, true
		}
		return Disconnected, true
	}
	for _, text := range []string{v.Status, v.Text, v.State} {
		if text == "" {
			continue
		}
		if s, ok := parse(text); ok {
			return s, true
		}
	}
	return Unknown, false
}

// parse maps English words to a status. Unmatched text is Unknown.
func parse(text string) (string, bool) {
	s := strings.ToLower(strings.TrimSpace(text))
	switch {
	case s == "":
		return Unknown, false
	case strings.Contains(s, "not_running"), strings.Contains(s, "not running"),
		strings.Contains(s, "unable to connect to the cloudflarewarp daemon"),
		strings.Contains(s, "unable to reach the cloudflarewarp daemon"),
		strings.Contains(s, "daemon is not"), strings.Contains(s, "service is not"):
		return NotRunning, true
	case strings.Contains(s, "reconnecting"):
		return Reconnecting, true
	case strings.Contains(s, "connecting"):
		return Connecting, true
	case strings.Contains(s, "not connected"), strings.Contains(s, "disconnected"):
		return Disconnected, true
	case strings.Contains(s, "connected"):
		return Connected, true
	}
	return Unknown, false
}
