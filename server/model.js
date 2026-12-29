'use strict';

/**
 * The model client: one OpenAI-compatible chat call and one health check, and
 * nothing else (T-0347, slice A). The operation that will use it — reading a
 * card's acceptance criteria against its worker report — is T-0350 and lives
 * nowhere in this file: there is no prompt here, no context assembly, no
 * parsing of what the model said beyond "is this the shape an OpenAI-compatible
 * server promised".
 *
 * Two decisions are worth stating rather than inferring from the code.
 *
 * **One file, not five modules.** The specification sketched providers/, router/,
 * context/, policy/ and audit/ for a feature with one operation. This project
 * extracts a module when a second caller appears (server/boardstatus.js, T-0326),
 * not before, and a policy module whose whole table is `NO` enforced by the model
 * having no tools would have nothing to do.
 *
 * **briefboard now has two ways to reach a model, and they are not the same
 * thing.** A session (server/sessions.js) spawns a process, gives it a worktree
 * and captures a log — an execution agent needs a workspace and tools. This is an
 * HTTP call: text in, text out, no workspace, no tools, no filesystem. Conflating
 * them would be worse than having two, so the seam is deliberate. It is also why
 * nothing here can execute anything: the transport has no way to.
 *
 * Unset means the feature does not exist. Not disabled, not idle — absent: no
 * call is made, no probe runs in the background, and a board that configures
 * nothing is unaffected. That is asserted rather than described, in
 * tests/model-client.test.js: with no configuration the client is handed a
 * `fetch` that throws if it is called at all, and it never calls it. There is no
 * default URL anywhere in this file, which is the reason it cannot.
 */

// The variable names, spelled once. server/sessions.js does the same with its
// *_ENV constants, and for the same reason: a message that names a variable and
// the code that reads it must not be able to name different ones.
const URL_ENV = 'BRIEFBOARD_MODEL_URL';
const MODEL_ENV = 'BRIEFBOARD_MODEL_NAME';
const TIMEOUT_ENV = 'BRIEFBOARD_MODEL_TIMEOUT_MS';

// How long one chat call may take, end to end — connect, headers and the whole
// body. A local 30B model answering a few hundred tokens takes tens of seconds
// on the machine this was measured on, so a minute is a ceiling and not a
// measurement of anything. It is a ceiling briefboard can defend, though: the
// alternative is a caller waiting exactly as long as the endpoint feels like
// taking, which is the defect T-0312/T-0316 closed twice.
const DEFAULT_TIMEOUT_MS = 60000;

// Health asks the server to list its models. That is a directory read, not a
// generation, so it gets its own ceiling rather than the chat one: a health
// check that can take a minute answers the question too late to be worth asking.
// It never exceeds the configured chat bound — a board that deliberately gave
// the model two seconds does not get a five-second probe.
const HEALTH_TIMEOUT_MS = 5000;

// A response body is read into memory, so it needs a size bound as well as a
// time bound: an endpoint that answers forever in small chunks would otherwise
// stay inside its deadline and take the board's memory with it. 1 MiB is far
// past any chat completion and far short of trouble. server/server.js caps its
// own request bodies for the same reason (MAX_BODY_BYTES).
const MAX_RESPONSE_BYTES = 1024 * 1024;

// The three health states. `not-configured` is not a failure and must never be
// rendered as one: it is the answer for a board that was never asked to have a
// model, which is most boards.
const NOT_CONFIGURED = 'not-configured';
const AVAILABLE = 'available';
const UNAVAILABLE = 'unavailable';

/** How a chat or a probe failed. One of these rides on every unavailability. */
const REASONS = {
  notConfigured: NOT_CONFIGURED,
  // Nothing answered: refused, unresolvable, reset mid-flight.
  unreachable: 'unreachable',
  // The bound ran out with the answer still incomplete.
  timeout: 'timeout',
  // An answer arrived and it was not a 2xx.
  http: 'http',
  // 2xx, but not JSON — an HTML error page from a proxy is the common one.
  notJson: 'not-json',
  // JSON, and not the JSON an OpenAI-compatible endpoint promised.
  badShape: 'bad-shape',
  // More body than MAX_RESPONSE_BYTES.
  tooLarge: 'too-large',
};

