package lane

import (
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/CiValidator/cooly/child/internal/hosts"
	"github.com/CiValidator/cooly/child/internal/logging"
)

const (
	dialTimeout = 12 * time.Second
	keepAlive   = 30 * time.Second
)

// Proxy is the loopback CONNECT listener. WARP routing lands in phase 3.
type Proxy struct {
	bypass hosts.Bypass
	log    *logging.Logger
}

// New returns a proxy that sends OpenCode hosts to WARP and everything else
// direct.
func New(b hosts.Bypass, log *logging.Logger) *Proxy {
	return &Proxy{bypass: b, log: log}
}

func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	target := requestTarget(r)
	route := Classify(target, p.bypass)
	status := http.StatusInternalServerError
	defer func() {
		if p.log != nil {
			p.log.Infof("proxy host=%s route=%s status=%d ms=%d",
				target, route, status, time.Since(start).Milliseconds())
		}
	}()

	if r.Method != http.MethodConnect {
		w.Header().Set("Allow", http.MethodConnect)
		status = http.StatusMethodNotAllowed
		http.Error(w, "CONNECT only", status)
		return
	}
	if route == RouteWarp {
		status = http.StatusNotImplemented
		http.Error(w, "warp route not wired yet", status)
		return
	}

	upstream, err := DialDirect(r.Context(), "tcp", target, dialTimeout)
	if err != nil {
		status = http.StatusBadGateway
		http.Error(w, "direct dial failed", status)
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		status = http.StatusInternalServerError
		http.Error(w, "hijack unsupported", status)
		return
	}
	client, rw, err := hj.Hijack()
	if err != nil {
		_ = upstream.Close()
		status = http.StatusInternalServerError
		return
	}
	defer client.Close()
	defer upstream.Close()

	if _, err := rw.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		status = http.StatusBadGateway
		return
	}
	if err := rw.Flush(); err != nil {
		status = http.StatusBadGateway
		return
	}

	tune(client)
	tune(upstream)
	status = http.StatusOK
	relay(client, rw.Reader, upstream)
}

func requestTarget(r *http.Request) string {
	host := r.Host
	if host == "" {
		host = r.URL.Host
	}
	if host == "" {
		return ""
	}
	if r.Method == http.MethodConnect {
		if _, _, err := net.SplitHostPort(host); err != nil {
			return net.JoinHostPort(strings.Trim(host, "[]"), "443")
		}
	}
	return host
}

func tune(c net.Conn) {
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return
	}
	_ = tc.SetNoDelay(true)
	_ = tc.SetKeepAlive(true)
	_ = tc.SetKeepAlivePeriod(keepAlive)
}

func relay(client net.Conn, clientIn io.Reader, upstream net.Conn) {
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(upstream, clientIn)
		closeWrite(upstream)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(client, upstream)
		closeWrite(client)
		done <- struct{}{}
	}()
	<-done
	<-done
}

func closeWrite(c net.Conn) {
	if tc, ok := c.(*net.TCPConn); ok {
		_ = tc.CloseWrite()
		return
	}
	_ = c.Close()
}
