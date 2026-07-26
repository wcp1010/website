# WC Phinney — site

A minimal two-page personal site: a home page and an about page. No essays,
no notes, no build step — static HTML, one stylesheet, and one script (the
drawing on the home page).

```
index.html         Home / landing (text left, attractor right)
about.html         About me
css/style.css      The whole design system (single warm-paper light theme)
js/attractor.js    The home-page drawing (see below)
assets/favicon.svg Favicon (yinit "C" initial)
```

## The drawing on the home page

The right half of the intro is the sine–cosine attractor

    x' = sin(x² − y² + a)      y' = cos(2xy + b)

drawn live in WebGL2 — a port of the native Metal renderer from the *pretty
thing* project, with every control frozen (5000 orbits, 256 iterations, a
4096² accumulation grid, crisp one-pixel deposits, a line seed cloud). The
parameters (a, b) drift on incommensurate sines, so the shape morphs and never
repeats, and the ink colour walks the hue wheel starting from `--accent`.

It has no frame or background of its own: the gradient's first stop is `--bg`,
so the square plate is invisible and the drawing sits directly on the paper.
If you change `--bg`, it follows automatically. Everything tunable lives in the
`CFG` object at the top of `js/attractor.js`. Browsers without WebGL2 (and
anyone with *reduce motion* set) get, respectively, blank paper and a single
still frame. It idles when scrolled out of view or when the tab is hidden.

## Run it

It's plain static files — open `index.html` in a browser, or serve the folder:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

## Editing

- **Text:** edit `index.html` (the intro paragraph + meta line, inside
  `.intro__text`) and `about.html`
  (the bio, the interests list, contact) directly.
- **Name:** search-replace `WC Phinney`.
- **Colours, fonts, spacing:** the `:root` tokens at the top of `css/style.css`
  (accent is `--accent`, the warm paper is `--bg`).
- **Add a page:** copy `about.html`, change the content, and add a link to it in
  the `<nav>` of both pages.

Body type is Adobe's *Source Serif 4* (loaded from Google Fonts); everything
else is the system sans.
