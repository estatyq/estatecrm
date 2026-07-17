import jwt from 'jsonwebtoken';
import { query } from './db.js';

/**
 * Tenant authentication module (task 3.1).
 *
 * Implements the isolated `tenant_session` cookie contract described in
 * `.kiro/specs/realtor-white-label-crm/design.md` → "Шар авторизації" and
 * mandated by Requirement 4 (Автентифікація на Tenant_Site — ізольована
 * сесія піддомену):
 *
 *   - `issueTenantSession(res, tgUserId, tenantId, host)` — signs a JWT
 *     with `{tgId, tenantId, issuedAt}` and drops a `tenant_session`
 *     cookie scoped strictly to the per-tenant subdomain (`Domain=host`
 *     WITHOUT a leading dot so the cookie NEVER leaks to `mapest.app`
 *     or any other subdomain — see Req 4.1, 4.5, 4.9).
 *   - `clearTenantSession(res, host)` — deletes that cookie using the
 *     same attributes so logout on `{slug}.mapest.app` touches ONLY this
 *     subdomain (Req 4.8).
 *   - `requireTenantAuth(allowedRoles)` — factory returning an Express
 *     middleware that validates the cookie, cross-checks it against
 *     `req.tenant` (set upstream by `resolveTenantMiddleware`), and — on
 *     every request — re-queries the database to honour Req 4.10
 *     (revoking a membership invalidates a live JWT within 60 s) by
 *     consulting `tenant_memberships` and the `tenant_session_revocations`
 *     blacklist (populated by task 3.3 / `removeAgent`).
 *
 * The secret reuses `AUTH_JWT_SECRET` by default (same signing key as the
 * global `session` cookie) so operators don't have to manage a second
 * secret; a dedicated `TENANT_JWT_SECRET` may be set in environments that
 * want hard isolation between the two cookie domains.
 *
 * _Requirements: 4.1, 4.3, 4.5, 4.8, 4.9, 4.10_
 */

// ---- constants -----------------------------------------------------------

export const TENANT_COOKIE_NAME = 'tenant_session';

// Fall back to the main AUTH_JWT_SECRET so we don't force a new env var on
// existing deployments — but allow a dedicated TENANT_JWT_SECRET for
// operators who prefer to rotate tenant sessions independently of the
// platform session.
const TENANT_JWT_SECRET = String(
    process.env.TENANT_JWT_SECRET || process.env.AUTH_JWT_SECRET || process.env.JWT_SECRET || ''
).trim();

const TENANT_JWT_EXPIRES_IN = String(process.env.TENANT_JWT_EXPIRES_IN || '30d').trim() || '30d';

// Cookie max-age = 30 days (matches design.md: "tenant_session живе 30 днів").
const TENANT_COOKIE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30;

// ---- helpers -------------------------------------------------------------

/**
 * Minimal RFC 6265-ish cookie-header parser. Mirrors the shape of
 * `parseCookies` in `server/auth.js` (which is not exported) so that
 * this module stays independent of the platform auth layer.
 */
const parseCookies = (cookieHeader) => {
    const out = {};
    if (!cookieHeader) return out;
    const parts = String(cookieHeader).split(';');
    for (const part of parts) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const key = part.slice(0, idx).trim();
        const rawVal = part.slice(idx + 1).trim();
        if (!key) continue;
        try {
            out[key] = decodeURIComponent(rawVal);
        } catch {
            out[key] = rawVal;
        }
    }
    return out;
};

const isProduction = () => String(process.env.NODE_ENV || '').toLowerCase() === 'production';

/**
 * Strip `:port` and surrounding whitespace, normalise to lowercase. Returns
 * an empty string for falsy/invalid input.
 */
const normalizeHost = (host) => {
    if (!host || typeof host !== 'string') return '';
    const trimmed = host.trim().toLowerCase();
    if (!trimmed) return '';
    // IPv6 literals arrive wrapped in [...]; keep them as-is for detection
    // below, but strip the trailing `:port` if present.
    if (trimmed.startsWith('[')) {
        const end = trimmed.indexOf(']');
        return end === -1 ? trimmed : trimmed.slice(0, end + 1);
    }
    return trimmed.split(':')[0];
};

