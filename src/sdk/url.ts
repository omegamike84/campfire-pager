export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("Server URL is required");
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  const u = new URL(withScheme);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error(`Unsupported URL scheme: ${u.protocol}`);
  }
  const basePath = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.host.toLowerCase()}${basePath}`;
}

export function makeAccountKey(serverUrl: string, username: string): string {
  return `${normalizeServerUrl(serverUrl)}|${username.trim().toLowerCase()}`;
}
