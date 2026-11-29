const DB_NAME = "quietly-reader";
const DB_VERSION = 1;
const STORE_NAME = "books";
const PALETTE = [
  ["#515b4e", "#303a34"],
  ["#745a46", "#44382f"],
  ["#55566c", "#343849"],
  ["#725451", "#453434"],
  ["#536a7d", "#344757"],
  ["#4c6464", "#2d4142"],
  ["#725d70", "#433746"],
];
const ALLOWED_TAGS = new Set([
  "p", "div", "span", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "em", "i", "strong", "b", "u", "s", "br", "hr",
  "ul", "ol", "li", "pre", "code", "sub", "sup", "a", "table",
  "thead", "tbody", "tr", "th", "td",
]);
const ui = Object.fromEntries([
  "addBookButton", "shelfAddButton", "fileInput", "importModal", "modalClose",
  "modalChooseButton", "libraryView", "readerView", "bookGrid", "bookCount",
  "shelfCount", "statsBooks", "recentList", "searchInput", "breadcrumb",
  "menuButton", "sidebar", "toast", "chapterBookTitle", "chapterProgress",
  "chapterProgressLabel", "chapterList", "chapterKicker", "chapterNumber",
  "chapterTitle", "chapterBody", "chapterFooterLabel", "previousChapter",
  "nextChapter", "readerBackButton", "focusButton", "textSizeButton",
  "chapterSidebar", "privacyNote",
].map((id) => [id, document.getElementById(id)]));

let database;
let books = [];
let currentBook;
let currentChapterIndex = 0;
let toastTimer;
let textScale = 1;
let cloudMode = false;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
      store.createIndex("updatedAt", "updatedAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open your local library."));
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Your local library could not be updated."));
  });
}

function getAllBooks() {
  if (cloudMode) return apiRequest("/api/books").then((response) => response.json());
  const transaction = database.transaction(STORE_NAME, "readonly");
  return requestResult(transaction.objectStore(STORE_NAME).getAll());
}