/**
 * Decide which value (if any) to put into the cookie `Domain` attribute.
 *
 * Req 4.1 demands `Domain=host` WITHOUT a leading dot so the cookie binds
 * to the exact subdomain and NEVER spills onto `mapest.app` or sibling
 * tenants. For IP literals and `localhost` browsers either reject
 * `Domain=` outright or treat it as "host-only" — so we return `null`
 * there to let the cookie default to the exact request host, which is
 * also acceptable for Req 4.1 (narrower scope than specified, never
 * wider).
 */
const resolveCookieDomain = (host) => {
    const normalized = normalizeHost(host);
    if (!normalized) return null;
    if (normalized === 'localhost') return null;
    // IPv6 literal like `[::1]`.
    if (normalized.startsWith('[') && normalized.endsWith(']')) return null;
    // Plain IPv4 literal (`127.0.0.1`, `10.0.0.5`, ...).
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized)) return null;
    return normalized;
};

const signJwt = (payload) => {
    if (!TENANT_JWT_SECRET) {
        throw new Error('TENANT_JWT_SECRET (or AUTH_JWT_SECRET) is not configured');
    }
    return jwt.sign(payload, TENANT_JWT_SECRET, { expiresIn: TENANT_JWT_EXPIRES_IN });
};

const verifyJwt = (token) => {
    if (!TENANT_JWT_SECRET) {
        throw new Error('TENANT_JWT_SECRET (or AUTH_JWT_SECRET) is not configured');
    }
    return jwt.verify(token, TENANT_JWT_SECRET);
};

// ---- exported API --------------------------------------------------------

/**
 * Sign a fresh `tenant_session` JWT and attach it to the response as a
 * Domain-scoped cookie. Called from the Telegram login handler on
 * `{slug}.mapest.app` after we've confirmed the caller has an active
 * membership in the Tenant (Req 4.3).
 *
 * Cookie attributes:
 *   - `HttpOnly`          → not reachable from JS (XSS hardening).
 *   - `SameSite=Lax`      → standard web-login CSRF posture.
 *   - `Secure`            → only when `NODE_ENV=production` (dev over HTTP
 *                           still needs to set the cookie).
 *   - `Path=/`            → available across the whole tenant site.
 *   - `Domain={host}`     → WITHOUT a leading dot; omitted for IP /
 *                           localhost so the browser falls back to the
 *                           exact host (see `resolveCookieDomain`).
 *   - `Max-Age=30d`
 *
 * @param {import('express').Response} res
 * @param {number|string} tgUserId  Telegram user id (BIGINT).
 * @param {number} tenantId         Tenant id this session is scoped to.
 * @param {string} host             Request `Host` header (may include port).
 * @returns {string}                The signed JWT (useful for tests).
 *
 * _Requirements: 4.1, 4.3, 4.5, 4.9_
 */
export const issueTenantSession = (res, tgUserId, tenantId, host) => {
    const token = signJwt({
        tgId: Number(tgUserId),
        tenantId: Number(tenantId),
        issuedAt: Date.now(),
    });

    const cookieOptions = {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction(),
        maxAge: TENANT_COOKIE_MAX_AGE_MS,
        path: '/',
    };

    const domain = resolveCookieDomain(host);
    if (domain) {
        cookieOptions.domain = domain;
    }

    res.cookie(TENANT_COOKIE_NAME, token, cookieOptions);
    return token;
};

/**
 * Remove the `tenant_session` cookie for the current subdomain. Must
 * mirror the attributes used in `issueTenantSession` so browsers actually
 * overwrite the existing cookie rather than silently keeping it.
 *
 * Per Req 4.8 logout on `{slug}.mapest.app` SHALL touch ONLY the tenant
 * cookie — callers should NOT also invoke `clearAuthCookie` from
 * `server/auth.js`.
 *
 * @param {import('express').Response} res
 * @param {string} host  Request `Host` header (may include port).
 *
 * _Requirements: 4.1, 4.8_
 */
export const clearTenantSession = (res, host) => {
    const cookieOptions = {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction(),
        path: '/',
    };

    const domain = resolveCookieDomain(host);
    if (domain) {
        cookieOptions.domain = domain;
    }

    res.clearCookie(TENANT_COOKIE_NAME, cookieOptions);
};

