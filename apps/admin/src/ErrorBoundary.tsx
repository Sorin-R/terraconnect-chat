import { Component, type ErrorInfo, type ReactNode } from "react";

/** Shows a way out instead of an empty page when something in the console breaks. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="center">
        <div className="card">
          <h2>Something went wrong on this page</h2>
          <p className="muted">Your chats are safe. Reload the page to carry on.</p>
          <button onClick={() => window.location.reload()}>Reload</button>
        </div>
      </div>
    );
  }
}
