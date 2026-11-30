// Package protocol holds the shapes shared by every process: the control API,
// the journal and the state file. Nothing here performs I/O.
package protocol

const (
	ProxyPort   = 41987
	ControlPort = 41988
	ProductName = "openunltd"
	Version     = "0.1.0"
	// SchemaVersion is the state.json schema; any other value means defaults.
	SchemaVersion = 1
)

// Listen is what was actually bound, so no reader assumes a port.
type Listen struct {
	Proxy   string `json:"proxy"`
	Control string `json:"control"`
}

// Rotation is the guard's last rotation, shared by /health and state.json.
// The pointer fields are null until the first rotation of the session.
type Rotation struct {
	Source        *string `json:"source"`
	State         string  `json:"state"`
	LastAt        *string `json:"last_at"`
	Result        *string `json:"result"`
	CooldownUntil *string `json:"cooldown_until"`
}

// Probe is the last network probe and its outcome.
type Probe struct {
	Time      string `json:"time"`
	Result    string `json:"result"`
	LatencyMS *int   `json:"latency_ms"`
}

// Issue is one health row the pane renders with the child's own fix label.
type Issue struct {
	ID       string  `json:"id"`
	Level    string  `json:"level"`
	Title    string  `json:"title"`
	Fix      *string `json:"fix"`
	FixLabel *string `json:"fix_label"`
}

// Snapshot is state.json: the child's own view of itself on disk.
type Snapshot struct {
	Version        int      `json:"version"`
	State          string   `json:"state"`
	PID            int      `json:"pid"`
	StartedAt      string   `json:"started_at"`
	Listen         Listen   `json:"listen"`
	LastProbe      Probe    `json:"last_probe"`
	Rotation       Rotation `json:"rotation"`
	WallPauseUntil *string  `json:"wall_pause_until"`
}

// Health is what GET /health returns.
type Health struct {
	State          string   `json:"state"`
	Mode           string   `json:"mode"`
	PID            int      `json:"pid"`
	Version        string   `json:"version"`
	UptimeSeconds  int64    `json:"uptime_seconds"`
	Generation     string   `json:"generation"`
	Listen         Listen   `json:"listen"`
	Since          string   `json:"since"`
	LastSuccess    *string  `json:"last_success"`
	Failures       int      `json:"failures"`
	Rotation       Rotation `json:"rotation"`
	WallPauseUntil *string  `json:"wall_pause_until"`
	Issues         []Issue  `json:"issues"`
}

// WarpStatus is what GET /warp returns.
type WarpStatus struct {
	Status     string  `json:"status"`
	ReadbackAt string  `json:"readback_at"`
	Detail     *string `json:"detail"`
}

// DaemonEntry is one OpenCode background process created during a session.
type DaemonEntry struct {
	PID     int    `json:"pid"`
	Image   string `json:"image"`
	Started string `json:"started"`
}

// Journal is the recovery record. A missing field is never treated as clean.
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

// ActionRequest is the body of POST /control. Toggle arguments ride as siblings.
type ActionRequest struct {
	Action  string `json:"action"`
	On      *bool  `json:"on,omitempty"`
	Seconds *int   `json:"seconds,omitempty"`
}

// ActionReply is returned verbatim to the pane.
type ActionReply struct {
	Action   string `json:"action,omitempty"`
	OK       bool   `json:"ok"`
	Accepted bool   `json:"accepted"`
	State    string `json:"state,omitempty"`
	Message  string `json:"message"`
	Detail   string `json:"detail,omitempty"`
}
