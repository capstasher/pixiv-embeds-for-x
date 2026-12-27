/*
 * Pixiv Embeds for X: token parsing (shared by content script and popup).
 *
 * A post opts in by ENDING with one or more pixiv tokens, e.g.
 *
 *   look what I drew!
 *
 *   p:ʛԝϨ            (short code: 3 letters = pixiv ID 153667911)
 *
 * SHORT CODES (what the extension writes by default)
 *   p:ʛԝϨ            all images of the work
 *   p:ʛԝϨ-ɒ          all images except image 2
 *   p:ʛԝϨɑɓ          only images 1 and 3   (image n = ALPHABET[n]: ɑ 1, ɒ 2, ɓ 3, ɔ 4 …)
 *   p:ʛԝϨɒ~ɕ         images 2 to 5;  "-ɒ~ɕ" = all except 2 to 5
 *   p:ʛԝϨ,ʛԂစ        several works
 *   p:ʛɇʉ-ɔ-ɯ        a 68-image work without images 4 and 31 (9 characters;
 *                    readable form "p:153427500/-4,-31" is 18)
 * The ID is written in base 1429 using letters that X counts as ONE
 * character each (X's counter gives U+0000–U+10FF weight 1), so a 9-digit
 * pixiv ID takes 3 characters. Image numbers (1–200) are single letters too,
 * so selections need no commas. See ALPHABET for the rules.
 *
 * READABLE FORMS (also accepted; the extension can write these instead)
 *   p:123456789          all images
 *   p:123456789/1,3      only images 1 and 3 (numbered from 1, like on pixiv)
 *   p:123456789/2-5      a range
 *   p:123456789/-4,-31   all EXCEPT 4 and 31;  /-4-9 all except 4 to 9
 *   p:123456789/1-30,-4  mixed: 1 to 30, except 4
 *   p:111111 p:222222  or  p:111111,222222   several works
 *   pixiv:123  pixiv 123  pixiv#123  pixiv/123  #pixiv 123   (older long forms)
 * Full-width characters typed with a Japanese IME ("ｐ：１２３…") also work.
 *
 * Tokens must come at the very end of the post, so an ordinary post that only
 * mentions an ID somewhere in its text is left alone. Readable "p:" IDs need
 * at least 5 digits. When the extension writes a selection it always uses
 * the shortest spelling (encodePages).
 */