function saveBook(book) {
  if (cloudMode) {
    return apiRequest(`/api/books/${encodeURIComponent(book.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        currentChapter: book.currentChapter,
        progress: book.progress,
        updatedAt: book.updatedAt,
      }),
    });
  }
  const transaction = database.transaction(STORE_NAME, "readwrite");
  return requestResult(transaction.objectStore(STORE_NAME).put(book));
}

function removeBook(id) {
  if (cloudMode) return apiRequest(`/api/books/${encodeURIComponent(id)}`, { method: "DELETE" });
  const transaction = database.transaction(STORE_NAME, "readwrite");
  return requestResult(transaction.objectStore(STORE_NAME).delete(id));
}

async function apiRequest(path, options = {}) {
  const response = await fetch(path, { credentials: "same-origin", ...options });
  if (response.status === 401) {
    window.location.assign("/");
    throw new Error("Your session expired. Enter your password again.");
  }
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    try {
      const body = await response.json();
      if (body.error) message = body.error;
    } catch {
      // The response may be plain text for server errors.
    }
    throw new Error(message);
  }
  return response;
}

async function uploadCloudBook(file, book) {
  const form = new FormData();
  form.append("file", file, file.name);
  form.append("metadata", JSON.stringify({
    id: book.id,
    title: book.title,
    author: book.author,
    currentChapter: book.currentChapter,
    progress: book.progress,
    updatedAt: book.updatedAt,
    palette: book.palette,
    initials: book.initials,
    format: book.format,
    filename: file.name,
  }));
  const response = await apiRequest("/api/books", { method: "POST", body: form });
  return response.json();
}

function makeId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "book";
}

function bookUrl(book, chapterIndex) {
  return `/books/${encodeURIComponent(book.id)}/${slugify(book.title)}/chapters/${chapterIndex + 1}`;
}

function routeFromLocation() {
  const match = window.location.pathname.match(/^\/books\/([^/]+)(?:\/[^/]+)?\/chapters\/(\d+)\/?$/);
  if (!match) return null;
  let id;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return { id, chapter: Math.max(0, Number(match[2]) - 1) };
}

function xmlDocument(text) {
  const documentNode = new DOMParser().parseFromString(text, "application/xml");
  if (documentNode.querySelector("parsererror")) throw new Error("This EPUB contains an unreadable XML file.");
  return documentNode;
}

function findByLocalName(root, name) {
  return Array.from(root.getElementsByTagName("*")).find((element) => element.localName === name);
}

function getAttributeByLocalName(element, name) {
  const attribute = Array.from(element.attributes || []).find((item) => item.localName === name);
  return attribute?.value || "";
}

function safeChapterHtml(source) {
  const parsed = new DOMParser().parseFromString(source, "text/html");
  for (const element of parsed.querySelectorAll("script,style,noscript,template,iframe,object,embed,svg,math,video,audio,canvas,form")) {
    element.remove();
  }
  const chapterHeading = parsed.body.querySelector("h1,h2,h3");
  if (chapterHeading && chapterHeading.textContent.trim() === chapterTitleFromSource(source, "")) {
    chapterHeading.remove();
  }
  function cleanNode(node) {
    if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.nodeValue || "");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return Array.from(node.childNodes).map(cleanNode).join("");
    const children = Array.from(node.childNodes).map(cleanNode).join("");
    if (tag === "br" || tag === "hr") return `<${tag}>`;
    if (tag === "a") {
      const href = node.getAttribute("href") || "";
      const safeHref = /^(https?:|mailto:)/i.test(href) ? ` href="${escapeHtml(href)}" rel="noreferrer"` : "";
      return `<a${safeHref}>${children}</a>`;
    }
    return `<${tag}>${children}</${tag}>`;
  }
  const mainContent = parsed.body;
  const html = Array.from(mainContent.childNodes).map(cleanNode).join("");
  return html.trim() || "<p>This chapter is empty.</p>";
}

function chapterTitleFromSource(source, fallback) {
  const parsed = new DOMParser().parseFromString(source, "text/html");
  const heading = parsed.querySelector("h1, h2, h3, title");
  return heading?.textContent?.trim().slice(0, 160) || fallback;
}

function htmlToPlainText(html) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  return (parsed.body.textContent || "").replace(/\s+/g, " ").trim();
}

function markdownToHtml(markdown) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const output = [];
  let paragraph = [];
  let listType = "";
  const inline = (text) => escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
  const flushParagraph = () => {
    if (paragraph.length) output.push(`<p>${inline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (listType) output.push(`</${listType}>`);
    listType = "";
  };

  for (const line of lines) {
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    const listItem = line.match(/^\s*([-*+]|\d+\.)\s+(.+)$/);
    if (heading) {
      flushParagraph(); closeList();
      const level = Math.min(heading[1].length, 4);
      output.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (listItem) {
      flushParagraph();
      const nextType = /^\s*\d+\./.test(line) ? "ol" : "ul";
      if (listType !== nextType) { closeList(); listType = nextType; output.push(`<${listType}>`); }
      output.push(`<li>${inline(listItem[2])}</li>`);
    } else if (/^\s*>\s?/.test(line)) {
      flushParagraph(); closeList();
      output.push(`<blockquote><p>${inline(line.replace(/^\s*>\s?/, ""))}</p></blockquote>`);
    } else if (/^\s*([-*_]\s*){3,}$/.test(line)) {
      flushParagraph(); closeList(); output.push("<hr>");
    } else if (line.trim()) {
      closeList(); paragraph.push(line.trim());
    } else {
      flushParagraph(); closeList();
    }
  }
  flushParagraph(); closeList();
  return output.join("") || "<p>This chapter is empty.</p>";
}

function textChapters(text) {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  const sections = normalized.split(/\n\s*\n\s*\n+/).map((part) => part.trim()).filter(Boolean);
  const grouped = sections.length ? sections : [normalized];
  return grouped.map((content, index) => {
    const firstLine = content.split("\n")[0].trim();
    const heading = firstLine.match(/^(?:chapter\s+[0-9ivxlcdm]+[.: -]*|#{1,6}\s+)(.*)$/i);
    const title = heading?.[1]?.trim() || (grouped.length === 1 ? "Full text" : `Chapter ${index + 1}`);
    const body = heading ? content.slice(content.indexOf("\n") + 1).trim() : content;
    const html = body.split(/\n\s*\n/).map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`).join("");
    return { title, html: html || "<p>This chapter is empty.</p>", plainText: body };
  });
}

async function extractEpub(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset) => view.getUint16(offset, true);
  const u32 = (offset) => view.getUint32(offset, true);
  let endOffset = -1;
  const searchStart = Math.max(0, bytes.length - 65557);
  for (let offset = bytes.length - 22; offset >= searchStart; offset -= 1) {
    if (u32(offset) === 0x06054b50) { endOffset = offset; break; }
  }
  if (endOffset < 0) throw new Error("This file is not a valid EPUB archive.");

  const entryCount = u16(endOffset + 10);
  const centralOffset = u32(endOffset + 16);
  const entries = new Map();
  let cursor = centralOffset;
  const decoder = new TextDecoder("utf-8");
  for (let index = 0; index < entryCount; index += 1) {
    if (u32(cursor) !== 0x02014b50) throw new Error("This EPUB has a malformed file directory.");
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    const compressedSize = u32(cursor + 20);
    const filenameLength = u16(cursor + 28);
    const extraLength = u16(cursor + 30);
    const commentLength = u16(cursor + 32);
    const localOffset = u32(cursor + 42);
    const filename = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + filenameLength)).replace(/\\/g, "/");
    entries.set(filename, { flags, method, compressedSize, localOffset });
    cursor += 46 + filenameLength + extraLength + commentLength;
  }

  const getEntry = async (path) => {
    const entry = entries.get(path);
    if (!entry) throw new Error(`The EPUB is missing a required file: ${path}`);
    if (entry.flags & 1) throw new Error("This EPUB uses encryption that cannot be read in the browser.");
    const local = entry.localOffset;
    if (u32(local) !== 0x04034b50) throw new Error(`The EPUB file "${path}" is malformed.`);
    const nameLength = u16(local + 26);
    const extraLength = u16(local + 28);
    const start = local + 30 + nameLength + extraLength;
    const compressed = bytes.subarray(start, start + entry.compressedSize);
    let data;
    if (entry.method === 0) data = compressed;
    else if (entry.method === 8 && typeof DecompressionStream !== "undefined") {
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      data = new Uint8Array(await new Response(stream).arrayBuffer());
    } else {
      throw new Error("This browser cannot decompress this EPUB. Try a current version of Chrome, Edge, or Firefox.");
    }
    return decoder.decode(data);
  };

  const container = xmlDocument(await getEntry("META-INF/container.xml"));
  const rootfile = findByLocalName(container, "rootfile");
  const packagePath = rootfile && getAttributeByLocalName(rootfile, "full-path");
  if (!packagePath) throw new Error("The EPUB does not identify a package document.");
  const packageDocument = xmlDocument(await getEntry(packagePath));
  const manifest = new Map();
  for (const item of Array.from(packageDocument.getElementsByTagName("*")).filter((element) => element.localName === "item")) {
    const id = getAttributeByLocalName(item, "id");
    const href = getAttributeByLocalName(item, "href");
    const mediaType = getAttributeByLocalName(item, "media-type");
    if (id && href && (!mediaType || /html|xhtml/i.test(mediaType))) manifest.set(id, href);
  }
  const spine = Array.from(packageDocument.getElementsByTagName("*")).filter((element) => element.localName === "itemref");
  const baseDirectory = packagePath.includes("/") ? packagePath.slice(0, packagePath.lastIndexOf("/") + 1) : "";
  const chapters = [];
  for (const item of spine) {
    const href = manifest.get(getAttributeByLocalName(item, "idref"));
    if (!href) continue;
    const path = new URL(href, `https://epub.local/${baseDirectory}`).pathname.slice(1);
    const source = await getEntry(decodeURIComponent(path));
    const title = chapterTitleFromSource(source, `Chapter ${chapters.length + 1}`);
    const html = safeChapterHtml(source);
    chapters.push({ title, html, plainText: htmlToPlainText(html) });
  }
  if (!chapters.length) throw new Error("No readable chapters were found in this EPUB.");
  const metadataTitle = findByLocalName(packageDocument, "title")?.textContent?.trim();
  const metadataAuthor = findByLocalName(packageDocument, "creator")?.textContent?.trim();
  return { chapters, title: metadataTitle || file.name.replace(/\.epub$/i, ""), author: metadataAuthor || "Unknown author" };
}

async function parseBookFile(file) {
  const extension = file.name.split(".").pop().toLowerCase();
  if (!["epub", "txt", "md", "markdown"].includes(extension)) throw new Error("Choose an EPUB, TXT, or Markdown file.");
  if (file.size > 100 * 1024 * 1024) throw new Error("This file is over 100 MB. Try a smaller ebook.");
  let parsed;
  if (extension === "epub") parsed = await extractEpub(file);
  else {
    const text = await file.text();
    const chapters = extension === "txt" ? textChapters(text) : [{
      title: file.name.replace(/\.(md|markdown)$/i, ""),
      html: markdownToHtml(text),
      plainText: text,
    }];
    parsed = { chapters, title: file.name.replace(/\.(txt|md|markdown)$/i, ""), author: "Unknown author" };
  }
  return { ...parsed, format: extension.toUpperCase(), filename: file.name };
}

async function importFile(file) {
  const parsed = await parseBookFile(file);
  const book = {
    id: makeId(),
    title: parsed.title || file.name.replace(/\.[^.]+$/, ""),
    author: parsed.author || "Unknown author",
    chapters: parsed.chapters,
    currentChapter: 0,
    progress: 0,
    updatedAt: Date.now(),
    palette: Math.floor(Math.random() * PALETTE.length),
    initials: (parsed.title || file.name).trim().slice(0, 1).toUpperCase(),
    format: parsed.format,
    filename: parsed.filename,
  };
  if (cloudMode) await uploadCloudBook(file, book);
  else await saveBook(book);
  books.unshift(book);
  renderLibrary();
  closeImportDialog();
  await openBook(book, 0);
  showToast(`“${book.title}” is ready on your shelf.`);
}

async function ensureBookLoaded(book) {
  if (Array.isArray(book.chapters)) return;
  if (!cloudMode) throw new Error("This book is not available in the local library.");
  showToast(`Opening “${book.title}”…`);
  const response = await apiRequest(`/api/books/${encodeURIComponent(book.id)}/file`);
  const blob = await response.blob();
  const filename = book.filename || `${book.title}.${String(book.format || "epub").toLowerCase()}`;
  const file = new File([blob], filename, { type: blob.type });
  const parsed = await parseBookFile(file);
  book.chapters = parsed.chapters;
  book.title = book.title || parsed.title;
  book.author = book.author || parsed.author;
}

function coverBackground(book) {
  const palette = PALETTE[book.palette % PALETTE.length] || PALETTE[0];
  return `linear-gradient(145deg, ${palette[0]}, ${palette[1]})`;
}

function renderRecentBooks() {
  const recent = [...books].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4);
  ui.recentList.replaceChildren();
  if (!recent.length) {
    const empty = document.createElement("div");
    empty.className = "recent-empty";
    empty.textContent = "Your next favorite goes here.";
    ui.recentList.append(empty);
    return;
  }
  for (const book of recent) {
    const button = document.createElement("button");
    button.className = "recent-book";
    button.type = "button";
    button.addEventListener("click", () => openBook(book, book.currentChapter || 0));
    const cover = document.createElement("span");
    cover.className = "recent-book-cover";
    cover.style.background = coverBackground(book);
    cover.textContent = book.initials;
    const title = document.createElement("span");
    title.className = "recent-book-title";
    title.textContent = book.title;
    button.append(cover, title);
    ui.recentList.append(button);
  }
}

function makeBookCard(book) {
  const card = document.createElement("article");
  card.className = "book-card";
  card.tabIndex = 0;
  card.setAttribute("aria-label", `Open ${book.title}`);
  card.addEventListener("click", () => openBook(book, book.currentChapter || 0));
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openBook(book, book.currentChapter || 0); }
  });
  const cover = document.createElement("div");
  cover.className = "book-cover";
  cover.style.background = `linear-gradient(145deg, ${PALETTE[book.palette % PALETTE.length][0]}, ${PALETTE[book.palette % PALETTE.length][1]})`;
  const kicker = document.createElement("span");
  kicker.className = "cover-kicker";
  kicker.textContent = book.format || "PERSONAL EDITION";
  const decoration = document.createElement("span");
  decoration.className = "cover-decoration";
  decoration.setAttribute("aria-hidden", "true");
  const title = document.createElement("span");
  title.className = "cover-title";
  title.textContent = book.title;
  const author = document.createElement("span");
  author.className = "cover-author";
  author.textContent = book.author || "Unknown author";
  cover.append(kicker, decoration, title, author);
  const info = document.createElement("div");
  info.className = "book-info";
  const copy = document.createElement("div");
  copy.className = "book-info-copy";
  const infoTitle = document.createElement("h3");
  infoTitle.textContent = book.title;
  const infoAuthor = document.createElement("p");
  infoAuthor.textContent = book.author || "Unknown author";
  copy.append(infoTitle, infoAuthor);
  const more = document.createElement("button");
  more.className = "icon-button book-more";
  more.type = "button";
  more.setAttribute("aria-label", `Remove ${book.title} from your library`);
  more.title = "Remove from library";
  more.textContent = "⋯";
  more.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (!window.confirm(`Remove “${book.title}” from this device?`)) return;
    try {
      await removeBook(book.id);
      books = books.filter((entry) => entry.id !== book.id);
      renderLibrary();
      if (currentBook?.id === book.id) goHome();
      showToast("Book removed from your device.");
    } catch (error) {
      showToast(error.message || "Could not remove this book.");
    }
  });
  info.append(copy, more);
  const progress = document.createElement("div");
  progress.className = "book-progress";
  const progressBar = document.createElement("span");
  progressBar.style.width = `${Math.max(0, Math.min(100, book.progress || 0))}%`;
  progress.append(progressBar);
  card.append(cover, info, progress);
  return card;
}

