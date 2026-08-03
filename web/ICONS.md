# Icons, favicons and link unfurls

Notes that used to live as comments inside `public/favicon.svg` and `index.html`.
Both of those files are served verbatim to every visitor, so the reasoning lives
here instead. Keep it here.

## favicon.svg

Accent-coloured tile, white bold R. Kept as SVG so it stays crisp at every tab
size and tracks the same brand values as the top bar and login mark.

The corners are rounded there and ONLY there. `rx=4` in a 32-unit viewBox is
12.5%, the same proportion as the footer badge's 2px on 16px (`.brand-mark.sm`),
so the tab reads like the footer mark. The in-app `.brand-mark` on the header and
login stays square by request: full-bleed sharp corners are the house style, but
at 16px in a tab they read as harsh.

**Never write a double hyphen inside an XML comment in an SVG.** It is illegal,
and it does not degrade gracefully: the whole file fails to parse, the browser
renders no icon at all, and the tab silently keeps showing whatever it had
cached before. Naming a CSS token in the usual way cost the icon exactly that,
unnoticed, until 2026-07-27. (Now largely moot for this file, since it carries no
comments at all.)

## The `?v=` cache-buster in index.html

Not decoration. Browsers keep favicons in a store keyed by URL that a hard reload
does NOT clear, and Cloudflare edge-caches `.svg` for 4h. Both kept serving the
pre-redesign icon. **Bump `v` on every icon change**, on all four tags.

`favicon-32.png` and `apple-touch-icon.png` are the raster fallbacks for anything
that will not take an SVG icon: Safari's tab bar, pinned tiles, Discord/Slack
link unfurls. Generate them from the same SVG through Chromium so they cannot
drift.

## favicon.ico

Not referenced from the markup, and that is the point: `/favicon.ico` is fetched
by URL convention by clients that never parse the HTML. Googlebot is one, and its
404 was the only crawl error Search Console had on the site (fixed 2026-08-03).

`node scripts/favicon-ico.mjs` builds it from `favicon.svg`: one container with
16, 32 and 48px PNG frames. nginx serves it from an exact-match location with
`try_files $uri =404` so a missing file can never fall through to the SPA shell
and answer an icon request with `text/html`.

**The R in the mark is never Archivo, for anyone.** An SVG loaded as an image is
sandboxed and cannot fetch a webfont, and a favicon is always an image, so the
letterform resolves down the fallback chain written into the file. The generator
renders under that same condition on purpose. Loading Archivo into it would make
the `.ico` disagree with the `.svg` beside it in the same `<head>`.

## Open Graph tags

They describe the LANDING PAGE, which is what `/` has served since the landing
page shipped. (For a while before that they described the sign-in box, because
`/` bounced to `/login` and unfurling a marketing card for a page nobody could
reach was worse than a dull card. That is history now.)

The strings live in `src/marketing/pages.tsx`, in the `slug: ""` entry, and
`index.html` carries a copy because it is also the shell for every route the
prerenderer does not bake. **Change both or the unfurl and the page disagree.**

They are the most-read copy on the site. A link pasted into a Discord channel is
seen by everyone in it; the page behind it is opened by a few. Two rules follow:
no em dash (2026-08-03: one in the title was the whole reason this section got
rewritten), and the description leads with "free" and ends with the Discord,
because those are the two things a stranger is deciding on.

`og:image` / `og:url` must be ABSOLUTE (Discord and Twitter will not resolve a
relative one), so they name the prod host even when served from dev.

`og-cover.jpg` is the 1200x630 card, and `twitter:card` is `summary_large_image`
to match: at that size the image is a banner above the text rather than a
thumbnail beside it. **Do not hand-edit the jpg** — `node scripts/og-cover.mjs`
builds it from the design tokens and the same map render the landing hero uses.
The first cover was hand-drawn and then advertised a headline the page had
dropped two rewrites earlier, unnoticed for months, because the only place it
renders is somebody else's Discord.

The `?v=` on `og:image` is the same cache-buster as the favicons and it is not
optional. Discord re-serves the image through `media.discordapp.net` keyed on
the source URL, and Cloudflare edge-caches the jpg; with the same URL both keep
showing the old card long after the deploy, which looks exactly like a failed
deploy. The version appears twice: `index.html` and the JSON-LD block in
`scripts/prerender.mjs`. Bump both.

Discord also caches the *unfurl itself* per URL for hours. After a release, a
posted link may still show the old card even once the image URL has changed;
posting `https://rustbot.ccdray.com/?x=1` once is the quickest way to see the
new one.
