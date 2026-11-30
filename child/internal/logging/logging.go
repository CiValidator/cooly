// Package logging writes lane.log with hourly rotation and a 24 hour window.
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
	liveName  = "lane.log"
	component = "lane"
	maxAge    = 24 * time.Hour
	maxFiles  = 24
)

// Logger appends whole lines to dir/lane.log and is safe for concurrent use.
// Writes are unbuffered, so every call is on disk when it returns.
type Logger struct {
	mu   sync.Mutex
	dir  string
	path string
	file *os.File
	hour time.Time
	min  int
}

// New opens dir/lane.log for append and drops rotations older than 24 hours.
// An unrecognised level means INFO.
func New(dir string, level string) (*Logger, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	l := &Logger{
		dir:  dir,
		path: filepath.Join(dir, liveName),
		min:  parseLevel(level),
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

// open attaches lane.log, keeping the hour of existing content so the next
// write archives it under the hour it was written in.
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

// rotate archives the open hour and reopens a fresh lane.log.
func (l *Logger) rotate() error {
	if l.file != nil {
		l.file.Close()
		l.file = nil
	}
	target := filepath.Join(l.dir, "lane-"+stampOf(l.hour)+".log")
	// Renaming over an earlier archive in the same hour would lose its lines,
	// so an existing target is appended to instead.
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

func (l *Logger) cleanup() {
	matches, err := filepath.Glob(filepath.Join(l.dir, "lane-*.log"))
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	keep := make([]os.FileInfo, 0, len(matches))
	for _, p := range matches {
		st, err := os.Stat(p)
		if err != nil || !st.ModTime().Before(cutoff) {
			if err == nil {
				keep = append(keep, st)
			}
			continue
		}
		_ = os.Remove(p)
	}
	// The 24 hour window can hold 25 files; the cap keeps the newest 24.
	if len(keep) <= maxFiles {
		return
	}
	sort.Slice(keep, func(i, j int) bool { return keep[i].ModTime().Before(keep[j].ModTime()) })
	for _, st := range keep[:len(keep)-maxFiles] {
		_ = os.Remove(st.Name())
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
	line := now.UTC().Format("2006-01-02T15:04:05.000Z") + " " +
		levelName(level) + " " + component + " " + fmt.Sprintf(format, args...)
	if !strings.HasSuffix(line, "\n") {
		line += "\n"
	}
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
