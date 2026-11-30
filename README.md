# Quietly

A personal, dark-mode ebook reader that adapts to desktop and phone screens. EPUB, plain-text, and Markdown books are imported into the browser's IndexedDB library and never uploaded to a server.

## Run locally

Requires Node.js 18 or newer. Set a password, then start the server from this folder:

```powershell
$env:QUIETLY_PASSWORD = "choose-a-long-password"
node server.js
```

On macOS or Linux, use `export QUIETLY_PASSWORD="choose-a-long-password"` before `node server.js`.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) and enter that password. There are no usernames or accounts. The server refuses to start if `QUIETLY_PASSWORD` is unset. Set `PORT` to use a different local port.

The password is checked by the local server, not just by the page, so reader pages and chapter links are gated too. Successful logins last up to 12 hours or until the server restarts; use **Lock reader** to end a session sooner. Login attempts are rate-limited.

The server listens on `127.0.0.1` only. Your books remain in browser storage and are not encrypted by the site password.

## Host on Cloudflare with cross-device books

The Cloudflare Worker uses a private R2 bucket for the original EPUB, TXT, or Markdown files, and small JSON manifests for the library and reading progress. Upload once from your desktop; the same password-protected library is available on your phone. The bucket is accessed only through the authenticated Worker API and should not be made public. R2 is object/blob storage; Discord attachment links are not a reliable or private library backend.

1. Install Node.js, then authenticate Wrangler with your Cloudflare account. In PowerShell, call `npx.cmd` to avoid the blocked `npx.ps1` script:

   ```powershell
   npx.cmd wrangler@latest login
   ```

2. Create the private storage bucket:

   ```powershell
   npx.cmd wrangler@latest r2 bucket create epubs
   ```

3. Deploy the Worker:

   ```powershell
   npx.cmd wrangler@latest deploy
   ```

4. Add the secrets in the Cloudflare dashboard:

   - Open **Workers & Pages**, select the `onlinereader` Worker (the `name` in `wrangler.jsonc`), then open **Settings**.
   - Under **Variables and Secrets**, choose **Add**.
   - Select **Secret** as the type. Set the variable name to `QUIETLY_PASSWORD` and the value to the password you want to use on the site.
   - Choose **Add variable** to add the second secret. Set its name to `SESSION_SECRET` and its value to a newly generated random string. Generate one with Node.js:

     ```sh
     node -p "require('node:crypto').randomBytes(32).toString('base64url')"
     ```

   - Choose **Deploy** to save both secrets and apply them to the Worker. Keep the generated `SESSION_SECRET` private too; it signs the login sessions. If you change it later, existing sessions are invalidated.

   The names must match exactly, including capitalization. Add them as **Secret**, not as plain-text variables. Cloudflare hides secret values after saving, so keep a copy somewhere secure if you may need it again.

   Also verify the Worker's **Settings → Bindings** has an R2 bucket binding named `BOOKS` pointing to your bucket (`epubs` in this project's `wrangler.jsonc`), a static assets binding named `ASSETS`, and a rate-limit binding named `LOGIN_LIMITER`. These are bindings, not secrets. Deploying with Wrangler reads their names from `wrangler.jsonc`; if configuring them in the dashboard, the binding variable names must match exactly.

   Alternatively, from the project folder, Wrangler can prompt for and deploy each secret:

   ```powershell
   npx.cmd wrangler@latest secret put QUIETLY_PASSWORD
   node -p "require('node:crypto').randomBytes(32).toString('base64url')"
   npx.cmd wrangler@latest secret put SESSION_SECRET
   ```

   Wrangler prompts for each secret; paste the generated random value for `SESSION_SECRET`. The Worker needs both secrets before it will serve the reader. If Wrangler reports that the rate-limit namespace ID `5271855` in `wrangler.jsonc` is already in use in your Cloudflare account, change it to another unused integer and deploy again.

The R2 bucket name in `wrangler.jsonc` is `epubs`. Keep the bucket private and do not enable its public `r2.dev` URL or attach a public custom domain. The Worker stores the uploaded source file and its manifest in R2; chapter text is extracted in the browser when a book is opened. Reading progress is synced to the manifest. Each upload is limited to 100 MB. Cloudflare R2 has usage-based storage and operation pricing; check your Cloudflare dashboard for current costs.

On Cloudflare, the password and signed 12-hour session protect the app and R2 API. Rate limiting is handled by the Worker's Cloudflare rate-limit binding. These site controls do not encrypt the R2 objects themselves; the site password is not encryption at rest.

If a correct password returns to the login page, the Worker now displays a diagnostic explaining that the session cookie was not verified. Allow cookies for the site in Safari and retry in a normal (non-Private) tab. If that message persists, redeploy after verifying the `SESSION_SECRET` is present on the same Worker serving the site.

## Chapter links

Each chapter has a URL in the form `/books/<book-id>/<book-title>/chapters/<chapter-number>`. Chapter links can be refreshed or bookmarked. In local mode, books and links are limited to that browser's IndexedDB. In Cloudflare mode, the same book IDs, chapter links, and reading progress are available across devices using the same site password.

EPUB files are read locally in the browser. The browser needs support for the `deflate-raw` decompression stream to read compressed EPUB chapters; current Chrome, Edge, and Firefox versions support this.
