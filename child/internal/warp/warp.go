// Package warp wraps warp-cli: locate it, read status, connect, disconnect and
// rotate. Exit codes are never trusted; every state change is confirmed by readback.
package warp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Timeout bounds one warp-cli invocation and one status poll.
const Timeout = 10 * time.Second

// The six status values callers may see.
const (
	Connected    = "connected"
	Disconnected = "disconnected"
	Connecting   = "connecting"
	Reconnecting = "reconnecting"
	NotRunning   = "not_running"
	Unknown      = "unknown"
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

// Status reports one of the six values. Unrecognised output is Unknown, not an error.
func Status(ctx context.Context) (string, error) {
	path, err := Path()
	if err != nil {
		return Unknown, err
	}
	if out, _ := run(ctx, path, "--json", "status"); out != "" {
		if s, ok := parseJSON(out); ok {
			return s, nil
		}
	}
	out, runErr := run(ctx, path, "status")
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

// Connect runs connect and waits for connected by readback.
func Connect(ctx context.Context) error {
	path, err := Path()
	if err != nil {
		return err
	}
	_, runErr := run(ctx, path, "connect")
	if err := waitFor(ctx, Connected); err != nil {
		if runErr != nil {
			return fmt.Errorf("%w (connect: %v)", err, runErr)
		}
		return err
	}
	return nil
}

// Disconnect runs disconnect and waits for disconnected by readback.
func Disconnect(ctx context.Context) error {
	path, err := Path()
	if err != nil {
		return err
	}
	_, runErr := run(ctx, path, "disconnect")
	if err := waitFor(ctx, Disconnected); err != nil {
		if runErr != nil {
			return fmt.Errorf("%w (disconnect: %v)", err, runErr)
		}
		return err
	}
	return nil
}

// Rotate runs tunnel rotate-keys when this client supports it. The caller must
// verify the /64 itself; a zero exit is not evidence of rotation.
func Rotate(ctx context.Context) error {
	path, err := Path()
	if err != nil {
		return err
	}
	help, _ := run(ctx, path, "tunnel", "--help")
	if !strings.Contains(strings.ToLower(help), "rotate-keys") {
		return errors.New("warp: tunnel rotate-keys is not supported by this warp-cli")
	}
	if out, err := run(ctx, path, "tunnel", "rotate-keys"); err != nil {
		return fmt.Errorf("warp: tunnel rotate-keys: %w: %s", err, out)
	}
	return nil
}

// run executes warp-cli directly, never through a shell, under the 10 s timeout.
func run(ctx context.Context, path string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	return combined(exec.CommandContext(ctx, path, args...))
}

func combined(cmd *exec.Cmd) (string, error) {
	b, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(b)), err
}

// waitFor polls Status until want appears or the 10 s poll window closes.
func waitFor(ctx context.Context, want string) error {
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	var last string
	var lastErr error
	for {
		last, lastErr = Status(ctx)
		if lastErr == nil && last == want {
			return nil
		}
		select {
		case <-ctx.Done():
			if lastErr == nil {
				lastErr = ctx.Err()
			}
			return fmt.Errorf("warp: want %s, last %s: %w", want, last, lastErr)
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func parseJSON(out string) (string, bool) {
	i, j := strings.Index(out, "{"), strings.LastIndex(out, "}")
	if i < 0 || j <= i {
		return Unknown, false
	}
	var v struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal([]byte(out[i:j+1]), &v); err != nil {
		return Unknown, false
	}
	return parse(v.Status)
}

// parse maps English words to a status. Unmatched text is unknown.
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
	case strings.Contains(s, "disconnected"):
		return Disconnected, true
	case strings.Contains(s, "connected"):
		return Connected, true
	}
	return Unknown, false
}
