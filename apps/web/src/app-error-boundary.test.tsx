import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppErrorBoundary, CrashFallback } from "./app-error-boundary.js";

describe("app error boundary", () => {
  it("turns a thrown render error into a recoverable alert", () => {
    expect(AppErrorBoundary.getDerivedStateFromError(new Error("boom"))).toEqual({ error: expect.any(Error) });
    const html = renderToString(<CrashFallback message="boom" />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Reload the app");
    expect(html).toContain("boom");
  });
  it("renders its children when nothing threw", () => {
    expect(renderToString(<AppErrorBoundary>ok</AppErrorBoundary>)).toContain("ok");
  });
});
