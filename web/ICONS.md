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

## Open Graph tags

They describe a SIGN-IN BOX, because that is what `/` is: it bounces to `/login`
while the landing page sits unrouted (see `App.tsx`). They used to describe the
landing page, headline and all, which meant posting the link anywhere unfurled a
marketing card for a page nobody could reach.

`og:image` / `og:url` must be ABSOLUTE (Discord and Twitter will not resolve a
relative one), so they name the prod host even when served from dev.

`og-cover.jpg` is deliberately no longer referenced. It is the landing page's
card and belongs with it; the small logo is the honest unfurl for a closed beta.
Both files are still in `public/` ready for the landing page to ship.

`twitter:card` is `summary`, not `summary_large_image`: a large card is mostly
empty space around a 512px logo, and there is no longer a 1200x630 image to fill
it.