(function (root) {
  'use strict';

  const MAX_IDS = 10;
  const MAX_PAGE = 200; // pixiv's limit per work
  const MAX_ID = 2147483647; // pixiv IDs are far below this (≈1.5e8 in 2026)

  /* ---------------------------------------------------------------- */
  /* Short-code alphabet                                              */
  /* ---------------------------------------------------------------- */
  // 1429 letters, generated from Unicode 15.0 data. Rules: a letter (Lu/Ll/Lo),
  // left-to-right, no canonical or compatibility decomposition (so no
  // normalization can change it), not combining, assigned in Unicode 5.2 or
  // earlier, inside U+00C0–U+10FF (X counts these as 1 character). Thai/Lao
  // prepended vowels are left out.
  // Order matters: digit value = position. Rarely used letters (IPA, Latin
  // Extended…) come first and everyday Greek/Cyrillic/Latin-1 letters last;
  // since IDs stay below 2^31, a real code's first letter is always among the
  // first 1052, so an ordinary word written after "p:" decodes to an
  // impossible ID and is ignored.
  // NEVER CHANGE THIS LIST: old posts would decode to different works.
  const ALPHABET_SPEC =
    '250-2af 180-19f 1a2-1ae 1b1-1c3 1dd 1e4-1e5 1f6-1f7 21c-21d 220-225 234-24f 110-111 126-127 131 ' +
    '138 141-142 14a-14b 152-153 166-167 460-475 478-481 48a-4c0 4c3-4cf 4d4-4d5 4d8-4d9 4e0-4e1 ' +
    '4e8-4e9 4f6-4f7 4fa-525 370-373 376-377 37b-37d 3cf 3d7-3ef 3f3 3f7-3f8 3fa-3ff 531-556 561-586 ' +
    '10a0-10c5 10d0-10fa 904-928 92a-930 932-933 935-939 93d 950 960-961 972 979-97f 985-98c 98f-990 ' +
    '993-9a8 9aa-9b0 9b2 9b6-9b9 9bd 9ce 9e0-9e1 9f0-9f1 a05-a0a a0f-a10 a13-a28 a2a-a30 a32 a35 ' +
    'a38-a39 a5c a72-a74 a85-a8d a8f-a91 a93-aa8 aaa-ab0 ab2-ab3 ab5-ab9 abd ad0 ae0-ae1 b05-b0c ' +
    'b0f-b10 b13-b28 b2a-b30 b32-b33 b35-b39 b3d b5f-b61 b71 b83 b85-b8a b8e-b90 b92-b93 b95 b99-b9a ' +
    'b9c b9e-b9f ba3-ba4 ba8-baa bae-bb9 bd0 c05-c0c c0e-c10 c12-c28 c2a-c33 c35-c39 c3d c58-c59 ' +
    'c60-c61 c85-c8c c8e-c90 c92-ca8 caa-cb3 cb5-cb9 cbd cde ce0-ce1 cf1-cf2 d05-d0c d0e-d10 d12-d28 ' +
    'd2a-d39 d3d d60-d61 d7a-d7f d85-d96 d9a-db1 db3-dbb dbd dc0-dc6 f00 f40-f42 f44-f47 f49-f4c ' +
    'f4e-f51 f53-f56 f58-f5b f5d-f68 f6a-f6c f88-f8b 1000-1025 1027-102a 103f 1050-1055 105a-105d ' +
    '1061 1065-1066 106e-1070 1075-1081 108e e01-e30 e32 e45 e81-e82 e84 e87-e88 e8a e8d e94-e97 ' +
    'e99-e9f ea1-ea3 ea5 ea7 eaa-eab ead-eb0 eb2 ebd c6 d0 d8 de-df e6 f0 f8 fe 391-3a1 3a3-3a9 ' +
    '3b1-3c9 402 404-406 408-40b 40f-418 41a-438 43a-44f 452 454-456 458-45b 45f';

  const ALPHABET = [];
  for (const part of ALPHABET_SPEC.split(' ')) {
    const [a, b] = part.split('-').map((x) => parseInt(x, 16));
    for (let cp = a; cp <= (b || a); cp++) ALPHABET.push(String.fromCharCode(cp));
  }
  const BASE = ALPHABET.length; // 1429
  const INDEX = new Map(ALPHABET.map((c, i) => [c, i]));
  const CODE_LEN = 3; // 1429^3 ≈ 2.9e9 > MAX_ID

  // Regex character class for the alphabet (sorted code point runs).
  const ALPHA_CLASS = (() => {
    const cps = ALPHABET.map((c) => c.charCodeAt(0)).sort((x, y) => x - y);
    const hex = (n) => `\\u${n.toString(16).padStart(4, '0')}`;
    let out = '';
    for (let i = 0; i < cps.length; ) {
      let j = i;
      while (j + 1 < cps.length && cps[j + 1] === cps[j] + 1) j++;
      out += j > i ? `${hex(cps[i])}-${hex(cps[j])}` : hex(cps[i]);
      i = j + 1;
    }
    return `[${out}]`;
  })();

  /** Pixiv ID -> 3-letter code (null if out of range). */
  function encodeId(id) {
    let v = Number(id);
    if (!Number.isSafeInteger(v) || v < 1 || v > MAX_ID) return null;
    let s = '';
    for (let i = 0; i < CODE_LEN; i++) {
      s = ALPHABET[v % BASE] + s;
      v = Math.floor(v / BASE);
    }
    return v === 0 ? s : null;
  }

  /** 3-letter code -> pixiv ID string (null if it isn't a plausible ID). */
  function decodeId(code) {
    let v = 0;
    for (const c of code) {
      const d = INDEX.get(c);
      if (d === undefined) return null;
      v = v * BASE + d;
    }
    return v >= 1 && v <= MAX_ID ? String(v) : null;
  }

  /* ---------------------------------------------------------------- */
  /* Grammar                                                          */
  /* ---------------------------------------------------------------- */
  // No /i flag: case-insensitive matching could fold an alphabet letter into
  // a different code point. Case is spelled out where it's wanted.

  const A = ALPHA_CLASS;
  const NUM = '\\d{1,3}(?!\\d)';
  const PART = `-?${NUM}(?:-${NUM})?`;
  const PAGES = `${PART}(?:,${PART})*`; // readable selection
  const CSEL = `(?:-?${A}(?:~${A})?)*`; // short-code selection
  const DEC_ITEM = `\\d{5,12}(?:/${PAGES})?`;
  const CODE_ITEM = `${A}{${CODE_LEN}}${CSEL}`;
  const SHORT_ITEM = `(?:${DEC_ITEM}|${CODE_ITEM})`;
  const LONG_ITEM = `\\d{3,12}(?:/${PAGES})?`;
  const SEP = '\\s*[,、]\\s*';
  const SHORT = `[pP]:\\s*${SHORT_ITEM}(?:${SEP}${SHORT_ITEM})*`;
  const LONG = `#?[pP][iI][xX][iI][vV][\\s:#/]*${LONG_ITEM}(?:${SEP}${LONG_ITEM})*`;
  const GROUP = `(?:${SHORT}|${LONG})`;
  // Must not be glued to a preceding ASCII word ("xp:12345" doesn't count),
  // but may directly follow Japanese text or punctuation.
  const TRAILING = new RegExp(`(?<![A-Za-z0-9_#:])${GROUP}(?:\\s+${GROUP})*\\s*$`);
  const ITEM = new RegExp(`(\\d{3,12})(?:/(${PAGES}))?|(${A}{${CODE_LEN}})(${CSEL})`, 'g');
  const CTERM = new RegExp(`(-?)(${A})(?:~(${A}))?`, 'g');

  /* ---------------------------------------------------------------- */
  /* Image selections                                                 */
  /* ---------------------------------------------------------------- */

  function addRange(inc, exc, neg, a, b) {
    const hi = Number.isFinite(b) ? b : a;
    if (!(a >= 1) || hi < a) return;
    (neg ? exc : inc).push([a, Math.min(hi, MAX_PAGE)]);
  }

  /** Readable "1-30,-4" -> { inc: [[1, 30]], exc: [[4, 4]] }; null if nothing usable. */
  function parseSpec(spec) {
    if (!spec) return null;
    const inc = [];
    const exc = [];
    for (const raw of spec.split(',')) {
      const neg = raw.startsWith('-');
      const [a, b] = (neg ? raw.slice(1) : raw).split('-').map(Number);
      addRange(inc, exc, neg, a, b);
    }
    return inc.length || exc.length ? { inc, exc } : null;
  }

  /** Short-code selection ("-ɒ", "ɑɓ", "ɒ~ɕ") -> { inc, exc }; null if nothing usable. */
  function parseCodeSpec(spec) {
    if (!spec) return null;
    const inc = [];
    const exc = [];
    for (const m of spec.matchAll(CTERM)) {
      addRange(inc, exc, m[1] === '-', INDEX.get(m[2]), m[3] ? INDEX.get(m[3]) : undefined);
    }
    return inc.length || exc.length ? { inc, exc } : null;
  }

  /**
   * Which images (1..total) an item selects, as a sorted array.
   * No "inc" ranges means "start from all images". null means "all of them"
   * (also used when the selection is empty or invalid, so a post never ends
   * up showing nothing).
   */
  function resolvePages(item, total) {
    if (!item || !item.parts || !item.parts.length || item.parts.some((p) => !p)) return null;
    const chosen = new Set();
    for (const part of item.parts) {
      const base = new Set();
      if (part.inc.length) {
        for (const [a, b] of part.inc) for (let n = a; n <= Math.min(b, total); n++) base.add(n);
      } else {
        for (let n = 1; n <= total; n++) base.add(n);
      }
      for (const [a, b] of part.exc) for (let n = a; n <= b; n++) base.delete(n);
      for (const n of base) chosen.add(n);
    }
    if (!chosen.size || chosen.size >= total) return null;
    return [...chosen].sort((x, y) => x - y);
  }

  const digits = (n) => (n >= 100 ? 3 : n >= 10 ? 2 : 1);

  // How each spelling costs characters and is written.
  const READABLE = { num: digits, sep: 1, write: String, rangeMark: '-', join: ',' };
  const SHORTCODE = { num: () => 1, sep: 0, write: (n) => ALPHABET[n], rangeMark: '~', join: '' };

  /**
   * Exact search for the cheapest way to write a selection. Every image is
   * either under an "include" range or not, and under an "exclude" range or
   * not; ranges cost their characters ("12", "3-9", "-4", "-4-9", or one
   * letter per number in short codes) plus separators. A range can also be
   * split into single numbers where that's cheaper (short codes: "ɑɒ" beats
   * "ɑ~ɒ"). includeMode=false means no include ranges ("start from all").
   * Dynamic programming over the images; state = open/closed status of both
   * kinds of range.
   */
  function searchSpec(inS, total, includeMode, m) {
    const STATES = 18; // p * 6 + n * 2 + hasInclude; p, n: 0 closed, 1 open (1 image), 2 open (2+ images)
    const INF = 1e9;
    const open = (x) => m.num(x) + m.sep;
    const close = (state, end) => (state === 2 ? 1 + m.num(end) : 0);
    let cost = new Array(STATES).fill(INF);
    cost[0] = 0;
    const back = [];
    for (let x = 1; x <= total; x++) {
      const next = new Array(STATES).fill(INF);
      const from = new Array(STATES);
      const relax = (s2, c, rec) => {
        if (c < next[s2]) {
          next[s2] = c;
          from[s2] = rec;
        }
      };
      for (let s = 0; s < STATES; s++) {
        if (cost[s] >= INF) continue;
        const p = Math.floor(s / 6);
        const n = Math.floor(s / 2) % 3;
        const hp = s % 2;
        for (let cp = 0; cp <= (includeMode ? 1 : 0); cp++) {
          for (let cn = 0; cn <= 1; cn++) {
            if (Boolean((includeMode ? cp : 1) && !cn) !== Boolean(inS[x])) continue;
            // Positive range: continue it, or start a new one here.
            const pOpts = cp ? (p ? [[2, 0, 0], [1, close(p, x - 1) + open(x), 1]] : [[1, open(x), 1]]) : [[0, close(p, x - 1), 0]];
            // Negative range: same, with the "-" sign.
            const nOpts = cn ? (n ? [[2, 0, 0], [1, close(n, x - 1) + open(x) + 1, 1]] : [[1, open(x) + 1, 1]]) : [[0, close(n, x - 1), 0]];
            for (const [p2, pc, sp] of pOpts) {
              for (const [n2, nc, sn] of nOpts) {
                relax(p2 * 6 + n2 * 2 + (hp || cp ? 1 : 0), cost[s] + pc + nc, [s, cp, cn, sp, sn]);
              }
            }
          }
        }
      }
      back.push(from);
      cost = next;
    }
    let best = -1;
    let bestCost = INF;
    for (let s = 0; s < STATES; s++) {
      if (cost[s] >= INF || (includeMode && s % 2 === 0)) continue; // include mode must use an include range
      const c = cost[s] + close(Math.floor(s / 6), total) + close(Math.floor(s / 2) % 3, total);
      if (c < bestCost) {
        bestCost = c;
        best = s;
      }
    }
    if (best < 0) return null;
    // Walk back to recover the ranges.
    const cp = new Uint8Array(total + 2);
    const cn = new Uint8Array(total + 2);
    const sp = new Uint8Array(total + 2);
    const sn = new Uint8Array(total + 2);
    for (let x = total, s = best; x >= 1; x--) {
      const r = back[x - 1][s];
      [, cp[x], cn[x], sp[x], sn[x]] = r;
      s = r[0];
    }
    const ranges = (cover, starts, neg) => {
      const out = [];
      for (let x = 1; x <= total; x++) {
        if (!cover[x]) continue;
        let y = x;
        while (y + 1 <= total && cover[y + 1] && !starts[y + 1]) y++;
        out.push(`${neg ? '-' : ''}${m.write(x)}${y > x ? m.rangeMark + m.write(y) : ''}`);
        x = y;
      }
      return out;
    };
    const exc = ranges(cn, sn, true);
    return { text: [...ranges(cp, sp, false), ...exc].join(m.join), excludes: exc.length };
  }

  /**
   * The shortest selection text for `chosen` (sorted image numbers) out of
   * images 1..total. '' means all images.
   *   readable:  40 images without 4 and 31 -> "-4,-31";  1-30 without 4 -> "1-30,-4"
   *   short:     the same with one letter per number and no commas
   */
  function encodePages(chosen, total, short = false) {
    if (!chosen || !total) return '';
    const inS = new Uint8Array(total + 2);
    let count = 0;
    for (const n of chosen) {
      if (n >= 1 && n <= total && !inS[n]) {
        inS[n] = 1;
        count++;
      }
    }
    if (!count || count >= total) return '';
    const m = short ? SHORTCODE : READABLE;
    const a = searchSpec(inS, total, true, m);
    const b = searchSpec(inS, total, false, m);
    // Prefer the shorter; on a tie, the one with fewer exclusions.
    const pick = !a ? b : !b ? a : b.text.length < a.text.length || (b.text.length === a.text.length && b.excludes < a.excludes) ? b : a;
    return pick ? pick.text : '';
  }

  /* ---------------------------------------------------------------- */
  /* Tokens                                                           */
  /* ---------------------------------------------------------------- */

  /** One work inside a token, without the "p:" ("ʛԝϨ-ɒ" or "153667911/-2"). */
  function tokenItem(id, chosen = null, total = 0, short = false) {
    const code = short ? encodeId(id) : null;
    if (code) return code + (chosen && total ? encodePages(chosen, total, true) : '');
    const spec = chosen && total ? encodePages(chosen, total, false) : '';
    return `${id}${spec ? `/${spec}` : ''}`;
  }

  /** A whole token for one work: "p:ʛԝϨ" / "p:153667911/-2". */
  const token = (id, chosen = null, total = 0, short = false) => `p:${tokenItem(id, chosen, total, short)}`;

  /** Map full-width ASCII (U+FF01–FF5E) to ASCII. Length-preserving, so
   *  indices into the normalized string are valid in the original. */
  function normalize(text) {
    return text.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  }

  /**
   * Find the trailing pixiv token block in a post's text.
   * @returns {{ids: string[], items: {id, parts: ({inc, exc}|null)[], text: string}[],
   *            key: string, removeFrom: number, blockStart: number} | null}
   *   ids         unique pixiv illust IDs in order of appearance
   *   items       the works with their image selections (resolve with resolvePages);
   *               item.text is that work as written, without "p:" ("ʛԝϨ-ɒ", "111/-4")
   *   key         "p:" + item texts joined by "," (canonical form, for change detection)
   *   removeFrom  index where the token block (plus the whitespace before it) starts
   *   blockStart  index of the first token character
   */
  function parseTrailing(text) {
    if (!text || text.length < 5) return null;
    const norm = normalize(text);
    const m = TRAILING.exec(norm);
    if (!m) return null;
    const items = [];
    for (const d of m[0].matchAll(ITEM)) {
      let id;
      let part;
      let itemText;
      if (d[1]) {
        id = d[1].replace(/^0+(?=\d)/, '');
        part = parseSpec(d[2]);
        itemText = d[2] ? `${id}/${d[2]}` : id;
      } else {
        id = decodeId(d[3]);
        if (!id) continue; // not a plausible code (e.g. an ordinary word after "p:")
        part = parseCodeSpec(d[4]);
        itemText = d[3] + (d[4] || '');
      }
      const seen = items.find((it) => it.id === id);
      if (seen) {
        seen.parts.push(part); // same work twice: the selections add up
        seen.text += `,${itemText}`;
      } else if (items.length < MAX_IDS) {
        items.push({ id, parts: [part], text: itemText });
      }
    }
    if (!items.length) return null;
    let removeFrom = m.index;
    while (removeFrom > 0 && /\s/.test(norm[removeFrom - 1])) removeFrom--;
    const key = `p:${items.map((it) => it.text).join(',')}`;
    return { ids: items.map((it) => it.id), items, key, removeFrom, blockStart: m.index };
  }

  /** Pull a pixiv illust ID out of a URL, a token, or a bare number. */
  function extractId(input) {
    if (!input) return null;
    const s = normalize(String(input)).trim();
    const patterns = [
      /pixiv\.net\/(?:[a-z]{2}\/)?artworks\/(\d+)/i,
      /pixiv\.net\/i\/(\d+)/i,
      /[?&]illust_id=(\d+)/i,
      /^#?pixiv[\s:#/]*(\d+)$/i,
      /^p:\s*(\d+)$/i,
      /^(\d{3,12})$/,
    ];
    for (const re of patterns) {
      const m = s.match(re);
      if (m) return m[1].replace(/^0+(?=\d)/, '');
    }
    const code = s.match(new RegExp(`^[pP]:(${A}{${CODE_LEN}})`));
    return code ? decodeId(code[1]) : null;
  }

  root.PixivEmbedParse = Object.freeze({
    parseTrailing,
    extractId,
    normalize,
    token,
    tokenItem,
    resolvePages,
    encodePages,
    parseSpec,
    encodeId,
    decodeId,
    ALPHABET_SIZE: BASE,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
