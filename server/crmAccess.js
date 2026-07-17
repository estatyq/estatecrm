import jwt from 'jsonwebtoken';
import { query } from './db.js';
import { TENANT_COOKIE_NAME } from './tenantAuth.js';
import { getTgUserById } from './telegramDb.js';

/**
 * `requireCrmAccess` — the unified CRM authorization middleware for
 * `/api/admin/crm/*` endpoints (task 5.2 of the Realtor White-Label CRM
 * spec; see `.kiro/specs/realtor-white-label-crm/design.md` →
 * "Components and Interfaces / Зміни у `server/index.js`").
 *
 * Context
 * -------
 *
 * The existing `/api/admin/crm/*` routes in `server/index.js` historically
 * used `requireAdminAccess(CRM_ROLES)` which only recognised **platform**
 * callers (the `admin`, `creator`, `moderator`, `crm_manager`, `agent`
 * roles on `tg_users.roles`). With the introduction of tenant-scoped CRM
 * (Requirement 5), the same routes must ALSO serve **tenant** callers
 * (`realtor_owner` / `realtor_agent`) whose session lives in the
 * `tenant_session` cookie issued by `tenantAuth.js` on a per-subdomain
 * basis (Requirement 4).
 *
 * The two session models are intentionally disjoint (Req 4.1, 4.9) —
 * a single request can only be one or the other, determined by which
 * cookie the browser attached. This middleware accepts both, resolves
 * the correct `tenantId` for downstream `crm.js` calls, and produces a
 * stable `req.crmAccess` context:
 *
 *   req.crmAccess = {
 *     tenantId,          // BIGINT | null  — passed as trailing arg to
 *                         //   every crm.js function. `null` = platform
 *                         //   CRM (legacy `tenant_id IS NULL` rows).
 *     role,              // 'realtor_owner' | 'realtor_agent' |
 *                         // 'admin' | 'creator' | 'moderator' |
 *                         // 'crm_manager' | 'agent'
 *     source,            // 'tenant_session' | 'platform_session' |
 *                         // 'admin_token'
 *     actorId,           // string — stable identifier for `created_by`
 *                         // (tg_user_id or 'admin' for the header token).
 *   };
 *
 * Resolution order
 * ----------------
 *
 *   1. `tenant_session` cookie present on the request host (populated by
 *      `resolveTenantMiddleware` as `req.tenant`):
 *
 *      - Verify the JWT with the same secret used in `tenantAuth.js`.
 *      - Confirm `payload.tenantId === req.tenant.tenant_id` (defence
 *        in depth on top of the Domain-scoped cookie).
 *      - Check `tenant_session_revocations` (Req 2.5, 4.10) so that a
 *        removed agent's live JWT is invalidated within 60 s.
 *      - Look up the active (`revoked_at IS NULL`) membership in
 *        `tenant_memberships`; role must be `realtor_owner` or
 *        `realtor_agent` (Req 5.2).
 *      - Ignore `?tenant_id=` query param: tenant callers NEVER get
 *        to pick a tenant, they are bound to the one resolved from
 *        the Host header. The `?tenant_id=` impersonation window is a
 *        platform-admin-only feature (Req 5.7).
 *
 *        → `{tenantId: req.tenant.tenant_id, role, source:
 *           'tenant_session', actorId: String(tgUserId)}`.
 *
 *   2. No `tenant_session`, but an `ADMIN_TOKEN` header matches (same
 *      override `requireAdminAccess` honours in `server/index.js`):
 *
 *      → `{tenantId: null or from ?tenant_id=, role: 'creator',
 *         source: 'admin_token', actorId: <X-Admin-Id>|"admin"}`.
 *
 *      The header token is intentionally treated as "creator" for
 *      impersonation purposes — the header is an operator-only backdoor,
 *      not a normal user flow.
 *
 *   3. Platform `session` cookie present:
 *
 *      - Verify the JWT, load the user via `getTgUserById`.
 *      - Pick the highest-privilege matching role from
 *        `['creator', 'admin', 'moderator', 'crm_manager', 'agent']`
 *        (creator is the super-role that always wins, mirroring
 *        `requireAdminAccess` in `index.js`). Any role match grants
 *        platform-CRM access (Req 5.7 ambient) — unauthorised users
 *        are rejected with HTTP 401.
 *      - Default `tenantId = null` (platform CRM, legacy `tenant_id
 *        IS NULL`).
 *      - If `?tenant_id=` is set AND role is `admin` or `creator`,
 *        override `tenantId` to the parsed integer (Req 5.7 — only
 *        those two platform roles get cross-tenant visibility for
 *        support purposes). For other platform roles the param is
 *        SILENTLY IGNORED; the caller stays pinned to the global
 *        CRM. Rejecting with 403 here would contradict Req 5.3's
 *        "cross-tenant → 404, not 403" rule, and the record-level
 *        filter in `crm.js` already prevents tenant-data leakage.
 *      - Validate `?tenant_id=` is a positive integer; a bad value
 *        returns HTTP 400 `invalid_tenant_id` so callers notice the
 *        typo instead of silently being dropped to the global CRM.
 *
 *        → `{tenantId, role, source: 'platform_session', actorId:
 *           String(tgUserId)}`.
 *
 *   4. No cookie / no token → HTTP 401 `unauthenticated`.
 *
 * Cross-tenant attempts
 * ---------------------
 *
 * The middleware does NOT itself enforce cross-tenant record lookups —
 * that's the job of `crm.js` (every function filters by
 * `tenant_id IS NOT DISTINCT FROM $N`) which returns empty results or
 * null (→ route-level HTTP 404) for mismatched tenants. What this
 * middleware DOES enforce is the `req.crmAccess.tenantId` itself:
 *
 *   - A tenant caller can ONLY reach their own tenant (bound by Host +
 *     cookie). They cannot forge `?tenant_id=` to pivot.
 *   - A `moderator` / `crm_manager` / `agent` platform caller has the
 *     `?tenant_id=` pivot silently ignored — their `tenantId` stays
 *     `null`, which `crm.js` translates into `WHERE tenant_id IS NULL`
 *     and they never see tenant data. Per Req 5.7, cross-tenant
 *     visibility is admin/creator-only, and per Req 5.3 cross-tenant
 *     access attempts surface as 404, never 403.
 *
 * Per Req 5.3, every other "cross-tenant" outcome (e.g. fetching a
 * record id that belongs to a different tenant than the active one)
 * must surface as HTTP 404, never 403. This middleware deliberately
 * avoids 403 for record-level isolation — the 403s it emits (none, in
 * fact — it emits 401 for "no credentials" and 400 for "malformed
 * request") cover only the authentication contract, and the route
 * layer's `TenantIsolationError → 404` adapter handles the record
 * case.
 *
 * Error responses
 * ---------------
 *
 *   - 401 `unauthenticated`     — no credentials or invalid JWT.
 *   - 400 `invalid_tenant_id`   — `?tenant_id=` is not a positive int.
 *   - 403 `forbidden`           — valid platform session but role is
 *                                  outside the allowed CRM roles, or
 *                                  the user is banned. Never used for
 *                                  cross-tenant access attempts
 *                                  (those return 404 via the 
 *                                  `TenantIsolationError` adapter in
 *                                  the route layer, per Req 5.3).
 *   - 500 `internal`            — DB / infra failure (forwarded via
 *                                  `next(err)` so the global handler
 *                                  produces the actual 500).
 *
 * _Requirements: 5.3, 5.7_
 */

