// Insurance Back Office -- desktop app (Electron).
//
// Starts the existing local server (src/server.ts, same as
// "Start Insurance Platform.bat") in the background and shows the back
// office (/admin) in its own window. The member portal is NOT shown here:
// any link to /portal opens in the normal web browser.
//
// If the server is already running (e.g. from the .bat launcher), the app
// just connects to it and leaves it running when the window closes.

const { app, BrowserWindow, Menu, shell, dialog, clipboard } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const PROJECT_DIR = path.join(__dirname, "..");
const PORT = process.env.PORT ? Number(process.env.PORT) : 4717;
const BASE_URL = `http://localhost:${PORT}`;
const ADMIN_URL = `${BASE_URL}/admin`;
const PORTAL_URL = `${BASE_URL}/portal`;
const ICON = path.join(PROJECT_DIR, "assets", "icon.ico");
const STARTUP_TIMEOUT_MS = 120000;

let serverProcess = null; // only set when this app started the server
let mainWindow = null;
let logFile = null;
let quitting = false;

// ---------------------------------------------------------------------------
// Single instance: a second double-click just focuses the open window.
// ---------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(start);
}

function logPath() {
  return path.join(app.getPath("userData"), "server.log");
}

function serverIsUp() {
  return new Promise((resolve) => {
    const req = http.get(`${BASE_URL}/healthz`, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function startServer() {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  logFile = fs.createWriteStream(logPath(), { flags: "w" });
  logFile.write(`[desktop] ${new Date().toISOString()} starting server in ${PROJECT_DIR}\n`);

  // Run the server with Electron's built-in Node (no separate Node window),
  // through ts-node exactly like `npm run start:server`.
  const tsNodeBin = path.join(PROJECT_DIR, "node_modules", "ts-node", "dist", "bin.js");
  serverProcess = spawn(process.execPath, [tsNodeBin, path.join("src", "server.ts")], {
    cwd: PROJECT_DIR,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PORT: String(PORT) },
    windowsHide: true,
  });
  serverProcess.stdout.on("data", (d) => logFile.write(d));
  serverProcess.stderr.on("data", (d) => logFile.write(d));
  serverProcess.on("exit", (code) => {
    if (logFile) logFile.write(`\n[desktop] server exited with code ${code}\n`);
    serverProcess = null;
    if (!quitting && mainWindow) {
      showError("The back office server stopped unexpectedly.");
    }
  });
}

async function waitForServer() {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await serverIsUp()) return true;
    if (!serverProcess) return false; // it crashed
    await new Promise((r) => setTimeout(r, 750));
  }
  return false;
}

function lastLogLines(n) {
  try {
    return fs.readFileSync(logPath(), "utf8").split(/\r?\n/).slice(-n).join("\n");
  } catch {
    return "(no log available)";
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function page(title, body) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  body{font-family:"Segoe UI",system-ui,sans-serif;margin:0;background:#f5f7fa;color:#1f2933;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .box{max-width:760px;padding:32px 40px;background:#fff;border-radius:10px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
  h1{font-size:20px;margin:0 0 12px} p{line-height:1.5}
  pre{background:#111827;color:#e5e7eb;padding:12px;border-radius:6px;font-size:12px;max-height:280px;overflow:auto;white-space:pre-wrap}
  .spin{width:28px;height:28px;border:3px solid #d1d5db;border-top-color:#2563eb;border-radius:50%;animation:s 1s linear infinite;margin-bottom:16px}
  @keyframes s{to{transform:rotate(360deg)}}
</style></head><body><div class="box">${body}</div></body></html>`;
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

function showLoading() {
  mainWindow.loadURL(
    page(
      "Starting...",
      `<div class="spin"></div><h1>Starting the back office...</h1>
       <p>This usually takes 10 to 30 seconds the first time.</p>`
    )
  );
}

function showError(message) {
  if (!mainWindow) return;
  mainWindow.loadURL(
    page(
      "Could not start",
      `<h1>${escapeHtml(message)}</h1>
       <p>Common causes: PostgreSQL isn't running, <code>DATABASE_URL</code> in <code>.env</code> is wrong,
       or <code>Install.bat</code> hasn't been run yet. Fix it, then use <b>View &gt; Restart server</b>.</p>
       <p>Last lines of the server log (${escapeHtml(logPath())}):</p>
       <pre>${escapeHtml(lastLogLines(25))}</pre>`
    )
  );
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal) out.push(a.address);
    }
  }
  return out;
}

function showPortalAddress() {
  const lan = lanAddresses().map((ip) => `http://${ip}:${PORT}/portal`);
  const detail =
    `On this computer:\n${PORTAL_URL}\n\n` +
    (lan.length ? `From another device on the same network:\n${lan.join("\n")}\n\n` : "") +
    "The portal only works while this app (or the server) is running, and it is not reachable from the internet.";
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: "info",
    title: "Member portal address",
    message: "Member portal address",
    detail,
    buttons: ["Copy link", "Open in browser", "Close"],
    defaultId: 2,
    cancelId: 2,
  });
  if (choice === 0) clipboard.writeText(PORTAL_URL);
  if (choice === 1) shell.openExternal(PORTAL_URL);
}

async function restartServer() {
  if (serverProcess) {
    quitting = true;
    serverProcess.kill();
    await new Promise((r) => setTimeout(r, 1500));
    quitting = false;
  }
  await bootAndLoad();
}

function isBackOfficeUrl(url) {
  return url.startsWith(BASE_URL + "/admin") || url === BASE_URL || url === BASE_URL + "/";
}

function buildMenu() {
  const go = (p) => () => mainWindow && mainWindow.loadURL(BASE_URL + p);
  const template = [
    {
      label: "File",
      submenu: [
        { label: "Print", accelerator: "CmdOrCtrl+P", click: () => mainWindow && mainWindow.webContents.print() },
        { type: "separator" },
        { role: "quit", label: "Exit" },
      ],
    },
    {
      label: "Go",
      submenu: [
        { label: "Policies", accelerator: "CmdOrCtrl+1", click: go("/admin") },
        { label: "Products", accelerator: "CmdOrCtrl+2", click: go("/admin/products") },
        { label: "Billing", accelerator: "CmdOrCtrl+3", click: go("/admin/billing") },
        { type: "separator" },
        { label: "Back", accelerator: "Alt+Left", click: () => mainWindow && mainWindow.webContents.navigationHistory.goBack() },
        { label: "Forward", accelerator: "Alt+Right", click: () => mainWindow && mainWindow.webContents.navigationHistory.goForward() },
      ],
    },
    {
      label: "Member portal",
      submenu: [
        { label: "Open portal in browser", click: () => shell.openExternal(PORTAL_URL) },
        { label: "Show portal address...", click: showPortalAddress },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "togglefullscreen" },
        { type: "separator" },
        { label: "Restart server", click: restartServer },
        { label: "Open server log", click: () => shell.openPath(logPath()) },
        { role: "toggleDevTools" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function bootAndLoad() {
  showLoading();
  if (!(await serverIsUp())) {
    const tsNodeBin = path.join(PROJECT_DIR, "node_modules", "ts-node", "dist", "bin.js");
    if (!fs.existsSync(tsNodeBin)) {
      showError("Dependencies aren't installed yet. Please run Install.bat first.");
      return;
    }
    startServer();
    if (!(await waitForServer())) {
      showError("The back office server didn't start.");
      return;
    }
  }
  mainWindow.loadURL(ADMIN_URL);
}

async function start() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "Insurance Back Office",
    icon: fs.existsSync(ICON) ? ICON : undefined,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.maximize();
  // Keep the app's own title instead of each page's <title>.
  mainWindow.on("page-title-updated", (e) => e.preventDefault());

  // Back office pages stay in the window; anything else (the portal,
  // external sites) opens in the normal browser.
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (url.startsWith("data:")) return;
    if (!isBackOfficeUrl(url)) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isBackOfficeUrl(url)) {
      return { action: "allow", overrideBrowserWindowOptions: { icon: fs.existsSync(ICON) ? ICON : undefined } };
    }
    shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.on("closed", () => (mainWindow = null));

  buildMenu();
  await bootAndLoad();
}

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  quitting = true;
  if (serverProcess) serverProcess.kill();
});
