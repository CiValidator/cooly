// Package control serves the loopback JSON API on 41988. Every route requires
// the bearer token; no route accepts a free-form command.
package control

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/CiValidator/cooly/child/internal/logging"
	"github.com/CiValidator/cooly/child/internal/protocol"
)

// Server is the control listener. The zero value is not usable; call New.
type Server struct {
	addr   string
	token  string
	health func() protocol.Health
	log    *logging.Logger

	mu   sync.Mutex
	http *http.Server

	done     chan struct{}
	doneOnce sync.Once
}

// New builds a control server. health is called on every GET /health.
func New(addr, token string, health func() protocol.Health, log *logging.Logger) *Server {
	return &Server{
		addr:   addr,
		token:  token,
		health: health,
		log:    log,
		done:   make(chan struct{}),
	}
}

// Start binds 127.0.0.1 only and serves the API in the background.
func (s *Server) Start() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.http != nil {
		return errors.New("control: already started")
	}
	addr := s.addr
	if addr == "" {
		addr = fmt.Sprintf("127.0.0.1:%d", protocol.ControlPort)
	}
	ln, err := listenLoopback(addr)
	if err != nil {
		return err
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/warp", s.handleWarp)
	mux.HandleFunc("/control", s.handleControl)
	mux.HandleFunc("/repair", s.handleRepair)
	mux.HandleFunc("/shutdown", s.handleShutdown)

	srv := &http.Server{
		Handler:           s.auth(mux),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	s.http = srv
	s.logf("control listening on %s", addr)

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.logf("control: serve error: %v", err)
		}
	}()
	return nil
}

// Close stops the listener and gives in-flight handlers 2 s to finish.
func (s *Server) Close() error {
	s.signalDone()
	s.mu.Lock()
	srv := s.http
	s.mu.Unlock()
	if srv == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return srv.Shutdown(ctx)
}

// Done is closed by POST /shutdown or by Close.
func (s *Server) Done() <-chan struct{} { return s.done }

func (s *Server) signalDone() {
	s.doneOnce.Do(func() { close(s.done) })
}

func (s *Server) logf(format string, args ...any) {
	if s.log != nil {
		s.log.Infof(format, args...)
	}
}

func listenLoopback(addr string) (net.Listener, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("control: bad address %q: %w", addr, err)
	}
	if host != "127.0.0.1" {
		return nil, fmt.Errorf("control: address %q is not 127.0.0.1", addr)
	}
	return net.Listen("tcp4", addr)
}

func (s *Server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.authorized(r) {
			s.logf("control: unauthorized %s %s", r.Method, r.URL.Path)
			writeError(w, http.StatusUnauthorized, "unauthorized", "")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) authorized(r *http.Request) bool {
	if s.token == "" {
		return false
	}
	const prefix = "Bearer "
	h := r.Header.Get("Authorization")
	if len(h) < len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return false
	}
	got := sha256.Sum256([]byte(strings.TrimSpace(h[len(prefix):])))
	want := sha256.Sum256([]byte(s.token))
	return subtle.ConstantTimeCompare(got[:], want[:]) == 1
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	if s.health == nil {
		writeJSON(w, http.StatusOK, protocol.Health{})
		return
	}
	writeJSON(w, http.StatusOK, s.health())
}

func (s *Server) handleWarp(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	writeJSON(w, http.StatusOK, protocol.WarpStatus{
		Status:     "unknown",
		ReadbackAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	})
}

// knownActions is the whole surface. The pane may only send these names.
var knownActions = map[string]bool{
	"stop_lane":         true,
	"resume_now":        true,
	"rotate_now":        true,
	"repair_everything": true,
	"restart_child":     true,
	"warp_launch":       true,
	"clear_blacklist":   true,
	"copy_diagnostics":  true,
	"auto_resume":       true,
	"auto_rotate":       true,
	"strict":            true,
	"verbose_logs":      true,
}

func (s *Server) handleControl(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<16)
	var req protocol.ActionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "invalid request body")
		return
	}
	action := strings.TrimSpace(req.Action)
	if !knownActions[action] {
		s.logf("control: rejected unknown action %q", action)
		writeError(w, http.StatusBadRequest, "bad_request", "unknown action")
		return
	}
	s.logf("control: action %s accepted", action)
	writeJSON(w, http.StatusAccepted, protocol.ActionReply{
		Action:   action,
		OK:       true,
		Accepted: true,
		State:    "running",
		Message:  "accepted",
	})
}

func (s *Server) handleRepair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	writeError(w, http.StatusNotImplemented, "not_implemented", "repair lands with phase 7")
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	writeJSON(w, http.StatusAccepted, protocol.ActionReply{
		OK:       true,
		Accepted: true,
		State:    "stopping",
		Message:  "shutdown accepted",
	})
	s.signalDone()
}

func methodNotAllowed(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "")
}

func writeError(w http.ResponseWriter, code int, kind, detail string) {
	body := map[string]string{"error": kind}
	if detail != "" {
		body["detail"] = detail
	}
	writeJSON(w, code, body)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
