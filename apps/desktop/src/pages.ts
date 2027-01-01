function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** A plain local failure page; it always names the retained desktop log. */
function errorPageHtml(message: string, logPath: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'" />
    <title>The Infinite Archive could not start</title>
    <style>
      :root { color-scheme: light dark; font-family: "Segoe UI", system-ui, sans-serif; }
      body { background: #f6f4ee; color: #23211c; display: flex; justify-content: center; margin: 0; padding: 48px 24px; }
      main { max-width: 640px; }
      h1 { font-size: 22px; font-weight: 600; margin: 0 0 12px; }
      p { font-size: 14px; line-height: 1.5; margin: 0 0 16px; }
      code { background: #e7e2d6; border-radius: 4px; padding: 2px 6px; word-break: break-all; }
      @media (prefers-color-scheme: dark) {
        body { background: #16181d; color: #e8e4da; }
        code { background: #262932; }
      }
    </style>
  </head>
  <body>
    <main role="alert">
      <h1>The Infinite Archive could not start</h1>
      <p>${escapeHtml(message)}</p>
      <p>The full log is at <code>${escapeHtml(logPath)}</code>.</p>
      <p>Close this window and start the app again. If the problem repeats, check the log before restarting.</p>
    </main>
  </body>
</html>`;
}

export function errorPageUrl(message: string, logPath: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(errorPageHtml(message, logPath))}`;
}
