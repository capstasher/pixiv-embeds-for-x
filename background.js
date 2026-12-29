/*
 * Pixiv Embeds for X: background script (a service worker in Chrome, an
 * event page in Firefox; the same file runs as both).
 *
 * - Looks up pixiv works (title, artist, rating, page URLs) via pixiv's web API.
 * - Downloads the images. i.pximg.net refuses requests without a pixiv Referer,
 *   and x.com's Content-Security-Policy blocks it as an <img> source anyway, so
 *   the worker fetches the bytes (with a Referer rule scoped to this
 *   extension's own requests) and hands them to the content script, which
 *   shows them as blob: URLs (allowed by x.com's CSP).
 * - Owns the "Open on Pixiv" right-click menu item.
 */
'use strict';

// Firefox's promise-based `browser`, or Chrome's `chrome` (also promise-based in MV3).
const ext = typeof browser === 'object' && browser && browser.runtime ? browser : chrome;

const PIXIV = 'https://www.pixiv.net';
const MENU_ID = 'pxe-open-post';
const X_PAGES = [
  'https://x.com/*',
  'https://twitter.com/*',
  'https://mobile.x.com/*',
  'https://mobile.twitter.com/*',
  'https://pro.x.com/*',
];

const POST_TTL = 6 * 60 * 60 * 1000; // 6 h
const MISSING_TTL = 10 * 60 * 1000; // deleted / nonexistent works
const ERROR_TTL = 60 * 1000; // network hiccups, rate limits, ...

/* ------------------------------------------------------------------ */
/* Referer rule: only requests that don't come from a tab (that is,    */
/* this worker's own fetches), so browsing pixiv or other sites is     */
/* untouched.                                                          */
/* ------------------------------------------------------------------ */

const TAB_ID_NONE = ext.tabs && ext.tabs.TAB_ID_NONE != null ? ext.tabs.TAB_ID_NONE : -1;

const RULES = [
  {
    id: 1,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'referer', operation: 'set', value: `${PIXIV}/` }],
    },
    condition: { requestDomains: ['pximg.net', 'pixiv.net'], tabIds: [TAB_ID_NONE] },
  },
];

const rulesReady = ext.declarativeNetRequest
  .updateSessionRules({ removeRuleIds: RULES.map((r) => r.id), addRules: RULES })
  .catch((e) => console.warn('[pixiv-embeds] could not install Referer rule', e));

/* ------------------------------------------------------------------ */
/* pixiv API                                                          */
/* ------------------------------------------------------------------ */

class PixivError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

async function fetchJson(url) {
  let res;
  try {
    // credentials: if you're logged in to pixiv you see what pixiv shows you
    // (e.g. R-18 works when your pixiv account allows them).
    res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
  } catch (e) {
    throw new PixivError('network', String(e));
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok || !json || json.error) {
    const code =
      res.status === 404 ? 'not-found' : res.status === 401 || res.status === 403 ? 'unavailable' : res.status === 429 ? 'rate-limited' : json && json.error ? 'unavailable' : 'error';
    throw new PixivError(code, (json && json.message) || `HTTP ${res.status}`);
  }
  return json.body;
}

async function fetchPost(id) {
  await rulesReady;
  const body = await fetchJson(`${PIXIV}/ajax/illust/${id}`);
  const pageCount = Number(body.pageCount) || 1;

  let pages;
  if (pageCount > 1) {
    const list = await fetchJson(`${PIXIV}/ajax/illust/${id}/pages`);
    pages = (Array.isArray(list) ? list : []).map((p, i) => ({
      n: i + 1, // pixiv's own image number, kept even if a page is dropped below
      w: Number(p.width),
      h: Number(p.height),
      thumb: p.urls && p.urls.thumb_mini,
      small: p.urls && p.urls.small,
      regular: p.urls && p.urls.regular,
      original: p.urls && p.urls.original,
    }));
  } else {
    const u = body.urls || {};
    pages = [{ n: 1, w: Number(body.width), h: Number(body.height), thumb: u.thumb, small: u.small, regular: u.regular, original: u.original }];
  }
  pages = pages.filter((p) => p.regular && p.w > 0 && p.h > 0);
  if (!pages.length) throw new PixivError('unavailable', 'no viewable pages (login required?)');

  return {
    id: String(id),
    title: String(body.illustTitle || body.title || ''),
    userId: String(body.userId || ''),
    userName: String(body.userName || ''),
    alt: String(body.alt || ''),
    xRestrict: Number(body.xRestrict) || 0, // 0 all ages, 1 R-18, 2 R-18G
    aiType: Number(body.aiType) || 0, // 2 = AI-generated
    illustType: Number(body.illustType) || 0, // 0 illust, 1 manga, 2 ugoira
    url: `${PIXIV}/artworks/${id}`,
    userUrl: body.userId ? `${PIXIV}/users/${body.userId}` : `${PIXIV}/artworks/${id}`,
    pages,
  };
}

const memCache = new Map(); // key -> { post } | { code, message }, plus exp
const inflight = new Map(); // id -> Promise

function settle(entry) {
  if (entry.post) return entry.post;
  throw new PixivError(entry.code, entry.message);
}