/**
 * Factory producing an Express middleware that enforces an active tenant
 * session. Relies on `resolveTenantMiddleware` (server/tenants.js) having
 * already populated `req.tenant` — otherwise the membership check would
 * have no tenant to scope against and we reject as unauthenticated.
 *
 * The middleware performs these checks in order, short-circuiting on the
 * first failure:
 *
 *   1. Read `tenant_session` cookie; missing → 401 `unauthenticated`.
 *   2. Verify JWT signature & expiry; invalid → 401 `unauthenticated`.
 *   3. Confirm `payload.tenantId === req.tenant.tenant_id` — protects
 *      against a cookie being replayed on a different tenant's subdomain
 *      (defence-in-depth on top of the Domain-scoped cookie from Req 4.1,
 *      4.9). Mismatch → 401 `unauthenticated`.
 *   4. Confirm `req.tenant.billing_state !== 'archived'` (Req 4.7, 13.4)
 *      → archived tenants must appear non-existent; 401 blocks API use
 *      while the host resolver returns 404 for public pages.
 *   5. Check `tenant_session_revocations` for any row with
 *      `revoked_at > payload.issuedAt` — this is the mechanism that makes
 *      `removeAgent` invalidate live JWTs within 60 s (Req 2.5, 4.10).
 *      Hit → 401 `session_revoked`.
 *   6. Look up active `tenant_memberships` row (`revoked_at IS NULL`);
 *      missing → 401 `no_active_role` (covers the case where the role
 *      was dropped without an explicit revocation row).
 *   7. Enforce `role IN allowedRoles`; mismatch → 403 `forbidden` (not
 *      404, because at this point the session itself is legitimate and
 *      returning 404 would leak no more than 403 does — we want the
 *      caller to learn this is a role gate, matching Req 11.7).
 *
 * On success we attach `req.tenantAuth = {tgUserId, tenantId, role}` so
 * downstream route handlers can operate without re-reading the cookie.
 *
 * Unexpected DB / library errors are forwarded via `next(err)` so the
 * global error handler can respond with HTTP 5xx (we explicitly avoid
 * swallowing them as 401 to keep infrastructure failures visible).
 *
 * @param {Array<'realtor_owner'|'realtor_agent'>} [allowedRoles]
 * @returns {import('express').RequestHandler}
 *
 * _Requirements: 4.3, 4.5, 4.8, 4.9, 4.10_
 */
export const requireTenantAuth = (allowedRoles = ['realtor_owner', 'realtor_agent']) => {
    const allowed = new Set(allowedRoles.map((r) => String(r || '').toLowerCase()));

    return async (req, res, next) => {
        try {
            // 1. Read cookie.
            const cookies = parseCookies(req.headers?.cookie || '');
            const token = cookies[TENANT_COOKIE_NAME];
            if (!token) {
                return res.status(401).json({ error: 'unauthenticated' });
            }

            // 2. Verify JWT.
            let payload = null;
            try {
                payload = verifyJwt(token);
            } catch {
                return res.status(401).json({ error: 'unauthenticated' });
            }
            const tgUserId = Number(payload?.tgId);
            const tokenTenantId = Number(payload?.tenantId);
            const issuedAt = Number(payload?.issuedAt);
            if (!Number.isInteger(tgUserId) || tgUserId <= 0
                || !Number.isInteger(tokenTenantId) || tokenTenantId <= 0
                || !Number.isFinite(issuedAt) || issuedAt <= 0) {
                return res.status(401).json({ error: 'unauthenticated' });
            }

            // 3. Tenant-id binding: the cookie MUST belong to the tenant
            //    resolved from the Host header.
            const resolvedTenantId = req.tenant?.tenant_id;
            if (!resolvedTenantId || Number(resolvedTenantId) !== tokenTenantId) {
                return res.status(401).json({ error: 'unauthenticated' });
            }

            // 4. Billing state — archived tenants cannot expose API even
            //    with an otherwise-valid session.
            if (req.tenant?.billing_state === 'archived') {
                return res.status(401).json({ error: 'unauthenticated' });
            }

            // 5. Revocation blacklist (Req 4.10 / 2.5).
            const revocation = await query(
                `SELECT 1
                   FROM tenant_session_revocations
                  WHERE tenant_id = $1
                    AND tg_user_id = $2
                    AND revoked_at > $3
                  LIMIT 1`,
                [tokenTenantId, tgUserId, new Date(issuedAt)]
            );
            if (revocation.rows.length > 0) {
                return res.status(401).json({ error: 'session_revoked' });
            }

            // 6. Active membership (Req 4.3 — re-check every request so
            //    role removal invalidates the session without waiting
            //    for JWT expiration).
            const membership = await query(
                `SELECT role
                   FROM tenant_memberships
                  WHERE tenant_id = $1
                    AND tg_user_id = $2
                    AND revoked_at IS NULL
                  LIMIT 1`,
                [tokenTenantId, tgUserId]
            );
            if (membership.rows.length === 0) {
                return res.status(401).json({ error: 'no_active_role' });
            }
            const role = String(membership.rows[0].role || '').toLowerCase();

            // 7. Role gate.
            if (!allowed.has(role)) {
                return res.status(403).json({ error: 'forbidden' });
            }

            req.tenantAuth = {
                tgUserId,
                tenantId: tokenTenantId,
                role,
            };
            return next();
        } catch (err) {
            return next(err);
        }
    };
};

