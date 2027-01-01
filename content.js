/*
 * Pixiv Embeds for X: content script.
 *
 * Finds posts whose text ends with a pixiv token (see parse.js), hides the
 * token, and renders the pixiv work's pages where X puts attached images:
 *   1 image   -> single rounded frame (max 510px tall), like X
 *   2+ images -> X's horizontal scroll-snap carousel, bleeding to the post edges
 * Clicking opens a full-screen viewer that credits the artist; right-click
 * offers "Open on Pixiv" (menu item lives in background.js).
 *
 * X is a React app that re-renders and recycles DOM freely, so all changes
 * here are small and reversible: token text is trimmed in place on the
 * existing text nodes (never removing React's nodes), and our media block is
 * a sibling we own.
 *
 * Two versions of X's page are supported: the classic one (marked up with
 * data-testid attributes, Draft.js post box) and the 2027 redesign (Tailwind
 * classes, a plain <textarea> post box). Each post is handled in the layout it
 * comes in, so either can come back without an update.
 */
(() => {
  'use strict';

  if (globalThis.__pixivEmbedsLoaded) return;
  globalThis.__pixivEmbedsLoaded = true;

  // Firefox's promise-based `browser`, or Chrome's `chrome` (also promise-based in MV3).
  const ext = typeof browser === 'object' && browser && browser.runtime ? browser : chrome;
  const { parseTrailing, extractId, token: makeToken, tokenItem, resolvePages } = globalThis.PixivEmbedParse;

  const DEFAULTS = Object.freeze({ enabled: true, sensitive: 'blur', badge: false, maxPages: 50, compact: true });
  const SINGLE_MAX_HEIGHT = 510; // X caps single images at 510px tall
  const PEEK = 0.67; // with 3+ images X shows the first one plus 67% of the second
  const IMAGE_CONCURRENCY = 4;
  const BLOB_LIMIT = 150;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  // Same glyphs X uses for its carousel / media viewer buttons.
  const ICONS = {
    prev: 'M7.414 13l5.043 5.04-1.414 1.42L3.586 12l7.457-7.46 1.414 1.42L7.414 11H21v2H7.414z',
    next: 'M12.957 4.54L20.414 12l-7.457 7.46-1.414-1.42L16.586 13H3v-2h13.586l-5.043-5.04 1.414-1.42z',
    close:
      'M10.59 12L4.54 5.96l1.42-1.42L12 10.59l6.04-6.05 1.42 1.42L13.41 12l6.05 6.04-1.42 1.42L12 13.41l-6.04 6.05-1.42-1.42L10.59 12z',
    check: 'M9.64 18.952l-5.55-4.861 1.317-1.504 3.951 3.459 8.459-10.948L19.4 6.32 9.64 18.952z',
  };

  let settings = { ...DEFAULTS };
  let alive = true;

  /* ================================================================ */
  /* Messaging                                                        */
  /* ================================================================ */

  async function send(msg) {
    if (!alive) throw new Error('extension context invalidated');
    try {
      return await ext.runtime.sendMessage(msg);
    } catch (e) {
      if (/context invalidated/i.test(String(e && e.message))) shutdown();
      throw e;
    }
  }

  /* ---------- pixiv works ---------- */

  const postPromises = new Map(); // id -> Promise<post>
  const postInfo = new Map(); // id -> post (resolved)

  function getPost(id) {
    let p = postPromises.get(id);
    if (!p) {
      p = send({ type: 'pxe:getPost', id }).then((r) => {
        if (!r || !r.ok) {
          const err = new Error((r && r.error) || 'lookup failed');
          err.code = r && r.code;
          throw err;
        }
        postInfo.set(r.post.id, r.post);
        return r.post;
      });
      postPromises.set(id, p);
      // Let failures be retried later (the worker caches them briefly anyway).
      p.catch(() => setTimeout(() => postPromises.get(id) === p && postPromises.delete(id), 60_000));
    }
    return p;
  }

  /* ---------- images (bytes come from the worker, shown as blob: URLs) ---------- */

  let running = 0;
  const waiting = [];
  function enqueue(fn, priority) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject };
      priority ? waiting.unshift(job) : waiting.push(job);
      pump();
    });
  }
  function pump() {
    while (running < IMAGE_CONCURRENCY && waiting.length) {
      const job = waiting.shift();
      running++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          running--;
          pump();
        });
    }
  }

  function base64ToBlob(b64, mime) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'image/jpeg' });
  }

  const blobs = new Map(); // pximg url -> { promise, objectUrl? }  (insertion order = LRU)
  const liveObjectUrls = new Set();

  function getBlobUrl(url, priority = false) {
    const hit = blobs.get(url);
    if (hit) {
      blobs.delete(url);
      blobs.set(url, hit);
      return hit.promise;
    }
    const entry = { promise: null, objectUrl: null };
    entry.promise = enqueue(() => send({ type: 'pxe:getImage', url }), priority).then((r) => {
      if (!r || !r.ok) throw new Error((r && r.error) || 'image failed');
      entry.objectUrl = URL.createObjectURL(base64ToBlob(r.data, r.mime));
      liveObjectUrls.add(entry.objectUrl);
      return entry.objectUrl;
    });
    entry.promise.catch(() => blobs.get(url) === entry && blobs.delete(url));
    blobs.set(url, entry);
    evictBlobs();
    return entry.promise;
  }

  function cachedBlobUrl(url) {
    const e = url && blobs.get(url);
    return (e && e.objectUrl) || null;
  }

  function evictBlobs() {
    if (blobs.size <= BLOB_LIMIT) return;
    for (const [url, entry] of blobs) {
      if (blobs.size <= BLOB_LIMIT) return;
      if (!entry.objectUrl) continue;
      if (document.querySelector(`img[src="${entry.objectUrl}"]`)) continue;
      URL.revokeObjectURL(entry.objectUrl);
      liveObjectUrls.delete(entry.objectUrl);
      blobs.delete(url);
    }
  }

  /** Use pixiv's 540px "small" rendition when it's sharp enough, else "regular" (1200px). */
  function pickUrl(page, displayHeight) {
    const need = Math.max(1, displayHeight) * (window.devicePixelRatio || 1);
    const scale = Math.min(1, 540 / Math.max(page.w, page.h));
    return page.small && page.h * scale >= need * 0.9 ? page.small : page.regular;
  }

  /* ================================================================ */
  /* Small DOM helpers                                                */
  /* ================================================================ */

  function h(tag, className, attrs) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (attrs) for (const k of Object.keys(attrs)) el.setAttribute(k, attrs[k]);
    return el;
  }

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  function iconButton(name, label, className) {
    const b = h('button', className, { type: 'button', 'aria-label': label });
    b.append(icon(name));
    return b;
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ================================================================ */
  /* Theme (X: light / dim / lights out)                              */
  /* ================================================================ */

  function applyTheme() {
    let theme = 'light';
    const bg = document.body ? getComputedStyle(document.body).backgroundColor : '';
    const n = (bg.match(/[\d.]+/g) || []).map(Number);
    const named = document.documentElement.dataset.theme; // the 2027 layout says it on <html>
    if (n.length >= 3 && !(n.length === 4 && n[3] === 0)) {
      const [r, g, b] = n;
      if (0.2126 * r + 0.7152 * g + 0.0722 * b < 128) theme = r + g + b < 24 ? 'dark' : 'dim';
    } else if (named === 'dark' || named === 'dim') {
      theme = named;
    } else if (named !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches) {
      theme = 'dark';
    }
    if (document.documentElement.dataset.pxeTheme !== theme) document.documentElement.dataset.pxeTheme = theme;
  }

  /* ================================================================ */
  /* Post text: find & trim the token                                 */
  /* ================================================================ */

  /** Trim all text from character offset `from` to the end, editing text nodes in place. */
  function stripFrom(el, from) {
    const edits = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue;
      const start = offset;
      offset += value.length;
      if (offset <= from) continue;
      const stripped = value.slice(0, Math.max(0, from - start));
      edits.push({ node, original: value, stripped });
    }
    for (const e of edits) e.node.nodeValue = e.stripped;
    return edits;
  }

  function restoreEdits(edits) {
    for (const e of edits) {
      if (e.node.nodeValue === e.stripped) e.node.nodeValue = e.original;
    }
  }

  function isInsideQuote(el) {
    const article = el.closest('article');
    if (!article) return false;
    // 2027 layout: a quoted post is an <article> inside the post's own.
    if ((article.parentElement && article.parentElement.closest('article')) || el.closest('[data-slot="embedded-tweet-frame"]')) return true;
    const card = el.closest('div[role="link"]');
    return !!(card && article.contains(card));
  }

  /* ---------- where X puts a post's text and media ---------- */

  // Classic layout: <div data-testid="tweetText">. 2027 layout: no test IDs;
  // the text is a dir="auto" pre-wrap block, whose inner span gets an id
  // ending in "-text" in timelines (the post page doesn't set one).
  const CLASSIC_TEXT = '[data-testid="tweetText"]';
  const POST_TEXT = [
    `article ${CLASSIC_TEXT}`,
    'article div[dir="auto"].whitespace-pre-wrap',
    'article div[dir="auto"] > span[id$="-text"]',
  ].join(', ');

  const isClassic = (el) => el.matches(CLASSIC_TEXT);

  /** Every post's text element on the page (post boxes and our own blocks left out). */
  function postTexts() {
    const found = new Set();
    for (const n of document.querySelectorAll(POST_TEXT)) {
      const el = n.tagName === 'SPAN' ? n.parentElement : n;
      // (The 2027 post page puts its reply box inside the post's <article>.)
      if (isClassic(el) || !el.closest('form, [data-composer], .pxe-media, .pxe-compose')) found.add(el);
    }
    return found;
  }

  /** The element our media block goes right after; X's own media are its later siblings. */
  function slotOf(el) {
    if (isClassic(el)) return el.parentElement;
    // 2027: a timeline post keeps the text in one block with the name row, and
    // the post page puts it straight in the column. Either way, media come
    // after the innermost block that still has something following it.
    let a = el;
    while (!a.nextElementSibling && a.parentElement && a.parentElement.tagName !== 'ARTICLE') a = a.parentElement;
    return a;
  }

  const sameIds = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  /* ================================================================ */
  /* Per-post state & scanning                                        */
  /* ================================================================ */

  const states = new WeakMap(); // tweetText element -> state
  const tracked = new Set(); // tweetText elements with state

  let scanQueued = false;
  function scheduleScan() {
    if (scanQueued || !alive) return;
    scanQueued = true;
    requestAnimationFrame(() => {
      scanQueued = false;
      scan();
    });
  }

  function scan() {
    for (const el of tracked) {
      if (!el.isConnected) {
        tracked.delete(el);
        states.delete(el);
      }
    }
    if (!settings.enabled) return;
    for (const el of postTexts()) processText(el);
    scanComposers();
  }

  function processText(el) {
    const text = el.textContent;
    const st = states.get(el);
    if (st) {
      if (st.status === 'rendered') {
        if (text === st.strippedText) {
          syncNative(el, st);
          return mount(el, st);
        }
        // React re-rendered the original text: trim it again.
        const again = parseTrailing(text);
        if (again && again.key === st.key) {
          st.edits = stripFrom(el, again.removeFrom);
          st.strippedText = el.textContent;
          syncNative(el, st);
          return mount(el, st);
        }
      } else if (text === st.sourceText) {
        return; // still loading, or nothing to show
      }
      cleanup(el, st); // the text changed underneath us; start over
    }

    const parsed = parseTrailing(text);
    if (!parsed || isInsideQuote(el)) return;

    const next = {
      status: 'pending',
      key: parsed.key,
      items: parsed.items,
      sourceText: text,
      layout: isClassic(el) ? 'classic' : '2027',
      container: null,
      edits: [],
      strippedText: '',
    };
    states.set(el, next);
    tracked.add(el);

    Promise.allSettled(parsed.ids.map(getPost)).then((results) => {
      if (states.get(el) !== next || !el.isConnected || !settings.enabled) return;
      const posts = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      if (!posts.length) {
        next.status = 'failed'; // leave the token visible, like users without the extension
        return;
      }
      render(el, next, posts);
    });
  }

  function render(el, st, posts) {
    const shown = settings.sensitive === 'hide' ? posts.filter((p) => !p.xRestrict) : posts;
    if (!shown.length) {
      st.status = 'skipped';
      return;
    }
    const parsed = parseTrailing(el.textContent);
    if (!parsed || parsed.key !== st.key) {
      st.status = 'failed';
      return;
    }

    st.posts = shown;
    st.warn = settings.sensitive === 'blur' && shown.some((p) => p.xRestrict > 0);
    buildContainer(el, st);
    st.edits = stripFrom(el, parsed.removeFrom);
    st.strippedText = el.textContent;
    st.status = 'rendered';
    mount(el, st);
  }

  /**
   * Build the media block. If the post also has images attached on X, they go
   * first in the same strip and X's own (now redundant) media block is hidden.
   */
  function buildContainer(el, st) {
    const native = nativeMedia(el);
    st.container = buildMedia(st.posts, st.warn, { picks: picksOf(st.items), native: native ? native.slides : null, layout: st.layout });
    setNativeBlock(st, native ? native.block : null);
  }

  function setNativeBlock(st, block) {
    if (st.nativeBlock && st.nativeBlock !== block) st.nativeBlock.removeAttribute('data-pxe-merged');
    st.nativeBlock = block;
    if (block && !block.hasAttribute('data-pxe-merged')) block.setAttribute('data-pxe-merged', '');
  }

  function detachContainer(st) {
    const c = st.container;
    if (!c) return;
    visibility.unobserve(c);
    if (c.__pxe.carousel) resizes.unobserve(c.__pxe.carousel.box);
    c.remove();
    st.container = null;
  }

  /** X rendered, replaced or removed its attached media after we built the block: rebuild. */
  function syncNative(el, st) {
    const native = nativeMedia(el);
    const block = native ? native.block : null;
    if (block === st.nativeBlock) {
      if (block) setNativeBlock(st, block); // re-hide if X reset the attribute
      return;
    }
    detachContainer(st);
    buildContainer(el, st);
  }

  /* ---------- images attached to the post on X itself ---------- */

  const TWIMG = /^https:\/\/pbs\.twimg\.com\//;

  /**
   * The post's own attached photos (block + one slide per photo), or null.
   * Only plain photos are merged: videos, GIFs, link cards, quoted posts and
   * anything X shows behind its own sensitive-content cover stay as X renders them.
   */
  function nativeMedia(el) {
    const anchor = slotOf(el);
    const parent = anchor && anchor.parentElement;
    if (!parent) return null;
    if (!isClassic(el)) return nativeMedia2027(anchor);
    for (const block of parent.children) {
      if (block === anchor || block.classList.contains('pxe-media')) continue;
      const photos = [...block.querySelectorAll('[data-testid="tweetPhoto"]')];
      if (!photos.length) continue;
      if (block.querySelector('[data-testid="videoPlayer"], [data-testid="videoComponent"], video, div[role="link"], [data-testid="card.wrapper"]')) return null;
      if ((block.textContent || '').replace(/ALT/g, '').trim()) return null; // e.g. "Content warning … Show"
      // Blurred photos = X's sensitive-media cover. (Only `filter`, not the
      // `backdrop-filter: blur()` X puts on its strip's arrow buttons.)
      if ([...block.querySelectorAll('[style*="blur("]')].some((e) => /blur\(/.test(e.style.filter))) return null;
      const slides = photos.map(nativeSlide);
      return slides.every(Boolean) ? { block, slides } : null;
    }
    return null;
  }

  function nativeSlide(photo) {
    const img = photo.querySelector('img');
    let url = img && TWIMG.test(img.src) ? img.src : null;
    if (!url) {
      const bg = photo.querySelector('[style*="background-image"]');
      const m = bg && bg.style.backgroundImage.match(/url\(["']?(.*?)["']?\)/);
      url = m && TWIMG.test(m[1]) ? m[1] : null;
    }
    if (!url) return null;
    const link = photo.closest('a');
    return { kind: 'native', url, alt: (img && img.alt) || 'Image', link, aspect: nativeAspect(photo, link) };
  }

  /**
   * 2027 layout: the post's photos are links to …/photo/N in the block after
   * the text. Same rules as above: only plain, uncovered photos are merged.
   */
  function nativeMedia2027(anchor) {
    for (let block = anchor.nextElementSibling; block; block = block.nextElementSibling) {
      if (block.classList.contains('pxe-media')) continue;
      const links = [...block.querySelectorAll('a[href*="/photo/"]')].filter((a) => a.querySelector('img'));
      if (!links.length) continue;
      if (block.querySelector('video, article, [data-slot="embedded-tweet-frame"], div[role="link"], a[href*="/video/"]')) return null;
      // Any other picture (a video poster, a link card…) means it's not just photos.
      if ([...block.querySelectorAll('img')].some((img) => !img.closest('a[href*="/photo/"]'))) return null;
      if ((block.textContent || '').replace(/ALT/g, '').trim()) return null;
      if (blurredIn(block)) return null;
      const slides = links.map(nativeSlide2027);
      return slides.every(Boolean) ? { block, slides } : null;
    }
    return null;
  }

  /** Blurred photos = X's sensitive-media cover, set inline or with a Tailwind `blur` class (not `backdrop-blur`). */
  function blurredIn(block) {
    if ([...block.querySelectorAll('[style*="blur("]')].some((e) => /blur\(/.test(e.style.filter))) return true;
    return [...block.querySelectorAll('[class*="blur"]')].some((e) => /(^|\s)blur(-|\s|$)/.test(e.getAttribute('class') || ''));
  }

  function nativeSlide2027(link) {
    const img = link.querySelector('img');
    const url = [img.currentSrc, img.src, ...(img.getAttribute('srcset') || '').split(',').map((s) => s.trim().split(/\s+/)[0])].find((u) =>
      TWIMG.test(u || '')
    );
    if (!url) return null;
    // X puts the photo's real size on the <img>; its strip frames may be cropped.
    const w = Number(img.getAttribute('width'));
    const hgt = Number(img.getAttribute('height'));
    return { kind: 'native', url, alt: img.alt || 'Image', link, aspect: w > 0 && hgt > 0 ? w / hgt : nativeAspect(img, link) };
  }

  /** The shape X gives an attached photo (its strip frames say "aspect-ratio: w / h"; single photos use padding). */
  function nativeAspect(photo, link) {
    for (let e = photo.parentElement, i = 0; e && i < 10; e = e.parentElement, i++) {
      const ar = e.style && e.style.aspectRatio;
      if (ar) {
        const [w, hgt] = ar.split('/').map(parseFloat);
        if (w > 0) return w / (hgt || 1);
      }
    }
    const pad = link && link.querySelector('[style*="padding-bottom"]');
    const pct = pad ? parseFloat(pad.style.paddingBottom) : 0;
    if (pct > 0) return 100 / pct;
    const r = photo.getBoundingClientRect();
    return r.width && r.height ? r.width / r.height : 1;
  }

  /** Pick an X image size big enough for how tall it's shown. */
  function twimgUrl(src, displayHeight) {
    try {
      const u = new URL(src);
      u.searchParams.set('name', displayHeight * (window.devicePixelRatio || 1) > 600 ? 'medium' : 'small');
      return u.href;
    } catch {
      return src;
    }
  }

  function mount(el, st) {
    const anchor = slotOf(el);
    const parent = anchor && anchor.parentElement;
    const c = st.container;
    if (!parent || !c) return;

    const empty = !st.strippedText.trim();
    if (empty !== el.hasAttribute('data-pxe-empty')) el.toggleAttribute('data-pxe-empty', empty);

    if (c.isConnected && c.parentElement === parent) return;
    const wasMounted = !!c.__pxe.mounted;
    anchor.after(c);
    c.__pxe.mounted = true;

    if (st.layout === '2027') {
      // X spaces a post's parts with a 12px flex gap; make up for a smaller one.
      const gap = parseFloat(getComputedStyle(parent).rowGap) || 0;
      c.style.marginTop = gap < 12 ? `${12 - gap}px` : '';
    } else if (empty) {
      // If the post is only the token, the text block disappears. Keep the gap
      // under the name row the same as for a native image-only post.
      const mt = parseFloat(getComputedStyle(anchor).marginTop) || 0;
      c.style.marginTop = `${Math.max(0, 12 - mt)}px`;
    } else {
      c.style.marginTop = '';
    }

    if (wasMounted) refreshImages(c);
    visibility.observe(c);
    if (c.__pxe.carousel) resizes.observe(c.__pxe.carousel.box);
  }

  function cleanup(el, st) {
    detachContainer(st);
    setNativeBlock(st, null); // X's own media comes back
    restoreEdits(st.edits);
    el.removeAttribute('data-pxe-empty');
    st.status = 'dead';
    states.delete(el);
    tracked.delete(el);
  }

  function resetAll() {
    for (const el of [...tracked]) {
      const st = states.get(el);
      if (st) cleanup(el, st);
    }
    resetComposers();
    scheduleScan();
  }

  /* ================================================================ */
  /* Building the media block                                         */
  /* ================================================================ */

  /** Work id -> parsed token item (with its image selection). */
  const picksOf = (items) => new Map(items.map((it) => [it.id, it]));
  const pageNo = (post, i) => post.pages[i].n || i + 1;
  /** How many images pixiv says the work has (image numbers run 1..total). */
  const totalOf = (post) => post.pages.reduce((m, p, i) => Math.max(m, p.n || i + 1), 0);

  /** Chosen image numbers for a work (null = all), resolving "-4"-style exclusions. */
  const chosenNumbers = (post, item) => (item ? resolvePages(item, totalOf(post)) : null);

  /** The images of a work to show, honoring the token's selection (all if none apply). */
  function chosenPages(post, item) {
    const all = post.pages.map((page, i) => ({ page, n: pageNo(post, i) }));
    const chosen = chosenNumbers(post, item);
    if (!chosen) return all;
    const want = new Set(chosen);
    const some = all.filter((x) => want.has(x.n));
    return some.length ? some : all;
  }

  /**
   * @param opts.picks   Map of work id -> token item (timeline: show only the chosen images)
   * @param opts.picker  composer mode: every image of every work, each with a checkbox
   * @param opts.native  slides for photos attached to the post on X; they come first
   * @param opts.layout  'classic' or '2027': which version of X's page to match
   */
  function buildMedia(posts, warn, opts = {}) {
    const maxPages = clamp(Math.round(Number(settings.maxPages)) || DEFAULTS.maxPages, 1, 200);
    const picks = opts.picks || new Map();
    const picker = !!opts.picker;
    const native = opts.native || [];
    // With X's own photos in the strip, an R-18 warning covers only the pixiv images.
    const frameWarn = warn && native.length > 0;

    // The viewer pages through all chosen images; the inline block shows up to maxPages per work.
    const viewerItems = [];
    const slides = [...native];
    for (const post of posts) {
      const list = chosenPages(post, picker ? null : picks.get(post.id));
      const base = viewerItems.length;
      list.forEach((x, i) => viewerItems.push({ post, page: x.page, num: i + 1, of: list.length }));
      const visible = picker ? list : list.slice(0, maxPages);
      visible.forEach((x, i) =>
        slides.push({ kind: 'page', post, page: x.page, n: x.n, viewerIndex: base + i, pickable: picker && post.pages.length > 1 })
      );
      const remaining = list.length - visible.length;
      if (remaining > 0) slides.push({ kind: 'more', post, page: visible[visible.length - 1].page, remaining });
    }

    const layout = opts.layout === '2027' ? '2027' : 'classic';
    const root = h('div', 'pxe-media');
    root.dataset.pxePost = posts[0].id;
    root.dataset.pxeLayout = layout;
    root.__pxe = { viewerItems, frames: [], carousel: null, mounted: false, toggles: [], onPick: null, frameWarn, layout };

    let host;
    if (slides.length === 1) {
      host = buildSingle(root, slides[0]);
    } else {
      host = buildCarousel(root, slides);
    }
    root.append(host);
    if (warn && !frameWarn) addWarning(root, host, posts);

    // Keep X from treating clicks/keys inside our block as "open this post".
    for (const type of ['click', 'auxclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown', 'keyup']) {
      root.addEventListener(type, (e) => e.stopPropagation());
    }
    return root;
  }

  /** A photo attached to the post on X: shown in our strip, opened in X's own photo viewer. */
  function buildNativeFrame(root, slide, className) {
    const a = h('a', `${className} pxe-frame--native`, { href: (slide.link && slide.link.href) || '#', 'aria-label': 'Image' });
    a.dataset.pxePost = ''; // not a pixiv image: no "Open on Pixiv" here
    const img = h('img', 'pxe-img', { alt: slide.alt, draggable: 'true', decoding: 'async' });
    a.append(img);
    a.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // browser handles new-tab clicks
      e.preventDefault();
      // Click X's own (hidden) photo link so X opens its viewer, exactly as if the original was clicked.
      if (slide.link && slide.link.isConnected) slide.link.click();
      else location.assign(a.href);
    });
    root.__pxe.frames.push({ a, img, page: null, native: slide, loading: false });
    return a;
  }

  function buildFrame(root, slide, className) {
    if (slide.kind === 'native') return buildNativeFrame(root, slide, className);
    const { post, page } = slide;
    const a = h('a', className, { href: post.url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': 'Image' });
    a.dataset.pxePost = post.id;
    const img = h('img', 'pxe-img', { alt: post.alt || post.title || 'Image', draggable: 'true', decoding: 'async' });
    a.append(img);

    if (slide.kind === 'more') {
      a.classList.add('pxe-more');
      const label = h('div', 'pxe-more-label');
      const big = h('span', 'pxe-more-count');
      big.textContent = `+${slide.remaining}`;
      const small = h('span', 'pxe-more-sub');
      small.textContent = 'View on Pixiv';
      label.append(big, small);
      a.append(label);
    } else if (settings.badge) {
      const badge = h('span', 'pxe-badge');
      badge.textContent = 'pixiv';
      a.append(badge);
    }
    if (root.__pxe.frameWarn && post.xRestrict > 0) addFrameWarning(root, a, post);

    a.addEventListener('click', (e) => {
      if (slide.kind === 'more') return; // normal link: opens pixiv in a new tab
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // let the browser open the link
      e.preventDefault();
      openViewer(root.__pxe.viewerItems, slide.viewerIndex);
    });

    root.__pxe.frames.push({ a, img, page, loading: false });
    return a;
  }

  function buildSingle(root, slide) {
    const { page } = slide;
    const natural = page.w / page.h;
    // Classic X crops very tall images to the top; the 2027 layout shows them whole.
    const aspect = root.__pxe.layout === '2027' ? clamp(natural, 0.05, 20) : clamp(natural, 0.5, 8);
    const wrap = h('div', 'pxe-single');
    // The 2027 layout caps only portrait images at 510px tall; wider ones fill the column.
    if (root.__pxe.layout !== '2027' || aspect < 1) wrap.style.maxWidth = `${(SINGLE_MAX_HEIGHT * aspect).toFixed(2)}px`;
    const frame = buildFrame(root, slide, 'pxe-frame pxe-frame--single');
    frame.style.aspectRatio = `${aspect}`;
    if (natural < aspect) frame.classList.add('pxe-crop-top'); // very tall: show the top
    wrap.append(frame);
    return wrap;
  }

  /**
   * Strip height, reproducing X's own formula (checked against saved X pages):
   *   2 images:  both shown in full     H = (W - 20) / (a0 + a1)
   *   3+ images: first + 67% of second  H = (W - 4)  / (a0 + 0.67 * a1)
   * where a = width/height. Written as padding-bottom: calc(P% - P*c/100 px),
   * exactly like X, so it follows the column width without JavaScript.
   */
  function carouselPadding(aspects) {
    const two = aspects.length === 2;
    const sum = two ? aspects[0] + aspects[1] : aspects[0] + PEEK * aspects[1];
    const pct = clamp(100 / sum, 12, 100);
    const px = (pct * (two ? 20 : 4)) / 100;
    return `calc(${pct.toFixed(4)}% - ${px.toFixed(3)}px)`;
  }

  /**
   * The 2027 layout's strip, with X's own rules and constants (from its code):
   * the strip is 0.68 of the width tall, or taller so that two images fit
   * side by side, or so that 67% of the second one shows (at most 1.24 of the
   * width). No image is wider than 80% of the strip; those get cropped.
   * Returns the height (as padding-bottom) and each slide's shape.
   */
  function stripLayout2027(aspects) {
    const MAX_ITEM = 0.8; // widest slide, as a share of the strip's width
    const GAP = 4;
    const known = aspects.map((a) => (a > 0 && Number.isFinite(a) ? a : null));
    const tallest = { ratio: known.includes(null) ? 0.8 : 1.24446, offset: 0 };
    const lower = (a, b) => (a.ratio <= b.ratio ? a : b);
    const higher = (a, b) => (a.ratio >= b.ratio ? a : b);
    const sum = (list) => list.reduce((s, v) => s + v, 0);
    const slideWidth = (ratio, a) => (a == null ? ratio : Math.min(ratio * a, MAX_ITEM));

    // Height (as a share of the width) at which all slides fit side by side.
    function fitAll(list) {
      if (list.length < 2 || list.some((a) => a == null)) return null;
      const gaps = GAP * (list.length - 1);
      let rest = list;
      let capped = 0;
      while (rest.length) {
        const ratio = (1 - capped * MAX_ITEM) / sum(rest);
        if (!(ratio > 0)) return null;
        const fit = rest.filter((a) => ratio * a <= MAX_ITEM);
        if (fit.length === rest.length) return { ratio, offset: -gaps * ratio };
        capped += rest.length - fit.length;
        rest = fit;
      }
      return null;
    }
    // How much of the second slide is in view at this height.
    function secondShown(ratio, list) {
      const a = slideWidth(ratio, list[0]);
      const b = slideWidth(ratio, list[1]);
      return b <= 0 ? 0 : Math.min(Math.max(1 - a, 0), b) / b;
    }
    // Height at which the first slide and 67% of the second fit.
    function peek(list) {
      const P = 0.67;
      const a0 = list[0] ?? 1;
      const a1 = list[1] ?? 1;
      const options = [];
      const add = (share, width) => width > 0 && share / width > 0 && options.push({ ratio: share / width, offset: (-GAP * share) / width });
      const both = a0 + P * a1;
      const r = 1 / both;
      if ((list[0] == null || r * a0 <= MAX_ITEM) && (list[1] == null || r * a1 <= MAX_ITEM)) add(1, both);
      if (list[0] != null) {
        const x = (1 - MAX_ITEM) / (P * a1); // first slide capped
        if (x * a0 >= MAX_ITEM && (list[1] == null || x * a1 <= MAX_ITEM)) add(1 - MAX_ITEM, P * a1);
      }
      if (list[1] != null) {
        const x = (1 - P * MAX_ITEM) / a0; // second slide capped
        if (x * a1 >= MAX_ITEM && (list[0] == null || x * a0 <= MAX_ITEM)) add(1 - P * MAX_ITEM, a0);
      }
      return options.reduce((best, o) => (best ? lower(best, o) : o), null);
    }

    let pick = lower({ ratio: 0.68, offset: 0 }, tallest);
    const all = fitAll(known);
    if (all && all.ratio >= pick.ratio) pick = lower(all, tallest);
    if (known.length === 2) {
      if (all && all.ratio < pick.ratio && secondShown(pick.ratio, known) >= 0.33) pick = all;
    } else if (known.length > 2 && 1 - secondShown(pick.ratio, known) < 0.33) {
      const p = peek(known);
      if (p) {
        let cand = lower(p, tallest);
        const caps = known.slice(0, 2).filter((a) => a > 0);
        if (caps.length) cand = lower(cand, higher({ ratio: Math.min(...caps.map((a) => MAX_ITEM / a)), offset: 0 }, pick));
        if (cand.ratio > pick.ratio) pick = cand;
      }
    }
    const pct = Math.round(pick.ratio * 1e6) / 1e4;
    const px = Math.round(Math.abs(pick.offset) * 1e3) / 1e3;
    return {
      padding: px ? `calc(${pct}% - ${px}px)` : `${pct}%`,
      aspects: known.map((a) => slideWidth(pick.ratio, a) / pick.ratio),
    };
  }

  function buildCarousel(root, slides) {
    const modern = root.__pxe.layout === '2027';
    const natural = (s) => (s.kind === 'native' ? s.aspect : s.page.w / s.page.h);
    // Classic: slides keep their real shape (no cropping) unless it's extreme.
    const classicAspect = (s) => clamp(natural(s), 0.25, 6);
    const strip = modern ? stripLayout2027(slides.map((s) => clamp(natural(s), 0.1, 10))) : null;
    const aspectOf = (s, i) => (strip ? strip.aspects[i] : classicAspect(s));

    const box = h('div', 'pxe-carousel');
    box.style.paddingBottom = strip ? strip.padding : carouselPadding(slides.map(classicAspect));
    const nav = h('div', 'pxe-nav', { role: 'navigation', 'aria-label': 'Images' });
    const prevWrap = h('div', 'pxe-btnwrap pxe-prev pxe-hidden');
    const nextWrap = h('div', 'pxe-btnwrap pxe-next pxe-hidden');
    const prevBtn = iconButton('prev', 'Previous', 'pxe-btn');
    const nextBtn = iconButton('next', 'Next', 'pxe-btn');
    prevWrap.append(prevBtn);
    nextWrap.append(nextBtn);
    const scroller = h('div', 'pxe-scroller');

    slides.forEach((s, i) => {
      const item = h('div', 'pxe-slide', { role: 'presentation' });
      const frame = buildFrame(root, s, 'pxe-frame pxe-frame--slide');
      frame.style.aspectRatio = `${aspectOf(s, i)} / 1`;
      item.append(frame);
      if (s.pickable) item.append(pickToggle(root, s, item));
      scroller.append(item);
    });

    nav.append(prevWrap, scroller, nextWrap);
    box.append(nav);

    // The 2027 strip snaps slides to its middle, the classic one to its start.
    const car = { box, scroller, prevWrap, nextWrap, padLeft: 2, center: modern };
    root.__pxe.carousel = car;

    scroller.addEventListener(
      'scroll',
      () => {
        updateButtons(car);
        if (root.__pxe.visible) loadNear(root);
      },
      { passive: true }
    );
    prevBtn.addEventListener('click', (e) => {
      e.preventDefault();
      step(car, -1);
    });
    nextBtn.addEventListener('click', (e) => {
      e.preventDefault();
      step(car, 1);
    });
    return box;
  }

  /** Composer: round checkbox on an image, to include or leave it out of the post. */
  function pickToggle(root, slide, item) {
    const b = h('button', 'pxe-pick', { type: 'button', 'aria-pressed': 'true', 'aria-label': `Include image ${slide.n}` });
    b.append(icon('check'));
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (root.__pxe.onPick) root.__pxe.onPick(slide.post.id, slide.n);
    });
    root.__pxe.toggles.push({ button: b, item, post: slide.post, postId: slide.post.id, n: slide.n });
    return b;
  }

  /** Reflect a selection (Map id -> token item) on a picker's checkboxes. */
  function showPicks(root, picks) {
    const cache = new Map();
    for (const t of root.__pxe.toggles) {
      if (!cache.has(t.postId)) cache.set(t.postId, chosenNumbers(t.post, picks.get(t.postId)));
      const chosen = cache.get(t.postId);
      const on = !chosen || chosen.includes(t.n);
      t.button.setAttribute('aria-pressed', String(on));
      t.item.classList.toggle('pxe-unpicked', !on);
    }
  }

  /**
   * Let the strip run under the avatar column and out to the post's edges,
   * like X: the nav overhangs the box by 2px (margin: -2px), and the
   * scroller reaches the post's edges while its padding keeps the first
   * image aligned with the text.
   */
  function layoutCarousel(root) {
    const car = root.__pxe.carousel;
    if (!car) return;
    const b = car.box.getBoundingClientRect();
    if (!b.width) return;
    // Post-box previews stay in the text column (the 2027 reply box sits inside the post).
    const compose = root.classList.contains('pxe-media--compose');
    const article = compose ? null : root.closest('article');
    const over = root.__pxe.layout === '2027' && !compose ? overhang(car.box) : null;
    let left = 2;
    let right = 2;
    if (over) {
      // Like X's own strips: as far as it allows, but never past the window's edge.
      left = Math.max(2, Math.round(Math.min(over.left, b.left)));
      right = Math.max(2, Math.round(Math.min(over.right, document.documentElement.clientWidth - b.right)));
    } else if (article) {
      const a = article.getBoundingClientRect();
      left = Math.max(2, Math.round(b.left - a.left));
      right = Math.max(2, Math.round(a.right - b.right));
    }
    const s = car.scroller.style;
    s.marginLeft = `${-(left - 2)}px`;
    s.paddingLeft = `${left}px`;
    s.marginRight = `${-(right - 2)}px`;
    s.paddingRight = `${right}px`;
    s.scrollPaddingLeft = `${left}px`;
    s.scrollPaddingRight = `${right}px`;
    car.padLeft = left;
    car.padRight = right;
    updateButtons(car);
  }

  /**
   * 2027 layout: how far X lets media run past the text column, in px (its
   * --media-overhang-start/end, set on each post), or null on other pages.
   */
  function overhang(box) {
    const cs = getComputedStyle(box);
    if (!cs.getPropertyValue('--media-overhang-start').trim()) return null;
    const probe = h('div');
    probe.style.cssText =
      'position:absolute;visibility:hidden;pointer-events:none;width:var(--media-overhang-start,0px);height:var(--media-overhang-end,0px)';
    box.append(probe);
    const r = probe.getBoundingClientRect();
    probe.remove();
    const rtl = cs.direction === 'rtl';
    return { left: rtl ? r.height : r.width, right: rtl ? r.width : r.height };
  }

  function updateButtons(car) {
    const sc = car.scroller;
    const max = sc.scrollWidth - sc.clientWidth;
    car.prevWrap.classList.toggle('pxe-hidden', sc.scrollLeft <= 1);
    car.nextWrap.classList.toggle('pxe-hidden', sc.scrollLeft >= max - 1);
  }

  function step(car, dir) {
    const sc = car.scroller;
    const x = sc.scrollLeft;
    const items = [...sc.children];
    if (car.center) {
      // Slides snap to the middle of the text column: go from the one there to its neighbour.
      const centre = car.padLeft + (sc.clientWidth - car.padLeft - (car.padRight || 2)) / 2;
      const mid = (it) => it.offsetLeft + it.offsetWidth / 2 - centre;
      const d = items.map((it) => Math.abs(mid(it) - x));
      const now = d.indexOf(Math.min(...d));
      const target = items[clamp(now + dir, 0, items.length - 1)];
      sc.scrollTo({ left: clamp(mid(target), 0, sc.scrollWidth - sc.clientWidth), behavior: 'smooth' });
      return;
    }
    const pos = (it) => it.offsetLeft - car.padLeft;
    const target = dir > 0 ? items.find((it) => pos(it) > x + 2) : items.reverse().find((it) => pos(it) < x - 2);
    sc.scrollTo({ left: target ? pos(target) : dir > 0 ? sc.scrollWidth : 0, behavior: 'smooth' });
  }

  function addWarning(root, host, posts) {
    const worst = Math.max(...posts.map((p) => p.xRestrict));
    root.classList.add('pxe-warned');
    const cover = h('div', 'pxe-cw');
    const inner = h('div', 'pxe-cw-inner');
    const title = h('span', 'pxe-cw-title');
    title.textContent = `Content warning: ${worst >= 2 ? 'R-18G' : 'R-18'}`;
    const sub = h('span', 'pxe-cw-sub');
    sub.textContent = 'The artist marked this work as adult content on pixiv.';
    const btn = h('button', 'pxe-cw-btn', { type: 'button' });
    btn.textContent = 'Show';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      root.classList.remove('pxe-warned');
      cover.remove();
    });
    inner.append(title, sub, btn);
    cover.append(inner);
    cover.addEventListener('click', (e) => e.preventDefault());
    host.append(cover);
  }

  /**
   * In a strip that also holds the post's own photos, cover just the R-18
   * pixiv images. "Show" reveals all of them in this post.
   */
  function addFrameWarning(root, frame, post) {
    frame.classList.add('pxe-frame--cw');
    const cover = h('div', 'pxe-fcw');
    const label = h('span', 'pxe-fcw-label');
    label.textContent = post.xRestrict >= 2 ? 'R-18G' : 'R-18';
    const btn = h('button', 'pxe-cw-btn pxe-fcw-btn', { type: 'button' });
    btn.textContent = 'Show';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      root.querySelectorAll('.pxe-frame--cw').forEach((f) => f.classList.remove('pxe-frame--cw'));
      root.querySelectorAll('.pxe-fcw').forEach((c) => c.remove());
    });
    cover.addEventListener('click', (e) => {
      e.preventDefault(); // the cover itself doesn't open the image
      e.stopPropagation();
    });
    cover.append(label, btn);
    frame.append(cover);
  }

  /* ================================================================ */
  /* Lazy image loading                                               */
  /* ================================================================ */

  function loadFrame(f) {
    if (f.loading || f.loaded) return;
    f.loading = true;
    const height = f.a.clientHeight || 400;
    // X's own photos load straight from X's image server (allowed by its CSP).
    const source = f.native ? Promise.resolve(twimgUrl(f.native.url, height)) : getBlobUrl(pickUrl(f.page, height));
    source
      .then((src) => {
        f.img.src = src;
        return f.img.decode().catch(() => {});
      })
      .then(() => {
        f.loaded = true;
        f.a.classList.add('pxe-loaded');
        f.a.classList.remove('pxe-error');
      })
      .catch(() => f.a.classList.add('pxe-error'))
      .finally(() => {
        f.loading = false;
      });
  }

  function loadNear(root) {
    const { frames, carousel } = root.__pxe;
    if (!carousel) return frames.forEach(loadFrame);
    const sc = carousel.scroller;
    const limit = sc.scrollLeft + sc.clientWidth * 2.5;
    for (const f of frames) {
      if (f.a.parentElement.offsetLeft <= limit) loadFrame(f);
    }
  }

  /** After X re-attached a block we built earlier, re-fetch images whose blobs were evicted. */
  function refreshImages(root) {
    for (const f of root.__pxe.frames) {
      if (f.loaded && !f.native && !liveObjectUrls.has(f.img.src)) {
        f.loaded = false;
        f.a.classList.remove('pxe-loaded');
        if (root.__pxe.visible) loadFrame(f);
      }
    }
  }

  const visibility = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        const root = en.target;
        root.__pxe.visible = en.isIntersecting;
        if (en.isIntersecting) loadNear(root);
      }
    },
    { rootMargin: '800px 0px 800px 0px' }
  );

  const resizes = new ResizeObserver((entries) => {
    for (const en of entries) {
      const root = en.target.closest('.pxe-media');
      if (root) layoutCarousel(root);
    }
  });

  /* ================================================================ */
  /* Full-screen viewer                                               */
  /* ================================================================ */

  const viewer = { el: null, items: [], index: 0, token: 0 };

  function openViewer(items, index) {
    closeViewer();
    const el = h('div', 'pxe-viewer', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Image viewer' });
    const stage = h('div', 'pxe-vstage');
    const img = h('img', 'pxe-vimg', { alt: '', draggable: 'true' });
    const imgLink = h('a', 'pxe-vlink', { target: '_blank', rel: 'noopener noreferrer' });
    imgLink.append(img);
    stage.append(imgLink);
    const close = iconButton('close', 'Close', 'pxe-btn pxe-vbtn pxe-vclose');
    const prev = iconButton('prev', 'Previous', 'pxe-btn pxe-vbtn pxe-vprev');
    const next = iconButton('next', 'Next', 'pxe-btn pxe-vbtn pxe-vnext');

    const credit = h('div', 'pxe-vcredit');
    const who = h('div', 'pxe-vwho');
    const title = h('a', 'pxe-vtitle', { target: '_blank', rel: 'noopener noreferrer' });
    const by = h('span', 'pxe-vby');
    const artist = h('a', 'pxe-vartist', { target: '_blank', rel: 'noopener noreferrer' });
    by.append('by ', artist);
    who.append(title, by);
    const count = h('span', 'pxe-vcount');
    const open = h('a', 'pxe-vopen', { target: '_blank', rel: 'noopener noreferrer' });
    open.textContent = 'Open on Pixiv';
    credit.append(who, count, open);

    el.append(stage, close, prev, next, credit);
    // Clicking the image itself does nothing (as on X); clicking around it closes.
    imgLink.addEventListener('click', (e) => {
      if (e.button === 0 && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) e.preventDefault();
    });
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target === stage) closeViewer();
    });
    close.addEventListener('click', closeViewer);
    prev.addEventListener('click', () => showViewer(viewer.index - 1));
    next.addEventListener('click', () => showViewer(viewer.index + 1));

    Object.assign(viewer, {
      el,
      items,
      index: index,
      parts: { stage, img, imgLink, prev, next, title, artist, count, open },
      prevFocus: document.activeElement,
      prevOverflow: document.documentElement.style.overflow,
    });
    document.body.append(el);
    document.documentElement.style.overflow = 'hidden';
    window.addEventListener('keydown', onViewerKey, true);
    window.addEventListener('resize', fitViewer);
    showViewer(index);
    close.focus({ preventScroll: true });
  }

  function showViewer(i) {
    if (!viewer.el || i < 0 || i >= viewer.items.length) return;
    viewer.index = i;
    const token = ++viewer.token;
    const { post, page, num, of } = viewer.items[i];
    const p = viewer.parts;

    viewer.el.dataset.pxePost = post.id;
    p.imgLink.href = post.url;
    p.img.alt = post.alt || post.title || '';
    p.title.textContent = post.title || 'Untitled';
    p.title.href = post.url;
    p.artist.textContent = post.userName || 'pixiv user';
    p.artist.href = post.userUrl;
    p.open.href = post.url;
    p.count.textContent = of > 1 ? `${num} / ${of}` : '';
    p.prev.classList.toggle('pxe-hidden', i === 0);
    p.next.classList.toggle('pxe-hidden', i === viewer.items.length - 1);
    fitViewer();

    // Show whatever we already have (timeline-sized image), then swap in the 1200px one.
    const quick = cachedBlobUrl(page.regular) || cachedBlobUrl(page.small);
    if (quick) p.img.src = quick;
    else p.img.removeAttribute('src');
    getBlobUrl(page.regular, true)
      .then((src) => {
        if (token === viewer.token) p.img.src = src;
      })
      .catch(() => {});
    for (const j of [i + 1, i - 1]) {
      const it = viewer.items[j];
      if (it) getBlobUrl(it.page.regular).catch(() => {});
    }
  }

  function fitViewer() {
    if (!viewer.el) return;
    const { stage, img } = viewer.parts;
    const { page } = viewer.items[viewer.index];
    const r = stage.getBoundingClientRect();
    const f = Math.min(r.width / page.w, r.height / page.h, 1);
    img.style.width = `${Math.floor(page.w * f)}px`;
    img.style.height = `${Math.floor(page.h * f)}px`;
  }

  function onViewerKey(e) {
    if (!viewer.el) return;
    // Swallow everything so X's keyboard shortcuts (like, reply, j/k...) don't fire underneath.
    e.stopImmediatePropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      closeViewer();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      showViewer(viewer.index - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      showViewer(viewer.index + 1);
    }
  }

  function closeViewer() {
    if (!viewer.el) return;
    viewer.el.remove();
    viewer.el = null;
    viewer.token++;
    document.documentElement.style.overflow = viewer.prevOverflow || '';
    window.removeEventListener('keydown', onViewerKey, true);
    window.removeEventListener('resize', fitViewer);
    setHoverPost(null);
    if (viewer.prevFocus && viewer.prevFocus.isConnected) viewer.prevFocus.focus({ preventScroll: true });
  }

  /* ================================================================ */
  /* Right-click "Open on Pixiv"                                      */
  /* ================================================================ */
  // Chrome builds the context menu before an async message could change it,
  // so the item is shown/hidden as the pointer enters/leaves our images, and
  // the click handler asks this script which work was right-clicked. (Firefox
  // also asks when the menu opens, and corrects the item if needed.)

  let hoverPostId = null;
  let contextTarget = null;

  function postFrom(node) {
    const el = node instanceof Element ? node.closest('[data-pxe-post]') : null;
    return el ? postInfo.get(el.dataset.pxePost) || null : null;
  }

  function setHoverPost(post) {
    const id = post ? post.id : null;
    if (id === hoverPostId) return;
    hoverPostId = id;
    send({ type: 'pxe:menu', post: post ? { id: post.id, title: post.title, userName: post.userName } : null }).catch(() => {});
  }

  document.addEventListener('pointerover', (e) => setHoverPost(postFrom(e.target)), true);
  window.addEventListener('blur', () => setHoverPost(null));
  document.addEventListener('visibilitychange', () => document.hidden && setHoverPost(null));
  document.addEventListener(
    'contextmenu',
    (e) => {
      const post = postFrom(e.target);
      contextTarget = post ? { url: post.url, title: post.title, userName: post.userName } : null;
      if (post) setHoverPost(post);
    },
    true
  );

  ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'pxe:getContextTarget') {
      sendResponse(contextTarget);
      return false;
    }
    return false;
  });

  /* ================================================================ */
  /* Composer: toolbar button, attach panel, attachment preview       */
  /* ================================================================ */
  // X's classic post box is a Draft.js editor. Its text is changed only
  // through events Draft itself handles (paste to insert, cut to remove), so
  // X's character counter, Post button and drafts all stay in sync. The 2027
  // layout's post box is a plain <textarea>, edited the way typing would.
  // The token stays visible in the text box: it's what people without the
  // extension will see.

  const EDITOR_SEL = '[data-testid^="tweetTextarea_"][role="textbox"], [data-composer] textarea';
  const AVATAR_SEL = '[data-testid^="UserAvatar-Container"], .x-avatar';
  const isTextarea = (editor) => editor.tagName === 'TEXTAREA';
  // Outline "P" in a rounded square, drawn with strokes so it matches X's 2px icons.
  const ATTACH_ICON = ['M7 3h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4z', 'M9.75 17V7.5h3a2.75 2.75 0 0 1 0 5.5h-3'];

  const composeStates = new WeakMap(); // editor -> state
  const trackedEditors = new Set();
  let lastEditor = null;

  document.addEventListener(
    'focusin',
    (e) => {
      const ed = e.target instanceof Element ? e.target.closest(EDITOR_SEL) : null;
      if (ed) lastEditor = ed;
    },
    true
  );
  // Typing in a <textarea> changes no DOM by itself: look again after each edit.
  document.addEventListener(
    'input',
    (e) => {
      if (e.target instanceof HTMLTextAreaElement && e.target.matches(EDITOR_SEL)) scheduleScan();
    },
    true
  );

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- Draft.js text helpers ---------- */

  const draftBlocks = (editor) => [...editor.querySelectorAll('[data-block="true"]')];

  /** The editor's plain text, blocks joined with "\n" (what X will post). */
  function draftText(editor) {
    if (isTextarea(editor)) return editor.value;
    const blocks = draftBlocks(editor);
    return blocks.length ? blocks.map((b) => b.textContent).join('\n') : editor.textContent;
  }

  /** Map a plain-text offset to a DOM position Draft understands. */
  function draftPoint(editor, index) {
    const blocks = draftBlocks(editor);
    if (!blocks.length) return [editor, 0];
    let pos = 0;
    for (let i = 0; i < blocks.length; i++) {
      const len = blocks[i].textContent.length;
      if (index <= pos + len || i === blocks.length - 1) return pointInBlock(blocks[i], Math.min(len, Math.max(0, index - pos)));
      pos += len + 1;
    }
    return [editor, 0];
  }

  function pointInBlock(block, offset) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let acc = 0;
    let last = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (offset <= acc + n.nodeValue.length) return [n, offset - acc];
      acc += n.nodeValue.length;
      last = n;
    }
    if (last) return [last, last.nodeValue.length];
    return [block.querySelector('[data-offset-key]') || block, 0]; // empty line
  }

  function selectRange(editor, from, to) {
    const [sn, so] = draftPoint(editor, from);
    const [en, eo] = draftPoint(editor, to);
    const r = document.createRange();
    r.setStart(sn, so);
    r.setEnd(en, eo);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  async function focusEditor(editor) {
    if (document.activeElement !== editor) {
      editor.focus({ preventScroll: true });
      await nextFrame(); // Draft restores its own caret on focus; let that happen first
    }
  }

  /**
   * Draft only learns about a new selection from the browser's 'selectionchange'
   * event, which arrives as a separate task. Waiting a frame isn't enough (a
   * frame can come first), so wait for the event itself; Draft (registered
   * earlier) handles it before we continue. Falls back to a timeout when the
   * selection didn't actually change.
   */
  async function selectAndSettle(editor, from, to, maxWait = 150) {
    const settled = new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        document.removeEventListener('selectionchange', finish);
        clearTimeout(timer);
        setTimeout(resolve, 0);
      };
      const timer = setTimeout(finish, maxWait);
      document.addEventListener('selectionchange', finish);
    });
    selectRange(editor, from, to);
    await settled;
    await nextFrame();
  }

  /** A paste/cut event carrying `text`, as Draft's own handlers read it. */
  function clipboardEvent(type, text) {
    const init = { bubbles: true, cancelable: true };
    const data = new DataTransfer();
    if (text) data.setData('text/plain', text);
    const ev = new ClipboardEvent(type, { ...init, clipboardData: data });
    if (!text || (ev.clipboardData && ev.clipboardData.getData('text/plain') === text)) return ev;
    // Firefox ignores the standard `clipboardData` member and takes the
    // content through its own `dataType` / `data` members instead.
    return new ClipboardEvent(type, { ...init, dataType: 'text/plain', data: text });
  }

  const textareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');

  /**
   * 2027 post box: replace [from, to) of the <textarea> with text. execCommand
   * edits it like typing does (undo keeps working, and React gets its usual
   * input event); if that's refused, set the value and announce it instead.
   */
  async function textareaEdit(ta, from, to, text) {
    const before = ta.value;
    const expected = before.slice(0, from) + text + before.slice(to);
    if (expected === before) return before;
    if (document.activeElement !== ta) ta.focus({ preventScroll: true });
    ta.setSelectionRange(from, to);
    try {
      document.execCommand(text ? 'insertText' : 'delete', false, text);
    } catch {
      // not supported here: handled below
    }
    if (ta.value !== expected) {
      textareaValue.set.call(ta, expected);
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: text ? 'insertFromPaste' : 'deleteByCut', data: text || null }));
    }
    const caret = from + text.length;
    if (ta.value === expected) ta.setSelectionRange(caret, caret);
    await nextFrame();
    return ta.value;
  }

  /** Replace [from, to) with text the way a paste would (from === to inserts). Returns the new text. */
  async function draftPaste(editor, from, to, text, maxWait) {
    if (isTextarea(editor)) return textareaEdit(editor, from, to, text);
    await focusEditor(editor);
    await selectAndSettle(editor, from, to, maxWait);
    editor.dispatchEvent(clipboardEvent('paste', text));
    await nextFrame();
    return draftText(editor);
  }

  /** Insert text at the end of the post, the way a paste would. */
  async function draftAppend(editor, text) {
    const before = draftText(editor);
    if ((await draftPaste(editor, before.length, before.length, text)) !== before) return true;
    if (isTextarea(editor)) return false;
    // Fallback: native insertion of a single line, which Draft reconciles like
    // spellcheck edits. Only into a line that already has text: native edits
    // to an empty Draft line replace a node React owns and can crash X's page.
    const blocks = draftBlocks(editor);
    const lastLine = blocks.length ? blocks[blocks.length - 1].textContent : '';
    if (!lastLine) return false;
    await selectAndSettle(editor, before.length, before.length);
    document.execCommand('insertText', false, ` ${text.trim().replace(/\s*\n\s*/g, ' ')}`);
    await nextFrame();
    return draftText(editor) !== before;
  }

  /** Delete [from, to) from the post, the way a cut would (Draft removes it from its own state). */
  async function draftDelete(editor, from, to) {
    if (isTextarea(editor)) {
      const before = editor.value;
      return (await textareaEdit(editor, from, to, '')) !== before;
    }
    await focusEditor(editor);
    const before = draftText(editor);
    await selectAndSettle(editor, from, to);
    editor.dispatchEvent(clipboardEvent('cut', ''));
    await sleep(30); // Draft applies a cut on the next tick
    await nextFrame();
    // No native-delete fallback on purpose: it can crash X's React tree.
    // If this ever fails, the token is still plain text the user can delete.
    return draftText(editor) !== before;
  }

  /* ---------- where things go ---------- */

  /** The text column next to the avatar, and the block holding the editor. */
  function composerColumn(editor) {
    for (let a = editor; a && a.parentElement; a = a.parentElement) {
      const col = a.parentElement;
      const prev = col.previousElementSibling;
      if (prev && (prev.matches(AVATAR_SEL) || prev.querySelector(AVATAR_SEL))) {
        // The 2027 reply box lays its column out as a grid of fixed cells: stay in the text's cell.
        if (getComputedStyle(col).display.includes('grid')) return { column: a, anchor: a.lastElementChild || a };
        return { column: col, anchor: a };
      }
      if (col === document.body) break;
    }
    return null;
  }

  function composerRootOf(toolbar) {
    const composer = toolbar.closest('[data-composer]');
    if (composer) return composer;
    let a = toolbar.parentElement;
    for (let i = 0; a && i < 25; i++, a = a.parentElement) {
      if (a.querySelector(EDITOR_SEL)) return a;
    }
    return null;
  }

  /* ---------- toolbar button ---------- */

  function withAlpha(color, alpha) {
    const n = (color.match(/[\d.]+/g) || []).map(Number);
    return n.length >= 3 ? `rgba(${n[0]}, ${n[1]}, ${n[2]}, ${alpha})` : `rgba(29, 155, 240, ${alpha})`;
  }

  function injectButton(toolbar) {
    if (toolbar.querySelector('[data-pxe-attach]')) return;
    const gif = toolbar.querySelector('[data-testid="gifSearchButton"]');
    const template = (gif && gif.closest('[role="presentation"]')) || toolbar.querySelector('[role="presentation"]');
    if (!template) return;

    // Clone one of X's own toolbar items so size, spacing and colors match exactly.
    const item = template.cloneNode(true);
    item.setAttribute('data-pxe-attach', '');
    item.querySelectorAll('input').forEach((n) => n.remove());
    item.querySelectorAll('[data-testid]').forEach((n) => n.removeAttribute('data-testid'));
    const btn = item.querySelector('button, [role="button"]');
    const svg = btn && btn.querySelector('svg');
    if (!btn || !svg) return;
    btn.setAttribute('aria-label', 'Add pixiv artwork');
    btn.removeAttribute('tabindex');
    btn.removeAttribute('aria-disabled');
    btn.removeAttribute('disabled');
    btn.classList.remove('r-icoktb'); // X's "disabled" opacity, in case the GIF button was disabled
    btn.style.backgroundColor = 'rgba(0, 0, 0, 0)';
    svg.replaceChildren(attachGlyph());
    const tint = getComputedStyle(svg.parentElement || btn).color;
    item.style.setProperty('--pxe-tool-hover', withAlpha(tint, 0.1));

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePanel(toolbar);
    });
    template.after(item);
  }

  function attachGlyph() {
    const g = document.createElementNS(SVG_NS, 'g');
    for (const d of ATTACH_ICON) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      p.setAttribute('style', 'fill: none; stroke: currentColor; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round;');
      g.append(p);
    }
    return g;
  }

  /**
   * 2027 post box: no test IDs, so find the GIF button by its icon and copy it
   * (X's button styles, hover included, come along with its classes).
   */
  function injectButton2027(composer) {
    if (composer.querySelector('[data-pxe-attach]')) return;
    const gifIcon = composer.querySelector('svg[data-icon="icon-gif"]');
    const gif = gifIcon && gifIcon.closest('button');
    if (!gif) return;
    const btn = gif.cloneNode(true);
    for (const a of ['id', 'disabled', 'aria-disabled', 'data-disabled', 'tabindex', 'aria-describedby', 'data-base-ui-tooltip-trigger']) btn.removeAttribute(a);
    btn.setAttribute('data-pxe-attach', '2027');
    btn.setAttribute('type', 'button');
    btn.setAttribute('aria-label', 'Add pixiv artwork');
    btn.title = 'Add pixiv artwork'; // X's own tooltip isn't wired to a copy
    const svg = btn.querySelector('svg');
    if (!svg) return;
    svg.removeAttribute('data-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.replaceChildren(attachGlyph());
    // Keep the text box focused (as X's own buttons do) and keep X's handlers out of it.
    for (const type of ['pointerdown', 'mousedown']) {
      btn.addEventListener(type, (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
    }
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePanel(composer);
    });
    // The home timeline's toolbar is a list that hides what doesn't fit: go after it, not in it.
    (gif.closest('[data-truncated-list]') || gif).after(btn);
  }

  /* ---------- per-editor state ---------- */

  function editorState(editor) {
    let st = composeStates.get(editor);
    if (!st) {
      st = {
        key: '', // normalized token block currently shown
        items: [], // [{id, pages}] as shown (pages: null = all images)
        box: h('div', 'pxe-compose'),
        panel: null,
        preview: null,
        media: null,
        posts: [],
        missing: [],
        seq: 0,
        pendingKey: null,
        timer: 0,
        skipDebounce: false,
        writing: false,
        dirty: false,
      };
      composeStates.set(editor, st);
      trackedEditors.add(editor);
    }
    return st;
  }

  function processEditor(editor) {
    const place = composerColumn(editor);
    if (!place) return;
    const st = editorState(editor);
    if (st.box.parentElement !== place.column) place.anchor.after(st.box);
    if (st.writing) return; // our own token rewrite is in progress
    const parsed = parseTrailing(draftText(editor));
    const key = parsed ? parsed.key : '';
    if (key === (st.pendingKey !== null ? st.pendingKey : st.key)) return;
    const items = parsed ? parsed.items : [];

    // Same works, only the image choice changed: update the checkboxes in place.
    if (st.media && items.length && sameIds(items.map((i) => i.id), st.items.map((i) => i.id))) {
      clearTimeout(st.timer);
      st.pendingKey = null;
      st.key = key;
      st.items = items;
      refreshPicker(st);
      return;
    }

    // While something is being typed ("p:15344" is already a valid old ID,
    // "p:123/1," is momentarily no token at all), wait until it settles.
    st.pendingKey = key;
    clearTimeout(st.timer);
    const apply = () => {
      st.pendingKey = null;
      if (key !== st.key) {
        st.key = key;
        st.items = items;
        renderPreview(editor, st);
      }
    };
    if (st.skipDebounce) {
      st.skipDebounce = false;
      apply();
    } else {
      st.timer = setTimeout(apply, items.length ? 500 : 350);
    }
  }

  function removeComposeUI(editor, st) {
    st.seq++;
    clearTimeout(st.timer);
    st.pendingKey = null;
    st.box.remove();
    st.panel = null;
    st.preview = null;
    st.media = null;
    st.box.replaceChildren();
    st.key = '';
    st.items = [];
    composeStates.delete(editor);
    trackedEditors.delete(editor);
  }

  /* ---------- choosing which images go in the post ---------- */

  function togglePick(editor, st, postId, n, button) {
    const post = postInfo.get(postId);
    const items = st.items.map((it) => ({ ...it }));
    const item = items.find((it) => it.id === postId);
    if (!post || !item) return;
    const all = post.pages.map((_, i) => pageNo(post, i));
    const chosen = new Set(chosenNumbers(post, item) || all);
    if (chosen.has(n)) {
      if (chosen.size === 1) {
        // A work needs at least one image; remove the whole work with ✕ instead.
        if (button) {
          button.classList.remove('pxe-pick-nope');
          void button.offsetWidth;
          button.classList.add('pxe-pick-nope');
        }
        return;
      }
      chosen.delete(n);
    } else {
      chosen.add(n);
    }
    // Keep the concrete choice; writeToken spells it in the shortest form.
    const list = all.filter((x) => chosen.has(x));
    item.parts = list.length === all.length ? [null] : [{ inc: list.map((x) => [x, x]), exc: [] }];
    st.items = items;
    refreshPicker(st);
    writeToken(editor, st);
  }

  /**
   * The token block for these works, each in its shortest spelling
   * ("p:ʛԝϨ-ɒ,ʛԂစ" with short codes on). `posts` gives image counts.
   */
  function blockFor(items, posts) {
    const parts = items.map((it) => {
      const post = posts.find((p) => p.id === it.id);
      if (!post) return it.text; // couldn't load it: keep exactly what was written
      const total = totalOf(post);
      return tokenItem(it.id, resolvePages(it, total), total, !!settings.compact);
    });
    return `p:${parts.join(',')}`;
  }

  /** Rewrite the token block to match st.items. Serialized; bursts of clicks collapse. */
  async function writeToken(editor, st) {
    st.dirty = true;
    if (st.writing) return;
    st.writing = true;
    try {
      for (let guard = 0; st.dirty && guard < 10; guard++) {
        st.dirty = false;
        const text = draftText(editor);
        const parsed = parseTrailing(text);
        if (!parsed) break;
        const block = blockFor(st.items, st.posts);
        if (parsed.key === block) continue;
        const expected = text.slice(0, parsed.blockStart) + block;
        const after = await draftPaste(editor, parsed.blockStart, text.length, block);
        if (after !== expected && after === text + block) {
          // Draft still had the old caret and appended instead of replacing:
          // replace old + appended together, giving the selection more time.
          await draftPaste(editor, parsed.blockStart, after.length, block, 600);
        }
      }
    } finally {
      st.writing = false;
      // Trust the post box: show what it really says now.
      const now = parseTrailing(draftText(editor));
      if (now) {
        st.key = now.key;
        st.items = now.items;
        refreshPicker(st);
      }
      scheduleScan();
    }
  }

  function refreshPicker(st) {
    if (st.media) showPicks(st.media, picksOf(st.items));
    renderCaption(st);
  }

  function renderCaption(st) {
    const caption = st.preview && st.preview.querySelector('.pxe-compose-caption');
    if (!caption) return;
    const picks = picksOf(st.items);
    const parts = st.posts.map((p) => {
      const total = p.pages.length;
      const shown = chosenPages(p, picks.get(p.id)).length;
      const rating = p.xRestrict ? (p.xRestrict >= 2 ? ' · R-18G' : ' · R-18') : '';
      const count = total > 1 ? (shown < total ? ` · ${shown} of ${total} images` : ` · all ${total} images`) : '';
      return `“${p.title || 'Untitled'}” by ${p.userName || 'pixiv user'}${rating}${count}`;
    });
    if (st.missing.length) parts.push(`couldn't load ${st.missing.map((id) => makeToken(id)).join(', ')}`);
    caption.textContent = `pixiv · ${parts.join(' / ')}`;
    caption.classList.toggle('pxe-compose-caption--error', !!st.missing.length && !st.posts.length);
    const hint = st.preview.querySelector('.pxe-compose-hint');
    if (hint) hint.hidden = !st.posts.some((p) => p.pages.length > 1);
  }

  function scanComposers() {
    for (const ed of trackedEditors) {
      const st = composeStates.get(ed);
      if (!ed.isConnected && st) removeComposeUI(ed, st);
    }
    for (const tb of document.querySelectorAll('[data-testid="toolBar"]')) injectButton(tb);
    for (const composer of document.querySelectorAll('[data-composer]')) injectButton2027(composer);
    for (const ed of document.querySelectorAll(EDITOR_SEL)) processEditor(ed);
  }

  function resetComposers() {
    for (const ed of [...trackedEditors]) {
      const st = composeStates.get(ed);
      if (st) removeComposeUI(ed, st);
    }
    document.querySelectorAll('[data-pxe-attach]').forEach((n) => n.remove());
  }

  /* ---------- "attached" preview under the text ---------- */

  function renderPreview(editor, st) {
    const seq = ++st.seq;
    if (st.preview) {
      visibility.unobserve(st.preview.querySelector('.pxe-media') || st.preview);
      st.preview.remove();
      st.preview = null;
      st.media = null;
    }
    if (!st.items.length) return;
    const ids = st.items.map((it) => it.id);

    Promise.allSettled(ids.map(getPost)).then((results) => {
      if (seq !== st.seq || !editor.isConnected) return;
      st.posts = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      st.missing = ids.filter((id, i) => results[i].status !== 'fulfilled');

      const wrap = h('div', 'pxe-compose-preview');
      if (st.posts.length) {
        // Every image of the work, each with a checkbox; unticked ones stay out of the post.
        const media = buildMedia(st.posts, false, { picker: true, layout: isTextarea(editor) ? '2027' : 'classic' });
        media.classList.add('pxe-media--compose');
        media.__pxe.onPick = (postId, n) => {
          const t = media.__pxe.toggles.find((x) => x.postId === postId && x.n === n);
          togglePick(editor, st, postId, n, t && t.button);
        };
        const remove = iconButton('close', 'Remove pixiv artwork', 'pxe-btn pxe-compose-remove');
        remove.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const text = draftText(editor);
          const parsed = parseTrailing(text);
          st.skipDebounce = true;
          if (!parsed || !(await draftDelete(editor, parsed.removeFrom, text.length))) st.skipDebounce = false;
          scheduleScan();
        });
        // On the image box itself (a single image can be narrower than the column).
        (media.firstElementChild || media).append(remove);
        wrap.append(media);
        st.media = media;
      }
      wrap.append(h('div', 'pxe-compose-caption'));
      const hint = h('div', 'pxe-compose-hint');
      hint.textContent = 'Untick any images you want to leave out of the post.';
      wrap.append(hint);

      st.preview = wrap;
      st.box.append(wrap);
      refreshPicker(st);
      if (st.media) {
        visibility.observe(st.media);
        if (st.media.__pxe.carousel) resizes.observe(st.media.__pxe.carousel.box);
      }
    });
  }

  /* ---------- attach panel (opens inline, like X's poll editor) ---------- */

  function togglePanel(toolbar) {
    const root = composerRootOf(toolbar);
    if (!root) return;
    const editor = lastEditor && lastEditor.isConnected && root.contains(lastEditor) ? lastEditor : root.querySelector(EDITOR_SEL);
    if (!editor) return;
    processEditor(editor);
    const st = composeStates.get(editor);
    if (!st) return;
    if (st.panel) closePanel(st, editor);
    else openPanel(editor, st);
  }

  function closePanel(st, editor, refocus = true) {
    if (!st.panel) return;
    st.panel.remove();
    st.panel = null;
    if (refocus && editor && editor.isConnected) editor.focus();
  }

  function openPanel(editor, st) {
    const panel = h('div', 'pxe-attach', { role: 'group', 'aria-label': 'Attach pixiv artwork' });
    const head = h('div', 'pxe-attach-head');
    const title = h('span', 'pxe-attach-title');
    title.textContent = 'Attach pixiv artwork';
    const close = iconButton('close', 'Close', 'pxe-attach-x');
    head.append(title, close);

    const input = h('input', 'pxe-attach-input', {
      type: 'text',
      placeholder: 'Paste a pixiv link or ID',
      spellcheck: 'false',
      autocomplete: 'off',
      'aria-label': 'pixiv link or ID',
    });

    const info = h('div', 'pxe-attach-info');
    const thumb = h('div', 'pxe-attach-thumb');
    const thumbImg = h('img', '', { alt: '' });
    thumb.append(thumbImg);
    const meta = h('div', 'pxe-attach-meta');
    const line1 = h('div', 'pxe-attach-line1');
    const line2 = h('div', 'pxe-attach-line2');
    meta.append(line1, line2);
    info.append(thumb, meta);

    const actions = h('div', 'pxe-attach-actions');
    const hint = h('span', 'pxe-attach-hint');
    const cancel = h('button', 'pxe-pill pxe-pill--outline', { type: 'button' });
    cancel.textContent = 'Cancel';
    const attach = h('button', 'pxe-pill pxe-pill--primary', { type: 'button', disabled: '' });
    attach.textContent = 'Attach';
    actions.append(hint, cancel, attach);
    panel.append(head, input, info, actions);

    let currentId = null;
    let seq = 0;
    const show = (state, a = '', b = '') => {
      info.dataset.state = state;
      line1.textContent = a;
      line2.textContent = b;
    };
    show('empty');
    hint.textContent = '';

    async function lookup() {
      const id = extractId(input.value);
      if (id === currentId) return;
      currentId = id;
      const my = ++seq;
      thumbImg.removeAttribute('src');
      thumb.classList.remove('pxe-loaded');
      if (!id) {
        attach.disabled = true;
        hint.textContent = '';
        return show(input.value.trim() ? 'error' : 'empty', input.value.trim() ? 'Not a pixiv artwork link' : '');
      }
      attach.disabled = true;
      const tok = makeToken(id, null, 0, !!settings.compact);
      hint.textContent = `${tok} · ${tok.length} characters`;
      show('loading', 'Looking it up…');
      try {
        const post = await getPost(id);
        if (my !== seq) return;
        const pages = post.pages.length;
        const rating = post.xRestrict ? (post.xRestrict >= 2 ? ' · R-18G' : ' · R-18') : '';
        show('ok', post.title || 'Untitled', `by ${post.userName || 'pixiv user'} · ${pages} ${pages === 1 ? 'image' : 'images'}${rating}`);
        attach.disabled = false;
        const src = await getBlobUrl(post.pages[0].small || post.pages[0].regular, true);
        if (my !== seq) return;
        thumbImg.src = src;
        thumb.classList.add('pxe-loaded');
      } catch (e) {
        if (my !== seq) return;
        if (e && e.code === 'not-found') {
          show('error', 'No pixiv work with that ID');
        } else {
          // e.g. R-18 while logged out of pixiv: still attachable, just no preview.
          show('warn', "Couldn't load a preview", 'You can still attach it.');
          attach.disabled = false;
        }
      }
    }

    let timer = 0;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(lookup, 200);
    });
    input.addEventListener('paste', () => setTimeout(lookup, 0));

    async function doAttach() {
      const id = currentId;
      if (!id || attach.disabled) return;
      closePanel(st, editor, false);
      const text = draftText(editor);
      const parsed = parseTrailing(text);
      const short = !!settings.compact;
      st.skipDebounce = true; // the ID is complete; show the preview right away
      let ok;
      if (parsed) {
        if (parsed.ids.includes(id)) {
          st.skipDebounce = false;
          return editor.focus();
        }
        // Add the work to the existing token: "p:ʛԝϨ" -> "p:ʛԝϨ,ʛԂစ" (rewritten in the current style).
        const block = `${blockFor(parsed.items, st.posts)},${tokenItem(id, null, 0, short)}`;
        ok = (await draftPaste(editor, parsed.blockStart, text.length, block)) !== text;
      } else if (!text.trim()) {
        ok = await draftAppend(editor, makeToken(id, null, 0, short));
      } else {
        // Put the token on its own line after a blank line.
        const newlines = (text.match(/\s*$/)[0].match(/\n/g) || []).length;
        ok = await draftAppend(editor, '\n'.repeat(Math.max(0, 2 - newlines)) + makeToken(id, null, 0, short));
      }
      if (!ok) st.skipDebounce = false;
      scheduleScan();
    }

    attach.addEventListener('click', (e) => {
      e.preventDefault();
      doAttach();
    });
    cancel.addEventListener('click', (e) => {
      e.preventDefault();
      closePanel(st, editor);
    });
    close.addEventListener('click', (e) => {
      e.preventDefault();
      closePanel(st, editor);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doAttach();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closePanel(st, editor);
      }
    });
    // Keep typing/pasting in our box from reaching X's composer handlers.
    for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'cut', 'copy', 'click', 'mousedown', 'pointerdown']) {
      panel.addEventListener(type, (e) => e.stopPropagation());
    }

    st.panel = panel;
    st.box.prepend(panel);
    input.focus({ preventScroll: true });
  }

  /* ================================================================ */
  /* Startup                                                          */
  /* ================================================================ */

  const pageObserver = new MutationObserver(scheduleScan);
  const themeObserver = new MutationObserver(applyTheme);

  function shutdown() {
    alive = false;
    pageObserver.disconnect();
    themeObserver.disconnect();
  }

  function start() {
    applyTheme();
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
    if (document.body) themeObserver.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
    pageObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    scheduleScan();
  }

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    let changed = false;
    for (const key of Object.keys(DEFAULTS)) {
      if (changes[key]) {
        settings[key] = changes[key].newValue === undefined ? DEFAULTS[key] : changes[key].newValue;
        changed = true;
      }
    }
    if (changed) resetAll();
  });

  ext.storage.sync
    .get(DEFAULTS)
    .then((s) => {
      settings = { ...DEFAULTS, ...s };
    })
    .catch(() => {})
    .finally(start);
})();
