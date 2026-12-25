// Oura's official API. Personal access tokens were switched off in December 2025, so this uses
// OAuth: you approve access once in the browser, and the tokens stay on this server.
// https://cloud.ouraring.com/docs/authentication
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

const AUTHORIZE_URL = "https://cloud.ouraring.com/oauth/authorize";
const TOKEN_URL = "https://api.ouraring.com/oauth/token";
const DATA_URL = "https://api.ouraring.com/v2/usercollection/";
const COLLECTIONS = ["daily_sleep", "daily_readiness", "daily_activity", "sleep"];
const STATE_LIFETIME = 10 * 60_000;
const MAX_PAGES = 100;

/** Safe to show to the user. */
export class OuraError extends Error {}

export function createOuraApi({ clientId, clientSecret, redirectUri, tokenFile, fetch = globalThis.fetch }) {
  const states = new Map();
  let refreshing = null;

  const configured = Boolean(clientId && clientSecret && redirectUri);

  async function readTokens() {
    try {
      return JSON.parse(await readFile(tokenFile, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async function requestTokens(params) {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, client_id: clientId, client_secret: clientSecret }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new OuraError(`Oura refused the login (${response.status}). Connect again.`);
    const payload = await response.json();
    const tokens = {
      access: payload.access_token,
      refresh: payload.refresh_token,
      expiresAt: Date.now() + Number(payload.expires_in ?? 0) * 1000,
    };
    // A refresh token works once. Losing the new one means connecting again.
    await writeFile(`${tokenFile}.part`, JSON.stringify(tokens), { mode: 0o600 });
    await rename(`${tokenFile}.part`, tokenFile);
    return tokens;
  }

  async function validTokens() {
    const fresh = (tokens) => tokens.expiresAt > Date.now() + 60_000;
    const saved = await readTokens();
    if (!saved) throw new OuraError("Not connected to Oura yet.");
    if (fresh(saved)) return saved;
    refreshing ??= (async () => {
      const current = await readTokens(); // someone may have been faster
      return fresh(current) ? current : requestTokens({ grant_type: "refresh_token", refresh_token: current.refresh });
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  async function get(collection, params, tokens) {
    const response = await fetch(`${DATA_URL}${collection}?${new URLSearchParams(params)}`, {
      headers: { authorization: `Bearer ${tokens.access}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.ok) return response.json();
    if (response.status === 401) throw new OuraError("Oura no longer accepts this connection. Connect again.");
    if (response.status === 403) throw new OuraError("Oura denied access: the API needs an active Oura Membership.");
    if (response.status === 429) throw new OuraError("Oura asks to slow down. Try again in a few minutes.");
    throw new OuraError(`Oura answered ${response.status} for ${collection}.`);
  }

  async function collect(collection, startDate, endDate, tokens) {
    const records = [];
    let next = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = { start_date: startDate, end_date: endDate };
      if (next) params.next_token = next;
      const payload = await get(collection, params, tokens);
      records.push(...(payload.data ?? []));
      next = payload.next_token;
      if (!next) break;
    }
    return records;
  }

  return {
    configured,

    async connected() {
      return configured && (await readTokens()) !== null;
    },

    /** The address to open in the browser. */
    authorizeUrl() {
      if (!configured) throw new OuraError("Set OURA_CLIENT_ID, OURA_CLIENT_SECRET and MOIRA_PUBLIC_URL first.");
      const now = Date.now();
      for (const [state, expires] of states) if (expires < now) states.delete(state);
      const state = randomBytes(24).toString("hex");
      states.set(state, now + STATE_LIFETIME);
      return `${AUTHORIZE_URL}?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "daily",
        state,
      })}`;
    },

    /** Oura sends the browser back with a code. `state` proves that we started this login. */
    async finish(state, code) {
      const expires = states.get(state);
      states.delete(state);
      if (!expires || expires < Date.now()) throw new OuraError("This login has expired. Start again from Moira.");
      if (!code) throw new OuraError("Oura did not grant access.");
      await requestTokens({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    },

    /** Raw Oura documents by collection. parser.js in the browser makes sense of them. */
    async daily(startDate, endDate) {
      const tokens = await validTokens();
      const lists = await Promise.all(COLLECTIONS.map((name) => collect(name, startDate, endDate, tokens)));
      return Object.fromEntries(COLLECTIONS.map((name, index) => [name, lists[index]]));
    },
  };
}
