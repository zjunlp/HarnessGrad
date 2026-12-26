import {
  Activity,
  Bell,
  CircleGauge,
  Monitor,
  Moon,
  Palette,
  Play,
  RefreshCw,
  Square,
  Sun,
  Timer,
  X,
} from "lucide-react";
import { projectDisconnected } from "../delivery";
import type { BrowserNotificationControls } from "../hooks/useTaskNotifications";
import type { ThemePreference } from "../hooks/useTheme";

export type ResourceUsage = {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  heapLimit: number;
  external: number;
  codexRss: number | null;
  totalRss: number;
  uptime: number;
  clients?: number;
  childRss?: number | null;
  processCount?: number | null;
  eventBytes?: number;
  queued?: number;
};
export type ThreadUsage = {
  total: {
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
  };
  last: {
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
  };
  modelContextWindow: number | null;
};
export type CompactionStatus = { status: "running" | "completed"; at?: number } | null;

const bytes = (value?: number | null) =>
  value == null
    ? "Unavailable"
    : `${(value / 1024 / 1024).toFixed(value >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
const number = (value?: number | null) =>
  value == null
    ? "Unavailable"
    : new Intl.NumberFormat(undefined, {
        notation: value > 999999 ? "compact" : "standard",
        maximumFractionDigits: 1,
      }).format(value);
const duration = (seconds?: number) => {
  const value = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
};
const Meter = ({ value }: { value: number }) => (
  <span className="usage-meter">
    <i style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
  </span>
);

export function SettingsDrawer({
  close,
  meta,
  connected,
  resources,
  account,
  threadUsage,
  active,
  notifications,
  theme,
  changeTheme,
  runtimeAction,
}: {
  close: () => void;
  meta: any;
  connected: boolean;
  resources: ResourceUsage | null;
  account: any;
  threadUsage: ThreadUsage | null;
  active: boolean;
  notifications: BrowserNotificationControls;
  theme: ThemePreference;
  changeTheme: (theme: ThemePreference) => void;
  runtimeAction?: (action: "start" | "stop" | "restart") => void;
}) {
  const offline = Boolean(meta.delivery && !connected);
  const summary = account?.usage?.summary;
  const limits = account?.rateLimits?.rateLimitsByLimitId?.codex || account?.rateLimits?.rateLimits;
  const rates = [
    { window: limits?.primary, label: "5-hour limit" },
    { window: limits?.secondary, label: "Weekly limit" },
  ].filter((item): item is { window: any; label: string } => Boolean(item.window));
  const contextPercent = threadUsage?.modelContextWindow
    ? (threadUsage.last.inputTokens / threadUsage.modelContextWindow) * 100
    : null;
  return (
    <div
      className="drawer-layer settings-layer"
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <section className="settings">
        <header>
          <div>
            <span>Codex Web</span>
            <b>Settings & usage</b>
          </div>
          <button className="icon-button" aria-label="Close settings" onClick={close}>
            <X />
          </button>
        </header>
        {offline && (
          <div className="service-error" role="alert">
            {projectDisconnected}
          </div>
        )}
        <div className="settings-scroll">
          <section className="settings-section appearance-settings">
            <h3 id="appearance-heading">
              <Palette />
              Appearance
            </h3>
            <div className="theme-options" role="group" aria-labelledby="appearance-heading">
              {(
                [
                  { value: "light", label: "Light", icon: Sun },
                  { value: "dark", label: "Dark", icon: Moon },
                  { value: "system", label: "System", icon: Monitor },
                ] as const
              ).map(({ value, label, icon: Icon }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={theme === value}
                  onClick={() => changeTheme(value)}
                >
                  <Icon aria-hidden="true" />
                  {label}
                </button>
              ))}
            </div>
            <p>System follows your device’s appearance. Your choice is saved in this browser.</p>
          </section>
          <section className="settings-section notification-settings">
            <h3>
              <Bell />
              Task notifications
            </h3>
            <p>
              {
                {
                  granted:
                    "Enabled. Tasks, questions and approvals send notifications while this page stays open.",
                  default: "Allow browser notifications for task updates and requests.",
                  denied:
                    "Blocked. Allow notifications in your browser’s site settings to enable them.",
                  insecure:
                    "Notifications require HTTPS or localhost. Open this site over HTTPS to enable them.",
                  unsupported: "This browser does not support desktop notifications.",
                }[notifications.status]
              }
            </p>
            {notifications.error && <p role="status">{notifications.error}</p>}
            {notifications.status === "default" && (
              <button
                className="notification-enable"
                disabled={notifications.requesting}
                onClick={() => void notifications.requestPermission()}
              >
                {notifications.requesting ? "Waiting for permission…" : "Enable notifications"}
              </button>
            )}
            {notifications.status === "granted" && (
              <button className="notification-enable" onClick={notifications.sendTest}>
                Send test notification
              </button>
            )}
          </section>
          {!meta.delivery && runtimeAction && (
            <section className="settings-section runtime-controls">
              <h3>
                <Activity />
                Codex runtime
              </h3>
              {meta.runtime?.queued > 0 && (
                <p>
                  {meta.runtime.queued} waiting in queue · {meta.runtime.maxConcurrentTurns || 1}{" "}
                  concurrent task limit
                </p>
              )}
              <div className="runtime-card">
                <div>
                  <span className={`badge ${meta.codexStatus}`}>
                    {meta.runtime?.busy ? "busy" : meta.codexStatus}
                  </span>
                  <small>
                    {meta.codexStatus === "stopped"
                      ? "Codex is stopped; files remain available."
                      : meta.codexStatus === "error"
                        ? meta.runtime?.lastError || "The service exited unexpectedly."
                        : `PID ${meta.runtime?.pid || "–"}${meta.runtime?.startedAt ? ` · started ${new Date(meta.runtime.startedAt).toLocaleTimeString()}` : ""}`}
                  </small>
                </div>
                <div className="runtime-actions">
                  {meta.codexStatus === "stopped" || meta.codexStatus === "error" ? (
                    <button className="primary" onClick={() => runtimeAction("start")}>
                      <Play />
                      Start
                    </button>
                  ) : (
                    <button onClick={() => runtimeAction("stop")}>
                      <Square />
                      Stop
                    </button>
                  )}
                  <button onClick={() => runtimeAction("restart")}>
                    <RefreshCw />
                    Restart
                  </button>
                </div>
              </div>
            </section>
          )}
          <section className="settings-section">
            <h3>
              <Activity />
              Resources {!offline && <small>Live</small>}
            </h3>
            {offline ? (
              <div className="settings-empty">连接中断，无法获取资源用量。</div>
            ) : resources ? (
              <div className="resource-card">
                <div className="resource-total">
                  <span>
                    <small>Process tree resident memory</small>
                    <b>{bytes(resources.totalRss)}</b>
                  </span>
                  <em>
                    {resources.processCount == null
                      ? "Process tree unavailable"
                      : `${resources.processCount} processes`}{" "}
                    · {duration(resources.uptime)} uptime
                  </em>
                </div>
                <div className="resource-grid">
                  <div>
                    <small>Harness RSS</small>
                    <b>{bytes(resources.rss)}</b>
                  </div>
                  <div>
                    <small>Codex RSS</small>
                    <b>{bytes(resources.codexRss)}</b>
                  </div>
                  <div>
                    <small>Tools & child processes</small>
                    <b>{bytes(resources.childRss)}</b>
                  </div>
                  <div>
                    <small>Event buffer</small>
                    <b>{bytes(resources.eventBytes)}</b>
                  </div>
                  <div>
                    <small>Node heap</small>
                    <b>
                      {bytes(resources.heapUsed)} / {bytes(resources.heapLimit)}
                    </b>
                    <Meter value={(resources.heapUsed / resources.heapLimit) * 100} />
                  </div>
                  <div>
                    <small>External buffers</small>
                    <b>{bytes(resources.external)}</b>
                  </div>
                </div>
              </div>
            ) : (
              <div className="settings-empty">Waiting for resource metrics…</div>
            )}
          </section>
          <section className="settings-section">
            <h3>
              <CircleGauge />
              Context window
            </h3>
            {active ? (
              threadUsage ? (
                <div className="context-card">
                  <div className="context-primary">
                    <span>
                      <small>Last turn context load</small>
                      <b>
                        {number(threadUsage.last.inputTokens)}
                        {threadUsage.modelContextWindow
                          ? ` / ${number(threadUsage.modelContextWindow)}`
                          : " tokens"}
                      </b>
                    </span>
                    {contextPercent != null && <em>{contextPercent.toFixed(1)}%</em>}
                  </div>
                  {contextPercent != null && <Meter value={contextPercent} />}
                  <div className="context-details">
                    <span>
                      Total thread tokens <b>{number(threadUsage.total.totalTokens)}</b>
                    </span>
                    <span>
                      Last output <b>{number(threadUsage.last.outputTokens)}</b>
                    </span>
                    <span>
                      Reasoning <b>{number(threadUsage.last.reasoningOutputTokens)}</b>
                    </span>
                  </div>
                </div>
              ) : (
                <div className="settings-empty">
                  Token usage appears after the next model response.
                </div>
              )
            ) : (
              <div className="settings-empty">Select a session to view its context usage.</div>
            )}
          </section>
          {!meta.delivery && (
            <section className="settings-section">
              <h3>
                <Timer />
                Account usage
              </h3>
              {account?.unavailable ? (
                <div className="settings-empty">
                  Unavailable for the current authentication mode.
                </div>
              ) : summary || rates.length ? (
                <div className="account-card">
                  {rates.map(({ window, label }) => (
                    <div className="rate-usage" key={label}>
                      <span>
                        <small>{label}</small>
                        <b>{window.usedPercent.toFixed(0)}% used</b>
                      </span>
                      <Meter value={window.usedPercent} />
                      <em>
                        {window.resetsAt
                          ? `Resets ${new Date(window.resetsAt * 1000).toLocaleString()}`
                          : `${window.windowDurationMins || "–"} minute window`}
                      </em>
                    </div>
                  ))}
                  <div className="account-grid">
                    <div>
                      <small>Lifetime tokens</small>
                      <b>{number(summary?.lifetimeTokens)}</b>
                    </div>
                    <div>
                      <small>Peak daily</small>
                      <b>{number(summary?.peakDailyTokens)}</b>
                    </div>
                    <div>
                      <small>Current streak</small>
                      <b>
                        {summary?.currentStreakDays == null
                          ? "Unavailable"
                          : `${summary.currentStreakDays} days`}
                      </b>
                    </div>
                    <div>
                      <small>Longest turn</small>
                      <b>
                        {summary?.longestRunningTurnSec == null
                          ? "Unavailable"
                          : duration(summary?.longestRunningTurnSec)}
                      </b>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="settings-empty">Loading account usage…</div>
              )}
            </section>
          )}
          <section className="settings-section system-details">
            <h3>System</h3>
            <dl>
              <div>
                <dt>Workspace</dt>
                <dd>{meta.workspace || "Not selected"}</dd>
              </div>
              <div>
                <dt>Codex status</dt>
                <dd>
                  {offline ? (
                    "连接中断"
                  ) : (
                    <span className={`badge ${meta.codexStatus}`}>{meta.codexStatus}</span>
                  )}
                </dd>
              </div>
              <div>
                <dt>Version</dt>
                <dd>{meta.codexVersion}</dd>
              </div>
              <div>
                <dt>Connection</dt>
                <dd>{connected ? "SSE connected" : "Disconnected"}</dd>
              </div>
              {!meta.delivery && (
                <div>
                  <dt>Base path</dt>
                  <dd>{meta.basePath}</dd>
                </div>
              )}
            </dl>
          </section>
        </div>
      </section>
    </div>
  );
}