/**
 * Reads the three variables. Returns what the client needs plus `warnings`,
 * which the caller prints — this module writes to no console, so a test can
 * assert the wording without capturing output.
 *
 * A HALF-configuration is not a configuration. A URL with no model name, or a
 * model name with no URL, leaves the feature off and says so out loud, rather
 * than being carried as far as the first call and failing there: the person who
 * set one variable meant to set both, and silence would let a board look
 * configured for as long as nobody used it.
 */
function readModelSettings(env = process.env) {
  const rawUrl = (env[URL_ENV] || '').trim();
  const rawModel = (env[MODEL_ENV] || '').trim();
  const warnings = [];

  if (!rawUrl) {
    if (rawModel) {
      warnings.push(
        `${MODEL_ENV} is set but ${URL_ENV} is not, so no model is configured. ` +
          `Set ${URL_ENV} to an OpenAI-compatible base URL, e.g. http://127.0.0.1:11434/v1`
      );
    }
    return off(`${URL_ENV} is not set`, warnings);
  }

  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) {
    warnings.push(
      `${URL_ENV} is not an http:// or https:// URL (${rawUrl}), so no model is configured.`
    );
    return off(`${URL_ENV} is not a usable URL`, warnings);
  }

  if (!rawModel) {
    warnings.push(
      `${URL_ENV} is set but ${MODEL_ENV} is not, so no model is configured. ` +
        `Set ${MODEL_ENV} to a model the server at ${baseUrl} serves, e.g. qwen2.5-coder:7b`
    );
    return off(`${MODEL_ENV} is not set`, warnings);
  }

  return {
    configured: true,
    reason: '',
    baseUrl,
    model: rawModel,
    timeoutMs: resolveTimeout(env[TIMEOUT_ENV], warnings),
    warnings,
  };
}

function off(reason, warnings) {
  return {
    configured: false,
    reason,
    baseUrl: '',
    model: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    warnings,
  };
}

// Trailing slashes are dropped so the paths below can be written with a leading
// one and read as paths: `.../v1` and `.../v1/` must not produce `//models`,
// which some servers route and some 404.
function normalizeBaseUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return raw.replace(/\/+$/, '');
}

// Unusable falls back to the default rather than turning the bound off — the
// same rule BRIEFBOARD_SESSION_MAX and BRIEFBOARD_SETUP_TIMEOUT_MS follow, and
// for the same reason: a typo must not be a way to remove a limit.
function resolveTimeout(raw, warnings) {
  const declared = (raw === undefined || raw === null ? '' : String(raw)).trim();
  if (!declared) return DEFAULT_TIMEOUT_MS;
  const ms = Number(declared);
  if (Number.isFinite(ms) && ms > 0) return Math.floor(ms);
  warnings.push(
    `${TIMEOUT_ENV}: ${declared} is not a positive number of milliseconds — using ${DEFAULT_TIMEOUT_MS}ms.`
  );
  return DEFAULT_TIMEOUT_MS;
}

/**
 * The client. Every method resolves; none of the ways a remote endpoint can
 * misbehave reaches a caller as an exception.
 *
 * `fetchImpl` exists for one test — the one that proves an unconfigured client
 * makes no request — and defaults to the global `fetch`, which is what every
 * other call in the suite and in production goes through. It is read at call
 * time, never captured at load.
 */
