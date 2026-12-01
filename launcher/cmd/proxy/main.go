// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

// Command Proxy is the launcher: it owns the session, the job object and the
// reaper. It never proxies traffic and never starts a second product process.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/CiValidator/cooly/internal/changes"
	"github.com/CiValidator/cooly/internal/config"
	"github.com/CiValidator/cooly/internal/hosts"
	"github.com/CiValidator/cooly/internal/journal"
	"github.com/CiValidator/cooly/internal/logging"
	"github.com/CiValidator/cooly/internal/warp"
	"github.com/CiValidator/cooly/internal/win"
)

const (
	version = "0.1.0"

	laneMutex   = `Local\proxy-lane`
	reaperMutex = `Local\proxy-reaper`

	reaperWait    = 20 * time.Second
	sessionWindow = 20 * time.Second
	daemonPoll    = 2 * time.Second
	daemonMatch   = 5 * time.Second
	pollFree      = 100 * time.Millisecond

	proxyURL = "http://127.0.0.1:41987"

	exitOK        = 0
	exitRunning   = 2
	exitUnclean   = 3
	exitBootstrap = 4
)

func main() {
	fs := flag.NewFlagSet("Proxy", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	showVersion := fs.Bool("version", false, "print version and exit")
	level := fs.String("log-level", "info", "debug, info, warn or error")
	reaper := fs.Int("reaper", 0, "reaper mode for the given launcher pid")
	noLaunch := fs.Bool("no-launch", false, "bootstrap and exit without starting OpenCode")
	openCode := fs.String("opencode", "", "path to OpenCode.exe")
	if err := fs.Parse(os.Args[1:]); err != nil {
		os.Exit(1)
	}
	if *showVersion {
		fmt.Println(version)
		return
	}
	if *reaper > 0 {
		os.Exit(runReaper(*reaper, *level))
	}
	os.Exit(runLauncher(*level, *openCode, *noLaunch))
}

func runLauncher(level, openCodePath string, noLaunch bool) int {
	release, already, err := win.Acquire(laneMutex)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Proxy:", err)
		return exitBootstrap
	}
	defer func() { release() }()
	if already {
		pid := waitPID(time.Second)
		// A live launcher means a real second start; report it and leave the
		// lane alone. Otherwise the mutex is held by a reaper finishing a
		// crashed session, and waiting is right.
		live := false
		if pid > 0 {
			if p, ok := win.ProcessByPID(pid); ok {
				live = strings.EqualFold(p.Image, "proxy.exe") && !win.WaitProcess(pid, 0)
			}
		}
		if live {
			fmt.Printf("lane already running, pid %d\n", pid)
			return exitRunning
		}
		release()
		if !win.WaitFree(laneMutex, sessionWindow+5*time.Second, pollFree) {
			fmt.Println("lane already running")
			return exitRunning
		}
		release, already, err = win.Acquire(laneMutex)
		if err != nil || already {
			fmt.Println("lane already running")
			return exitRunning
		}
	}

	if err := config.EnsureDir(); err != nil {
		fmt.Fprintln(os.Stderr, "Proxy:", err)
		return exitBootstrap
	}
	// Publish the pid before the mutex is held for long, so a second start can
	// tell a live launcher from a reaper finishing a crashed session.
	if err := config.WritePID(os.Getpid()); err != nil {
		fmt.Fprintln(os.Stderr, "Proxy: pid file:", err)
	}
	defer config.RemovePID()
	log, err := logging.New(config.LogDirPath(), level, "launcher")
	if err != nil {
		fmt.Fprintln(os.Stderr, "Proxy:", err)
		return exitBootstrap
	}
	defer log.Close()
	log.Infof("launcher started pid=%d version=%s", os.Getpid(), version)
	if copied, err := config.MigrateLegacy(); err != nil {
		log.Warnf("old change log not carried over: %v", err)
	} else if copied {
		log.Infof("old change log carried over into %s", config.Dir())
	}

	if openCodePath == "" {
		openCodePath = config.DefaultOpenCodePath()
	}
	if !win.WaitFree(reaperMutex, reaperWait, pollFree) {
		log.Warnf("previous reaper still running after %s", reaperWait)
	}
	return launch(log, openCodePath, noLaunch)
}

