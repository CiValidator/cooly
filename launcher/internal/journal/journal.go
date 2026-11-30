// Package journal owns journal.json, the only recovery record the reaper reads.
// A field missing from the file is never treated as clean.
package journal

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
)

// StampLayout is RFC 3339 with milliseconds in UTC.
const StampLayout = "2006-01-02T15:04:05.000Z"

// DaemonEntry is one OpenCode background process created during a session.
type DaemonEntry struct {
	PID     int    `json:"pid"`
	Image   string `json:"image"`
	Started string `json:"started"`
}

// Journal is the recovery record. Every field is written on every generation.
type Journal struct {
	Generation        string        `json:"generation"`
	State             string        `json:"state"`
	SessionStartedAt  string        `json:"session_started_at"`
	SessionEndedAt    *string       `json:"session_ended_at"`
	SessionEnd        bool          `json:"session_end"`
	WarpBefore        string        `json:"warp_before"`
	WarpLeftConnected any           `json:"warp_left_connected"`
	ForcedReset       bool          `json:"forced_reset"`
	SessionDaemons    []DaemonEntry `json:"session_daemons"`
}

// Clean is the only combination that means the previous session ended clean.
func (j Journal) Clean() bool {
	if !j.SessionEnd {
		return false
	}
	left, ok := j.WarpLeftConnected.(bool)
	return ok && !left
}

// Store reads and writes the journal at a fixed path.
type Store struct {
	path string
	mu   sync.Mutex
}

// New returns a store bound to path.
func New(path string) *Store { return &Store{path: path} }

// Timestamp formats t the way every journal time is written.
func Timestamp(t time.Time) string { return t.UTC().Format(StampLayout) }

// NewGeneration returns YYYYMMDDTHHMMSSZ plus four random lowercase hex digits.
func NewGeneration(t time.Time) (string, error) {
	buf := make([]byte, 2)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return t.UTC().Format("20060102T150405Z") + "-" + hex.EncodeToString(buf), nil
}

// Read loads the journal; a corrupt file is quarantined beside itself first.
func (s *Store) Read() (Journal, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.read()
}

func (s *Store) read() (Journal, error) {
	b, err := os.ReadFile(s.path)
	if err != nil {
		return Journal{}, err
	}
	var j Journal
	if err := json.Unmarshal(b, &j); err != nil {
		stamp := time.Now().UTC().Format("20060102T150405Z")
		target := fmt.Sprintf("%s.corrupt-%s-%d", s.path, stamp, time.Now().UnixNano())
		_ = os.Rename(s.path, target)
		return Journal{}, fmt.Errorf("corrupt journal quarantined: %w", err)
	}
	return j, nil
}

func (s *Store) write(j Journal) error {
	if j.SessionDaemons == nil {
		j.SessionDaemons = []DaemonEntry{}
	}
	b, err := json.MarshalIndent(j, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), ".journal-*")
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
	// A reader can hold the destination for a moment on Windows; retry the
	// rename instead of losing the recovery record.
	var renameErr error
	for i := 0; i < 5; i++ {
		if renameErr = os.Rename(name, s.path); renameErr == nil {
			return nil
		}
		time.Sleep(40 * time.Millisecond)
	}
	return renameErr
}

// Begin starts a new session generation, replacing any previous record.
func (s *Store) Begin(generation string, startedAt time.Time, warpBefore string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.write(Journal{
		Generation:        generation,
		State:             "running",
		SessionStartedAt:  Timestamp(startedAt),
		SessionEnd:        false,
		WarpBefore:        warpBefore,
		WarpLeftConnected: "unknown",
		ForcedReset:       false,
		SessionDaemons:    []DaemonEntry{},
	})
}

// AddDaemon appends an entry unless the same pid and start time is present.
func (s *Store) AddDaemon(e DaemonEntry) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.read()
	if err != nil {
		return false, err
	}
	for _, d := range j.SessionDaemons {
		if d.PID == e.PID && d.Started == e.Started {
			return false, nil
		}
	}
	j.SessionDaemons = append(j.SessionDaemons, e)
	return true, s.write(j)
}

// MarkEndedAt records the end time before the disconnect is attempted.
func (s *Store) MarkEndedAt(endedAt time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.read()
	if err != nil {
		return err
	}
	stamp := Timestamp(endedAt)
	j.State = "stopping"
	j.SessionEndedAt = &stamp
	return s.write(j)
}

// End closes the session; session_end is true only for a verified disconnect.
func (s *Store) End(endedAt time.Time, warpLeft any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.read()
	if err != nil {
		return err
	}
	stamp := Timestamp(endedAt)
	j.State = "ended"
	if j.SessionEndedAt == nil {
		j.SessionEndedAt = &stamp
	}
	j.WarpLeftConnected = warpLeft
	left, ok := warpLeft.(bool)
	j.SessionEnd = ok && !left
	return s.write(j)
}

// RewriteForced records a reaper reset for the same generation. A generation
// change means a newer session exists and nothing is written.
func (s *Store) RewriteForced(generation string, endedAt time.Time, warpLeft any) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.read()
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if _, statErr := os.Stat(s.path); statErr == nil {
				return false, nil
			}
		}
		j = Journal{
			Generation:        generation,
			State:             "ended",
			SessionStartedAt:  Timestamp(endedAt),
			WarpBefore:        "unknown",
			WarpLeftConnected: warpLeft,
			SessionDaemons:    []DaemonEntry{},
		}
	} else if j.Generation != generation {
		return false, nil
	}
	stamp := Timestamp(endedAt)
	j.State = "ended"
	if j.SessionEndedAt == nil {
		j.SessionEndedAt = &stamp
	}
	j.WarpLeftConnected = warpLeft
	left, ok := warpLeft.(bool)
	j.SessionEnd = ok && !left
	j.ForcedReset = true
	return true, s.write(j)
}
