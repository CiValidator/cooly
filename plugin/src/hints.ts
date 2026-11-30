/**
 * Plain-English definitions for every control in the lane pane.
 *
 * Each one ends with a "Turn off if" line, so the pane doubles as the manual
 * without adding another window. Keep them short enough to read in a narrow
 * side panel: three lines is the ceiling.
 */

export const HINTS: Record<string, string> = {
  listener: `Listener: the detached child that owns the proxy on 127.0.0.1:41987 and the control API on 41988. It survives plugin reloads — that is the fix for the old self-lockout.\n\nTurn off if: you want to stop the lane entirely.`,

  snoopdog: `Snoopdog watchdog: probes the listener, the tunnel, and a direct path every 2s. If nothing answers for 15s it trips to bypass — the listener keeps accepting CONNECT but dials direct instead of WARP. Recovery is automatic when WARP is healthy again for 60s.\n\nTurn off if: you never want automatic fail-open.`,

  forceDirect: `Force direct: clears the snoopdog bypass latch and sends all new connections straight to the internet, bypassing WARP. The listener stays up.\n\nTurn off if: you want WARP routing restored.`,

  rotate: `Rotate now: one immediate WARP /64 change. Counts as a rotation and resets the last-rotate timer.\n\nTurn off if: you need a stable address for a long session.`,

  strict: `Strict fail-closed: when the proxy cannot reach the internet it refuses the request instead of going direct, so a broken tunnel never leaks your real IP.\n\nTurn off if: you would rather get an unproxied response than an error while the tunnel is down.`,

  autoRepair: `Auto-repair: the pane's watchdog. Checks the listener and restarts it if it died.\n\nTurn off if: you stopped the lane on purpose.`,

  autoResume: `Auto-resume: when a provider limit is hit, reconnect the OpenCode session and clear the limit marker so the next request uses the new address.\n\nTurn off if: a reconnect would interrupt a long run.`,

  autoRotate: `Timed rotate: change the WARP /64 on a schedule even with no limit seen. 60s minimum, 24h maximum.\n\nTurn off if: rotations cost you captchas.`,

  providerBypass: `Provider bypass: provider traffic (tokenrouter, OpenAI, Anthropic, etc.) never enters the proxy. NO_PROXY sends it direct. The proxy is only for OpenCode's own allowance hosts.\n\nTurn off if: never — this is always on.`,

  reset: `Reset: clears the snoopdog bypass latch, restarts the listener, and reapplies default routing. Use this if the lane gets stuck.\n\nTurn off if: nothing is broken.`,
}