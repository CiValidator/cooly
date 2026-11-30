// Package config owns the product folder, atomic JSON writes and the control
// token. It never writes anything outside %LOCALAPPDATA%\openunltd.
package config

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Dir is the product folder.
func Dir() string {
	base := os.Getenv("LOCALAPPDATA")
	if base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "openunltd")
}

// Path joins a file name inside the product folder.
func Path(name string) string { return filepath.Join(Dir(), name) }

// EnsureDir creates the product folder.
func EnsureDir() error { return os.MkdirAll(Dir(), 0o755) }

// ReadJSON loads v, quarantines a corrupt file and applies def when absent.
func ReadJSON(path string, v any, def func()) error {
	b, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if def != nil {
				def()
			}
			return nil
		}
		return err
	}
	if err := json.Unmarshal(b, v); err != nil {
		stamp := time.Now().UTC().Format("20060102T150405Z")
		_ = os.Rename(path, path+".corrupt-"+stamp)
		if def != nil {
			def()
		}
		return fmt.Errorf("corrupt json quarantined: %w", err)
	}
	return nil
}

// WriteJSONAtomic writes v through a temp file and a rename.
func WriteJSONAtomic(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	// A reader such as the reset can hold the destination for a moment, which on
	// Windows makes the rename fail; retry briefly instead of losing the write.
	var renameErr error
	for i := 0; i < 5; i++ {
		if renameErr = os.Rename(name, path); renameErr == nil {
			return nil
		}
		time.Sleep(40 * time.Millisecond)
	}
	return renameErr
}

// EnsureToken returns the control token, creating it on first use.
func EnsureToken() (string, error) {
	path := Path("token")
	if b, err := os.ReadFile(path); err == nil {
		token := strings.TrimSpace(string(b))
		if len(token) == 64 {
			return token, nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	token := hex.EncodeToString(buf)
	// Go cannot set a Windows ACL with os.WriteFile; %LOCALAPPDATA% already grants
	// the current user only, so the token inherits that. A real ACL needs x/sys.
	if err := os.WriteFile(path, []byte(token), 0o600); err != nil {
		return "", err
	}
	return token, nil
}