function createModelClient(settings = readModelSettings(), { fetchImpl } = {}) {
  const { configured, reason, baseUrl, model, timeoutMs } = settings;
  const healthTimeoutMs = Math.min(timeoutMs, HEALTH_TIMEOUT_MS);
  const call = (...args) => (fetchImpl || globalThis.fetch)(...args);

  /**
   * One chat completion. Resolves with
   *   { ok: true,  text, model, finishReason, usage, ms }
   * or
   *   { ok: false, state, reason, detail, status, ms }
   * and never rejects for anything the endpoint did.
   *
   * It DOES throw on a call with no messages, which is a bug in the caller and
   * not a state of the service: reporting it as "unavailable" would blame the
   * model server for briefboard's own mistake, and that is exactly the kind of
   * wrong answer this whole layer is supposed not to produce.
   *
   * `responseFormat` is put into the request body verbatim and nothing is done
   * with what comes back — asking for a schema is transport, honouring one is
   * the endpoint's business, and interpreting the result is T-0350's.
   */
  async function chat(options = {}) {
    const { messages, temperature, maxTokens, responseFormat, timeoutMs: override } = options;
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new TypeError('model.chat() needs a non-empty messages array');
    }
    if (!configured) return unconfigured();

    const body = { model, messages, stream: false };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (responseFormat !== undefined) body.response_format = responseFormat;

    const answer = await ask('/chat/completions', body, override || timeoutMs);
    if (!answer.ok) return answer;

    // Half-parsing a model's answer is how a wrong value reaches a person
    // looking at a card, so the shape is checked whole and a miss is an
    // unavailability rather than a partial result. Ollama's OpenAI-compatible
    // endpoint varies by server and by model in what it puts here.
    const choice = answer.data && Array.isArray(answer.data.choices) && answer.data.choices[0];
    const text = choice && choice.message && choice.message.content;
    if (typeof text !== 'string') {
      return down(REASONS.badShape, 'no choices[0].message.content string in the answer', {
        ms: answer.ms,
        status: answer.status,
      });
    }
    return {
      ok: true,
      state: AVAILABLE,
      text,
      // What the server says it used, which is not always what was asked for.
      model: typeof answer.data.model === 'string' ? answer.data.model : model,
      finishReason: choice.finish_reason || null,
      usage: answer.data.usage || null,
      ms: answer.ms,
      status: answer.status,
    };
  }

  /**
   * Available, unavailable, or not configured. Resolves with
   * `{ state, reason, ms, models, modelListed }`.
   *
   * It asks the standard OpenAI-compatible model list rather than generating
   * anything: a probe that costs a generation is a probe nobody runs. `models`
   * and `modelListed` come back as facts a caller may use; they are deliberately
   * NOT a fourth state, because a server that lists nothing and answers chats is
   * a real thing and the brief asks for three states.
   */
  async function health({ timeoutMs: override } = {}) {
    if (!configured) return { state: NOT_CONFIGURED, reason, ms: 0, models: [], modelListed: false };
    const answer = await ask('/models', null, override || healthTimeoutMs);
    if (!answer.ok) return { state: UNAVAILABLE, reason: answer.reason, detail: answer.detail, ms: answer.ms, status: answer.status, models: [], modelListed: false };
    const list = answer.data && Array.isArray(answer.data.data) ? answer.data.data : null;
    if (!list) {
      return {
        state: UNAVAILABLE,
        reason: REASONS.badShape,
        detail: 'no data array in the model list',
        ms: answer.ms,
        status: answer.status,
        models: [],
        modelListed: false,
      };
    }
    const models = list.map((entry) => (entry && typeof entry.id === 'string' ? entry.id : null)).filter(Boolean);
    return {
      state: AVAILABLE,
      reason: '',
      ms: answer.ms,
      status: answer.status,
      models,
      modelListed: models.includes(model),
    };
  }

  /**
   * The one request this file makes, whichever method calls it. Returns
   * `{ ok: true, data, ms, status }` or the same failure object a caller sees,
   * so every way of failing is shaped once.
   */
  async function ask(pathname, body, budgetMs) {
    const started = Date.now();
    const url = `${baseUrl}${pathname}`;
    const since = () => Date.now() - started;
    let res;
    try {
      res = await call(url, {
        method: body ? 'POST' : 'GET',
        headers: body
          ? { 'content-type': 'application/json', accept: 'application/json' }
          : { accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        // The bound belongs to the client, not to the caller's patience. It
        // covers the body as well as the headers: an endpoint that answers 200
        // and then stops sending is the same hang seen one layer down.
        signal: AbortSignal.timeout(budgetMs),
      });
    } catch (err) {
      return isTimeout(err)
        ? down(REASONS.timeout, `no answer from ${url} within ${budgetMs}ms`, { ms: since(), budgetMs })
        : down(REASONS.unreachable, `${url}: ${messageOf(err)}`, { ms: since(), budgetMs });
    }

    let text;
    try {
      text = await readBounded(res);
    } catch (err) {
      if (err && err.code === 'BODY_TOO_LARGE') {
        return down(REASONS.tooLarge, `${url} sent more than ${MAX_RESPONSE_BYTES} bytes`, {
          ms: since(),
          status: res.status,
        });
      }
      return isTimeout(err)
        ? down(REASONS.timeout, `${url} stopped sending within ${budgetMs}ms`, { ms: since(), budgetMs })
        : down(REASONS.unreachable, `${url}: ${messageOf(err)}`, { ms: since() });
    }

    if (!res.ok) {
      return down(REASONS.http, `${url} answered ${res.status}: ${snippet(text)}`, {
        ms: since(),
        status: res.status,
      });
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // An HTML error page from a proxy in front of the model server lands here,
      // which is why the snippet is carried: "unavailable" alone would leave the
      // person guessing which of the two answered.
      return down(REASONS.notJson, `${url} did not answer JSON: ${snippet(text)}`, {
        ms: since(),
        status: res.status,
      });
    }
    if (!data || typeof data !== 'object') {
      return down(REASONS.badShape, `${url} answered JSON that is not an object: ${snippet(text)}`, {
        ms: since(),
        status: res.status,
      });
    }
    return { ok: true, data, ms: since(), status: res.status };
  }

  function unconfigured() {
    return { ok: false, state: NOT_CONFIGURED, reason: NOT_CONFIGURED, detail: reason, ms: 0, status: 0 };
  }

  return {
    configured,
    // What the banner and any future caller need to say what is set up, without
    // reaching back into the environment a second time.
    baseUrl,
    model,
    timeoutMs,
    healthTimeoutMs,
    disabledReason: reason,
    chat,
    health,
  };
}