function renderLibrary(query = "") {
  const privacyCopy = ui.privacyNote.querySelector("span:last-child");
  privacyCopy.textContent = cloudMode
    ? "Books are saved to your private cloud library."
    : "Stored only on this device.";
  const filtered = books.filter((book) => `${book.title} ${book.author}`.toLowerCase().includes(query.trim().toLowerCase()));
  ui.bookGrid.replaceChildren();
  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const illustration = document.createElement("div");
    illustration.className = "empty-illustration";
    for (let index = 0; index < 3; index += 1) illustration.append(document.createElement("span"));
    const title = document.createElement("h3");
    title.textContent = query ? "Nothing on this shelf." : "Your shelf is waiting.";
    const message = document.createElement("p");
    message.textContent = query
      ? "Try another title or author."
      : cloudMode
        ? "Add a book once and it will be waiting for you on your other devices."
        : "Every good reading nook starts somewhere. Bring a book along and make yourself at home.";
    empty.append(illustration, title, message);
    if (!query) {
      const button = document.createElement("button");
      button.className = "button button-primary";
      button.type = "button";
      button.textContent = "Add your first book";
      button.addEventListener("click", openImportDialog);
      empty.append(button);
    }
    ui.bookGrid.append(empty);
  } else {
    for (const book of filtered) ui.bookGrid.append(makeBookCard(book));
  }
  const count = String(books.length);
  ui.bookCount.textContent = count;
  ui.shelfCount.textContent = count;
  document.getElementById("statsBooks").textContent = count;
  renderRecentBooks();
}