// ---- constants -----------------------------------------------------------

/**
 * Platform roles that may reach the CRM. Mirrors the historical behaviour
 * of `requireAdminAccess(CRM_ROLES)` in `server/index.js`:
 *
 *   - `creator` is the super-role; always allowed.
 *   - `admin`, `moderator` are ambient platform operators — they can
 *     read/write platform-CRM (tenantId=null) rows, and `admin` can also
 *     impersonate a tenant via `?tenant_id=`.
 *   - `crm_manager`, `agent` are the dedicated CRM roles pre-existing
 *     the white-label subsystem; they operate on platform-CRM rows only.
 *
 * Tenant roles (`realtor_owner`, `realtor_agent`) are NOT in this list —
 * they arrive through the tenant_session branch.
 */
const PLATFORM_CRM_ROLES = ['creator', 'admin', 'moderator', 'crm_manager', 'agent'];

/**
 * Platform roles that MAY impersonate a tenant via `?tenant_id=` (Req 5.7).
 * Deliberately narrow: moderator/crm_manager/agent do platform-CRM only.
 */
const TENANT_IMPERSONATION_ROLES = new Set(['admin', 'creator']);

// Cookie / JWT config — read lazily from env so tests can stub with
// `process.env.* = ...` before the module is imported.
const AUTH_COOKIE_NAME = String(process.env.AUTH_COOKIE_NAME || 'session').trim() || 'session';
const JWT_SECRET = String(process.env.AUTH_JWT_SECRET || process.env.JWT_SECRET || '').trim();
const TENANT_JWT_SECRET = String(
    process.env.TENANT_JWT_SECRET || process.env.AUTH_JWT_SECRET || process.env.JWT_SECRET || '',
).trim();
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || '').trim();

