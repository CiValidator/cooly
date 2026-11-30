/**
 * Presentational lane pane.
 *
 * Props only: no fetch, no timers, no child access. The host owns polling and
 * sends every action through the typed client; this file decides only what the
 * cockpit looks like. With no child it is inert and says so.
 */

import type {
  ControlAction,
  FixId,
  HealthIssue,
  WarpStatus,
} from './client'

export const LOG_TABS = [
  'lane',
  'proxy',
  'warp',
  'guard',
  'blacklist',
] as const

export type LogTab = (typeof LOG_TABS)[number]

export interface PaneUsage {
  autoResumes: number
  lastResume: string | null
  accountsBurned: number
  accountSwitches: number
  blacklisted64s: number
}

export interface PaneToggles {
  autoResume: boolean
  autoRotate: boolean
  autoRotateSeconds: number
  strict: boolean
  verboseLogs: boolean
}

export interface PaneProps {
  connected: boolean
  state: string
  port: number
  warp: WarpStatus
  /** Preformatted rotation status, e.g. "next rotation 04:12" or "timed rotate off". */
  rotation: string
  health: readonly HealthIssue[]
  usage: PaneUsage
  /** Absent until the host supplies the persisted toggles. */
  toggles?: PaneToggles
  logs: Record<LogTab, string>
  activeTab: LogTab
  /** The child's last reply, rendered verbatim. */
  message: string
  confirmAction: ControlAction | null
  onAction: (action: ControlAction) => void
  onConfirmRequest: (action: ControlAction) => void
  onConfirm: (action: ControlAction) => void
  onDismiss: () => void
  onFix: (fix: FixId) => void
  onSelectTab: (tab: LogTab) => void
  onRefresh: () => void
  onToggle?: (action: ToggleAction, on: boolean) => void
}

export type ToggleAction = 'auto_resume' | 'auto_rotate' | 'strict' | 'verbose_logs'

const INERT_TEXT = 'lane off: launch with openunltd'

const ACTIONS: ReadonlyArray<{
  action: ControlAction
  label: string
  destructive: boolean
}> = [
  { action: 'stop_lane', label: 'Stop lane', destructive: true },
  { action: 'resume_now', label: 'Resume now', destructive: false },
  { action: 'rotate_now', label: 'Rotate now', destructive: true },
  { action: 'repair_everything', label: 'Repair everything', destructive: false },
  { action: 'restart_child', label: 'Restart child', destructive: true },
  { action: 'warp_launch', label: 'Launch WARP', destructive: false },
  { action: 'clear_blacklist', label: 'Clear blacklist', destructive: false },
  { action: 'copy_diagnostics', label: 'Copy diagnostics', destructive: false },
]

const LEVEL_COLOR: Record<HealthIssue['level'], string> = {
  bad: '#d64545',
  warn: '#f08c00',
  info: '#4dabf7',
}

const TOGGLES: ReadonlyArray<[ToggleAction, string, keyof PaneToggles]> = [
  ['auto_resume', 'Auto-resume after a wall', 'autoResume'],
  ['auto_rotate', 'Timed rotate', 'autoRotate'],
  ['strict', 'Strict per-host routing', 'strict'],
  ['verbose_logs', 'Verbose logs', 'verboseLogs'],
]

const CONFIRM_COPY: Record<
  'rotate_now' | 'stop_lane' | 'restart_child',
  { title: string; body: string; confirm: string }
> = {
  rotate_now: {
    title: 'Rotate now?',
    body: 'A rotation changes the WARP /64 and drops every open socket, including a model response that is still streaming.',
    confirm: 'Rotate now',
  },
  stop_lane: {
    title: 'Stop lane?',
    body: 'Stopping closes the proxy and the control port. OpenCode loses the lane until the launcher starts it again.',
    confirm: 'Stop lane',
  },
  restart_child: {
    title: 'Restart child?',
    body: 'Restarting the child drops every open socket and interrupts a streaming model response.',
    confirm: 'Restart child',
  },
}

function isConfirmAction(
  action: ControlAction,
): action is 'rotate_now' | 'stop_lane' | 'restart_child' {
  return (
    action === 'rotate_now' ||
    action === 'stop_lane' ||
    action === 'restart_child'
  )
}

function warpLabel(status: WarpStatus): string {
  switch (status) {
    case 'connected':
      return 'WARP connected'
    case 'disconnected':
      return 'WARP disconnected'
    case 'not_running':
      return 'WARP not connected'
    case 'unknown':
      return 'WARP unknown'
  }
}

function stateColor(connected: boolean, state: string): string {
  if (!connected) return '#d64545'
  if (state === 'running') return '#2f9e44'
  if (state === 'stopping') return '#f08c00'
  return '#868e96'
}

