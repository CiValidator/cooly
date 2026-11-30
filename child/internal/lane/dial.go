package lane

import (
	"context"
	"net"
	"time"
)

// DirectDialer returns a dialer with an explicit timeout. It never consults
// proxy environment variables.
func DirectDialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
	}
}

// DialDirect opens a direct connection, ignoring HTTP_PROXY and friends.
func DialDirect(ctx context.Context, network, addr string, timeout time.Duration) (net.Conn, error) {
	return DirectDialer(timeout).DialContext(ctx, network, addr)
}
