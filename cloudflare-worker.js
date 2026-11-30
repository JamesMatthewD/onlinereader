const SESSION_COOKIE = "quietly_session";
const SESSION_SECONDS = 12 * 60 * 60;
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const ALLOWED_FORMATS = new Set(["EPUB", "TXT", "MD", "MARKDOWN"]);

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...headers,
    },
  });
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
  const next = escapeHtml(nextPath);
  const error = message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : "";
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
        <input type="hidden" name="next" value="${next}">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
        ${error}
        <button type="submit">Unlock your library</button>
      </form>
    </main>
  </body>
</html>`;
}

function safeNextPath(value) {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  try {
    const url = new URL(value, "https://quietly.invalid");
    if (url.origin !== "https://quietly.invalid" || url.pathname === "/login" || url.pathname === "/logout") return "/";
    return `${url.pathname}${url.search}`;
  } catch {
    return "/";
  }
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

function constantTimeEqual(left, right) {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index % left.length] || 0) ^ (right[index % right.length] || 0);
  }
  return difference === 0;
}

function sessionCookieValue(request) {
  const cookieHeader = request.headers.get("Cookie") || "";
  for (const cookie of cookieHeader.split(";")) {
    const [name, ...parts] = cookie.trim().split("=");
    if (name === SESSION_COOKIE) return parts.join("=");
  }
  return "";
}

async function hasValidSession(request, env) {
  const token = sessionCookieValue(request);
  const parts = token.split(".");
  if (parts.length !== 3 || !/^\d+$/.test(parts[0])) return false;
  if (Number(parts[0]) <= Math.floor(Date.now() / 1000)) return false;
  try {
    const expected = await sign(`${parts[0]}.${parts[1]}`, env.SESSION_SECRET);
    return constantTimeEqual(expected, base64UrlDecode(parts[2]));
  } catch {
    return false;
  }
}

function sameOrigin(request) {
  return request.headers.get("Origin") === new URL(request.url).origin;
}

async function login(request, env) {
  if (!sameOrigin(request)) return jsonResponse({ error: "Invalid request origin." }, 403);
  const rateLimit = await env.LOGIN_LIMITER.limit({
    key: request.headers.get("CF-Connecting-IP") || "unknown",
  });
  if (!rateLimit.success) {
    return new Response(loginPage("/", "Too many password attempts. Wait a minute before trying again."), {
      status: 429,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Retry-After": "60",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  }
  if (!(request.headers.get("Content-Type") || "").startsWith("application/x-www-form-urlencoded")) {
    return jsonResponse({ error: "Unsupported form type." }, 415);
  }
  const body = await request.text();
  if (body.length > 4096) return jsonResponse({ error: "The submitted form is too large." }, 413);
  const form = new URLSearchParams(body);
  const submittedPassword = form.get("password") || "";
  const submitted = await sign(`quietly-password-check:${submittedPassword}`, env.SESSION_SECRET);
  const configured = await sign(`quietly-password-check:${env.QUIETLY_PASSWORD}`, env.SESSION_SECRET);
  const valid = constantTimeEqual(submitted, configured);
  if (!valid) {
    return new Response(loginPage(safeNextPath(form.get("next")), "That password didn’t match. Please try again."), {
      status: 401,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  }
  const expiry = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = `${expiry}.${base64UrlEncode(crypto.getRandomValues(new Uint8Array(24)))}`;
  const signature = base64UrlEncode(await sign(payload, env.SESSION_SECRET));
  const destination = new URL(safeNextPath(form.get("next")), request.url);
  destination.searchParams.set("__quietly_login", "1");
  return new Response(null, {
    status: 303,
    headers: {
      Location: destination.toString(),
      "Set-Cookie": `${SESSION_COOKIE}=${payload}.${signature}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`,
      "Cache-Control": "no-store",
    },
  });
}

function safeFilename(value, format) {
  const filename = typeof value === "string" ? value.split(/[\\/]/).pop() : "";
  const sanitized = (filename || `book.${format.toLowerCase()}`).replace(/[\u0000-\u001f\u007f"]/g, "_").slice(0, 180);
  return sanitized || `book.${format.toLowerCase()}`;
}

function validId(id) {
  return /^[a-f0-9-]{36}$/i.test(id);
}

function normalizedManifest(value) {
  if (!value || typeof value !== "object" || !validId(value.id)) throw new Error("Invalid book metadata.");
  const format = String(value.format || "").toUpperCase();
  if (!ALLOWED_FORMATS.has(format)) throw new Error("Unsupported book format.");
  return {
    id: value.id,
    title: typeof value.title === "string" ? value.title.trim().slice(0, 240) : "Untitled",
    author: typeof value.author === "string" ? value.author.trim().slice(0, 240) : "Unknown author",
    currentChapter: Number.isInteger(value.currentChapter) && value.currentChapter >= 0 ? value.currentChapter : 0,
    progress: Number.isFinite(value.progress) ? Math.max(0, Math.min(100, Math.round(value.progress))) : 0,
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now(),
    palette: Number.isInteger(value.palette) ? Math.abs(value.palette % 7) : 0,
    initials: typeof value.initials === "string" ? value.initials.slice(0, 2) : "B",
    format,
    filename: safeFilename(value.filename, format),
  };
}

async function readManifest(bucket, id) {
  const object = await bucket.get(`books/${id}.json`);
  if (!object) return null;
  return object.json();
}

async function handleApi(request, env, pathname) {
  if (request.method === "GET" && pathname === "/api/config") {
    return jsonResponse({ storage: "cloud" });
  }

  if (request.method === "GET" && pathname === "/api/books") {
    const books = [];
    let cursor;
    do {
      const page = await env.BOOKS.list({ prefix: "books/", cursor, limit: 1000 });
      for (const object of page.objects) {
        if (!object.key.endsWith(".json")) continue;
        const manifest = await env.BOOKS.get(object.key);
        if (manifest) books.push(await manifest.json());
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    books.sort((left, right) => right.updatedAt - left.updatedAt);
    return jsonResponse(books);
  }

  if (request.method === "POST" && pathname === "/api/books") {
    if (!sameOrigin(request)) return jsonResponse({ error: "Invalid request origin." }, 403);
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return jsonResponse({ error: "Choose a book file to upload." }, 400);
    if (file.size === 0 || file.size > MAX_FILE_SIZE) return jsonResponse({ error: "Book files must be between 1 byte and 100 MB." }, 413);
    let metadata;
    try {
      metadata = normalizedManifest(JSON.parse(String(form.get("metadata") || "")));
    } catch (error) {
      return jsonResponse({ error: error.message || "Invalid book metadata." }, 400);
    }
    const extension = metadata.filename.split(".").pop().toLowerCase();
    const validExtension = metadata.format === "MARKDOWN"
      ? ["md", "markdown"].includes(extension)
      : extension === metadata.format.toLowerCase();
    if (!validExtension) {
      return jsonResponse({ error: "The filename does not match the book format." }, 400);
    }
    if (await env.BOOKS.head(`books/${metadata.id}.json`)) return jsonResponse({ error: "This book is already in your library." }, 409);

    const mediaTypes = {
      EPUB: "application/epub+zip",
      TXT: "text/plain; charset=utf-8",
      MD: "text/markdown; charset=utf-8",
      MARKDOWN: "text/markdown; charset=utf-8",
    };
    const fileKey = `books/${metadata.id}.file`;
    const manifestKey = `books/${metadata.id}.json`;
    try {
      await env.BOOKS.put(fileKey, file, {
        httpMetadata: { contentType: mediaTypes[metadata.format] },
        customMetadata: { filename: metadata.filename },
      });
      await env.BOOKS.put(manifestKey, JSON.stringify(metadata), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
    } catch (error) {
      await env.BOOKS.delete(fileKey);
      throw error;
    }
    return jsonResponse(metadata, 201);
  }

  const match = pathname.match(/^\/api\/books\/([a-f0-9-]{36})(?:\/(file))?$/i);
  if (!match) return jsonResponse({ error: "Not found." }, 404);
  const [, id, fileRoute] = match;
  if (!validId(id)) return jsonResponse({ error: "Not found." }, 404);

  if (request.method === "GET" && fileRoute === "file") {
    const manifest = await readManifest(env.BOOKS, id);
    if (!manifest) return jsonResponse({ error: "Book not found." }, 404);
    const object = await env.BOOKS.get(`books/${id}.file`);
    if (!object) return jsonResponse({ error: "Book file not found." }, 404);
    return new Response(object.body, {
      headers: {
        "Content-Type": object.httpMetadata?.contentType || "application/octet-stream",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": String(object.size),
      },
    });
  }

  if (request.method === "PATCH" && !fileRoute) {
    if (!sameOrigin(request)) return jsonResponse({ error: "Invalid request origin." }, 403);
    const manifest = await readManifest(env.BOOKS, id);
    if (!manifest) return jsonResponse({ error: "Book not found." }, 404);
    let progress;
    try {
      progress = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid progress update." }, 400);
    }
    if (!Number.isInteger(progress.currentChapter) || progress.currentChapter < 0 || progress.currentChapter > 100000) {
      return jsonResponse({ error: "Invalid chapter position." }, 400);
    }
    manifest.currentChapter = progress.currentChapter;
    manifest.progress = Number.isFinite(progress.progress) ? Math.max(0, Math.min(100, Math.round(progress.progress))) : manifest.progress;
    manifest.updatedAt = Number.isFinite(progress.updatedAt) ? progress.updatedAt : Date.now();
    await env.BOOKS.put(`books/${id}.json`, JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
    return jsonResponse(manifest);
  }

  if (request.method === "DELETE" && !fileRoute) {
    if (!sameOrigin(request)) return jsonResponse({ error: "Invalid request origin." }, 403);
    const manifest = await readManifest(env.BOOKS, id);
    if (!manifest) return jsonResponse({ error: "Book not found." }, 404);
    await env.BOOKS.delete([`books/${id}.json`, `books/${id}.file`]);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }

  return jsonResponse({ error: "Method not allowed." }, 405, { Allow: "GET, POST, PATCH, DELETE" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const missingConfiguration = [
      !env.QUIETLY_PASSWORD && "QUIETLY_PASSWORD secret",
      !env.SESSION_SECRET && "SESSION_SECRET secret",
      !env.BOOKS && "BOOKS R2 bucket binding",
      !env.ASSETS && "ASSETS static assets binding",
      !env.LOGIN_LIMITER && "LOGIN_LIMITER rate-limit binding",
    ].filter(Boolean);
    if (missingConfiguration.length) {
      console.error("Missing Cloudflare configuration:", missingConfiguration.join(", "));
      return jsonResponse({
        error: `Cloudflare is missing required configuration: ${missingConfiguration.join(", ")}.`,
      }, 500);
    }

    if (url.pathname === "/login" && request.method === "POST") return login(request, env);
    if (url.pathname === "/login" && request.method === "GET") {
      if (await hasValidSession(request, env)) {
        return new Response(null, { status: 303, headers: { Location: new URL("/", request.url).toString(), "Cache-Control": "no-store" } });
      }
      return new Response(loginPage("/"), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }
    if (url.pathname === "/logout" && request.method === "POST") {
      if (!sameOrigin(request)) return jsonResponse({ error: "Invalid request origin." }, 403);
      const authenticated = await hasValidSession(request, env);
      return new Response(null, {
        status: 303,
        headers: {
          Location: new URL("/", request.url).toString(),
          ...(authenticated ? { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` } : {}),
          "Cache-Control": "no-store",
        },
      });
    }

    if (!["GET", "HEAD", "POST", "PATCH", "DELETE"].includes(request.method)) {
      return jsonResponse({ error: "Method not allowed." }, 405, { Allow: "GET, HEAD, POST, PATCH, DELETE" });
    }
    const authenticated = await hasValidSession(request, env);
    if (!authenticated) {
      if (url.pathname.startsWith("/api/")) return jsonResponse({ error: "Authentication required." }, 401);
      const loginMessage = url.searchParams.has("__quietly_login")
        ? "Your password was accepted, but the sign-in session could not be verified. Your browser may have blocked the session cookie, or the Worker may have inconsistent SESSION_SECRET configuration."
        : "";
      const nextPath = url.pathname.startsWith("/books/")
        ? `${url.pathname}${url.searchParams.has("__quietly_login") ? "" : url.search}`
        : "/";
      return new Response(loginPage(nextPath, loginMessage), {
        status: 401,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }

    if (url.searchParams.has("__quietly_login")) {
      url.searchParams.delete("__quietly_login");
      return new Response(null, {
        status: 303,
        headers: {
          Location: `${url.pathname}${url.search}`,
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url.pathname);
      } catch (error) {
        console.error("Cloud library request failed:", error);
        return jsonResponse({ error: "The cloud library request failed. Please try again." }, 500);
      }
    }

    const asset = await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Frame-Options", "DENY");
    return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
  },
};
