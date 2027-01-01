import { Component, type ErrorInfo, type ReactNode } from "react";

export function CrashFallback({ message }: { message: string }) {
  return (
    <main className="empty-state" role="alert">
      <h1>Something went wrong</h1>
      <p>{message}</p>
      <button type="button" onClick={() => window.location.reload()}>
        Reload the app
      </button>
    </main>
  );
}

/** Replaces a thrown render error with a recoverable screen instead of a blank page. */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Unhandled render error", error, info.componentStack);
  }
  override render() {
    return this.state.error ? <CrashFallback message={this.state.error.message} /> : this.props.children;
  }
}
