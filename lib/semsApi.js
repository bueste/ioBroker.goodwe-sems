"use strict";

const crypto = require("node:crypto");
const { SemsAuthError, SemsRateLimitError, SemsNetworkError, SemsProtocolError } = require("./errors");

/*
 * ---------------------------------------------------------------------------
 * GoodWe / SEMS Portal API client
 * ---------------------------------------------------------------------------
 * IMPORTANT: There is no public, documented API for a normal SEMS Portal
 * account. GoodWe's official "OpenAPI" / "Real-time Data Monitoring API"
 * require a SEMS *organization* account resp. a signed reseller agreement
 * and are not reachable with a regular homeowner login
 * (see https://community.goodwe.com/solution/API).
 *
 * This client instead speaks the same undocumented HTTPS API that the
 * official SEMS mobile app and web portal use. It has been assembled from:
 *  - manual traffic inspection (CrossLogin / GetMonitorDetailByPowerstationId)
 *  - the community projects pygoodwe (github.com/yaleman/pygoodwe),
 *    goodwe-sems-home-assistant (github.com/TimSoethout/...), and the
 *    openHAB SEMSPortal binding, all MIT/EPL licensed reference
 *    implementations of the very same endpoints.
 *
 * Because none of this is contractually guaranteed by GoodWe, treat every
 * field as "best effort" and expect the portal to change without notice.
 * The client is deliberately defensive: unknown/missing fields never throw,
 * they just end up as `undefined` and are skipped by the adapter.
 * ---------------------------------------------------------------------------
 */

// "New" SEMS+ login, in use since ~2024. Needs an MD5(password) hash,
// base64-encoded, plus a few boilerplate flags. Uses the EU-regional host
// (not the global "semsplus.goodwe.com" one) - confirmed via a real
// account's browser HAR capture that the global host rejects valid
// credentials with "C0602 account_login_abnormal" while the identical
// request against the regional host succeeds (code 00000). Deliberately
// NOT tried against multiple hosts/variants: repeatedly hitting a login
// endpoint with the same credentials from different hosts looks like
// credential-stuffing and risks a real account lockout.
const NEW_LOGIN_URL = "https://eu-semsplus.goodwe.com/web/sems/sems-user/api/v1/auth/cross-login";
// Legacy login, kept as a fallback for accounts / regions where the new
// endpoint is unavailable or rejects the credentials.
const LEGACY_LOGIN_URL = "https://www.semsportal.com/api/v3/Common/CrossLogin";

// Both logins return an "api" field with the region-specific base URL to use
// for all further calls. If that field is missing we fall back to these.
const NEW_LOGIN_FALLBACK_API = "https://eu-gateway.semsportal.com/web/sems";
const LEGACY_LOGIN_FALLBACK_API = "https://eu.semsportal.com/api";

const STATION_LIST_PATH = "/PowerStation/GetPowerStationIdByOwner";
// The classic, version-prefixed GetMonitorDetailByPowerstationId endpoint
// (tried as "/v3", "/v2", "/v1" in 0.1.14/0.1.15) has been retired by
// GoodWe: every account observed during development now resolves to the
// modern SEMS+ gateway API (see GATEWAY_CLIENT comment below) instead, and
// all three classic versions 404 unconditionally. Removed entirely rather
// than kept as a fallback - probing dead endpoints every poll cycle just
// adds noise and unnecessary requests with no chance of succeeding.

// --- SEMS+ "gateway" API (eu-gateway.semsportal.com) -----------------------
// Some accounts' session ("api" field from CrossLogin) resolves to a modern
// microservice gateway host instead of the classic semsportal.com backend -
// confirmed against a real account where ALL THREE classic paths above
// 404'd. That gateway speaks a completely different, undocumented API:
// different paths (e.g. "/sems-plant/api/stations/flow"), a different
// response envelope (top-level "code":"00000" instead of 0, "description"
// instead of "msg"), AND every request additionally requires a computed
// "x-signature" header or the gateway silently rejects it. The signature
// scheme was reverse-engineered from ~230 real request/response pairs
// captured from the eu-semsplus.goodwe.com web app (100% match, no
// exceptions found):
//   x-signature = base64( sha256(`${ts}@${uid}@${token}`).hexdigest() + "@" + ts )
// where `ts` is the request's own signing time in epoch milliseconds
// (Date.now() at call time - independent of the token's login timestamp)
// and uid/token are the same values sent in the "token" header.
const GATEWAY_CLIENT = "semsPlusWeb";

