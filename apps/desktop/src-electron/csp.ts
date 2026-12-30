// Production Content-Security-Policy of the desktop window. Pure module so a test can parse it.
// img-src allows https: because signed image URLs point at the Supabase storage host.
export const DESKTOP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://allye-api.devshire.app https://*.supabase.co wss://*.supabase.co; font-src 'self' data:; object-src 'none'; base-uri 'self'";