// ---- session revocation -------------------------------------------------

/**
 * Record a session revocation for a `(tenantId, tgUserId)` pair. Called by
 * `removeAgent` (task 17.1) and by any other flow that needs to force an
 * immediate logout of a Telegram user from a single tenant's subdomain —
 * for example owner-initiated "sign out everywhere" or an admin-level
 * agent removal.
 *
 * Mechanism:
 *   - Inserts a row into `tenant_session_revocations`
 *     `(tenant_id, tg_user_id, reason)` with `revoked_at = NOW()`
 *     (server clock, DB default).
 *   - `requireTenantAuth` runs a blacklist query on every request:
 *     `SELECT 1 FROM tenant_session_revocations
 *        WHERE tenant_id = $1 AND tg_user_id = $2 AND revoked_at > $3`
 *     where `$3` is the JWT's `issuedAt`. Any token whose `issuedAt`
 *     predates this row is rejected with HTTP 401 `session_revoked`,
 *     satisfying the 60-second SLA mandated by Req 2.5 / 4.10 without
 *     waiting for JWT expiration.
 *
 * Idempotency & concurrency:
 *   - The table uses a surrogate `id BIGSERIAL PRIMARY KEY` (see
 *     `server/tenantAgents.js → ensureAgentsTables`), so repeated
 *     revocations for the same pair simply append new rows rather than
 *     conflicting. That is safe: the middleware check only needs AT
 *     LEAST ONE row with `revoked_at > issuedAt`, and a fresh session
 *     issued AFTER all existing revocations will still validate (its
 *     `issuedAt` is newer than every prior `revoked_at`).
 *
 * Validation:
 *   - `tenantId` and `tgUserId` must be positive integers; invalid
 *     input throws synchronously so callers don't accidentally insert
 *     garbage rows (e.g. passing `undefined` or a string).
 *   - `reason` is optional free-text for audit trails (`removed_by_owner`,
 *     `owner_logout_all`, ...); `null`/`undefined` stores NULL.
 *
 * @param {number|string} tenantId  Tenant id the session belongs to.
 * @param {number|string} tgUserId  Telegram user id to blacklist.
 * @param {string|null} [reason]    Optional audit hint; stored as-is.
 * @returns {Promise<{
 *   id: string|number,
 *   tenant_id: string|number,
 *   tg_user_id: string|number,
 *   revoked_at: Date,
 *   reason: string|null,
 * }>}  The inserted revocation row.
 * @throws {Error} `invalid_tenant_id` or `invalid_tg_user_id` when the
 *                 respective argument is not a positive integer.
 *
 * _Requirements: 2.5, 4.10_
 */
export const revokeSession = async (tenantId, tgUserId, reason = null) => {
    const tId = Number(tenantId);
    const uId = Number(tgUserId);
    if (!Number.isInteger(tId) || tId <= 0) {
        throw new Error('invalid_tenant_id');
    }
    if (!Number.isInteger(uId) || uId <= 0) {
        throw new Error('invalid_tg_user_id');
    }
    const normalizedReason = reason == null ? null : String(reason);

    const result = await query(
        `INSERT INTO tenant_session_revocations (tenant_id, tg_user_id, reason)
         VALUES ($1, $2, $3)
         RETURNING id, tenant_id, tg_user_id, revoked_at, reason`,
        [tId, uId, normalizedReason]
    );
    return result.rows[0];
};