// Observed rate-limit response code. GoodWe does not document a retry-after
// value, community projects settled on a 5 minute cool-down.
const RATE_LIMIT_CODE = "GY0429";
const DEFAULT_RATE_LIMIT_RETRY_SECONDS = 300;

// Response "code"/"msg" values that indicate success across the endpoints we use.
const SUCCESS_CODES = new Set([0, "0", "00000"]);

// Gateway codes that reject the request itself (A04xx: parameters). A new login cannot change such an answer.
const REQUEST_ERROR_CODE = /^A04\d\d$/;
// Gateway codes for too many requests, the poll has to back off.
const RATE_LIMIT_GATEWAY_CODE = /^A05\d\d$/;
// A request that still fails right after a fresh login does not trigger another one for this long.
const RELOGIN_BLOCK_MS = 60 * 60 * 1000;

// Counter groups the telecounting endpoint has to be asked for explicitly. Each group needs its own request:
// the endpoint answers "today" and "lifetime" alone, but rejects the two in one request.
const TELECOUNTING_GROUPS = ["telecounting_today", "telecounting_lifetime"];

/**
 * Builds a query string. Arrays are sent as repeated keys (a=1&a=2).
 *
 * @param {Record<string, any>} [query] query-string params
 * @returns {string} the query string without "?"
 */
function buildQuery(query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {})) {
        for (const entry of Array.isArray(value) ? value : [value]) {
            params.append(key, entry);
        }
    }
    return params.toString();
}

/**
 * Sums a value over all inverters. A sum with a missing part would be wrong (and a missing total is not 0),
 * therefore the result is undefined unless every inverter reports the value.
 *
 * @param {Array<Record<string, any>>} inverters mapped inverters
 * @param {string} key value to sum
 * @returns {number | undefined} the sum
 */
function completeSum(inverters, key) {
    if (!inverters.length || !inverters.every(inv => Number.isFinite(inv[key]))) {
        return undefined;
    }
    // avoid binary rounding noise such as 27.799999999999997
    return Math.round(inverters.reduce((sum, inv) => sum + inv[key], 0) * 1000) / 1000;
}
const SUCCESS_MESSAGES = new Set(["success", "successful", "操作成功"]);

// Mimics a current SEMS iOS app. Some endpoints behave differently (or reject
// requests outright) without a "plausible" mobile user agent / token header.
const DEFAULT_USER_AGENT = "PVMaster/2.9.5 (iPhone; iOS 17.5; Scale/3.00)";
const DEFAULT_CLIENT_TOKEN = JSON.stringify({
    version: "v3.1",
    client: "ios",
    language: "en",
});

// The SEMS+ login endpoint is web-only (eu-semsplus.goodwe.com) and, unlike
// the classic/legacy endpoints, is only ever called by the SEMS+ *web* app -
// there is no mobile-app equivalent. Sending it the iOS identity above
// (wrong client, non-browser User-Agent, no Origin/Referer) is a plausible
// explanation for the persistent "C0602 account_login_abnormal" rejections:
// confirmed real browser traffic for this exact endpoint always used a
// browser User-Agent and client:"semsPlusWeb".
const SEMS_PLUS_WEB_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/**
 * Thin wrapper around fetch() with a hard timeout and JSON handling.
 *
 * @param {string} url
 * @param {object} init fetch init, `timeoutMs` is consumed here and not passed on
 * @param {{setTimeout: (cb: () => void, ms: number) => *, clearTimeout: (timer: *) => void}} timerFns adapter-managed
 *   timer functions (falls back to the global ones so this stays unit-testable)
 * @returns {Promise<{status:number, json: object, text: string}>}
 */
async function httpPostJson(url, init, timerFns) {
    const { timeoutMs, ...fetchInit } = init;
    const setTimeoutFn = (timerFns && timerFns.setTimeout) || setTimeout;
    const clearTimeoutFn = (timerFns && timerFns.clearTimeout) || clearTimeout;
    const controller = new AbortController();
    const timer = setTimeoutFn(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, {
            ...fetchInit,
            signal: controller.signal,
        });
        const text = await response.text();
        let json;
        try {
            json = text ? JSON.parse(text) : {};
        } catch (parseError) {
            throw new SemsProtocolError(`Response from ${url} was not valid JSON: ${parseError.message}`);
        }
        return { status: response.status, json, text };
    } catch (error) {
        if (error.name === "AbortError") {
            throw new SemsNetworkError(`Timeout after ${timeoutMs} ms at ${url}`);
        }
        if (error instanceof SemsProtocolError) {
            throw error;
        }
        throw new SemsNetworkError(`Network error at ${url}: ${error.message}`);
    } finally {
        clearTimeoutFn(timer);
    }
}

