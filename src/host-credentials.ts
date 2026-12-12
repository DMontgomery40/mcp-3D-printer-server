/**
 * Scope configured environment printer credentials to the configured default host/port.
 *
 * When a caller overrides `host` (or `port` for HTTP printer backends, or a
 * `printer://<host>/...` resource URI) to target a different printer than the configured
 * default, environment secrets (`API_KEY`, `BAMBU_TOKEN`, `BAMBU_SERIAL`) must not be
 * attached automatically. Callers targeting another printer must pass its own credentials.
 */

import { octoPrintBaseUrl } from "./printers/octoprint-address.js";

type NormalizedHost =
  | { kind: "url"; origin: string }
  | { kind: "host"; host: string };

export function normalizeHostIdentity(raw: string): NormalizedHost | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      // Never treat a URL carrying userinfo (e.g. http://192.168.1.50@evil.com) as matching the default host.
      if (parsed.username || parsed.password) return null;
      return { kind: "url", origin: `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}` };
    } catch {
      return null;
    }
  }
  // Reject whitespace, userinfo (@), paths, queries, fragments, or backslashes in bare hostnames.
  if (/[\s@/?#\\]/.test(trimmed)) return null;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end < 2) return null;
    const after = trimmed.slice(end + 1);
    if (after && !/^:\d{1,5}$/.test(after)) return null;
    return { kind: "host", host: trimmed.toLowerCase() };
  }
  return { kind: "host", host: trimmed.toLowerCase() };
}

export function isConfiguredDefaultHost(requestedHost: unknown, defaultHost: string): boolean {
  if (requestedHost === undefined || requestedHost === null) return true;
  const raw = String(requestedHost).trim();
  if (!raw) return true;
  const req = normalizeHostIdentity(raw);
  const def = normalizeHostIdentity(defaultHost);
  if (!req || !def) return false;
  if (req.kind === "url" && def.kind === "url") return req.origin === def.origin;
  if (req.kind === "host" && def.kind === "host") return req.host === def.host;
  return false;
}

export function isConfiguredDefaultTarget(
  requestedHost: unknown,
  requestedPort: unknown,
  defaultHost: string,
  defaultPort: string,
): boolean {
  if (!isConfiguredDefaultHost(requestedHost, defaultHost)) return false;
  const rawPort = String(requestedPort ?? "").trim();
  if (rawPort && rawPort !== String(defaultPort).trim()) return false;
  // A reverse proxy can serve several independent OctoPrint instances on one origin.
  // Compare the same base URL as the transport, including the case-sensitive path.
  const rawHost = String(requestedHost ?? "").trim();
  if (rawHost && /^https?:\/\//i.test(rawHost)) {
    try {
      return octoPrintBaseUrl(rawHost, defaultPort) === octoPrintBaseUrl(defaultHost, defaultPort);
    } catch { return false; }
  }
  return true;
}

export function resolvePrinterHostCredentials(input: {
  requestedHost: unknown;
  requestedPort: unknown;
  requestedApiKey: unknown;
  requestedBambuSerial: unknown;
  requestedBambuToken: unknown;
  defaultHost: string;
  defaultPort: string;
  defaultApiKey: string;
  defaultBambuSerial: string;
  defaultBambuToken: string;
}): {
  host: string;
  port: string;
  apiKey: string;
  bambuSerial: string;
  bambuToken: string;
  sameDefaultHost: boolean;
  sameDefaultHttpTarget: boolean;
} {
  const rawHost = input.requestedHost !== undefined && input.requestedHost !== null ? String(input.requestedHost).trim() : "";
  const rawPort = input.requestedPort !== undefined && input.requestedPort !== null ? String(input.requestedPort).trim() : "";
  const sameDefaultHost = isConfiguredDefaultHost(rawHost, input.defaultHost);
  const sameDefaultHttpTarget = isConfiguredDefaultTarget(rawHost, rawPort, input.defaultHost, input.defaultPort);
  const host = rawHost || input.defaultHost;
  const port = rawPort || input.defaultPort;
  const explicitApiKey = input.requestedApiKey !== undefined && input.requestedApiKey !== null ? String(input.requestedApiKey) : "";
  const explicitSerial = input.requestedBambuSerial !== undefined && input.requestedBambuSerial !== null ? String(input.requestedBambuSerial) : "";
  const explicitToken = input.requestedBambuToken !== undefined && input.requestedBambuToken !== null ? String(input.requestedBambuToken) : "";
  return {
    host,
    port,
    apiKey: explicitApiKey || (sameDefaultHttpTarget ? input.defaultApiKey : ""),
    bambuSerial: explicitSerial || (sameDefaultHost ? input.defaultBambuSerial : ""),
    bambuToken: explicitToken || (sameDefaultHost ? input.defaultBambuToken : ""),
    sameDefaultHost,
    sameDefaultHttpTarget,
  };
}