function renderChapter(book, index) {
  const chapter = book.chapters[index];
  currentChapterIndex = index;
  book.currentChapter = index;
  book.progress = Math.round(((index + 1) / book.chapters.length) * 100);
  book.updatedAt = Date.now();
  ui.chapterBookTitle.textContent = book.title;
  ui.chapterProgress.style.width = `${book.progress}%`;
  ui.chapterProgressLabel.textContent = `${book.progress}% through the book`;
  ui.chapterKicker.textContent = `${book.title}  ·  ${book.author}`;
  ui.chapterNumber.textContent = book.chapters.length === 1 ? book.format || "READING" : `CHAPTER ${String(index + 1).padStart(2, "0")}`;
  ui.chapterTitle.textContent = chapter.title;
  ui.chapterBody.innerHTML = chapter.html;
  ui.chapterBody.style.fontSize = `${17 * textScale}px`;
  ui.chapterFooterLabel.textContent = `${index + 1} of ${book.chapters.length}`;
  ui.previousChapter.disabled = index === 0;
  ui.nextChapter.disabled = index === book.chapters.length - 1;
  ui.chapterList.replaceChildren();
  book.chapters.forEach((entry, chapterIndex) => {
    const link = document.createElement("button");
    link.className = `chapter-link${chapterIndex === index ? " active" : ""}`;
    link.type = "button";
    link.textContent = entry.title;
    link.title = entry.title;
    link.setAttribute("aria-current", chapterIndex === index ? "page" : "false");
    link.addEventListener("click", () => navigateToChapter(chapterIndex));
    ui.chapterList.append(link);
  });
  ui.breadcrumb.replaceChildren();
  const shelfLink = document.createElement("span");
  shelfLink.textContent = "My library";
  shelfLink.tabIndex = 0;
  shelfLink.style.cursor = "pointer";
  shelfLink.addEventListener("click", goHome);
  const bookCrumb = document.createElement("span");
  bookCrumb.textContent = book.title;
  const chapterCrumb = document.createElement("span");
  chapterCrumb.textContent = chapter.title;
  ui.breadcrumb.append(shelfLink, bookCrumb, chapterCrumb);
}

