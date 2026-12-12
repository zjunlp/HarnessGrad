import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import "./studio-theme.css";
import "./workbench/workbench.css";

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("Codex Web UI render error:", error);
  }

  render() {
    if (this.state.error) {
      return (
        <main
          style={{
            padding: "24px",
            fontFamily: "system-ui, sans-serif",
            color: "var(--ink, #181917)",
            background: "var(--bg, #fafaf7)",
            minHeight: "100vh",
          }}
        >
          <h2 style={{ marginTop: 0 }}>界面渲染遇到异常</h2>
          <pre
            style={{
              padding: "12px",
              borderRadius: "8px",
              background: "var(--soft, #efeee9)",
              overflow: "auto",
              whiteSpace: "pre-wrap",
            }}
          >
            {this.state.error.stack || this.state.error.message}
          </pre>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              marginTop: "12px",
              padding: "8px 14px",
              borderRadius: "8px",
              border: "1px solid var(--line-strong, #ccc)",
              cursor: "pointer",
            }}
          >
            重新加载页面
          </button>
        </main>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
