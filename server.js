const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");

const root = path.join(__dirname, "public");
const port = Number(process.env.PORT) || 3000;
const password = process.env.QUIETLY_PASSWORD;
const sessionCookie = "quietly_session";
const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const loginWindowMs = 15 * 60 * 1000;
const maxLoginAttempts = 5;
const maxBodyBytes = 4096;
const scrypt = promisify(crypto.scrypt);
const passwordSalt = crypto.randomBytes(16);
const sessions = new Map();
const loginAttempts = new Map();
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

if (typeof password !== "string" || password.length === 0) {
  console.error("Set QUIETLY_PASSWORD before starting Quietly.");
  process.exit(1);
}

const passwordHash = crypto.scryptSync(password, passwordSalt, 64);

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(body);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function loginPage(nextPath, message = "") {
  const escapedNextPath = escapeHtml(nextPath);
  const errorMessage = message
    ? `<p class="error" role="alert">${escapeHtml(message)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="theme-color" content="#111210">
    <title>Quietly — enter your password</title>
    <style>
      :root { color-scheme: dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #111210; color: #e8e7df; }
      * { box-sizing: border-box; }
      body { display: grid; min-height: 100vh; margin: 0; padding: 20px; place-items: center; }
      main { width: min(100%, 380px); padding: 38px; border: 1px solid #30312a; border-radius: 12px; background: #191a16; box-shadow: 0 25px 90px #0005; }
      .brand { margin: 0 0 34px; font-size: 21px; font-weight: 600; letter-spacing: -.8px; }
      .brand span { color: #8fb9df; }
      .eyebrow { color: #92a9bd; font-size: 10px; font-weight: 700; letter-spacing: 1.4px; }
      h1 { margin: 12px 0 8px; font-family: Georgia, "Times New Roman", serif; font-size: 29px; font-weight: 400; }
      .description { margin: 0 0 24px; color: #929286; font-size: 13px; line-height: 1.7; }
      label { display: block; margin-bottom: 8px; color: #b7b6aa; font-size: 12px; }
      input { width: 100%; height: 43px; padding: 0 12px; border: 1px solid #393a32; border-radius: 6px; outline: none; color: #e8e7df; background: #111210; font: inherit; }
      input:focus { border-color: #8fb9df; box-shadow: 0 0 0 2px #8fb9df30; }
      button { width: 100%; min-height: 41px; margin-top: 15px; border: 1px solid #8fb9df; border-radius: 6px; color: #17202a; background: #8fb9df; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
      button:hover { background: #bad6ee; }
      .error { margin: 12px 0 0; color: #e6a39b; font-size: 12px; line-height: 1.5; }
      @media (max-width: 420px) { main { padding: 30px 24px; } }
    </style>
  </head>
  <body>
    <main>
      <p class="brand">quietly<span>.</span></p>
      <div class="eyebrow">YOUR PERSONAL LIBRARY</div>
      <h1>A little privacy, please.</h1>
      <p class="description">Enter your password to open your reading space.</p>
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${escapedNextPath}">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
        ${errorMessage}
        <button type="submit">Unlock your library</button>
      </form>
    </main>
  </body>
</html>`;
}

function getSessionId(request) {
  const cookieHeader = request.headers.cookie || "";
  for (const cookie of cookieHeader.split(";")) {
    const [name, ...valueParts] = cookie.trim().split("=");
    if (name === sessionCookie) return valueParts.join("=");
  }
  return "";
}

function isAuthenticated(request) {
  const id = getSessionId(request);
  const expiresAt = sessions.get(id);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    sessions.delete(id);
    return false;
  }
  return true;
}

function getClientKey(request) {
  return request.socket.remoteAddress || "unknown";
}

function getLoginAttemptState(key) {
  const now = Date.now();
  let state = loginAttempts.get(key);
  if (!state || state.resetAt <= now) {
    state = { attempts: 0, resetAt: now + loginWindowMs };
    loginAttempts.set(key, state);
  }
  return state;
}

function validatedNextPath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return "/";
  }
  try {
    const target = new URL(value, "http://quietly.local");
    if (target.origin !== "http://quietly.local" || target.pathname === "/login" || target.pathname === "/logout") {
      return "/";
    }
    return `${target.pathname}${target.search}`;
  } catch {
    return "/";
  }
}