function down(why, detail, extra = {}) {
  return { ok: false, state: UNAVAILABLE, reason: why, detail, ms: 0, status: 0, ...extra };
}

// AbortSignal.timeout raises TimeoutError; undici wraps it one level down when
// it fires while the body is still arriving.
function isTimeout(err) {
  return Boolean(err && (err.name === 'TimeoutError' || (err.cause && err.cause.name === 'TimeoutError')));
}

function messageOf(err) {
  const code = err && (err.code || (err.cause && err.cause.code));
  const message = (err && err.message) || String(err);
  return code ? `${message} (${code})` : message;
}

// The body, up to the cap. res.text() would read whatever arrives, and a
// deadline does not bound a size: an endpoint dribbling a gigabyte stays inside
// its time and takes the board's memory instead.
async function readBounded(res) {
  if (!res.body) return '';
  const decoder = new TextDecoder();
  let out = '';
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) {
      const err = new Error('response body over the cap');
      err.code = 'BODY_TOO_LARGE';
      // Nothing more is wanted from this connection, and leaving it draining
      // would keep a socket busy for as long as the peer feels like sending.
      await res.body.cancel().catch(() => {});
      throw err;
    }
    out += decoder.decode(chunk, { stream: true });
  }
  return out + decoder.decode();
}

// Enough of an unexpected answer to recognise it by, and not enough to fill a
// log with somebody's error page.
function snippet(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

module.exports = {
  URL_ENV,
  MODEL_ENV,
  TIMEOUT_ENV,
  DEFAULT_TIMEOUT_MS,
  HEALTH_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  NOT_CONFIGURED,
  AVAILABLE,
  UNAVAILABLE,
  REASONS,
  readModelSettings,
  createModelClient,
};