async function getPost(id) {
  if (!/^\d{1,12}$/.test(id)) throw new PixivError('bad-id');
  const key = `post2:${id}`; // v2 entries carry image numbers + thumbnails
  const now = Date.now();

  const mem = memCache.get(key);
  if (mem && mem.exp > now) return settle(mem);

  if (inflight.has(id)) return inflight.get(id);
  const p = (async () => {
    // The worker is stopped when idle; session storage survives that (but
    // not a browser restart), so the cache does too.
    const stored = (await ext.storage.session.get(key).catch(() => ({})))[key];
    if (stored && stored.exp > Date.now()) {
      memCache.set(key, stored);
      return settle(stored);
    }
    let entry;
    try {
      entry = { post: await fetchPost(id), exp: Date.now() + POST_TTL };
    } catch (e) {
      const code = e.code || 'error';
      entry = { code, message: String(e.message || e), exp: Date.now() + (code === 'not-found' ? MISSING_TTL : ERROR_TTL) };
    }
    memCache.set(key, entry);
    ext.storage.session.set({ [key]: entry }).catch(() => {
      /* quota: just skip persisting */
    });
    return settle(entry);
  })();
  inflight.set(id, p);
  try {
    return await p;
  } finally {
    inflight.delete(id);
  }
}

/* ------------------------------------------------------------------ */
/* Images                                                             */
/* ------------------------------------------------------------------ */

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

async function getImage(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new PixivError('bad-url');
  }
  if (u.protocol !== 'https:' || !/(^|\.)pximg\.net$/.test(u.hostname)) throw new PixivError('bad-url');
  await rulesReady;
  // Normal HTTP caching applies, so scrolling back to an image doesn't
  // download it again.
  const res = await fetch(u.href, { credentials: 'omit' });
  if (!res.ok) throw new PixivError('image-failed', `HTTP ${res.status}`);
  const mime = res.headers.get('content-type') || (/\.png$/i.test(u.pathname) ? 'image/png' : 'image/jpeg');
  return { mime, data: toBase64(await res.arrayBuffer()) };
}

/* ------------------------------------------------------------------ */
/* Context menu                                                       */
/* ------------------------------------------------------------------ */

const menus = ext.contextMenus || null; // missing on Firefox for Android

let menuReady = null;
function createMenu() {
  if (!menus) return Promise.resolve();
  menuReady = (async () => {
    await menus.removeAll();
    await new Promise((resolve) =>
      menus.create(
        {
          id: MENU_ID,
          title: 'Open on Pixiv',
          contexts: ['all'],
          documentUrlPatterns: X_PAGES,
          visible: false, // shown only while the pointer is over a pixiv image
        },
        () => resolve(void ext.runtime.lastError)
      )
    );
  })().catch((e) => console.warn('[pixiv-embeds] could not create the menu item', e));
  return menuReady;
}
ext.runtime.onInstalled.addListener(createMenu);
ext.runtime.onStartup.addListener(createMenu);

function clip(s, n) {
  s = String(s || '').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function menuTitle(post) {
  const title = clip(post.title, 28);
  const artist = clip(post.userName, 20);
  let t = title ? `Open on Pixiv: “${title}” by ${artist}` : `Open on Pixiv: by ${artist}`;
  // "&" would be read as a keyboard-accelerator marker in native menus, and
  // "%s" is replaced with the selected text; neutralize both.
  t = t.replace(/&/g, '＆').replace(/%s/g, '%​s');
  return t;
}

async function updateMenu(post) {
  if (!menus) return;
  const props = post ? { visible: true, title: menuTitle(post) } : { visible: false };
  try {
    await menus.update(MENU_ID, props);
  } catch {
    // Item missing (e.g. extension updated while the browser was running).
    if (!post) return;
    await (menuReady || createMenu());
    await menus.update(MENU_ID, props).catch(() => {});
  }
}

/** Which work (if any) the content script says was right-clicked. */
async function contextTarget(tab, frameId) {
  try {
    const t = await ext.tabs.sendMessage(tab.id, { type: 'pxe:getContextTarget' }, { frameId: frameId || 0 });
    return t && typeof t.url === 'string' && t.url.startsWith(`${PIXIV}/`) ? t : null;
  } catch {
    return null; // content script gone
  }
}

if (menus) {
  menus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== MENU_ID || !tab || tab.id == null) return;
    const target = await contextTarget(tab, info.frameId);
    if (target) ext.tabs.create({ url: target.url, index: tab.index + 1, openerTabId: tab.id });
  });

  // Chrome builds its menu before any message could change it, so the content
  // script shows/hides the item on hover (see content.js). Firefox can also
  // change a menu that is already open: confirm the item against what was
  // actually right-clicked, in case the hover message hadn't arrived yet.
  if (menus.onShown && menus.refresh) {
    menus.onShown.addListener(async (info, tab) => {
      if (!tab || tab.id == null || !info.pageUrl) return; // page menus only, not e.g. the tab strip
      const target = await contextTarget(tab, info.frameId);
      const shown = (info.menuIds || []).includes(MENU_ID);
      if (!target && !shown) return;
      await updateMenu(target && target.title != null ? target : null);
      menus.refresh();
    });
  }
}

/* ------------------------------------------------------------------ */
/* Messages from the content script                                   */
/* ------------------------------------------------------------------ */

function reply(promise, sendResponse) {
  promise.then(
    (value) => sendResponse({ ok: true, ...value }),
    (e) => sendResponse({ ok: false, code: (e && e.code) || 'error', error: String((e && e.message) || e) })
  );
  return true; // async response
}

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== ext.runtime.id || !msg || typeof msg.type !== 'string') return false;
  switch (msg.type) {
    case 'pxe:getPost':
      return reply(
        getPost(String(msg.id)).then((post) => ({ post })),
        sendResponse
      );
    case 'pxe:getImage':
      return reply(getImage(String(msg.url)), sendResponse);
    case 'pxe:menu':
      updateMenu(msg.post || null);
      return false;
    default:
      return false;
  }
});
