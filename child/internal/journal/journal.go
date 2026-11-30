// Package journal owns journal.json, the only recovery record the reaper reads.
// A field missing from the file is never treated as clean.
package journal

import (
	"sync"
	"time"

	"github.com/CiValidator/cooly/child/internal/config"
	"github.com/CiValidator/cooly/child/internal/protocol"
)

// Store reads and writes the journal at a fixed path. One mutex guards the
// read-modify-write calls so a concurrent AddDaemon cannot drop an entry.
type Store struct {
	path string
	mu   sync.Mutex
}

// New returns a store bound to path.
func New(path string) *Store { return &Store{path: path} }

func stamp() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func (s *Store) write(j protocol.Journal) error {
	return config.WriteJSONAtomic(s.path, j)
}

// Begin starts a new session, replacing any previous record.
func (s *Store) Begin(generation string) error {
	return s.write(protocol.Journal{
		Generation:        generation,
		State:             "running",
		SessionStartedAt:  stamp(),
		SessionEnd:        false,
		WarpBefore:        "unknown",
		WarpLeftConnected: "unknown",
		ForcedReset:       false,
		SessionDaemons:    []protocol.DaemonEntry{},
	})
}

// Read loads the journal; a corrupt file is quarantined first.
func (s *Store) Read() (protocol.Journal, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.read()
}

func (s *Store) read() (protocol.Journal, error) {
	var j protocol.Journal
	if err := config.ReadJSON(s.path, &j, nil); err != nil {
		return protocol.Journal{}, err
	}
	return j, nil
}

// AddDaemon appends an entry unless the same pid and start time is present.
func (s *Store) AddDaemon(e protocol.DaemonEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.read()
	if err != nil {
		return err
	}
	for _, d := range j.SessionDaemons {
		if d.PID == e.PID && d.Started == e.Started {
			return nil
		}
	}
	j.SessionDaemons = append(j.SessionDaemons, e)
	return s.write(j)
}

// End closes the session; session_end is true only for a verified disconnect.
func (s *Store) End(warpLeft any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.read()
	if err != nil {
		return err
	}
	j.State = "ended"
	j.SessionEndedAt = stamp()
	j.WarpLeftConnected = warpLeft
	b, ok := warpLeft.(bool)
	j.SessionEnd = ok && !b
	return s.write(j)
}

// MarkForcedReset records that a forced reset happened.
func (s *Store) MarkForcedReset() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.read()
	if err != nil {
		return err
	}
	j.ForcedReset = true
	return s.write(j)
}