// waitPID gives a just-started launcher a moment to publish its pid file.
func waitPID(timeout time.Duration) int {
	deadline := time.Now().Add(timeout)
	for {
		if pid := config.ReadPID(); pid > 0 {
			return pid
		}
		if !time.Now().Before(deadline) {
			return 0
		}
		time.Sleep(50 * time.Millisecond)
	}
}

type session struct {
	log            *logging.Logger
	jr             *journal.Store
	ch             *changes.Log
	token          bool
	journalStarted bool
	job            *win.Job
	endOnce        sync.Once
	endCode        int
}

// finish runs the shutdown path exactly once, whichever event arrives first.
func (s *session) finish() int {
	s.endOnce.Do(func() { s.endCode = s.end() })
	return s.endCode
}

func launch(log *logging.Logger, openCodePath string, noLaunch bool) (code int) {
	s := &session{
		log: log,
		jr:  journal.New(config.JournalPath()),
		ch:  changes.New(config.Dir(), "launcher", log),
	}
	// A panic still has to put WARP back and remove the token, or the next
	// start inherits a broken session.
	defer func() {
		if r := recover(); r != nil {
			log.Errorf("launcher panic: %v", r)
			s.undo()
			code = exitBootstrap
		}
	}()

	statusBefore := warp.Unknown
	if status, err := warp.Status(context.Background()); err != nil {
		log.Warnf("warp status before start: %v", err)
	} else {
		statusBefore = status
	}
	log.Infof("warp status before start: %s", statusBefore)

	clean := false
	prev, readErr := s.jr.Read()
	if readErr != nil {
		if !errors.Is(readErr, os.ErrNotExist) {
			log.Warnf("journal read: %v", readErr)
		}
		log.Infof("previous journal missing")
	} else {
		killLeaked(log, prev)
		clean = prev.Clean()
		if clean {
			log.Infof("previous journal clean")
		} else {
			log.Infof("previous journal not clean")
		}
	}
	if !clean && statusBefore == warp.Connected {
		last, err := warp.Disconnect(context.Background())
		if err != nil {
			log.Warnf("previous session disconnect not verified: last=%s err=%v", last, err)
		} else {
			log.Infof("previous session disconnect verified")
		}
	}

	generation, err := journal.NewGeneration(time.Now())
	if err != nil {
		return s.bootstrapFail("journal generation", err)
	}
	startedAt := time.Now().UTC()
	if err := s.jr.Begin(generation, startedAt, statusBefore); err != nil {
		return s.bootstrapFail("journal begin", err)
	}
	s.journalStarted = true
	log.Infof("journal generation %s", generation)

	// A token left by an interrupted session would let the panel talk to these
	// ports before the lane is ready; no token may outlive its session.
	if err := config.RemoveToken(); err != nil {
		log.Warnf("stale token: %v", err)
	}

	if err := connectWarp(log, s.ch); err != nil {
		return s.bootstrapFail("warp connect", err)
	}

	bypass, err := hosts.Load(config.OpenCodeConfigPath())
	if err != nil {
		log.Warnf("opencode config: %v; builtin host only", err)
	}
	log.Infof("bypass hosts: %s", bypass)

	if _, err := config.WriteToken(); err != nil {
		return s.bootstrapFail("token", err)
	}
	s.token = true

	if noLaunch {
		log.Infof("no-launch requested; not starting OpenCode")
		return s.end()
	}

	if fi, err := os.Stat(openCodePath); err != nil {
		return s.bootstrapFail("OpenCode "+openCodePath, err)
	} else if fi.IsDir() {
		return s.bootstrapFail("OpenCode "+openCodePath, errors.New("is a directory"))
	}

	job, err := win.NewJob()
	if err != nil {
		return s.bootstrapFail("job object", err)
	}
	s.job = job

	cmd := exec.Command(openCodePath)
	cmd.Env = openCodeEnv(bypass)
	// Start suspended so the job assignment happens before OpenCode can spawn a
	// process of its own; anything it starts after Resume is inside the job.
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: win.CreateSuspended}
	if err := cmd.Start(); err != nil {
		return s.bootstrapFail("start OpenCode", err)
	}
	if err := job.Assign(cmd.Process.Pid); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return s.bootstrapFail("job assign", err)
	}
	if err := win.Resume(cmd.Process.Pid); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return s.bootstrapFail("resume OpenCode", err)
	}
	log.Infof("OpenCode started pid=%d", cmd.Process.Pid)
	startReaper(log)

	// Ctrl-C and a console close must reach the same verified shutdown as a
	// normal child exit.
	stop := make(chan struct{})
	interrupted := make(chan os.Signal, 1)
	signal.Notify(interrupted, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(interrupted)
	go func() {
		select {
		case <-interrupted:
			log.Infof("interrupt received; stopping OpenCode")
			_ = cmd.Process.Kill()
		case <-stop:
		}
	}()

	// A closed console window is not delivered as a Go signal; Windows gives the
	// handler a few seconds, and the end record has to be written inside them.
	if err := win.ConsoleClose(func() {
		log.Infof("console close received; stopping OpenCode")
		_ = cmd.Process.Kill()
		_ = s.finish()
	}); err != nil {
		log.Debugf("console close handler: %v", err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(daemonPoll)
		defer ticker.Stop()
		recordDaemons(s.jr, startedAt, log)
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				recordDaemons(s.jr, startedAt, log)
			}
		}
	}()

	waitErr := cmd.Wait()
	close(stop)
	<-done
	recordDaemons(s.jr, startedAt, log)
	if waitErr != nil {
		log.Infof("OpenCode exited code=%d", cmd.ProcessState.ExitCode())
	} else {
		log.Infof("OpenCode exited code=0")
	}
	return s.finish()
}

