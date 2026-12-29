// A producer that is not briefboard (Track B, B-01).
//
// It imports nothing from `server/` and nothing from `tools/` — and nothing from
// `tests/helpers/` either, which is the same point one step further: it speaks
// the wire contract and holds no piece of briefboard's module graph at all. A
// fixture that reached for the board's own parser could persist an item and
// prove nothing about whether an outside producer could.
//
// It therefore also sits outside `tests/suite-hygiene.test.js`'s scan, which
// requires test files to take `fetch` from `tests/helpers/bounded.js`. That is
// deliberate and not an exemption taken quietly: the rule exists so no test can
// hang, and `timeoutMs` below is required, has no default to forget, and is
// armed before the request is sent.
//
// Everything it knows is in `server/item-schema.v1.json`: POST the JSON, read
// the JSON back.

import http from 'node:http';

/**
 * Submit one item. Resolves with { status, body } — `body` parsed when the
 * answer is JSON, and the raw text when it is not, because a producer that
 * assumed JSON would report a proxy's HTML error page as a contract failure.
 */
export function submitItem(baseUrl, item, { timeoutMs, headers = {}, rawBody = null } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('submitItem needs a positive timeoutMs; a producer that can wait forever is a hang');
  }
  const url = new URL('/api/item', baseUrl);
  const payload = rawBody === null ? JSON.stringify(item) : rawBody;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          let body = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* not JSON: hand back what actually arrived */
          }
          resolve({ status: res.statusCode, body });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`no answer from ${url.origin} within ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end(payload);
  });
}
