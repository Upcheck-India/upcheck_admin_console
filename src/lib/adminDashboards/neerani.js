// Server-to-server client for the Neerani backend. The ERP user never holds,
// sees or sends a Neerani credential: this process authenticates with a
// dedicated staff key (NEERANI_ADMIN_KEY, also registered in the Neerani
// backend's ADMIN_STAFF_KEYS as `erp-console`, so Neerani's own access log
// attributes these calls to the ERP), and the ERP records the human in
// admin_dashboard_audit.

export class NeeraniError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function neeraniConfigured() {
  return !!(process.env.NEERANI_API_URL && process.env.NEERANI_ADMIN_KEY);
}

export async function neeraniCall(method, upstreamPath, { query, body } = {}) {
  if (!neeraniConfigured()) throw new NeeraniError('Neerani is not configured on this server', 503);
  const base = process.env.NEERANI_API_URL.trim().replace(/\/+$/, '');
  const key = process.env.NEERANI_ADMIN_KEY.trim();
  const qs = query && [...query.keys()].length ? `?${query.toString()}` : '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(`${base}/${upstreamPath}${qs}`, {
      method,
      headers: {
        'x-admin-key': key,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      // Pass the backend's own message through, never the key or a raw body.
      const msg = Array.isArray(parsed?.message) ? parsed.message.join(', ') : parsed?.message;
      // Logged without the key, so a misrouted call (wrong host, bad URL) is diagnosable.
      console.error(`neerani upstream ${method} ${upstreamPath} -> ${res.status}`);
      // A 401 from Neerani means OUR key is wrong, not that the ERP user's session is bad.
      throw new NeeraniError(res.status === 401 ? 'Neerani rejected the ERP service key' : msg || `Neerani returned ${res.status}`, res.status === 401 ? 502 : res.status);
    }
    return parsed;
  } catch (err) {
    if (err instanceof NeeraniError) throw err;
    throw new NeeraniError(err?.name === 'AbortError' ? 'Neerani timed out' : 'Could not reach Neerani', 504);
  } finally {
    clearTimeout(timer);
  }
}