// bootstrapFail undoes what was changed before OpenCode started and exits 4.
func (s *session) bootstrapFail(msg string, err error) int {
	if err != nil {
		s.log.Errorf("%s: %v", msg, err)
	} else {
		s.log.Errorf("%s", msg)
	}
	s.undo()
	return exitBootstrap
}

// undo is the shared recovery path for bootstrap failures and panics.
func (s *session) undo() {
	if s.journalStarted {
		endedAt := time.Now().UTC()
		_ = s.jr.MarkEndedAt(endedAt)
		last, derr := warp.Disconnect(context.Background())
		if derr != nil {
			s.log.Warnf("bootstrap undo disconnect not verified: last=%s err=%v", last, derr)
		}
		_ = s.jr.End(endedAt, warpLeft(last, derr))
	}
	if s.token {
		if err := config.RemoveToken(); err != nil {
			s.log.Warnf("remove token: %v", err)
		}
		s.token = false
	}
	if s.job != nil {
		_ = s.job.Close()
		s.job = nil
	}
}

// end runs the shutdown path and returns 0 only for a verified disconnect.
func (s *session) end() int {
	endedAt := time.Now().UTC()
	if err := s.jr.MarkEndedAt(endedAt); err != nil {
		s.log.Errorf("journal session_ended_at: %v", err)
	}
	id := s.ch.Begin("", "warp disconnect", warp.Connected, warp.Disconnected, "tunnel", "warp-cli connect")
	last, derr := warp.Disconnect(context.Background())
	left := warpLeft(last, derr)
	if derr == nil && last == warp.Disconnected {
		s.ch.End(id, "ok")
	} else {
		s.ch.End(id, "failed")
	}
	if derr != nil {
		s.log.Warnf("warp disconnect not verified: last=%s err=%v", last, derr)
	} else {
		s.log.Infof("warp disconnect verified")
	}
	if err := s.jr.End(endedAt, left); err != nil {
		s.log.Errorf("journal end: %v", err)
	}
	if s.token {
		if err := config.RemoveToken(); err != nil {
			s.log.Warnf("remove token: %v", err)
		}
		s.token = false
	}
	if s.job != nil {
		_ = s.job.Close()
		s.job = nil
	}
	if leftBool, ok := left.(bool); ok && !leftBool {
		s.log.Infof("session ended clean")
		return exitOK
	}
	s.log.Errorf("session ended with WARP not verified disconnected")
	return exitUnclean
}

