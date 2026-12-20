/**
 * Self-contained crash recovery screen rendered inside the Electron window when the app
 * cannot start or the renderer/backend fails catastrophically. It pulls the structured error
 * report through the sandboxed preload bridge so logs can be copied into a bug report.
 */
const CRASH_SCREEN_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Loreloom — Startup Error</title>
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        background: #141210;
        color: #f2ede6;
        font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
        display: flex;
        justify-content: center;
        padding: 32px 20px;
      }
      main { width: 100%; max-width: 900px; }
      .card {
        border: 1px solid #3a342d;
        background: #1c1916;
        border-radius: 12px;
        padding: 22px;
        box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
      }
      .head { display: flex; gap: 12px; align-items: flex-start; }
      .badge {
        flex: none;
        width: 28px;
        height: 28px;
        border-radius: 8px;
        background: rgba(224, 155, 60, 0.16);
        color: #e0a04a;
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: 700;
      }
      h1 { margin: 0; font-size: 18px; line-height: 1.35; }
      .subtitle { margin: 4px 0 0; color: #b6aca0; font-size: 13px; line-height: 1.5; }
      .message {
        margin-top: 16px;
        padding: 10px 12px;
        border: 1px solid #4a3527;
        border-radius: 8px;
        background: #241b15;
        color: #f4c08a;
        font-size: 13px;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .details {
        margin-top: 10px;
        color: #b6aca0;
        font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
        font-size: 12px;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .meta { margin-top: 10px; color: #8c8378; font-size: 12px; }
      .actions {
        margin-top: 16px;
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
      }
      button {
        appearance: none;
        border: 1px solid #4a4239;
        background: #2a2520;
        color: #f2ede6;
        border-radius: 8px;
        padding: 7px 12px;
        font-size: 13px;
        cursor: pointer;
      }
      button:hover { background: #342e27; }
      button.primary { background: #d6953f; border-color: #d6953f; color: #1a1410; font-weight: 600; }
      button.primary:hover { background: #e3a651; }
      button:disabled { opacity: 0.5; cursor: default; }
      #status { color: #b6aca0; font-size: 12px; margin-left: 4px; }
      .log-label {
        margin-top: 18px;
        display: flex;
        justify-content: space-between;
        color: #8c8378;
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.06em;
      }
      #log-path { text-transform: none; letter-spacing: 0; }
      pre.logs {
        margin: 8px 0 0;
        max-height: 44vh;
        overflow: auto;
        padding: 12px;
        border: 1px solid #332e28;
        border-radius: 8px;
        background: #0f0d0b;
        color: #d8d0c5;
        font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
        font-size: 11.5px;
        line-height: 1.5;
        white-space: pre-wrap;
        word-break: break-word;
        user-select: text;
      }
    </style>
  </head>
  <body>
    <main>
      <section class="card" role="alert">
        <div class="head">
          <div class="badge" aria-hidden="true">!</div>
          <div>
            <h1 id="title">Loreloom hit a fatal error</h1>
            <p class="subtitle">
              The studio hit a fatal error. Copy the diagnostics below into a bug report so this can be debugged.
            </p>
          </div>
        </div>
        <div id="message" class="message" hidden></div>
        <div id="details" class="details" hidden></div>
        <div id="meta" class="meta"></div>
        <div class="actions">
          <button id="copy" class="primary" type="button">Copy logs</button>
          <button id="retry" type="button">Retry</button>
          <button id="open-logs" type="button">Open log folder</button>
          <button id="quit" type="button">Quit</button>
          <span id="status" role="status"></span>
        </div>
        <div class="log-label">
          <span>Diagnostic log</span>
          <span id="log-path"></span>
        </div>
        <pre id="logs" class="logs">Loading diagnostics...</pre>
      </section>
    </main>
    <script>
      ;(function () {
        var bridge = window.loreloomDesktop
        var report = null
        var statusEl = document.getElementById("status")
        var logsEl = document.getElementById("logs")
        var titleEl = document.getElementById("title")
        var messageEl = document.getElementById("message")
        var detailsEl = document.getElementById("details")
        var metaEl = document.getElementById("meta")
        var logPathEl = document.getElementById("log-path")
        var copyBtn = document.getElementById("copy")
        var retryBtn = document.getElementById("retry")
        var openLogsBtn = document.getElementById("open-logs")
        var quitBtn = document.getElementById("quit")

        function setStatus(text) {
          statusEl.textContent = text || ""
        }

        function buildReportText() {
          if (!report) {
            return logsEl.textContent || ""
          }
          var parts = [
            "Loreloom error report",
            "Title: " + report.title,
            "Time: " + report.timestamp,
          ]
          if (report.message) {
            parts.push("Message: " + report.message)
          }
          if (report.details) {
            parts.push("Details:\\n" + report.details)
          }
          if (report.logFilePath) {
            parts.push("Log file: " + report.logFilePath)
          }
          parts.push("", "--- Diagnostic log ---", report.logs || "(empty)")
          return parts.join("\\n")
        }

        function render(data) {
          report = data
          titleEl.textContent = data.title || "Loreloom hit a fatal error"
          if (data.message) {
            messageEl.textContent = data.message
            messageEl.hidden = false
          }
          if (data.details) {
            detailsEl.textContent = data.details
            detailsEl.hidden = false
          }
          metaEl.textContent = data.timestamp ? "Captured at " + data.timestamp : ""
          logPathEl.textContent = data.logFilePath || ""
          logsEl.textContent = data.logs || "(empty)"
        }

        function loadReport() {
          if (!bridge || typeof bridge.getErrorReport !== "function") {
            logsEl.textContent = "Diagnostic bridge unavailable. Check the Loreloom log folder under your user data directory."
            copyBtn.disabled = true
            retryBtn.disabled = true
            openLogsBtn.disabled = true
            quitBtn.disabled = true
            return
          }
          bridge
            .getErrorReport()
            .then(render)
            .catch(function (error) {
              logsEl.textContent = "Unable to read diagnostics: " + (error && error.message ? error.message : String(error))
            })
        }

        copyBtn.addEventListener("click", function () {
          var text = buildReportText()
          var done = function () {
            setStatus("Copied to clipboard")
            window.setTimeout(function () {
              setStatus("")
            }, 2500)
          }
          if (bridge && typeof bridge.copyToClipboard === "function") {
            bridge.copyToClipboard(text).then(done).catch(function (error) {
              setStatus("Copy failed: " + (error && error.message ? error.message : String(error)))
            })
            return
          }
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(function () {
              setStatus("Copy failed. Select the log text and copy manually.")
            })
          }
        })

        retryBtn.addEventListener("click", function () {
          if (!bridge || typeof bridge.retryFromErrorScreen !== "function") {
            return
          }
          retryBtn.disabled = true
          copyBtn.disabled = true
          setStatus("Retrying startup...")
          bridge
            .retryFromErrorScreen()
            .then(function (result) {
              if (result && result.ok) {
                setStatus("Restarted")
                return
              }
              retryBtn.disabled = false
              copyBtn.disabled = false
              setStatus(result && result.error ? "Retry failed: " + result.error : "Retry failed")
              loadReport()
            })
            .catch(function (error) {
              retryBtn.disabled = false
              copyBtn.disabled = false
              setStatus("Retry failed: " + (error && error.message ? error.message : String(error)))
            })
        })

        openLogsBtn.addEventListener("click", function () {
          if (!bridge || typeof bridge.openLogsFolder !== "function") {
            return
          }
          bridge.openLogsFolder().catch(function (error) {
            setStatus("Unable to open log folder: " + (error && error.message ? error.message : String(error)))
          })
        })

        quitBtn.addEventListener("click", function () {
          if (bridge && typeof bridge.quitApp === "function") {
            bridge.quitApp()
            return
          }
          window.close()
        })

        loadReport()
      })()
    </script>
  </body>
</html>`

/** Returns a CSP-friendly `data:` URL containing the crash recovery screen document. */
export function buildCrashScreenUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(CRASH_SCREEN_HTML)}`
}