// ---- helpers -------------------------------------------------------------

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

const verifyPlatformJwt = (token) => {
    if (!JWT_SECRET) throw new Error('AUTH_JWT_SECRET is not configured');
    return jwt.verify(token, JWT_SECRET);
};

const verifyTenantJwt = (token) => {
    if (!TENANT_JWT_SECRET) throw new Error('TENANT_JWT_SECRET (or AUTH_JWT_SECRET) is not configured');
    return jwt.verify(token, TENANT_JWT_SECRET);
};

/**
 * Pick the highest-privilege CRM role from `rolesCsv`. Matches the
 * lookup order used by `requireAdminAccess` in `server/index.js` so
 * behaviour stays consistent: `creator` always wins.
 *
 * @param {string[]|null|undefined} roles
 * @returns {string|null}
 */
const pickPlatformRole = (roles) => {
    if (!Array.isArray(roles) || roles.length === 0) return null;
    const normalized = new Set(roles.map((r) => String(r || '').toLowerCase().trim()));
    for (const role of PLATFORM_CRM_ROLES) {
        if (normalized.has(role)) return role;
    }
    return null;
};

/**
 * Parse `?tenant_id=` query param. Returns:
 *   - `null` when the param is absent/empty (caller wants the default).
 *   - positive integer when valid.
 *   - `'__INVALID__'` symbol-ish string when malformed — callers surface
 *     this as HTTP 400 so a typo doesn't silently degrade to "global CRM".
 */
const INVALID_TENANT_ID = Symbol.for('crmAccess.invalidTenantId');
const parseTenantIdQueryParam = (raw) => {
    if (raw == null) return null;
    const str = Array.isArray(raw) ? raw[0] : raw;
    const trimmed = String(str ?? '').trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed <= 0) return INVALID_TENANT_ID;
    return parsed;
};

// ---- middleware ----------------------------------------------------------

/**
 * Express middleware. See the file-level JSDoc for the full contract.
 *
 * Attaches `req.crmAccess` and calls `next()`. On authentication failure
 * responds with 401/400/403 directly and does not call `next`. On
 * infrastructure error forwards via `next(err)`.
 *
 * Requires `resolveTenantMiddleware` (server/tenants.js) to have run
 * earlier in the pipeline — otherwise `req.tenant` is `undefined` and
 * any tenant_session cookie is treated as invalid (fails the tenantId
 * binding check). This is consistent with the guarantee in design.md:
 * "middleware має стояти перед усіма авторизаційними middleware".
 *
 * @type {import('express').RequestHandler}
 *
 * _Requirements: 5.3, 5.7_
 */