func warpLeft(last string, err error) any {
	if err == nil && last == warp.Disconnected {
		return false
	}
	if last == warp.Connected {
		return true
	}
	return "unknown"
}

func killLeaked(log *logging.Logger, j journal.Journal) {
	for _, d := range j.SessionDaemons {
		started, err := time.Parse(time.RFC3339Nano, d.Started)
		if err != nil {
			log.Debugf("leaked daemon pid=%d has no usable start time", d.PID)
			continue
		}
		matched, err := win.KillIfMatches(d.PID, d.Image, started, daemonMatch)
		if err != nil {
			log.Warnf("leaked daemon pid=%d: %v", d.PID, err)
			continue
		}
		if matched {
			log.Infof("killed leaked daemon pid=%d image=%s", d.PID, d.Image)
		} else {
			log.Debugf("leaked daemon pid=%d no longer matches", d.PID)
		}
	}
}

func connectWarp(log *logging.Logger, ch *changes.Log) error {
	ctx := context.Background()
	status, err := warp.Status(ctx)
	if err != nil {
		log.Warnf("warp status before connect: %v", err)
	}
	if status == warp.Connected {
		log.Infof("warp already connected")
		return nil
	}
	id := ch.Begin("", "warp connect", status, warp.Connected, "tunnel", "warp-cli disconnect")
	if err := warp.Connect(ctx); err != nil {
		ch.End(id, "failed")
		return err
	}
	ch.End(id, "ok")
	log.Infof("warp connected")
	return nil
}

func openCodeEnv(bypass hosts.List) []string {
	drop := func(key string) bool {
		switch strings.ToUpper(key) {
		case "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY":
			return true
		}
		return false
	}
	base := os.Environ()
	env := make([]string, 0, len(base)+8)
	for _, kv := range base {
		key := kv
		if i := strings.IndexByte(kv, '='); i >= 0 {
			key = kv[:i]
		}
		if drop(key) {
			continue
		}
		env = append(env, kv)
	}
	noProxy := bypass.String()
	return append(env,
		"HTTPS_PROXY="+proxyURL,
		"HTTP_PROXY="+proxyURL,
		"ALL_PROXY="+proxyURL,
		"https_proxy="+proxyURL,
		"http_proxy="+proxyURL,
		"all_proxy="+proxyURL,
		"NO_PROXY="+noProxy,
		"no_proxy="+noProxy,
	)
}

func startReaper(log *logging.Logger) {
	self, err := os.Executable()
	if err != nil {
		log.Warnf("reaper path: %v", err)
		return
	}
	cmd := exec.Command(self, "--reaper", strconv.Itoa(os.Getpid()))
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: win.CreateNoWindow}
	if err := cmd.Start(); err != nil {
		log.Warnf("reaper failed to start: %v", err)
		return
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	log.Infof("reaper started pid=%d", pid)
}

func recordDaemons(jr *journal.Store, startedAt time.Time, log *logging.Logger) {
	for _, p := range win.ListNamed([]string{"opencode-cli.exe", "opencode-pty.exe"}) {
		if !p.Started.After(startedAt) {
			continue
		}
		entry := journal.DaemonEntry{
			PID:     p.PID,
			Image:   p.Image,
			Started: journal.Timestamp(p.Started),
		}
		added, err := jr.AddDaemon(entry)
		if err != nil {
			log.Debugf("record daemon pid=%d: %v", p.PID, err)
			continue
		}
		if added {
			log.Infof("recorded daemon pid=%d image=%s", p.PID, p.Image)
		}
	}
}

