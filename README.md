# Pixiv Embeds for X

A Chrome extension that shows pixiv artwork inside posts on X (Twitter) as if it were attached to the post.

The images are never uploaded to X. A post only contains a short text token: `p:ʛԝϨ` (a short code, 5 characters) or the readable `p:153667911`:

* **With the extension:** the token disappears and the pixiv work's pages show up exactly where X puts attached images (single image, or X's horizontal multi-image strip), in X's light / dim / dark theme.
* **Without the extension:** people just see the token.

The artist stays credited: right-click any embedded image and choose **Open on Pixiv: "title" by artist**, or click the image to open the full-screen viewer, which shows the title, the artist and an *Open on Pixiv* button.

## Install

1. Get the files: **Code → Download ZIP** on this page (then unzip it), or `git clone` the repository.
2. Open `chrome://extensions` (or `edge://extensions`, or any Chromium browser's extensions page).
3. Turn on **Developer mode** (top-right).
4. Click **Load unpacked** and select the folder that contains `manifest.json`.
5. Reload any open x.com tabs.

Updating: replace the files (or `git pull`), click the reload icon on the extension's card, then reload x.com.

## Posting

**From X's post box:**

1. Click the **P** button in the toolbar, next to GIF.
2. Paste a pixiv link (or ID). The panel shows the work's title, artist and page count.
3. Press **Attach**.

The token is added to the end of your post. The artwork shows under the text like an attached photo, with an ✕ to remove it. Attach again to add more works.

**Choosing images:** by default every image of the work is included. In the post-box preview, multi-image works have a check circle on each image. Untick the ones you don't want: they dim, the token updates and the caption shows e.g. "66 of 68 images". Tick them again to bring them back. Each work needs at least one image; to drop a whole work, use ✕.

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

The layout follows X's own rules, measured from saved X pages:

| Images | Layout |
|---|---|
| 1 | Shown in full at its real shape, up to 510px tall. Wide panoramas take the full width, uncropped. |
| 2 | Sized so **both are visible in full** side by side (X's rule: height = (width − 20) / (aspect₁ + aspect₂)). A tall + a wide image fit together. |
| 3+ | A strip showing the first image plus most of the second (height = (width − 4) / (aspect₁ + 0.67 × aspect₂)). The rest scroll in with X's round arrow buttons. |

Images keep their real shape in the strip; nothing is cropped unless it's extremely tall or wide (beyond 1:4 / 6:1).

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

## How it works

* **`parse.js`** finds the trailing token(s) in a post's text.
* **`content.js` / `content.css`**
  * **Timeline:** hides the token by trimming the existing text nodes (React's own nodes stay in place), then inserts the media block where X's media goes. The geometry comes from X's own CSS, recovered by matching X's atomic class names: 4px gaps, 8px/16px rounding, the 510px cap, and arrows inset 4px.
  * **Composer:** clones X's GIF button so the **P** button matches the toolbar exactly. The attach panel opens inline in the post box, like X's poll editor. The token is added and removed through paste/cut events that X's Draft.js editor handles itself, so X's character counter, Post button and drafts stay in sync.
* **`background.js`** (service worker) looks works up with pixiv's web API (`/ajax/illust/{id}` and `/pages`) and downloads the images.

Images are fetched by the service worker for two reasons:

* `i.pximg.net` refuses requests that don't carry a pixiv `Referer`.
* x.com's Content-Security-Policy doesn't allow pixiv as an image source.

A `declarativeNetRequest` session rule sets the Referer **only for the extension's own requests** (`tabIds: [-1]`), so your normal browsing of pixiv and other sites is untouched. The page shows the images as `blob:` URLs, which X allows. Lookups are cached for the browser session.

## Privacy

* The extension talks to `www.pixiv.net` and `i.pximg.net` only, and only for works referenced in posts you scroll past or attach.
* Requests to pixiv's API include your pixiv cookies, so you see what pixiv would show you. That's needed for R-18 works, which pixiv only serves to logged-in accounts with R-18 enabled.
* Settings are stored with `chrome.storage.sync`, so they follow your browser profile.

## Limitations

* Only people with the extension see the images. Everyone else sees the token.
* X features built on real attachments don't apply. Embedded works don't appear in the profile **Media** tab, media search, or X's own photo viewer (the extension has its own viewer).
* In the post box the token stays visible as text. That's deliberate, because it's exactly what people without the extension will see.
* Quoted posts aren't expanded; the quote card shows the token.
* Animated (ugoira) works show their first frame.
* It depends on X's page structure (`article`, `data-testid="tweetText"`, `toolBar`, `tweetTextarea_*`). If X changes it, the selectors in `content.js` may need an update.

## Reporting problems

Found a post that doesn't embed right, a layout that looks off, or an X update that broke something? Please [open an issue](../../issues). These details help:

* the browser and version
* the token used (e.g. `p:ʛԝϨ`)
* a screenshot

Pull requests are welcome too.

## License

[MIT](LICENSE).

This project isn't affiliated with or endorsed by pixiv or X. It only reads content that pixiv already serves to you, and all artwork stays the property of its artists. Please credit them.
