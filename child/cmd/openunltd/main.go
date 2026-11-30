package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/CiValidator/cooly/child/internal/config"
	"github.com/CiValidator/cooly/child/internal/control"
	"github.com/CiValidator/cooly/child/internal/journal"
	"github.com/CiValidator/cooly/child/internal/logging"
	"github.com/CiValidator/cooly/child/internal/protocol"
	"github.com/CiValidator/cooly/child/internal/state"
	"github.com/CiValidator/cooly/child/internal/win"
)

// buildSHA is replaced at link time; "dev" is honest when it is not.
var buildSHA = "dev"

const (
	mutexName   = `Local\openunltd-lane`
	controlAddr = "127.0.0.1:41988"
)

func main() {
	child := flag.Bool("child", false, "run the lane child")
	showVersion := flag.Bool("version", false, "print version and exit")
	reaper := flag.Int("reaper", 0, "reaper mode (launcher pid)")
	level := flag.String("log-level", "INFO", "DEBUG, INFO, WARN or ERROR")
	flag.Parse()

	if *showVersion {
		fmt.Printf("%s+%s\n", protocol.Version, buildSHA)
		return
	}
	if *reaper != 0 {
		fmt.Println("reaper is not implemented until phase 8")
		return
	}
	if !*child {
		fmt.Fprintln(os.Stderr, "use --child; the launcher lands in phase 8")
		os.Exit(2)
	}
	if err := run(*level); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(level string) error {
	if err := config.EnsureDir(); err != nil {
		return err
	}
	log, err := logging.New(config.Dir(), level)
	if err != nil {
		return err
	}
	defer log.Close()

	st := state.New(config.Path("state.json"))
	if _, already, err := win.Acquire(mutexName); err != nil {
		return err
	} else if already {
		pid := st.Load().PID
		log.Warnf("lane already running, pid %d", pid)
		fmt.Printf("lane already running, pid %d\n", pid)
		os.Exit(2)
	}

	token, err := config.EnsureToken()
	if err != nil {
		return err
	}

	jr := journal.New(config.Path("journal.json"))
	generation := time.Now().UTC().Format("20060102T150405Z") + fmt.Sprintf("-%04x", time.Now().UnixNano()&0xffff)
	if err := jr.Begin(generation); err != nil {
		return err
	}

	started := time.Now()
	snap := st.Load()
	snap.State = "running"
	snap.PID = os.Getpid()
	snap.StartedAt = started.UTC().Format("2006-01-02T15:04:05.000Z")
	snap.Listen = protocol.Listen{
		Proxy:   fmt.Sprintf("127.0.0.1:%d", protocol.ProxyPort),
		Control: controlAddr,
	}
	if err := st.Save(snap); err != nil {
		return err
	}

	health := func() protocol.Health {
		return protocol.Health{
			State:         "running",
			Mode:          "lane",
			PID:           os.Getpid(),
			Version:       protocol.Version + "+" + buildSHA,
			UptimeSeconds: int64(time.Since(started).Seconds()),
			Generation:    generation,
			Listen:        snap.Listen,
			Since:         snap.StartedAt,
			Issues:        []protocol.Issue{},
		}
	}

	srv := control.New(controlAddr, token, health, log)
	if err := srv.Start(); err != nil {
		return err
	}
	log.Infof("child started pid=%d generation=%s", os.Getpid(), generation)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	select {
	case <-ctx.Done():
	case <-srv.Done():
	}

	log.Infof("child stopping")
	snap.State = "stopping"
	_ = st.Save(snap)
	// The tunnel was never touched in this build, so the honest value is unknown;
	// claiming false here would let the reset skip a disconnect it may still need.
	_ = jr.End("unknown")
	_ = srv.Close()
	_ = os.Remove(config.Path("token"))
	return nil
}
