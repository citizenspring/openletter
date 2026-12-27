import http from 'http';
import net from 'net';
import fetch from 'node-fetch';

const DEFAULT_TIMEOUT_MS = 5000;
const INTERNAL_CONNECT_TIMEOUT_MS = 1000;
const BODY_SNIPPET_LENGTH = 200;

// Bounds DNS + connect only, not the response: an unknown or dead host can hang
// for seconds and would use up the caller's whole timeout before we fall back.
const internalAgent = new http.Agent();
internalAgent.createConnection = (options) => {
  const socket = net.connect(options);
  const timer = setTimeout(() => socket.destroy(new Error('connect timed out')), INTERNAL_CONNECT_TIMEOUT_MS);
  socket.once('connect', () => clearTimeout(timer));
  socket.once('close', () => clearTimeout(timer));
  return socket;
};

// Server-side fetch() for calls to our own API. API_URL is the public address,
// so every call would leave the box and come back through Cloudflare: a network
// blip then breaks page rendering even though both containers are fine
// (2026-11-04). INTERNAL_API_URL (set at runtime in the Dockerfile) is the
// reverse proxy on the internal Docker network, which picks the API container by
// Host header.
//
// If the internal address can't be reached we fall back to the public one. Not
// on a timeout though: that means the API is slow, and asking twice won't help.
export async function apiFetch(apiCall, options = {}) {
  const internalUrl = process.env.INTERNAL_API_URL;
  if (!internalUrl || !apiCall.startsWith(`${process.env.API_URL}/`)) {
    return fetch(apiCall, options);
  }

  try {
    return await fetch(apiCall.replace(process.env.API_URL, internalUrl), {
      ...options,
      agent: internalAgent,
      headers: { ...options.headers, Host: new URL(process.env.API_URL).host },
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    console.error(`Internal API route failed (${e.message}), falling back to ${process.env.API_URL}`);
    return fetch(apiCall, options);
  }
}

// The API is not always well behaved: while it restarts it refuses connections,
// and a proxy in front of it can answer with an HTML error page or an empty
// body. Any of those used to throw straight out of getServerSideProps, which
// Next.js does not catch — it killed the whole server process, taking every
// concurrent request down with it.
//
// fetchJson never throws and never returns undefined. It always resolves to
// { data, error }, so callers can return props and render a degraded page.
export async function fetchJson(apiCall, { timeout = DEFAULT_TIMEOUT_MS, ...options } = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await apiFetch(apiCall, { ...options, signal: controller.signal });
    // Read as text first: res.json() throws on an empty or non-JSON body and
    // discards the payload, which is exactly what made this hard to debug.
    const body = await res.text();

    if (!res.ok) {
      console.error(`API responded ${res.status} for ${apiCall}: ${snippet(body)}`);
      return { data: null, error: { message: `The server responded with an error (${res.status})` } };
    }

    let data;
    try {
      data = JSON.parse(body);
    } catch (e) {
      console.error(`API returned invalid JSON for ${apiCall}: ${snippet(body)}`);
      return { data: null, error: { message: 'The server returned an invalid response' } };
    }

    // `null`, a bare number or a string all parse cleanly but would throw the
    // moment a caller reads a property off them. Every endpoint here returns an
    // object or an array, so anything else is a failure.
    if (data === null || typeof data !== 'object') {
      console.error(`API returned an unexpected payload for ${apiCall}: ${snippet(body)}`);
      return { data: null, error: { message: 'The server returned an unexpected response' } };
    }

    return { data, error: null };
  } catch (e) {
    if (e.name === 'AbortError') {
      console.error(`API request timed out after ${timeout}ms for ${apiCall}`);
      return { data: null, error: { message: 'The server took too long to respond' } };
    }
    console.error(`API request failed for ${apiCall}: ${e.message}`);
    return { data: null, error: { message: 'Unable to reach the server' } };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Logs what the API actually sent back — an empty body and an HTML error page
// are indistinguishable from "invalid JSON" without it.
function snippet(body) {
  if (!body) return '<empty body>';
  const collapsed = body.replace(/\s+/g, ' ').trim();
  return collapsed.length > BODY_SNIPPET_LENGTH ? `${collapsed.slice(0, BODY_SNIPPET_LENGTH)}…` : collapsed;
}
