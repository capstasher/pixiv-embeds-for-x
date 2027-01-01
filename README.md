# Pixiv Embeds for X

A browser extension for Chrome and Firefox that shows pixiv artwork inside posts on X (Twitter) as if it were attached to the post.

The images are never uploaded to X. A post only contains a short text token: `p:ʛԝϨ` (a short code, 5 characters) or the readable `p:153667911`:

* **With the extension:** the token disappears and the pixiv work's pages show up exactly where X puts attached images (single image, or X's horizontal multi-image strip), in X's light / dim / dark theme.
* **Without the extension:** people just see the token.

The artist stays credited: right-click any embedded image and choose **Open on Pixiv: "title" by artist**, or click the image to open the full-screen viewer, which shows the title, the artist and an *Open on Pixiv* button.

It works with **X's redesigned site** (rolled out at the turn of 2027) and with **the earlier design**, in case X switches back or still shows you the old one. Each post is matched to the design it comes in.

## Install

### Chrome, Edge and other Chromium browsers

1. Download the Chrome `.zip` from the [latest release](../../releases/latest) and unzip it. (Or use the source: **Code → Download ZIP**, or `git clone` the repository.)
2. Open `chrome://extensions` (or `edge://extensions`, or any Chromium browser's extensions page).
3. Turn on **Developer mode** (top-right).
4. Click **Load unpacked** and select the folder that contains `manifest.json`.
5. Reload any open x.com tabs.

Updating: replace the files (or `git pull`), click the reload icon on the extension's card, then reload x.com.

### Firefox

Needs Firefox 140 or newer. Download `pixiv-embeds-for-x-<version>-firefox.xpi` from the [releases page](../../releases) (included from version 1.1.0), or build it from the source with `python tools/build.py` (see [Building](#building)).

Regular Firefox only installs an add-on for good once Mozilla has signed it, and this one isn't signed yet. Until then:

* **Any Firefox, until it restarts:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick the `.xpi`. Firefox removes temporary add-ons when it closes, so repeat this after each restart.
* **Firefox Developer Edition, Nightly or ESR, permanently:** in `about:config`, set `xpinstall.signatures.required` to `false`. Then open `about:addons`, click the gear icon → **Install Add-on From File…** and pick the `.xpi`.

Then reload any open x.com tabs. With a build from source, you can also pick `dist/firefox/manifest.json` instead of the `.xpi`.

**Other Firefox-based browsers** (Zen, LibreWolf, Floorp, Waterfox, …) install it the same way. See [Browser support](#browser-support) for which ones work.

**Private windows:** Firefox only runs an add-on in private windows if you allow it. Open `about:addons`, click Pixiv Embeds for X, and set **Run in Private Windows** to *Allow*. Browsers that are always private, like Mullvad Browser and Tor Browser, need this too. (In Chrome, the same switch is **Allow in Incognito** on the extension's details page.)

## Browser support

| Browser | Status |
|---|---|
| Chrome, Edge | Supported (Chrome 111 or newer). |
| Brave, Vivaldi, Opera and other Chromium browsers | Should work, but not tested. |
| Firefox 140 or newer | Supported. Tested on Firefox 162 (the current release) and 153 ESR. Not signed by Mozilla yet, see [Install](#firefox). |
| Zen, LibreWolf, Floorp | Should work. They're built on Firefox 162, which passed the full test suite. LibreWolf was also tested with its own privacy settings. |
| Waterfox, Mullvad Browser, Tor Browser | Should work. They're built on Firefox 153 ESR, which passed the full test suite. Mullvad Browser and Tor Browser need [private windows allowed](#firefox). |
| Pale Moon, Basilisk, SeaMonkey | Not supported. They kept Firefox's old add-on system, which can't run modern extensions like this one. |
| Firefox for Android | Not tested. |

The forks were tested on the Firefox versions they're built on, not in each fork's own build. If one misbehaves, please [open an issue](../../issues). See also the [browser-specific limitations](#browser-specific).

## Posting

**From X's post box:**

1. Click the **P** button in the toolbar: next to GIF, or at the end of the row in the redesigned home-timeline post box.
2. Paste a pixiv link (or ID). The panel shows the work's title, artist and page count.
3. Press **Attach**.

The token is added to the end of your post. The artwork shows under the text like an attached photo, with an ✕ to remove it. Attach again to add more works.

**Choosing images:** by default every image of the work is included. In the post-box preview, multi-image works have a check circle on each image. Untick the ones you don't want: they dim, the token updates and the caption shows e.g. "66 of 68 images". Tick them again to bring them back. Each work needs at least one image. ✕ removes all of the attached pixiv artwork.

The token is always written in the **shortest possible form**, to use as few characters as possible. For example, a 68-image work without images 4 and 31 becomes `p:ʛɇʉ-ɔ-ɯ` (9 characters; readable: `p:153427500/-4,-31`, 18) rather than listing the 66 images you kept. The extension compares every way of writing the choice (included images, excluded images, or both) and picks the shortest.

### Short codes

By default the extension writes the pixiv ID as a **3-letter code** instead of 9 digits: `p:ʛԝϨ` = `p:153667911`. That saves 6 characters per work, and image choices shrink too.

| What | Short code | Readable |
|---|---|---|
| one work | `p:ʛԝϨ` (5) | `p:153667911` (11) |
| all but image 2 | `p:ʛԝϨ-ɒ` (7) | `p:153667911/-2` (14) |
| 68 images without 4 and 31 | `p:ʛɇʉ-ɔ-ɯ` (9) | `p:153427500/-4,-31` (18) |
| two works, one with a choice | `p:ʛԝϨɑɓ,ʛԂစ` (11) | `p:153667911/1,3 p:153630074` (27) |

How it works:

* **The alphabet.** The ID is written in base 1429, using letters that X counts as **one character each**. X's counter (twitter-text) gives everything in U+0000–U+10FF weight 1; most other characters, such as CJK and emoji, count as 2. Three characters is the minimum possible: two would need over 12,000 weight-1 symbols, and only ~4,300 code points exist in that range.
* **Choosing the letters.** Every letter is:
  * left-to-right
  * a plain letter, not a combining mark
  * free of any Unicode decomposition, so no normalization can change it
  * at least as old as Unicode 5.2
* **Image choices.** Image numbers are single letters (ɑ = 1, ɒ = 2, …), so no commas are needed: `-ɒ` means all but image 2, `ɒ~ɕ` means images 2–5.
* **Verified.** Checked against X's own counting library: each of the 1,429 letters counts as 1, and the tokens never become links, hashtags or mentions.
* **No false matches.** Rarely used letters come first in the alphabet, so a real code always starts with one of them. An everyday word after `p:` (say `p:привет`) decodes to an impossible ID and is ignored.

The catch: people without the extension see gibberish they can't look up on pixiv. If you'd rather keep readable tokens, turn **Short codes** off in the popup. Both forms are always read, so old posts keep working either way.

**By hand:** end the post with a readable token (short codes are meant to be written by the extension):

```
look at this!

p:123456789
```

* The token has to be at the **very end** of the post. A post that mentions `p:123456789` mid-sentence is left alone. `p:` needs at least 5 digits, so things like `p:12` never match.
* Several works: `p:111111 p:222222` or `p:111111,222222`. Their pages are combined into one strip.
* Only some images: add `/` and the image numbers (counting from 1, as pixiv does).

  | Token | Shows |
  |---|---|
  | `p:123456789/1,3` | images 1 and 3 |
  | `p:123456789/2-5` | images 2 to 5 |
  | `p:123456789/-4,-31` | all images **except** 4 and 31 |
  | `p:123456789/-4-9` | all except 4 to 9 |
  | `p:123456789/1-30,-4` | images 1 to 30, except 4 |

  Without a `/` part, all images are shown. Numbers that don't exist are ignored; if a selection ends up empty, all images are shown.
* Full-width IME input (`ｐ：１２３４５６７８９`) works too.
* Older posts using the long forms (`pixiv:123`, `#pixiv 123`, …) are still recognized.
* The toolbar popup also has a converter: paste a pixiv link (or open the popup while on a pixiv artwork page) and copy the token.

## How images are laid out

The layout follows X's own rules, so embedded works look like photos attached on X. The two designs size images differently.

**X's redesigned site** (rules and constants taken from X's own code):

| Images | Layout |
|---|---|
| 1 | Shown whole. Upright images are up to 510px tall; wider ones fill the width, uncropped. |
| 2+ | A strip 0.68 × the width tall, or taller: enough for two images to fit side by side, or for the first image plus 67% of the second. At most 1.24 × the width. No image is wider than 80% of the strip; wider ones are cropped at the sides. Images snap to the middle and the rest scroll in with the arrow buttons. |

Like X's own strips, it runs under the avatar column and out to the edges of the post. Corners and borders use X's theme values, including its squircle corners in browsers that can draw them.

**The earlier design** (measured from saved X pages):

| Images | Layout |
|---|---|
| 1 | Shown in full at its real shape, up to 510px tall. Wide panoramas take the full width, uncropped. Very tall images (beyond 1:2) are cropped to the top. |
| 2 | Sized so **both are visible in full** side by side (X's rule: height = (width − 20) / (aspect₁ + aspect₂)). A tall + a wide image fit together. |
| 3+ | A strip showing the first image plus most of the second (height = (width − 4) / (aspect₁ + 0.67 × aspect₂)). The rest scroll in with X's round arrow buttons. |

Images keep their real shape in this strip; nothing is cropped unless it's extremely tall or wide (beyond 1:4 / 6:1).

### Posts that also have images attached on X

If a post has photos attached on X itself **and** a pixiv token, everything goes into **one strip**: the post's own photos first, then the pixiv images. For example, an artist can post a safe-for-work picture on X and embed variants from pixiv after it.

* The post's own photos look and behave as on X: clicking one opens X's own photo viewer, exactly as if you had clicked X's original. Right-click shows the normal browser menu, not "Open on Pixiv".
* R-18 pixiv images in a mixed strip get their own blur and **Show** button, so the X photo isn't hidden along with them. With R-18 set to *Show*, nothing is blurred; with *Don't embed*, only the X photos remain.
* Only plain photos are merged. Videos, GIFs, link cards, quoted posts, and anything X shows behind its own sensitive-content cover are left exactly as X renders them, and the pixiv images appear below them as before.
* X's own media block is only hidden, not removed. Turning the extension off brings it straight back.
* In X's post box, attached photos and the pixiv preview are still shown separately (X's attachment editing stays untouched); they're combined once the post is published.

## Settings (toolbar popup)

| Setting | Default | |
|---|---|---|
| Enabled | on | Turning it off removes the **P** button and puts every post's original text back. |
| Short codes | on | Write `p:ʛԝϨ` instead of `p:153667911` (see above). Off = readable tokens. Both are always read. |
| R-18 works | Blur until I click Show | Or *Show*, or *Don't embed* (the token stays visible). Uses the rating the artist chose on pixiv. |
| "pixiv" badge on images | off | A small badge in the style of X's "ALT" badge. |
| Max pages shown per work | 50 | Extra pages get a "+N View on Pixiv" tile; the viewer can still page through all of them. (Applies after the post's own image choice.) |

If the extension's site access is switched off (Firefox: `about:addons` → the extension → **Permissions**; Chrome: **Site access** → *On click*), nothing shows on X. The popup then says so and offers an **Allow** button.

## How it works

* **`parse.js`** finds the trailing token(s) in a post's text.
* **`content.js` / `content.css`**
  * **Timeline:** hides the token by trimming the existing text nodes (React's own nodes stay in place), then inserts the media block where X's media goes. In the earlier design, the geometry comes from X's CSS, recovered by matching its atomic class names: 4px gaps, 8px/16px rounding, the 510px cap, and arrows inset 4px. The redesign's strip sizing is X's own algorithm, and how far a strip may run past the text comes from the values X sets on each post (`--media-overhang-start` / `-end`).
  * **Composer:** clones X's GIF button so the **P** button matches the toolbar exactly. The attach panel opens inline in the post box, like X's poll editor. The token is added and removed in a way X's own editor handles, so X's character counter, Post button and drafts stay in sync:
    * **Redesign:** the post box is a plain text box. The token is typed into it the way the browser's own editing does (`insertText`), which also keeps undo working.
    * **Earlier design:** the post box is a Draft.js editor, so the token goes in through paste and cut events, which Draft handles itself.
* **`background.js`** (a service worker in Chrome, an event page in Firefox) looks works up with pixiv's web API (`/ajax/illust/{id}` and `/pages`) and downloads the images.

Images are fetched by the service worker for two reasons:

* `i.pximg.net` refuses requests that don't carry a pixiv `Referer`.
* x.com's Content-Security-Policy doesn't allow pixiv as an image source.

A `declarativeNetRequest` session rule sets the Referer **only for the extension's own requests** (`tabIds: [-1]`), so your normal browsing of pixiv and other sites is untouched. The page shows the images as `blob:` URLs, which X allows. Lookups are cached for the browser session.

## Privacy

* The extension talks to `www.pixiv.net` and `i.pximg.net` only, and only for works referenced in posts you scroll past or attach.
* Requests to pixiv's API include your pixiv cookies, so you see what pixiv would show you. That's needed for R-18 works, which pixiv only serves to logged-in accounts with R-18 enabled.
* Settings are stored in the browser's synced extension storage (`storage.sync`), so they follow your browser profile.
* Nothing is collected or sent anywhere else. (For Firefox this is declared as `data_collection_permissions: none`.)

## Limitations

* Only people with the extension see the images. Everyone else sees the token.
* X features built on real attachments don't apply. Embedded works don't appear in the profile **Media** tab, media search, or X's own photo viewer (the extension has its own viewer).
* In the post box the token stays visible as text. That's deliberate, because it's exactly what people without the extension will see.
* Quoted posts aren't expanded; the quote card shows the token.
* Animated (ugoira) works show their first frame.
* If pixiv can't find a work (deleted, private, or R-18 while you're logged out of pixiv), the token stays visible as text, as it does for people without the extension.
* It depends on X's page structure, which X changes without notice:
  * **Redesign:** posts in `article`s, the post text block, `data-composer` post boxes, and the GIF button's icon.
  * **Earlier design:** `data-testid` markers (`tweetText`, `toolBar`, `tweetTextarea_*`).

  If X changes them, the selectors in `content.js` may need an update.
* **Redesign support is new:** it was built and tested on saved copies of X's redesigned timeline, post page and post boxes, not yet on the live site. Untested so far:
  * X's sensitive-media covers
  * posts long enough to get a "Show more" link
  * reply boxes in the redesign: the pixiv preview is a little narrower there, because it sits in the text column next to the Reply button.

  If something looks off, please open an issue.

### Browser-specific

* **Firefox signing:** until Mozilla signs the add-on, regular Firefox only runs it as a temporary add-on, which is removed when Firefox closes (see [Install](#firefox)).
* **Firefox support is new:** it has been tested on saved X pages with live pixiv data, but not yet on x.com itself with a logged-in account. Firefox also keeps cookies more separate than Chrome does. If R-18 works don't load even though you're logged in to pixiv with R-18 enabled, please open an issue.
* **Private windows and Incognito:** the extension only runs there if you allow it (see [Install](#firefox)). Mullvad Browser and Tor Browser are always private, so they always need this.
* **LibreWolf** clears cookies when it closes by default. That logs you out of pixiv, so R-18 works stop loading after a restart until you log in again. To keep the login, add `https://www.pixiv.net` as an exception under **Settings → Privacy & Security → Cookies and Site Data → Manage Exceptions**.
* **Tor Browser:** at the *Safest* security level JavaScript is off, so X doesn't load at all. X and pixiv may also block or challenge connections over Tor; this hasn't been tested.
* **Pale Moon, Basilisk and SeaMonkey** can't run it (see [Browser support](#browser-support)).

## Building

Chrome loads the repository folder as it is. Firefox needs a slightly different `manifest.json` (it runs the background script as an event page instead of a service worker), so the release packages are built with:

```
python tools/build.py
```

That needs Python 3.8 or newer and nothing else. It writes to `dist/`:

* `chrome/` and `firefox/`: the unpacked extensions
* `pixiv-embeds-for-x-<version>-chrome.zip` and `pixiv-embeds-for-x-<version>-firefox.xpi`: the release packages

Both browsers run the same JavaScript. Only the manifest differs, and the Firefox one is generated from the root `manifest.json`, so there's one version number to change. The builds are reproducible: the same source always gives byte-identical packages.

## Reporting problems

Found a post that doesn't embed right, a layout that looks off, or an X update that broke something? Please [open an issue](../../issues). These details help:

* the browser (Chrome, Firefox, …) and its version
* whether X shows you its redesigned site or the earlier one
* the token used (e.g. `p:ʛԝϨ`)
* a screenshot

Pull requests are welcome too.

## License

[MIT](LICENSE).

This project isn't affiliated with or endorsed by pixiv or X. It only reads content that pixiv already serves to you, and all artwork stays the property of its artists. Please credit them.