function navigateToChapter(index) {
  if (!currentBook || index < 0 || index >= currentBook.chapters.length) return;
  history.pushState({ bookId: currentBook.id, chapter: index }, "", bookUrl(currentBook, index));
  renderChapter(currentBook, index);
  ui.chapterBody.scrollIntoView({ block: "start", behavior: "smooth" });
  if (window.innerWidth <= 760) ui.chapterSidebar.classList.remove("mobile-toc-open");
  saveBook(currentBook).then(renderRecentBooks).catch((error) => showToast(error.message));
}

async function openBook(book, chapterIndex = 0) {
  try {
    await ensureBookLoaded(book);
  } catch (error) {
    showToast(error.message || "Could not open this book.");
    return;
  }
  currentBook = book;
  const safeIndex = Math.max(0, Math.min(chapterIndex, book.chapters.length - 1));
  ui.libraryView.classList.add("hidden");
  ui.readerView.classList.remove("hidden");
  document.body.classList.remove("focus-mode");
  ui.sidebar.classList.remove("mobile-open");
  if (window.location.pathname !== bookUrl(book, safeIndex)) {
    history.pushState({ bookId: book.id, chapter: safeIndex }, "", bookUrl(book, safeIndex));
  }
  renderChapter(book, safeIndex);
  window.scrollTo(0, 0);
  try {
    await saveBook(book);
    renderRecentBooks();
  } catch (error) {
    showToast(error.message || "Your reading progress could not be saved.");
  }
}