const S: Record<string, any> = {
  root: {
    colorScheme: 'light dark',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    fontSize: '12px',
    lineHeight: 1.45,
    padding: '10px',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    minHeight: '24px',
  },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontWeight: 600,
    whiteSpace: 'nowrap',
  },
  dot: {
    width: '8px',
    height: '8px',
    borderRadius: '50%',
    flex: '0 0 auto',
  },
  chipText: { whiteSpace: 'nowrap' },
  meta: {
    opacity: 0.75,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flex: '1 1 auto',
  },
  refresh: {
    marginLeft: 'auto',
    background: 'transparent',
    border: '1px solid currentColor',
    borderRadius: '4px',
    color: 'inherit',
    cursor: 'pointer',
    font: 'inherit',
    opacity: 0.8,
    padding: '2px 6px',
    whiteSpace: 'nowrap',
  },
  section: { display: 'flex', flexDirection: 'column', gap: '4px' },
  toggleRow: {
    alignItems: 'center',
    cursor: 'pointer',
    display: 'flex',
    gap: '6px',
  },
  sectionTitle: {
    fontSize: '10px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    opacity: 0.7,
    textTransform: 'uppercase',
  },
  row: { display: 'flex', alignItems: 'center', gap: '6px' },
  levelDot: {
    width: '6px',
    height: '6px',
    borderRadius: '50%',
    flex: '0 0 auto',
  },
  rowTitle: { flex: '1 1 auto', minWidth: 0 },
  fix: {
    background: 'transparent',
    border: '1px solid currentColor',
    borderRadius: '4px',
    color: 'inherit',
    cursor: 'pointer',
    font: 'inherit',
    opacity: 0.85,
    padding: '1px 6px',
    whiteSpace: 'nowrap',
  },
  empty: { opacity: 0.6 },
  usage: {
    display: 'grid',
    gridTemplateColumns: '1fr auto',
    gap: '2px 12px',
  },
  usageRow: { display: 'contents' },
  usageLabel: { opacity: 0.75 },
  usageValue: { fontVariantNumeric: 'tabular-nums', textAlign: 'right' },
  actions: { display: 'flex', flexWrap: 'wrap', gap: '6px' },
  action: {
    background: 'transparent',
    border: '1px solid currentColor',
    borderRadius: '4px',
    color: 'inherit',
    cursor: 'pointer',
    font: 'inherit',
    padding: '3px 8px',
  },
  reply: {
    border: '1px solid currentColor',
    borderRadius: '4px',
    opacity: 0.85,
    padding: '4px 6px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  tabs: { display: 'flex', flexWrap: 'wrap', gap: '4px' },
  tab: {
    background: 'transparent',
    border: '1px solid transparent',
    borderRadius: '4px',
    color: 'inherit',
    cursor: 'pointer',
    font: 'inherit',
    opacity: 0.65,
    padding: '2px 8px',
  },
  tabActive: {
    borderColor: 'currentColor',
    opacity: 1,
  },
  log: {
    background: 'rgba(127,127,127,0.12)',
    borderRadius: '4px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '11px',
    margin: 0,
    maxHeight: '200px',
    overflow: 'auto',
    padding: '6px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  inert: { opacity: 0.7 },
  overlay: {
    alignItems: 'center',
    background: 'rgba(0,0,0,0.45)',
    bottom: 0,
    display: 'flex',
    justifyContent: 'center',
    left: 0,
    padding: '16px',
    position: 'fixed',
    right: 0,
    top: 0,
    zIndex: 50,
  },
  dialog: {
    background: 'Canvas',
    border: '1px solid currentColor',
    borderRadius: '8px',
    boxShadow: '0 8px 30px rgba(0,0,0,0.35)',
    color: 'CanvasText',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    maxWidth: '340px',
    padding: '14px',
  },
  dialogTitle: { fontSize: '13px', fontWeight: 700 },
  dialogBody: { opacity: 0.85 },
  dialogActions: { display: 'flex', justifyContent: 'flex-end', gap: '6px' },
  cancel: {
    background: 'transparent',
    border: '1px solid currentColor',
    borderRadius: '4px',
    color: 'inherit',
    cursor: 'pointer',
    font: 'inherit',
    padding: '4px 10px',
  },
  danger: {
    background: '#d64545',
    border: '1px solid #d64545',
    borderRadius: '4px',
    color: '#fff',
    cursor: 'pointer',
    font: 'inherit',
    fontWeight: 600,
    padding: '4px 10px',
  },
}

export function LanePane(props: PaneProps) {
  const {
    connected,
    state,
    port,
    warp,
    rotation,
    health,
    usage,
    logs,
    activeTab,
    message,
    confirmAction,
  } = props

  const usageRows: Array<[string, string | number]> = [
    ['Auto-resumes', usage.autoResumes],
    ['Last resume', usage.lastResume ?? 'never'],
    ['Accounts burned', usage.accountsBurned],
    ['Account switches', usage.accountSwitches],
    ['Blacklisted /64s', usage.blacklisted64s],
  ]

  const confirmCopy =
    connected && confirmAction && isConfirmAction(confirmAction)
      ? CONFIRM_COPY[confirmAction]
      : null

  function run(action: ControlAction, destructive: boolean) {
    if (!connected) return
    if (destructive) props.onConfirmRequest(action)
    else props.onAction(action)
  }

  return (
    <div style={S.root}>
      <div style={S.header}>
        <span style={S.chip}>
          <span
            aria-hidden="true"
            style={{
              ...S.dot,
              background: stateColor(connected, state),
            }}
          />
          <span style={S.chipText}>
            {connected ? `lane up · :${port}` : INERT_TEXT}
          </span>
        </span>
        {connected ? (
          <span style={S.meta}>
            {warpLabel(warp)} · {rotation}
          </span>
        ) : null}
        <button
          type="button"
          style={S.refresh}
          onClick={props.onRefresh}
          disabled={!connected}
        >
          refresh
        </button>
      </div>

      {!connected ? (
        <div style={S.inert}>
          no child on :41988. Controls, health and logs stay off until the
          launcher starts the lane.
        </div>
      ) : (
        <>
          <section style={S.section}>
            <div style={S.sectionTitle}>Health</div>
            {health.length === 0 ? (
              <div style={S.empty}>no health issues</div>
            ) : (
              health.map((issue) => {
                const fix = issue.fix
                return (
                  <div key={issue.id} style={S.row}>
                    <span
                      aria-hidden="true"
                      style={{
                        ...S.levelDot,
                        background: LEVEL_COLOR[issue.level],
                      }}
                    />
                    <span style={S.rowTitle}>{issue.title}</span>
                    {fix ? (
                      <button
                        type="button"
                        style={S.fix}
                        onClick={() => props.onFix(fix)}
                      >
                        {issue.fix_label || fix}
                      </button>
                    ) : null}
                  </div>
                )
              })
            )}
          </section>

          <section style={S.section}>
            <div style={S.sectionTitle}>Usage</div>
            <div style={S.usage}>
              {usageRows.map(([label, value]) => (
                <div key={label} style={S.usageRow}>
                  <span style={S.usageLabel}>{label}</span>
                  <span style={S.usageValue}>{value}</span>
                </div>
              ))}
            </div>
          </section>

          {props.toggles ? (
            <section style={S.section}>
              <div style={S.sectionTitle}>Toggles</div>
              {TOGGLES.map(([action, label, key]) => (
                <label key={action} style={S.toggleRow}>
                  <input
                    type="checkbox"
                    checked={props.toggles![key]}
                    onChange={(event) =>
                      props.onToggle?.(action, event.target.checked)
                    }
                  />
                  {label}
                </label>
              ))}
            </section>
          ) : null}

          <section style={S.section}>
            <div style={S.sectionTitle}>Actions</div>
            <div style={S.actions}>
              {ACTIONS.map((entry) => (
                <button
                  key={entry.action}
                  type="button"
                  style={S.action}
                  onClick={() => run(entry.action, entry.destructive)}
                >
                  {entry.label}
                </button>
              ))}
            </div>
            {message ? <div style={S.reply}>{message}</div> : null}
          </section>

          <section style={S.section}>
            <div style={S.sectionTitle}>Logs</div>
            <div style={S.tabs} role="tablist" aria-label="lane logs">
              {LOG_TABS.map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={tab === activeTab}
                  style={
                    tab === activeTab ? { ...S.tab, ...S.tabActive } : S.tab
                  }
                  onClick={() => props.onSelectTab(tab)}
                >
                  {tab}
                </button>
              ))}
            </div>
            <pre style={S.log}>{logs[activeTab] || 'no log lines'}</pre>
          </section>
        </>
      )}

      {confirmCopy && confirmAction ? (
        <div style={S.overlay} onClick={props.onDismiss}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={confirmCopy.title}
            style={S.dialog}
            onClick={(event: { stopPropagation(): void }) =>
              event.stopPropagation()
            }
          >
            <div style={S.dialogTitle}>{confirmCopy.title}</div>
            <div style={S.dialogBody}>{confirmCopy.body}</div>
            <div style={S.dialogActions}>
              <button type="button" style={S.cancel} onClick={props.onDismiss}>
                Cancel
              </button>
              <button
                type="button"
                style={S.danger}
                onClick={() => props.onConfirm(confirmAction)}
              >
                {confirmCopy.confirm}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export default LanePane