/**
 * Converts the gateway API's metadata-driven "factors" arrays (used by both
 * the telemetry and telecounting endpoints) into a flat {code: rawValue}
 * lookup. Each response is an array of named groups (e.g. "ac_parameters",
 * "telecounting_today"), each holding a "factors" array of
 * {code, data, dataType, unit, alias, ...} entries - we only need the inner
 * code/data pairs. A field simply being absent from "data" (observed e.g.
 * at night, when a value is omitted entirely instead of being sent as 0) is
 * preserved as `undefined` rather than guessed at.
 *
 * @param {Array<{code?:string, factors?: Array<{code:string, data?: *}>}>} groups
 * @returns {Record<string, *>}
 */
function flattenGatewayFactors(groups) {
    const flat = {};
    if (!Array.isArray(groups)) {
        return flat;
    }
    for (const group of groups) {
        const factors = Array.isArray(group && group.factors) ? group.factors : [group];
        for (const factor of factors) {
            if (factor && factor.code !== undefined) {
                flat[factor.code] = factor.data;
            }
        }
    }
    return flat;
}

/**
 * Minimal numeric coercion for gateway values we need to do arithmetic on
 * (kW->W scaling, summing across inverters).
 *
 * @param {*} value
 */
function gatewayNum(value) {
    if (value === undefined || value === null || value === "") {
        return undefined;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
}

class SemsApi {
    /**
     * @param {object} opts
     * @param {string} opts.account SEMS portal login (e-mail)
     * @param {string} opts.password SEMS portal password (plain text, hashed internally as required)
     * @param {number} [opts.requestTimeoutMs] per-request timeout
     * @param {(level:string, message:string)=>void} opts.log adapter logger bridge, called as log(level, message)
     * @param {(cb: () => void, ms: number) => *} [opts.setTimeoutFn] adapter-managed setTimeout (e.g. adapter.setTimeout.bind(adapter)),
     *   so request-timeout timers get cleaned up automatically on adapter unload. Falls back to the global one.
     * @param {(timer: *) => void} [opts.clearTimeoutFn] matching adapter-managed clearTimeout
     * @param {boolean} [opts.enableBattery] opt-in: also fetch per-inverter battery telemetry via
     *   GoodWe's undocumented web-portal API (relatedDevices()/telemetry() against a "BAT_SYS"
     *   device). Off by default - see _getMonitorDetailGateway() for details and caveats.
     */
    constructor({
        account,
        password,
        requestTimeoutMs = 15000,
        log,
        setTimeoutFn,
        clearTimeoutFn,
        enableBattery = false,
    }) {
        if (!account || !password) {
            throw new SemsAuthError("SEMS credentials (username/password) are missing in the adapter configuration.");
        }
        this.account = account;
        this.password = password;
        this.requestTimeoutMs = requestTimeoutMs;
        this.log = log || (() => {});
        this.enableBattery = enableBattery;
        this._timerFns = {
            setTimeout: setTimeoutFn || setTimeout,
            clearTimeout: clearTimeoutFn || clearTimeout,
        };

        // failures a new login did not solve -> blocked until
        this._reloginBlocked = new Map();
        // at most one new login per poll
        this._reloginUsed = false;
        // currently failing device requests
        this._deviceFailures = new Map();
        this.session = null;
    }

    /** MD5(password), base64 encoded - required by the "new" SEMS+ login endpoint. */
    _hashPasswordForNewLogin() {
        const md5Hex = crypto.createHash("md5").update(this.password, "utf8").digest("hex");
        return Buffer.from(md5Hex, "utf8").toString("base64");
    }

    _defaultHeaders(extraTokenPayload) {
        return {
            "Content-Type": "application/json",
            Accept: "application/json, */*;q=0.5",
            "User-Agent": DEFAULT_USER_AGENT,
            Token: extraTokenPayload ? JSON.stringify(extraTokenPayload) : DEFAULT_CLIENT_TOKEN,
        };
    }

    _authHeaders() {
        if (!this.session) {
            throw new SemsAuthError("No active SEMS session - login() was not called (successfully).");
        }
        return this._defaultHeaders({
            version: "v3.1",
            client: "ios",
            language: "en",
            timestamp: this.session.timestamp,
            uid: this.session.uid,
            token: this.session.token,
        });
    }

    /**
     * Try the current SEMS+ login first, fall back to the legacy CrossLogin.
     * Both variants are kept because GoodWe has migrated accounts between the
     * two backends without prior notice in the past.
     */
    async login() {
        try {
            const session = await this._loginNew();
            this.log("debug", `SEMS login via SEMS+ (new API) successful. API base: ${session.api}`);
            this.session = session;
            return session;
        } catch (newLoginError) {
            this.log("debug", `SEMS+ login failed (${newLoginError.message}), falling back to legacy login.`);
        }

        const session = await this._loginLegacy();
        this.log("debug", `SEMS login via legacy API successful. API base: ${session.api}`);
        this.session = session;
        return session;
    }

    async _loginNew() {
        const body = JSON.stringify({
            account: this.account,
            pwd: this._hashPasswordForNewLogin(),
            agreement: 1,
            isChinese: false,
            isLocal: false,
        });
        // Dedicated headers matching the real semsPlusWeb browser client
        // exactly (see SEMS_PLUS_WEB_USER_AGENT comment above) - NOT the
        // iOS-app identity _defaultHeaders()/_authHeaders() use for the
        // classic/legacy endpoints. Includes an x-signature header even on
        // the login call itself (with empty uid/token, since no session
        // exists yet), matching observed real traffic exactly.
        const tokenPayload = {
            uid: "",
            timestamp: 0,
            token: "",
            client: GATEWAY_CLIENT,
            version: "",
            language: "en",
        };
        const headers = {
            "Content-Type": "application/json",
            Accept: "application/json, text/plain, */*",
            "User-Agent": SEMS_PLUS_WEB_USER_AGENT,
            Origin: "https://eu-semsplus.goodwe.com",
            Referer: "https://eu-semsplus.goodwe.com/",
            token: JSON.stringify(tokenPayload),
            "x-signature": this._gatewaySignature("", ""),
        };

        const { json } = await httpPostJson(
            NEW_LOGIN_URL,
            {
                method: "POST",
                headers,
                body,
                timeoutMs: this.requestTimeoutMs,
            },
            this._timerFns,
        );

        return this._extractSession(json, NEW_LOGIN_FALLBACK_API, "SEMS+");
    }

    async _loginLegacy() {
        const body = JSON.stringify({
            account: this.account,
            pwd: this.password,
        });

        const { json } = await httpPostJson(
            LEGACY_LOGIN_URL,
            {
                method: "POST",
                headers: this._defaultHeaders(),
                body,
                timeoutMs: this.requestTimeoutMs,
            },
            this._timerFns,
        );

        return this._extractSession(json, LEGACY_LOGIN_FALLBACK_API, "Legacy");
    }

    _extractSession(json, fallbackApi, variantName) {
        const code = json && json.code;
        if (!SUCCESS_CODES.has(code) && !(json && SUCCESS_MESSAGES.has(String(json.msg).toLowerCase()))) {
            const msg = (json && (json.msg || json.message || json.error_msg)) || "unknown error";
            throw new SemsAuthError(`SEMS ${variantName} login rejected: ${msg} (code=${code})`);
        }

        const data = json && json.data;
        if (!data || !data.token || !data.uid) {
            throw new SemsProtocolError(
                `SEMS ${variantName} login returned no usable session data (response keys: ${Object.keys(json || {}).join(", ")}).`,
            );
        }

        return {
            uid: data.uid,
            token: data.token,
            timestamp: data.timestamp || Date.now(),
            api: this._validateApiBase((json && json.api) || data.api, fallbackApi),
        };
    }

    /**
     * The login response dictates the base URL for all further (token-carrying)
     * requests. Only accept HTTPS URLs on GoodWe-owned domains; anything else
     * falls back to the known-good regional default. Prevents a manipulated
     * login payload from redirecting the session token to a foreign host.
     *
     * @param {string|undefined} candidate
     * @param {string} fallbackApi
     * @returns {string}
     */
    _validateApiBase(candidate, fallbackApi) {
        if (!candidate || typeof candidate !== "string") {
            return fallbackApi;
        }
        try {
            const url = new URL(candidate);
            const host = url.hostname.toLowerCase();
            const allowed =
                url.protocol === "https:" &&
                (host === "semsportal.com" ||
                    host.endsWith(".semsportal.com") ||
                    host === "goodwe.com" ||
                    host.endsWith(".goodwe.com"));
            if (allowed) {
                return candidate;
            }
        } catch {
            // fall through to fallback
        }
        this.log(
            "warn",
            `SEMS login returned an unexpected API base URL ("${candidate}") - using ${fallbackApi} instead.`,
        );
        return fallbackApi;
    }

    /**
     * Generic authenticated POST against the current session's API base,
     * with a single transparent re-login retry on auth failure.
     *
     * @param {string} path
     * @param {object} payload
     * @param {boolean} [isRetry]
     */
    async _authenticatedPost(path, payload, isRetry = false) {
        if (!this.session) {
            await this.login();
        }

        const url = this.session.api.replace(/\/$/, "") + path;
        const { json } = await httpPostJson(
            url,
            {
                method: "POST",
                headers: this._authHeaders(),
                body: JSON.stringify(payload),
                timeoutMs: this.requestTimeoutMs,
            },
            this._timerFns,
        );

        // Always log the raw envelope (with the full request URL, not just the relative
        // path) at debug level - not just on error. Some SEMS endpoints use success/error
        // conventions, or even entirely different API bases/paths, that differ from the
        // ones this adapter was originally built and tested against, so this is the
        // fastest way to diagnose reports from real accounts without needing access to
        // the account's credentials.
        this.log("debug", `SEMS API response ${url}: ${JSON.stringify(json)}`);

        const code = json && json.code;

        if (String(code) === RATE_LIMIT_CODE) {
            throw new SemsRateLimitError(
                `SEMS portal rejected the request with rate-limit code ${RATE_LIMIT_CODE}.`,
                DEFAULT_RATE_LIMIT_RETRY_SECONDS,
            );
        }

        const looksExpired =
            !SUCCESS_CODES.has(code) &&
            typeof (json && (json.msg || json.message)) === "string" &&
            /expired|re-?login|authoriz/i.test(json.msg || json.message);

        if (looksExpired && !isRetry) {
            this.log("debug", "SEMS session expired, refreshing token and retrying the request once.");
            this.session = null;
            await this.login();
            return this._authenticatedPost(path, payload, true);
        }

        if (!SUCCESS_CODES.has(code) && !(json && SUCCESS_MESSAGES.has(String(json.msg).toLowerCase()))) {
            const msg = (json && (json.msg || json.message || json.error_msg)) || "unknown error";
            throw new SemsProtocolError(`SEMS API call ${path} failed: ${msg} (code=${code})`);
        }

        return json.data;
    }

    /**
     * Auto-discovers the power station(s) owned by the logged-in account.
     * Used when no powerStationId is configured, so the user only ever has
     * to supply the normal SEMS login (requirement: "muss mit dem normalen
     * SEMS Login machbar sein").
     *
     * @returns {Promise<Array<{id:string, name:string}>>}
     */
    async getOwnedPowerStations() {
        const data = await this._authenticatedPost(STATION_LIST_PATH, {});
        if (Array.isArray(data)) {
            return data
                .filter(entry => entry && typeof entry === "object")
                .map(entry => ({
                    id: entry.powerStationId || entry.id || entry.PowerStationId,
                    name: entry.stationName || entry.name || entry.powerStationName || "",
                }))
                .filter(entry => entry.id);
        }
        if (data && typeof data === "object") {
            // Some regions return a single object instead of an array for accounts with one plant.
            const id = data.powerStationId || data.id || data.PowerStationId;
            if (id) {
                return [{ id, name: data.stationName || data.name || "" }];
            }
        }
        return [];
    }

    /**
     * Fetches the full monitor detail payload (info / kpi / powerflow / soc /
     * inverter[] / evChargeInfo / ...) for one power station.
     *
     * @param {string} powerStationId
     */
    async getMonitorDetail(powerStationId) {
        if (!powerStationId) {
            throw new SemsProtocolError("getMonitorDetail() called without a powerStationId.");
        }
        return this._getMonitorDetailGateway(powerStationId);
    }

    /**
     * SHA-256-based request signature required by the SEMS+ gateway API - see the GATEWAY_CLIENT comment above.
     *
     * @param {string} uid
     * @param {string} token
     */
    _gatewaySignature(uid, token) {
        const ts = Date.now();
        const hash = crypto.createHash("sha256").update(`${ts}@${uid}@${token}`, "utf8").digest("hex");
        return Buffer.from(`${hash}@${ts}`, "utf8").toString("base64");
    }

    /** Derives the gateway host from the current session's (already validated) API base. */
    _gatewayBase() {
        if (!this.session) {
            throw new SemsAuthError("No active SEMS session - login() was not called (successfully).");
        }
        let host;
        try {
            host = new URL(this.session.api).hostname;
        } catch {
            host = "eu-gateway.semsportal.com";
        }
        return `https://${host}/web/sems`;
    }

    _gatewayHeaders(gatewayBase) {
        const tokenPayload = {
            uid: this.session.uid,
            timestamp: String(this.session.timestamp),
            token: this.session.token,
            client: GATEWAY_CLIENT,
            version: "",
            language: "en",
            api: gatewayBase,
            region: "eu",
        };
        return {
            "Content-Type": "application/json",
            Accept: "application/json, text/plain, */*",
            "User-Agent": DEFAULT_USER_AGENT,
            token: JSON.stringify(tokenPayload),
            "x-signature": this._gatewaySignature(this.session.uid, this.session.token),
        };
    }

    /**
     * Authenticated request against the SEMS+ gateway API (a different
     * backend from the classic PowerStation API - see the GATEWAY_CLIENT
     * comment above). On any error response, re-logins once and retries the
     * exact same call before giving up (see the comment inside the method
     * body) - the SemsApi instance lives for the whole adapter uptime with
     * no periodic session refresh otherwise.
     *
     * @param {"GET"|"POST"} method
     * @param {string} path e.g. "/sems-plant/api/stations/flow"
     * @param {object} [query] query-string params
     * @param {boolean} [isRetry] internal flag to prevent infinite retry loops
     */
    async _gatewayRequest(method, path, query, isRetry = false) {
        if (!this.session) {
            await this.login();
        }
        const base = this._gatewayBase();
        const qs = buildQuery(query);
        const url = base + path + (qs ? `?${qs}` : "");

        const { json } = await httpPostJson(
            url,
            {
                method,
                headers: this._gatewayHeaders(base),
                timeoutMs: this.requestTimeoutMs,
            },
            this._timerFns,
        );

        this.log("debug", `SEMS gateway response ${url}: ${JSON.stringify(json)}`);

        const code = json && json.code;
        if (!SUCCESS_CODES.has(code)) {
            const msg = (json && (json.description || json.msg || json.message)) || "unbekannter Fehler";
            // a new login would only add requests while the portal already throttles
            if (String(code) === RATE_LIMIT_CODE || RATE_LIMIT_GATEWAY_CODE.test(String(code))) {
                throw new SemsRateLimitError(
                    `SEMS gateway rejected ${path} with rate-limit code ${code} (${msg}).`,
                    DEFAULT_RATE_LIMIT_RETRY_SECONDS,
                );
            }
            // Unlike the classic API's error-message pattern matching, the
            // gateway's error vocabulary is still only partially understood
            // (e.g. "C0602 account_login_abnormal" alone has meant three
            // different things during development: wrong host, wrong client
            // identity, and a plain stale/expired session). The SemsApi
            // instance - and therefore its session - lives for the whole
            // adapter uptime with no periodic refresh otherwise, so once a
            // session token expires server-side every poll cycle would fail
            // forever without ever recovering. Instead: on a gateway error
            // that may be caused by the session, re-login once and retry this
            // exact call. Errors a new login did not solve are remembered, so a
            // permanently failing call does not cause a login on every poll.
            const failure = `${path} ${code}`;
            const blockedUntil = this._reloginBlocked.get(failure) || 0;
            const mayLogin = !this._reloginUsed && Date.now() >= blockedUntil;
            if (!isRetry && mayLogin && !REQUEST_ERROR_CODE.test(String(code))) {
                this._reloginUsed = true;
                this.log(
                    "debug",
                    `SEMS gateway call ${path} returned an error (${msg}, code=${code}) - refreshing session and retrying once.`,
                );
                this.session = null;
                await this.login();
                return this._gatewayRequest(method, path, query, true);
            }
            if (isRetry) {
                this._reloginBlocked.set(failure, Date.now() + RELOGIN_BLOCK_MS);
            }
            throw new SemsProtocolError(`SEMS gateway call ${path} failed: ${msg} (code=${code})`);
        }
        return json.data;
    }

    /**
     * Logs a failing per-device request once as warning (again only if the message changes) and its recovery.
     *
     * @param {string} what name of the request
     * @param {string} sn serial number of the device
     * @param {Error} [error] the failure, omitted on success
     * @returns {string} short description of the failure, empty on success
     */
    _reportDeviceRequest(what, sn, error) {
        if (error instanceof SemsAuthError || error instanceof SemsRateLimitError) {
            throw error;
        }
        const key = `${what} ${sn}`;
        if (!error) {
            if (this._deviceFailures.delete(key)) {
                this.log("info", `SEMS gateway: ${what} for ${sn} works again.`);
            }
            return "";
        }
        const known = this._deviceFailures.get(key) === error.message;
        this._deviceFailures.set(key, error.message);
        this.log(known ? "debug" : "warn", `SEMS gateway: ${what} for ${sn} failed (${error.message}).`);
        return `${what} for ${sn}: ${error.message}`;
    }

    /**
     * Gateway equivalent of the classic GetMonitorDetailByPowerstationId call:
     * fetches station basic info, the device list and per-device
     * telemetry/telecounting from the SEMS+ gateway API, and reshapes the
     * result into the SAME "detail" object shape the classic API returns
     * (info/kpi/inverter[]/...), so lib/mapping.js's mapMonitorDetail() does
     * not need to know (or care) which backend the data actually came from.
     *
     * Deliberately conservative for its first version: only fields with a
     * confirmed unit/shape (from the gateway's own response metadata or
     * direct observation) are populated. In particular, the station-level
     * "stations/flow" endpoint (PV/load/grid/battery power split) is NOT
     * used yet - every real-account capture so far happened at night, where
     * it returns an empty object, so neither its field names nor its unit
     * could be confirmed. kpi.pac/power/total_power are instead computed by
     * summing the per-inverter telemetry/telecounting values, which DO carry
     * confirmed units ("kW"/"kWh") in the API's own response metadata.
     *
     * @param {string} powerStationId
     */
    async _getMonitorDetailGateway(powerStationId) {
        this._reloginUsed = false;
        const basicInfo =
            (await this._gatewayRequest("POST", "/sems-plant/api/portal/stations/basic/info", {
                stationId: powerStationId,
            })) || {};

        // without the device list there is nothing to report: let the poll fail, so it is retried with
        // backoff, shown in info.lastError and counted for the "station offline" notification
        const deviceList = [];
        const allStatus = await this._gatewayRequest("GET", "/sems-plant/api/stations/device/all-status", {
            stationId: powerStationId,
        });
        const detailLists = (allStatus && allStatus.deviceDetailList) || [];
        for (const typeGroup of detailLists) {
            const statusDetails = Array.isArray(typeGroup && typeGroup.statusDetailList)
                ? typeGroup.statusDetailList
                : [];
            for (const statusDetail of statusDetails) {
                const detailMap = (statusDetail && statusDetail.detailMap) || {};
                for (const sn of Object.keys(detailMap)) {
                    deviceList.push({
                        sn,
                        deviceType: (typeGroup && typeGroup.deviceType) || "INVERTER",
                        ...detailMap[sn],
                    });
                }
            }
        }

        const inverters = [];
        const warnings = [];
        for (const device of deviceList) {
            const sn = device && device.sn;
            if (!sn) {
                continue;
            }
            const deviceType = device.deviceType || "INVERTER";
            let telemetryFlat = {};
            let telecountingFlat = {};
            let telemetryRead = false;
            try {
                const telemetry = await this._gatewayRequest(
                    "GET",
                    `/sems-plant/api/equipments/${encodeURIComponent(sn)}/telemetry`,
                    { deviceType, pwId: powerStationId },
                );
                telemetryFlat = flattenGatewayFactors(telemetry);
                telemetryRead = true;
                this._reportDeviceRequest("telemetry", sn);
            } catch (error) {
                warnings.push(this._reportDeviceRequest("telemetry", sn, error));
            }
            for (const group of TELECOUNTING_GROUPS) {
                try {
                    const telecounting = await this._gatewayRequest(
                        "GET",
                        `/sems-plant/api/equipments/${encodeURIComponent(sn)}/telecounting`,
                        { deviceType, pwId: powerStationId, groups: group },
                    );
                    Object.assign(telecountingFlat, flattenGatewayFactors(telecounting));
                    this._reportDeviceRequest(group, sn);
                } catch (error) {
                    warnings.push(this._reportDeviceRequest(group, sn, error));
                }
            }

            const pacKw = gatewayNum(telemetryFlat.pAc);

            // Battery telemetry (opt-in, see the "enableBattery" adapter config option). Uses the
            // same relatedDevices()->per-device telemetry() pattern as GoodWe's own web portal:
            // a station's device-list endpoint (stations/device/all-status, used above for the
            // inverter list itself) does NOT include attached battery systems - they only surface
            // via a SEPARATE per-inverter relatedDevices() call, which returns each attached
            // device's own ID (a different ID format, "VD..." prefixed, not the inverter serial)
            // and deviceType (confirmed "BAT_SYS" for a GoodWe LX-series battery). Reverse-engineered
            // and verified byte-for-byte against real captured browser traffic (HAR), incl. the
            // gateway's SHA-256 request-signature scheme (see _gatewaySignature) - there is no
            // documented API for this. Deliberately opt-in and fully isolated in try/catch: this
            // undocumented flow could change or fail at any time without affecting core monitoring.
            let battery;
            if (this.enableBattery) {
                try {
                    const related = await this._gatewayRequest(
                        "GET",
                        `/sems-plant/api/equipments/${encodeURIComponent(sn)}/relatedDevices`,
                        { sn, deviceType, pwId: powerStationId },
                    );
                    const batterySn = Array.isArray(related)
                        ? related.find(d => d && d.type === "BAT_SYS" && d.sn)
                        : undefined;
                    if (batterySn && batterySn.sn) {
                        const batteryTelemetry = await this._gatewayRequest(
                            "GET",
                            `/sems-plant/api/equipments/${encodeURIComponent(batterySn.sn)}/telemetry`,
                            { deviceType: "BAT_SYS", pwId: powerStationId },
                        );
                        const batteryFlat = flattenGatewayFactors(batteryTelemetry);
                        battery = {
                            soc: gatewayNum(batteryFlat.soc),
                            power: gatewayNum(batteryFlat.pBat),
                            voltage: gatewayNum(batteryFlat.voltage),
                            current: gatewayNum(batteryFlat.a),
                            temperature: gatewayNum(batteryFlat.batSysTemp),
                            maxChargeCurrent: gatewayNum(batteryFlat.aMaxChar),
                            maxDischargeCurrent: gatewayNum(batteryFlat.aMaxDischar),
                        };
                    }
                    this._reportDeviceRequest("battery", sn);
                } catch (error) {
                    warnings.push(this._reportDeviceRequest("battery", sn, error));
                }
            }

            inverters.push({
                sn,
                name: device.name,
                status: device.status,
                pac: pacKw !== undefined ? pacKw * 1000 : telemetryRead ? 0 : undefined,
                eday: gatewayNum(telecountingFlat.proPvStatsToday),
                etotal: gatewayNum(telecountingFlat.proPvStatsTotal),
                temperature: telemetryFlat.Temperature,
                invert_full: {
                    vpv1: telemetryFlat["MPPT-1:Vpv"],
                    ipv1: telemetryFlat["MPPT-1:Ipv"],
                    vpv2: telemetryFlat["MPPT-2:Vpv"],
                    ipv2: telemetryFlat["MPPT-2:Ipv"],
                    vac1: telemetryFlat["PHASE-A:Vac"],
                    iac1: telemetryFlat["PHASE-A:Iac"],
                    fac1: telemetryFlat.Fac,
                    vac2: telemetryFlat["PHASE-B:Vac"],
                    iac2: telemetryFlat["PHASE-B:Iac"],
                    fac2: telemetryFlat.Fac,
                    vac3: telemetryFlat["PHASE-C:Vac"],
                    iac3: telemetryFlat["PHASE-C:Iac"],
                    fac3: telemetryFlat.Fac,
                },
                battery,
            });
        }

        const totalPac = completeSum(inverters, "pac");
        const totalToday = completeSum(inverters, "eday");
        const totalLifetime = completeSum(inverters, "etotal");

        return {
            warnings,
            info: {
                stationname: basicInfo.name,
                capacity: basicInfo.pvCapacity !== undefined ? basicInfo.pvCapacity : basicInfo.installedPower,
                address: basicInfo.googleAddress || basicInfo.address,
                latitude: basicInfo.latitude,
                longitude: basicInfo.longitude,
                status: basicInfo.status,
            },
            kpi: {
                pac: totalPac,
                power: totalToday,
                total_power: totalLifetime,
            },
            inverter: inverters,
        };
    }
}

module.exports = {
    SemsApi,
    RATE_LIMIT_CODE,
};