function goHome() {
  currentBook = undefined;
  history.pushState({}, "", "/");
  ui.libraryView.classList.remove("hidden");
  ui.readerView.classList.add("hidden");
  ui.breadcrumb.innerHTML = "<span>My library</span>";
  ui.sidebar.classList.remove("mobile-open");
  renderLibrary(ui.searchInput.value);
}

async function showRoute(route) {
  if (!route) {
    currentBook = undefined;
    ui.libraryView.classList.remove("hidden");
    ui.readerView.classList.add("hidden");
    ui.breadcrumb.innerHTML = "<span>My library</span>";
    return;
  }
  const book = books.find((item) => item.id === route.id);
  if (!book) {
    history.replaceState({}, "", "/");
    currentBook = undefined;
    ui.libraryView.classList.remove("hidden");
    ui.readerView.classList.add("hidden");
    ui.breadcrumb.innerHTML = "<span>My library</span>";
    showToast(cloudMode
      ? "This book is not in your cloud library."
      : "This book is not in this browser’s local library.");
    return;
  }
  await openBook(book, route.chapter);
}

function openImportDialog() {
  ui.importModal.classList.remove("hidden");
}

function closeImportDialog() {
  ui.importModal.classList.add("hidden");
}

function showToast(message) {
  ui.toast.textContent = message;
  ui.toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove("visible"), 3500);
}