// runReaper finishes a session that the launcher did not close cleanly.
func runReaper(launcherPID int, level string) int {
	release, already, err := win.Acquire(reaperMutex)
	if err != nil {
		return exitOK
	}
	defer release()
	if already {
		fmt.Fprintln(os.Stderr, "Proxy: reaper already running")
		return exitOK
	}
	if err := config.EnsureDir(); err != nil {
		return exitOK
	}
	log, err := logging.New(config.LogDirPath(), level, "reaper")
	if err != nil {
		return exitOK
	}
	defer log.Close()
	log.Infof("reaper started launcher_pid=%d", launcherPID)
	jr := journal.New(config.JournalPath())

	var deadline time.Time
	for {
		if j, err := jr.Read(); err == nil && j.SessionEndedAt != nil {
			if t, err := time.Parse(time.RFC3339Nano, *j.SessionEndedAt); err == nil {
				deadline = t.Add(sessionWindow)
			}
		}
		wait := sessionWindow
		if !deadline.IsZero() {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				break
			}
			if remaining < wait {
				wait = remaining
			}
		}
		if win.WaitProcess(launcherPID, wait) {
			break
		}
		if !deadline.IsZero() && !time.Now().Before(deadline) {
			break
		}
	}

	// Hold the lane mutex while disconnect and the journal rewrite run, so a new
	// launcher cannot connect WARP between this reaper's disconnect and its end
	// record. Whoever owns the lane first wins; a newer launcher keeps the lane.
	releaseLane, laneHeld, laneErr := win.Acquire(laneMutex)
	if laneErr != nil {
		log.Warnf("lane mutex: %v", laneErr)
	} else if laneHeld {
		log.Infof("a launcher owns the lane; the reaper stands down")
		return exitOK
	} else {
		defer releaseLane()
	}

	j, readErr := jr.Read()
	now := time.Now()
	if readErr == nil && j.Clean() {
		log.Debugf("journal already clean")
		return exitOK
	}
	// A session that ended long ago would otherwise leave the disconnect with an
	// already-expired deadline.
	if deadline.IsZero() || !deadline.After(now) {
		deadline = now.Add(sessionWindow)
	}

	generation := ""
	if readErr == nil {
		generation = j.Generation
	}
	if generation == "" {
		generation, err = journal.NewGeneration(now)
		if err != nil {
			log.Errorf("journal generation: %v", err)
			return exitOK
		}
	}

	// Record the stop before the disconnect: a reset can kill this process while
	// warp-cli is running, and the timestamp must survive that.
	if err := jr.MarkEndedAt(now); err != nil {
		log.Warnf("journal session_ended_at: %v", err)
	}

	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	ch := changes.New(config.Dir(), "reaper", log)
	id := ch.Begin("", "warp disconnect", warp.Connected, warp.Disconnected, "tunnel", "warp-cli connect")
	last, derr := warp.Disconnect(ctx)
	left := warpLeft(last, derr)
	if derr == nil && last == warp.Disconnected {
		ch.End(id, "ok")
	} else {
		ch.End(id, "failed")
	}
	if derr != nil {
		log.Warnf("reaper disconnect not verified: last=%s err=%v", last, derr)
	} else {
		log.Infof("reaper disconnect verified")
	}

	tokenErr := error(nil)
	freeProxy := portFree(config.ProxyPort)
	freeControl := portFree(config.ControlPort)
	if !freeProxy || !freeControl {
		log.Warnf("ports not free: 41987=%t 41988=%t", freeProxy, freeControl)
	}

	written, werr := jr.RewriteForced(generation, now, left)
	if werr != nil {
		log.Errorf("journal rewrite: %v", werr)
	} else if !written {
		log.Warnf("journal generation changed; rewrite skipped")
	}
	// Only the session that still owns this generation may remove its token; a
	// newer launcher writes a fresh one and must keep it.
	if werr == nil && written {
		tokenErr = config.RemoveToken()
		if tokenErr != nil {
			log.Warnf("remove token: %v", tokenErr)
		}
	}
	log.Infof("reaper done warp=%v ports_free=%t,%t token_removed=%t forced_reset=%t",
		left, freeProxy, freeControl, tokenErr == nil, written)
	return exitOK
}

func portFree(port int) bool {
	ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		return false
	}
	_ = ln.Close()
	return true
}