function readForm(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        reject(new Error("The submitted form is too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    });
    request.on("error", reject);
  });
}

async function handleLogin(request, response) {
  const contentType = request.headers["content-type"] || "";
  if (!contentType.startsWith("application/x-www-form-urlencoded")) {
    send(response, 415, "Unsupported form type");
    return;
  }

  let form;
  try {
    form = await readForm(request);
  } catch (error) {
    if (!response.destroyed) send(response, 413, error.message);
    return;
  }

  const nextPath = validatedNextPath(form.get("next"));
  const key = getClientKey(request);
  const attemptState = getLoginAttemptState(key);
  if (attemptState.attempts >= maxLoginAttempts) {
    const retrySeconds = Math.ceil((attemptState.resetAt - Date.now()) / 1000);
    send(response, 429, loginPage(nextPath, `Too many tries. Please wait ${retrySeconds} seconds and try again.`), {
      "Content-Type": "text/html; charset=utf-8",
      "Retry-After": String(retrySeconds),
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    return;
  }

  const submittedPassword = form.get("password") || "";
  const submittedHash = await scrypt(submittedPassword, passwordSalt, 64);
  if (!crypto.timingSafeEqual(passwordHash, submittedHash)) {
    attemptState.attempts += 1;
    const remaining = maxLoginAttempts - attemptState.attempts;
    const message = remaining === 0
      ? "Too many tries. Please wait 15 minutes before trying again."
      : "That password didn’t match. Please try again.";
    send(response, remaining === 0 ? 429 : 401, loginPage(nextPath, message), {
      "Content-Type": "text/html; charset=utf-8",
      ...(remaining === 0 ? { "Retry-After": String(Math.ceil(loginWindowMs / 1000)) } : {}),
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    return;
  }

  loginAttempts.delete(key);
  const sessionId = crypto.randomBytes(32).toString("base64url");
  sessions.set(sessionId, Date.now() + sessionLifetimeMs);
  send(response, 303, "", {
    Location: nextPath,
    "Set-Cookie": `${sessionCookie}=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetimeMs / 1000}`,
  });
}

function serveFile(request, response, pathname) {
  const requestedPath = pathname === "/" || /^\/books\/[^/]+(?:\/[^/]+)?\/chapters\/\d+\/?$/.test(pathname)
    ? path.join(root, "index.html")
    : path.resolve(root, `.${pathname}`);

  if (!requestedPath.startsWith(`${root}${path.sep}`) && requestedPath !== path.join(root, "index.html")) {
    send(response, 403, "Forbidden");
    return;
  }

  fs.stat(requestedPath, (error, stats) => {
    if (error || !stats.isFile()) {
      send(response, 404, "Not found");
      return;
    }
    response.writeHead(200, {
      "Content-Type": contentTypes[path.extname(requestedPath)] || "application/octet-stream",
      "Content-Length": stats.size,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    if (request.method === "HEAD") response.end();
    else fs.createReadStream(requestedPath).pipe(response);
  });
}

const server = http.createServer(async (request, response) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  } catch {
    send(response, 400, "Invalid URL");
    return;
  }

  if (request.method === "POST" && pathname === "/login") {
    await handleLogin(request, response);
    return;
  }

  if (request.method === "POST" && pathname === "/logout") {
    sessions.delete(getSessionId(request));
    send(response, 303, "", {
      Location: "/",
      "Set-Cookie": `${sessionCookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
    });
    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    send(response, 405, "Method not allowed", { Allow: "GET, HEAD, POST" });
    return;
  }

  if (!isAuthenticated(request)) {
    const nextPath = pathname.startsWith("/books/") ? `${pathname}${new URL(request.url, "http://localhost").search}` : "/";
    send(response, 401, loginPage(nextPath), {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    return;
  }

  if (request.method === "GET" && pathname === "/api/config") {
    send(response, 200, JSON.stringify({ storage: "local" }), {
      "Content-Type": "application/json; charset=utf-8",
    });
    return;
  }

  serveFile(request, response, pathname);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Quietly is ready at http://127.0.0.1:${port}`);
});
