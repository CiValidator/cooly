package lane

import "github.com/CiValidator/cooly/child/internal/hosts"

// Route is where the proxy sends one request.
type Route string

const (
	RouteDirect Route = "direct"
	RouteWarp   Route = "warp"
)

// Classify sends bypass traffic direct, OpenCode traffic to WARP, and the
// rest direct. Bypass wins so a provider can never enter the lane.
func Classify(hostport string, b hosts.Bypass) Route {
	if b.ShouldBypass(hostport) {
		return RouteDirect
	}
	if b.IsOpenCodeHost(hostport) {
		return RouteWarp
	}
	return RouteDirect
}
