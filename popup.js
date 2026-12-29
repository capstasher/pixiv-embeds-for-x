'use strict';

// Firefox's promise-based `browser`, or Chrome's `chrome` (also promise-based in MV3).
const ext = typeof browser === 'object' && browser && browser.runtime ? browser : chrome;
const DEFAULTS = { enabled: true, sensitive: 'blur', badge: false, maxPages: 50, compact: true };
const $ = (id) => document.getElementById(id);
const { extractId, token } = globalThis.PixivEmbedParse;
let compact = DEFAULTS.compact;

/* ---------- settings ---------- */

function render(s) {
  $('enabled').checked = !!s.enabled;
  $('sensitive').value = s.sensitive;
  $('badge').checked = !!s.badge;
  $('maxPages').value = s.maxPages;
  $('compact').checked = !!s.compact;
  compact = !!s.compact;
  $('status').textContent = s.enabled ? 'Showing pixiv art in posts' : 'Paused: posts show the plain token';
  updateToken();
}

$('compact-example').textContent = token('123456789', null, 0, true);
ext.storage.sync.get(DEFAULTS).then(render);

$('compact').addEventListener('change', (e) => {
  compact = e.target.checked;
  ext.storage.sync.set({ compact });
  updateToken();
});

$('enabled').addEventListener('change', (e) => {
  ext.storage.sync.set({ enabled: e.target.checked });
  $('status').textContent = e.target.checked ? 'Showing pixiv art in posts' : 'Paused: posts show the plain token';
});
$('sensitive').addEventListener('change', (e) => ext.storage.sync.set({ sensitive: e.target.value }));
$('badge').addEventListener('change', (e) => ext.storage.sync.set({ badge: e.target.checked }));
$('maxPages').addEventListener('change', (e) => {
  const n = Math.min(200, Math.max(1, Math.round(Number(e.target.value)) || DEFAULTS.maxPages));
  e.target.value = n;
  ext.storage.sync.set({ maxPages: n });
});

/* ---------- site access ---------- */
// Both browsers let people switch off an extension's access to sites (Firefox
// per site in its add-ons page, Chrome with "On click"). Nothing shows on X
// without it, so say so and offer to turn it back on.

const NEEDED = { origins: ['https://x.com/*', 'https://www.pixiv.net/*', 'https://i.pximg.net/*'] };

function checkAccess() {
  ext.permissions
    .contains(NEEDED)
    .then((ok) => ($('access').hidden = ok))
    .catch(() => {});
}
// Called straight from the click, so it counts as the user's action. (Firefox
// may close the popup while it asks.)
$('grant').addEventListener('click', () => ext.permissions.request(NEEDED).then(checkAccess, checkAccess));
checkAccess();

/* ---------- link -> token ---------- */

const input = $('convert-in');
const out = $('convert-out');
const copy = $('copy');

function updateToken() {
  const id = extractId(input.value);
  copy.textContent = 'Copy';
  if (id) {
    out.textContent = token(id, null, 0, compact);
    out.classList.remove('is-empty');
    copy.disabled = false;
  } else {
    out.textContent = input.value.trim() ? 'Not a pixiv artwork link' : token('123456789', null, 0, compact);
    out.classList.add('is-empty');
    copy.disabled = true;
  }
}

input.addEventListener('input', updateToken);
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(out.textContent);
    copy.textContent = 'Copied';
  } catch {
    copy.textContent = 'Press Ctrl+C';
    getSelection().selectAllChildren(out);
  }
});

// Opened from a pixiv artwork page? Pre-fill its token.
ext.tabs
  .query({ active: true, currentWindow: true })
  .then(([tab]) => {
    if (tab && tab.url && extractId(tab.url) && /pixiv\.net/.test(tab.url)) {
      input.value = tab.url;
      updateToken();
    }
  })
  .catch(() => {});
