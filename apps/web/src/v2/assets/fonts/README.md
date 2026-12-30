# Self-hosted fonts (ALY-68: BR-07, AC-10, D-08)

No font binary is committed here. Inter and JetBrains Mono come from official npm packages,
pinned exactly in `apps/web/package.json`, and Vite bundles their woff2 into `dist/assets`
(`inter-latin-wght-normal-<hash>.woff2`, `jetbrains-mono-latin-ext-wght-normal-<hash>.woff2`, ...).

| Family | Package | Version | Files used | License |
| --- | --- | --- | --- | --- |
| Inter | `@fontsource-variable/inter` | 5.3.0 | `files/inter-latin-wght-normal.woff2`, `files/inter-latin-ext-wght-normal.woff2` | SIL OFL 1.1, `node_modules/@fontsource-variable/inter/LICENSE` |
| JetBrains Mono | `@fontsource-variable/jetbrains-mono` | 5.3.0 | `files/jetbrains-mono-latin-wght-normal.woff2`, `files/jetbrains-mono-latin-ext-wght-normal.woff2` | SIL OFL 1.1, `node_modules/@fontsource-variable/jetbrains-mono/LICENSE` |

Why packages and not a CDN: the Electron CSP allows `font-src 'self' data:` only, so fonts must
come from the app origin (no `fonts.googleapis.com` / `fonts.gstatic.com`). Why not committed
woff2: the packages carry their licenses and exact versions, and `bun.lock` pins the integrity.

The `@font-face` rules live in `src/v2/tokens/fonts.css` (family names `Inter` and `JetBrains Mono`,
which Tailwind's `fontFamily` uses; weights come from the variable axis, `font-display: swap`).
`scripts/check-bundle.mjs` (`assertFonts`) checks the emitted woff2 and the absence of third-party
font URLs for both the web and the `--desktop` build. Press Start 2P was dropped with the Google
import: nothing in `src` uses it (the `pixel` family in `tailwind.config.ts` falls back to monospace).

Dropped subsets: only latin and latin-ext are shipped. The cyrillic, cyrillic-ext, greek, greek-ext
and vietnamese subsets the old Google import served are not; user content in those scripts falls
back to the system font stack. Press Start 2P is dropped as well (unused; the Tailwind `pixel`
family falls back to monospace).
