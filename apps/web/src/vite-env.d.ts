/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Web origin plus app base used by "Copy link" (e.g. `https://app.allye.app/hq`). Defaults to the current origin + `/hq`. */
  readonly VITE_KB_WEB_ORIGIN?: string
  /** Public landing site origin for the Terms and Privacy links. Defaults to `https://allye.app`. */
  readonly VITE_LANDING_URL?: string
  readonly VITE_DISCORD_INVITE_URL?: string
  /** Exactly `1` builds the kill worker and makes PwaBridge skip registration (ALY-273.7). */
  readonly VITE_PWA_KILL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
