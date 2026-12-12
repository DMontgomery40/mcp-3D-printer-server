/** Shared with counterpart_setup_fields so offline printer lists can compare the addresses this MCP would use. */
export type UrlDefaults = {
  readonly scheme: "http" | "https";
  readonly port: number;
  readonly ignorePortsForUrl: readonly number[];
};
export const OCTOPRINT_URL_DEFAULTS: UrlDefaults = Object.freeze({
  scheme: "http", port: 80, ignorePortsForUrl: Object.freeze([80, 443]),
});

/**
 * OctoPrint's base URL. PRINTER_HOST is a host name or address (http on PRINTER_PORT, as before), or a URL for an
 * OctoPrint behind HTTPS or a reverse proxy at a sub-path ("https://octopi.local", "http://pi.lan/octoprint/").
 * A URL keeps its own port; PRINTER_PORT is added only when the URL has none and it isn't 80 or 443 (the
 * default this server passes), so "https://octopi.local" stays on 443. Sub-path installs are OctoPrint's
 * documented reverse-proxy setup (X-Script-Name): https://community.octoprint.org/t/reverse-proxy-configuration-examples/1107
 */
export function octoPrintBaseUrl(host: string, port: string): string {
  const raw = String(host ?? "").trim();
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error("PRINTER_HOST is not a valid URL."); }
    if (url.username || url.password) throw new Error("Put OctoPrint's API key in API_KEY, not in the PRINTER_HOST URL.");
    const extra = String(port ?? "").trim();
    // URL.port elides :80 on HTTP and :443 on HTTPS, including explicit ports.
    const hasPort = /^https?:\/\/[^/?#]*:\d+(?:[/?#]|$)/i.test(raw);
    if (!hasPort && !url.port && extra && !OCTOPRINT_URL_DEFAULTS.ignorePortsForUrl.some(value => String(value) === extra)) url.port = extra;
    url.search = ""; url.hash = "";
    return url.toString().replace(/\/+$/, "");
  }
  const portText = String(port ?? "").trim();
  const hostText = raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
  const base = `${OCTOPRINT_URL_DEFAULTS.scheme}://${hostText}`;
  return portText ? `${base}:${portText}` : base;
}