const requireCrmAccessImpl = async (req, res, next) => {
    try {
        const cookies = parseCookies(req.headers?.cookie || '');

        // --- 1. tenant_session branch (realtor_owner / realtor_agent) ---
        //
        // A tenant-session cookie is only sent by the browser when the
        // request host matches the cookie's Domain attribute (the tenant
        // subdomain). Because the cookie is Domain-scoped without a
        // leading dot (Req 4.1), it physically cannot arrive on
        // `mapest.app`. We still validate `req.tenant.tenant_id` against
        // the JWT payload so a malicious/misconfigured proxy stripping
        // the Host check cannot replay a tenant cookie elsewhere.
        const tenantToken = cookies[TENANT_COOKIE_NAME];
        if (tenantToken) {
            let payload = null;
            try {
                payload = verifyTenantJwt(tenantToken);
            } catch {
                return res.status(401).json({ ok: false, error: 'unauthenticated' });
            }

            const tgUserId = Number(payload?.tgId);
            const tokenTenantId = Number(payload?.tenantId);
            const issuedAt = Number(payload?.issuedAt);
            if (!Number.isInteger(tgUserId) || tgUserId <= 0
                || !Number.isInteger(tokenTenantId) || tokenTenantId <= 0
                || !Number.isFinite(issuedAt) || issuedAt <= 0) {
                return res.status(401).json({ ok: false, error: 'unauthenticated' });
            }

            // Host binding (Req 4.1, 4.9). A tenant cookie without a
            // resolved `req.tenant` means the request arrived on the
            // platform host / unknown host — reject so the cookie
            // cannot be used to reach the global CRM.
            const resolvedTenantId = req.tenant?.tenant_id;
            if (!resolvedTenantId || Number(resolvedTenantId) !== tokenTenantId) {
                return res.status(401).json({ ok: false, error: 'unauthenticated' });
            }

            if (req.tenant?.billing_state === 'archived') {
                return res.status(401).json({ ok: false, error: 'unauthenticated' });
            }

            // Revocation blacklist — the 60-second SLA for agent removal.
            const revocation = await query(
                `SELECT 1
                   FROM tenant_session_revocations
                  WHERE tenant_id = $1
                    AND tg_user_id = $2
                    AND revoked_at > $3
                  LIMIT 1`,
                [tokenTenantId, tgUserId, new Date(issuedAt)],
            );
            if (revocation.rows.length > 0) {
                return res.status(401).json({ ok: false, error: 'session_revoked' });
            }

            // Active membership check.
            const membership = await query(
                `SELECT role
                   FROM tenant_memberships
                  WHERE tenant_id = $1
                    AND tg_user_id = $2
                    AND revoked_at IS NULL
                  LIMIT 1`,
                [tokenTenantId, tgUserId],
            );
            if (membership.rows.length === 0) {
                return res.status(401).json({ ok: false, error: 'no_active_role' });
            }
            const role = String(membership.rows[0].role || '').toLowerCase();
            if (role !== 'realtor_owner' && role !== 'realtor_agent') {
                // Membership row exists but role isn't a CRM-visible
                // tenant role. This is unusual (tenant_memberships only
                // stores those two roles today), but guard explicitly.
                return res.status(403).json({ ok: false, error: 'forbidden' });
            }

            req.crmAccess = {
                tenantId: tokenTenantId,
                role,
                source: 'tenant_session',
                actorId: String(tgUserId),
            };
            // Keep compatibility with helpers that read `req.user.tgId` for
            // `created_by` (existing CRM routes use a `crmCurrentActor`
            // helper; it inspects `req.user` first). We attach a minimal
            // user shape so those helpers keep working for tenant callers.
            if (!req.user) {
                req.user = { tgId: tgUserId };
            }
            return next();
        }

        // --- 2. X-Admin-Token header override (operator backdoor) -------
        //
        // This mirrors the behaviour of `requireAdminAccess` in
        // server/index.js: when a shared-secret `ADMIN_TOKEN` is
        // configured, matching it grants creator-level access for
        // infrastructure tooling. We treat it as `creator` so tenant
        // impersonation via `?tenant_id=` still works (some maintenance
        // scripts rely on it).
        if (ADMIN_TOKEN) {
            const provided = String(req.headers['x-admin-token'] || '').trim();
            if (provided && provided === ADMIN_TOKEN) {
                const rawTenantId = req.query?.tenant_id;
                const parsedTenantId = parseTenantIdQueryParam(rawTenantId);
                if (parsedTenantId === INVALID_TENANT_ID) {
                    return res.status(400).json({ ok: false, error: 'invalid_tenant_id' });
                }
                const actorId = String(req.headers['x-admin-id'] || 'admin').trim() || 'admin';
                req.crmAccess = {
                    tenantId: parsedTenantId, // null or positive int
                    role: 'creator',
                    source: 'admin_token',
                    actorId,
                };
                req._adminActor = req._adminActor || {
                    source: 'token',
                    actorId,
                    roles: ['creator', 'admin'],
                };
                return next();
            }
        }

        // --- 3. platform_session branch (admin/creator/moderator/...) --
        const platformToken = cookies[AUTH_COOKIE_NAME];
        if (!platformToken) {
            return res.status(401).json({ ok: false, error: 'unauthenticated' });
        }

        let platformPayload = null;
        try {
            platformPayload = verifyPlatformJwt(platformToken);
        } catch {
            return res.status(401).json({ ok: false, error: 'unauthenticated' });
        }
        const platformTgId = platformPayload?.tgId;
        if (!platformTgId) {
            return res.status(401).json({ ok: false, error: 'unauthenticated' });
        }

        const userRow = await getTgUserById(platformTgId);
        if (!userRow) {
            return res.status(401).json({ ok: false, error: 'unauthenticated' });
        }
        // Banned users cannot access the CRM even if their roles grant it.
        if (userRow.is_banned || (userRow.banned_until && new Date(userRow.banned_until).getTime() > Date.now())) {
            return res.status(403).json({ ok: false, error: 'forbidden' });
        }

        const role = pickPlatformRole(userRow.roles);
        if (!role) {
            // Authenticated but not CRM-capable. `requireAdminAccess`
            // returns 403 for this case; we mirror it so callers see
            // "role gate" rather than "no session".
            return res.status(403).json({ ok: false, error: 'forbidden' });
        }

        // `?tenant_id=` impersonation — only admin/creator (Req 5.7).
        //
        // The task explicitly states: "Platform-ролі (admin/creator/
        // moderator) → tenantId=null за замовчуванням, з підтримкою
        // ?tenant_id= для admin/creator", AND "Cross-tenant звернення
        // → HTTP 404, а не 403". So:
        //   - admin/creator may pivot: we honour the param.
        //   - moderator/crm_manager/agent: the param is silently
        //     IGNORED (not 403). Their session remains pinned to the
        //     platform CRM (`tenantId = null`) — the same behaviour
        //     these roles had before white-label. If a moderator were
        //     to attempt a cross-tenant lookup via query pivot, the
        //     record-level filter in `crm.js` would still enforce
        //     `tenant_id IS NULL`, so they cannot reach tenant data.
        //
        // We still validate the format of `?tenant_id=` for all
        // callers so that a typo (`?tenant_id=abc`) surfaces as HTTP
        // 400 instead of silently degrading — a malformed integer is
        // a client bug, not a role decision.
        let tenantId = null;
        const rawTenantId = req.query?.tenant_id;
        const parsedTenantId = parseTenantIdQueryParam(rawTenantId);
        if (parsedTenantId === INVALID_TENANT_ID) {
            return res.status(400).json({ ok: false, error: 'invalid_tenant_id' });
        }
        if (parsedTenantId !== null && TENANT_IMPERSONATION_ROLES.has(role)) {
            tenantId = parsedTenantId;
        }
        // else (parsedTenantId absent OR role is moderator/crm_manager/
        // agent): tenantId stays null, keeping the caller pinned to
        // the global CRM.

        req.crmAccess = {
            tenantId,
            role,
            source: 'platform_session',
            actorId: String(platformTgId),
        };
        // Populate a minimal `req.user` so downstream handlers that rely
        // on `req.user.tgId` (e.g. `crmCurrentActor`) keep functioning.
        if (!req.user) {
            req.user = {
                tgId: userRow.chat_id,
                roles: Array.isArray(userRow.roles) ? userRow.roles : [],
            };
        }
        return next();
    } catch (err) {
        return next(err);
    }
};

export const requireCrmAccess = requireCrmAccessImpl;
export default requireCrmAccessImpl;

// Internal helpers exported for unit tests (see test/crm-access.test.js).
// They are not part of the public API and may change without notice.
export const __test__ = {
    parseCookies,
    pickPlatformRole,
    parseTenantIdQueryParam,
    INVALID_TENANT_ID,
    PLATFORM_CRM_ROLES,
    TENANT_IMPERSONATION_ROLES,
};