function bindEvents() {
  ui.addBookButton.addEventListener("click", openImportDialog);
  document.getElementById("shelfAddButton").addEventListener("click", openImportDialog);
  ui.modalClose.addEventListener("click", closeImportDialog);
  ui.modalChooseButton.addEventListener("click", () => ui.fileInput.click());
  ui.importModal.addEventListener("click", (event) => { if (event.target === ui.importModal) closeImportDialog(); });
  ui.fileInput.addEventListener("change", async () => {
    const [file] = ui.fileInput.files || [];
    if (!file) return;
    closeImportDialog();
    showToast(cloudMode ? `Uploading “${file.name}”…` : `Adding “${file.name}”…`);
    try {
      await importFile(file);
    } catch (error) {
      showToast(error.message || "Could not open this book.");
    } finally {
      ui.fileInput.value = "";
    }
  });
  ui.searchInput.addEventListener("input", () => renderLibrary(ui.searchInput.value));
  ui.menuButton.addEventListener("click", () => ui.sidebar.classList.toggle("mobile-open"));
  document.addEventListener("click", (event) => {
    if (window.innerWidth <= 760
      && ui.sidebar.classList.contains("mobile-open")
      && !ui.sidebar.contains(event.target)
      && !ui.menuButton.contains(event.target)) {
      ui.sidebar.classList.remove("mobile-open");
    }
  });
  ui.sidebar.addEventListener("click", (event) => {
    if (event.target === ui.sidebar && window.innerWidth <= 760) ui.sidebar.classList.remove("mobile-open");
  });
  ui.readerBackButton.addEventListener("click", goHome);
  ui.previousChapter.addEventListener("click", () => navigateToChapter(currentChapterIndex - 1));
  ui.nextChapter.addEventListener("click", () => navigateToChapter(currentChapterIndex + 1));
  ui.focusButton.addEventListener("click", () => document.body.classList.toggle("focus-mode"));
  ui.textSizeButton.addEventListener("click", () => {
    textScale = textScale >= 1.35 ? 0.9 : Math.round((textScale + 0.15) * 100) / 100;
    ui.chapterBody.style.fontSize = `${17 * textScale}px`;
    ui.textSizeButton.setAttribute("aria-label", `Reading text size: ${Math.round(textScale * 100)} percent`);
  });
  ui.chapterSidebar.addEventListener("click", (event) => {
    if (window.innerWidth <= 760 && !event.target.closest(".chapter-link")) {
      ui.chapterSidebar.classList.toggle("mobile-toc-open");
    }
  });
  window.addEventListener("popstate", () => {
    showRoute(routeFromLocation()).catch((error) => showToast(error.message));
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeImportDialog();
      ui.sidebar.classList.remove("mobile-open");
      return;
    }
    if (event.key === "/" && !["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) {
      event.preventDefault();
      ui.searchInput.focus();
    }
  });
}

async function start() {
  bindEvents();
  try {
    const configResponse = await fetch("/api/config", { credentials: "same-origin" });
    if (!configResponse.ok) throw new Error(`Could not load reader settings (${configResponse.status}).`);
    const config = await configResponse.json();
    cloudMode = config.storage === "cloud";
    if (cloudMode) {
      document.getElementById("importDescription").textContent =
        "Choose an EPUB, plain text, or Markdown file. Your original book is stored in your private cloud library and available on your other devices.";
    } else {
      database = await openDatabase();
    }
    books = (await getAllBooks()).sort((a, b) => b.updatedAt - a.updatedAt);
    renderLibrary();
    await showRoute(routeFromLocation());
  } catch (error) {
    renderLibrary();
    showToast(error.message || "Your browser could not open the local library.");
  }
}

start();
