// Package config owns the product folder and every path the launcher writes.
package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	// ProxyPort is the lane's HTTP proxy port.
	ProxyPort = 41987
	// ControlPort is the lane's control port.
	ControlPort = 41988

	journalName = "journal.json"
	tokenName   = "token"
	pidName     = "launcher.pid"
	logDirName  = "logs"
)

// Dir is the product folder.
func Dir() string { return filepath.Join(localAppData(), "Proxy") }

// Path joins a file name inside the product folder.
func Path(name string) string { return filepath.Join(Dir(), name) }

// JournalPath is the recovery record.
func JournalPath() string { return Path(journalName) }

// TokenPath is the launcher token file.
func TokenPath() string { return Path(tokenName) }

// PidPath records the running launcher so a second instance can name it.
func PidPath() string { return Path(pidName) }

// LogDirPath is the log folder shared by the launcher and the reaper.
func LogDirPath() string { return Path(logDirName) }

// EnsureDir creates the product folder.
func EnsureDir() error { return os.MkdirAll(Dir(), 0o755) }

// MigrateLegacy copies the previous product's audit trail into the new folder
// once, when the new folder has none. It reports whether a file was copied.
func MigrateLegacy() (bool, error) {
	dst := Path("changes.md")
	if _, err := os.Stat(dst); err == nil {
		return false, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	src := filepath.Join(filepath.Dir(Dir()), "cooly", "changes.md")
	data, err := os.ReadFile(src)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, os.WriteFile(dst, data, 0o600)
}

// WriteToken creates a fresh 32 byte token and returns its hex form. The file
// is swapped in whole: a reader must never see a half-written token.
func WriteToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	token := hex.EncodeToString(buf)
	tmp, err := os.CreateTemp(Dir(), ".token-*")
	if err != nil {
		return "", err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.WriteString(token + "\n"); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(name, TokenPath()); err != nil {
		return "", err
	}
	return token, nil
}

// RemoveToken deletes the token; a missing file is not an error.
func RemoveToken() error {
	err := os.Remove(TokenPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// WritePID records the launcher pid.
func WritePID(pid int) error {
	return os.WriteFile(PidPath(), []byte(strconv.Itoa(pid)+"\n"), 0o600)
}

// ReadPID returns the recorded launcher pid, or zero when there is none.
func ReadPID() int {
	b, err := os.ReadFile(PidPath())
	if err != nil {
		return 0
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

// RemovePID deletes the recorded pid; a missing file is not an error.
func RemovePID() error {
	err := os.Remove(PidPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// OpenCodeConfigPath is the OpenCode config the provider hosts come from.
func OpenCodeConfigPath() string {
	home := os.Getenv("USERPROFILE")
	if home == "" {
		if h, err := os.UserHomeDir(); err == nil {
			home = h
		}
	}
	return filepath.Join(home, ".config", "opencode", "opencode.json")
}

// DefaultOpenCodePath is the desktop executable when no override is given.
func DefaultOpenCodePath() string {
	return filepath.Join(localAppData(), "Programs", "ai.opencode.desktop", "OpenCode.exe")
}

func localAppData() string {
	if base := os.Getenv("LOCALAPPDATA"); base != "" {
		return base
	}
	if home := os.Getenv("USERPROFILE"); home != "" {
		return filepath.Join(home, "AppData", "Local")
	}
	return os.TempDir()
}
