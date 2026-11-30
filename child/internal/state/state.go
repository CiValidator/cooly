// Package state owns state.json, the pane's snapshot on disk. Writes go
// through config so a reader never sees half a file.
package state

import (
	"github.com/CiValidator/cooly/child/internal/config"
	"github.com/CiValidator/cooly/child/internal/protocol"
)

// Store is one state file.
type Store struct {
	path string
}

// New returns a store for path. The file is not touched until Save.
func New(path string) *Store { return &Store{path: path} }

func defaults() protocol.Snapshot {
	return protocol.Snapshot{
		Version:  protocol.SchemaVersion,
		State:    "stopped",
		Rotation: protocol.Rotation{State: "idle"},
	}
}

// Load reads the snapshot. A missing or corrupt file yields defaults; a corrupt
// file is quarantined by config, never deleted here.
func (s *Store) Load() protocol.Snapshot {
	snap := defaults()
	_ = config.ReadJSON(s.path, &snap, func() { snap = defaults() })
	// Any other schema version is unreadable, not a migration.
	if snap.Version != protocol.SchemaVersion {
		return defaults()
	}
	if snap.State == "" {
		snap.State = "stopped"
	}
	if snap.Rotation.State == "" {
		snap.Rotation.State = "idle"
	}
	return snap
}

// Save writes the snapshot atomically.
func (s *Store) Save(snap protocol.Snapshot) error {
	snap.Version = protocol.SchemaVersion
	if snap.State == "" {
		snap.State = "stopped"
	}
	if snap.Rotation.State == "" {
		snap.Rotation.State = "idle"
	}
	return config.WriteJSONAtomic(s.path, snap)
}

// SetProbe records the last successful probe time.
func (s *Store) SetProbe(at string) {
	snap := s.Load()
	snap.LastProbe.Time = at
	snap.LastProbe.Result = "ok"
	_ = s.Save(snap)
}

// SetRotation records when the last rotation happened; note is UTC RFC 3339.
func (s *Store) SetRotation(note string) {
	snap := s.Load()
	snap.Rotation.LastAt = &note
	_ = s.Save(snap)
}
