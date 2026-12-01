// Package changes appends to changes.md, the audit trail for every effect the
// launcher performs outside the product folder.
package changes

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/CiValidator/cooly/internal/logging"
)

const (
	fileName   = "changes.md"
	lockFile   = "changes.lock"
	lockWait   = 2 * time.Second
	lockStale  = 10 * time.Second
	lockPoll   = 25 * time.Millisecond
	rotateSize = 1 << 20
	maxStarts  = 64
	stamp      = "2006-01-02T15:04:05.000Z"
)

// entry is the ten field line from section 16; field order is the wire order.
type entry struct {
	ID       string `json:"id"`
	Phase    string `json:"phase"`
	Time     string `json:"time"`
	Actor    string `json:"actor"`
	Action   string `json:"action"`
	From     string `json:"from"`
	To       string `json:"to"`
	Location string `json:"location"`
	Revert   string `json:"revert"`
	Result   string `json:"result"`
}

// Log appends change pairs to dir/changes.md and is safe for concurrent use.
type Log struct {
	mu     sync.Mutex
	dir    string
	actor  string
	log    *logging.Logger
	starts map[string]entry
	order  []string
	warned bool
}

// New returns a log that writes dir/changes.md as actor. A nil logger is
// tolerated; failures then stay silent.
func New(dir string, actor string, log *logging.Logger) *Log {
	return &Log{dir: dir, actor: actor, log: log}
}

// Begin appends the start line and returns the id it used.
func (l *Log) Begin(id, action, from, to, location, revert string) string {
	if l == nil {
		return id
	}
	if id == "" {
		id = newID()
	}
	e := entry{
		ID:       id,
		Phase:    "start",
		Time:     time.Now().UTC().Format(stamp),
		Actor:    l.actor,
		Action:   action,
		From:     from,
		To:       to,
		Location: location,
		Revert:   revert,
		Result:   "pending",
	}
	l.mu.Lock()
	l.remember(id, e)
	l.mu.Unlock()
	l.append(e)
	return id
}

// End appends the end line for id, repeating the values from its start line.
func (l *Log) End(id, result string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	start, ok := l.starts[id]
	if ok {
		delete(l.starts, id)
		l.forget(id)
	}
	l.mu.Unlock()
	if !ok {
		l.warnf("changes end for unknown id %q", id)
		return
	}
	start.Phase = "end"
	start.Time = time.Now().UTC().Format(stamp)
	start.Result = result
	l.append(start)
}

// remember keeps the start line so End can repeat it, capped at maxStarts ids.
func (l *Log) remember(id string, e entry) {
	if l.starts == nil {
		l.starts = make(map[string]entry, maxStarts)
	}
	if _, ok := l.starts[id]; !ok {
		if len(l.order) >= maxStarts {
			delete(l.starts, l.order[0])
			copy(l.order, l.order[1:])
			l.order = l.order[:len(l.order)-1]
		}
		l.order = append(l.order, id)
	}
	l.starts[id] = e
}

func (l *Log) forget(id string) {
	for i, v := range l.order {
		if v == id {
			copy(l.order[i:], l.order[i+1:])
			l.order = l.order[:len(l.order)-1]
			return
		}
	}
}

func (l *Log) append(e entry) {
	l.mu.Lock()
	defer l.mu.Unlock()
	// The lock lives beside the log, so the folder has to exist first.
	if err := os.MkdirAll(l.dir, 0o700); err != nil {
		l.warnf("changes dir: %v", err)
		return
	}
	release, ok := l.lock()
	defer release()
	if !ok && !l.warned {
		l.warned = true
		l.warnf("changes lock not taken within %s; appending unlocked", lockWait)
	}
	line, err := json.Marshal(e)
	if err != nil {
		l.warnf("changes marshal: %v", err)
		return
	}
	if err := l.rotate(); err != nil {
		l.warnf("changes rotate: %v", err)
	}
	f, err := os.OpenFile(l.path(), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		l.warnf("changes open: %v", err)
		return
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		l.warnf("changes write: %v", err)
	}
	if err := f.Close(); err != nil {
		l.warnf("changes close: %v", err)
	}
}

// lock takes dir/changes.lock for one append, waiting at most lockWait. An
// exclusive create is the one primitive the launcher, the plugin and the
// installer all have, so it is the shared mutex.
func (l *Log) lock() (func(), bool) {
	path := filepath.Join(l.dir, lockFile)
	deadline := time.Now().Add(lockWait)
	for {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			f.Close()
			return func() { os.Remove(path) }, true
		}
		if st, statErr := os.Stat(path); statErr == nil && time.Since(st.ModTime()) > lockStale {
			// Only retry straight away once the stale file is gone; a failed
			// remove must still hit the deadline check and the sleep.
			if os.Remove(path) == nil {
				continue
			}
		}
		if !time.Now().Before(deadline) {
			return func() {}, false
		}
		time.Sleep(lockPoll)
	}
}

// rotate renames a full file beside itself and never deletes a rotation.
func (l *Log) rotate() error {
	st, err := os.Stat(l.path())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if st.Size() < rotateSize {
		return nil
	}
	name := "changes-" + time.Now().UTC().Format("20060102T150405.000000000Z") + ".md"
	return os.Rename(l.path(), filepath.Join(l.dir, name))
}

func (l *Log) path() string { return filepath.Join(l.dir, fileName) }

func (l *Log) warnf(format string, args ...any) {
	if l == nil || l.log == nil {
		return
	}
	l.log.Warnf(format, args...)
}

func newID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}
