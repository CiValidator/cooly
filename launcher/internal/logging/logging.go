// Package logging writes launcher.log with hourly rotation and a 24 hour window.
package logging

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	levelDebug = iota
	levelInfo
	levelWarn
	levelError
)

const (
	baseName = "launcher"
	liveName = baseName + ".log"
	maxAge   = 24 * time.Hour
	maxFiles = 24
)

// Logger appends whole lines to dir/launcher.log and is safe for concurrent use.
// Writes are unbuffered, so every call is on disk when it returns.
type Logger struct {
	mu        sync.Mutex
	dir       string
	path      string
	component string
	file      *os.File
	hour      time.Time
	min       int
}

// New opens dir/launcher.log for append and drops rotations older than 24 hours.
func New(dir, level, component string) (*Logger, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	l := &Logger{
		dir:       dir,
		path:      filepath.Join(dir, liveName),
		component: component,
		min:       parseLevel(level),
	}
	l.cleanup()
	if err := l.open(); err != nil {
		return nil, err
	}
	return l, nil
}

func parseLevel(s string) int {
	switch strings.ToUpper(strings.TrimSpace(s)) {
	case "DEBUG":
		return levelDebug
	case "WARN":
		return levelWarn
	case "ERROR":
		return levelError
	default:
		return levelInfo
	}
}

func levelName(level int) string {
	switch level {
	case levelDebug:
		return "DEBUG"
	case levelWarn:
		return "WARN"
	case levelError:
		return "ERROR"
	default:
		return "INFO"
	}
}

func hourOf(t time.Time) time.Time { return t.UTC().Truncate(time.Hour) }

func stampOf(t time.Time) string { return t.UTC().Format("20060102T15") }

// open attaches the live file, keeping the hour of existing content.
func (l *Logger) open() error {
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	l.file = f
	l.hour = hourOf(time.Now())
	if st, err := f.Stat(); err == nil && st.Size() > 0 {
		l.hour = hourOf(st.ModTime())
	}
	return nil
}

// rotate archives the open hour and reopens a fresh live file.
func (l *Logger) rotate() error {
	if l.file != nil {
		l.file.Close()
		l.file = nil
	}
	target := filepath.Join(l.dir, baseName+"-"+stampOf(l.hour)+".log")
	// Renaming over an earlier archive in the same hour would lose its lines.
	if _, err := os.Stat(target); err == nil {
		l.appendInto(target)
	} else {
		_ = os.Rename(l.path, target)
	}
	if err := l.open(); err != nil {
		return err
	}
	l.cleanup()
	return nil
}

func (l *Logger) appendInto(target string) {
	src, err := os.Open(l.path)
	if err != nil {
		return
	}
	defer src.Close()
	dst, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return
	}
	_, copyErr := io.Copy(dst, src)
	if cerr := dst.Close(); copyErr == nil {
		copyErr = cerr
	}
	if copyErr != nil {
		return
	}
	_ = os.Remove(l.path)
}

type archive struct {
	path string
	mod  time.Time
}

func (l *Logger) cleanup() {
	matches, err := filepath.Glob(filepath.Join(l.dir, baseName+"*.log"))
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	keep := make([]archive, 0, len(matches))
	for _, p := range matches {
		st, err := os.Stat(p)
		if err != nil {
			continue
		}
		if st.ModTime().Before(cutoff) {
			_ = os.Remove(p)
			continue
		}
		if p == l.path {
			continue
		}
		keep = append(keep, archive{path: p, mod: st.ModTime()})
	}
	// The live file is not counted with the archives, so 23 keeps 24 files.
	maxArchives := maxFiles - 1
	if len(keep) <= maxArchives {
		return
	}
	sort.Slice(keep, func(i, j int) bool { return keep[i].mod.Before(keep[j].mod) })
	for _, a := range keep[:len(keep)-maxArchives] {
		_ = os.Remove(a.path)
	}
}

func (l *Logger) logf(level int, format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil || level < l.min {
		return
	}
	now := time.Now()
	if hourOf(now) != l.hour {
		if err := l.rotate(); err != nil {
			return
		}
	}
	msg := strings.NewReplacer("\r", " ", "\n", " ").Replace(fmt.Sprintf(format, args...))
	line := now.UTC().Format("2006-01-02T15:04:05.000Z") + " " +
		levelName(level) + " " + l.component + " " + msg + "\n"
	_, _ = l.file.WriteString(line)
}

func (l *Logger) Debugf(format string, args ...any) { l.logf(levelDebug, format, args...) }

func (l *Logger) Infof(format string, args ...any) { l.logf(levelInfo, format, args...) }

func (l *Logger) Warnf(format string, args ...any) { l.logf(levelWarn, format, args...) }

func (l *Logger) Errorf(format string, args ...any) { l.logf(levelError, format, args...) }

// Close closes the live file; later writes are dropped. It is idempotent.
func (l *Logger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return nil
	}
	err := l.file.Close()
	l.file = nil
	return err
}
