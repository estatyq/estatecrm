import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { upsertAuthUser, getTgUserById, consumeLinkToken, markTgUserLinked, createLinkToken } from './telegramDb.js';
import { resolveTenantFromHost } from './tenants.js';
import { issueTenantSession, TENANT_COOKIE_NAME } from './tenantAuth.js';
import { query } from './db.js';
import { getTenantBotAuthInfo } from './tenantBot.js';

const AUTH_COOKIE_NAME = String(process.env.AUTH_COOKIE_NAME || 'session').trim() || 'session';
const JWT_SECRET = String(process.env.AUTH_JWT_SECRET || process.env.JWT_SECRET || '').trim();
const JWT_EXPIRES_IN = String(process.env.JWT_EXPIRES_IN || '7d').trim() || '7d';
// Separate secret for the `tenant_session` cookie. Falls back to the main
// platform secret so single-secret deployments keep working — but allows
// operators to rotate tenant cookies independently. Mirrors the resolution
// used in `server/tenantAuth.js` so both modules verify with the same key.
const TENANT_JWT_SECRET = String(
    process.env.TENANT_JWT_SECRET || process.env.AUTH_JWT_SECRET || process.env.JWT_SECRET || ''
).trim();
const TELEGRAM_LOGIN_BOT_TOKEN = String(process.env.TELEGRAM_LOGIN_BOT_TOKEN || '').trim();
const TELEGRAM_WEBAPP_MAX_AGE_SEC = Number.parseInt(String(process.env.TELEGRAM_WEBAPP_MAX_AGE_SEC || '86400'), 10) || 86400;
const TELEGRAM_MINIAPP_HANDOFF_TTL_MINUTES = Number.parseInt(String(process.env.TELEGRAM_MINIAPP_HANDOFF_TTL_MINUTES || '2'), 10) || 2;

const isTelegramTestMode = () => !TELEGRAM_LOGIN_BOT_TOKEN;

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

const mapUserRow = (row) => {
    if (!row) return null;
    return {
        tgId: row.chat_id ?? null,
        username: row.username ?? null,
        firstName: row.first_name ?? null,
        roles: Array.isArray(row.roles) ? row.roles : [],
        subscriptionEnd: row.subscription_end ? new Date(row.subscription_end).toISOString() : null,
        subscriptionPlanCode: row.subscription_plan_code ?? null,
        autoRenewEnabled: Boolean(row.auto_renew_enabled),
        autoRenewConsentAt: row.auto_renew_consent_at ? new Date(row.auto_renew_consent_at).toISOString() : null,
        autoRenewProvider: row.auto_renew_provider ?? null,
        autoRenewReady: Boolean(row.auto_renew_card_token),
        autoRenewNextChargeAt: row.auto_renew_next_charge_at ? new Date(row.auto_renew_next_charge_at).toISOString() : null,
        autoRenewLastChargeAt: row.auto_renew_last_charge_at ? new Date(row.auto_renew_last_charge_at).toISOString() : null,
        autoRenewLastChargeStatus: row.auto_renew_last_charge_status ?? null,
        autoRenewLastError: row.auto_renew_last_error ?? null,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        isBanned: Boolean(row.is_banned) || (row.banned_until ? new Date(row.banned_until).getTime() > Date.now() : false),
        bannedUntil: row.banned_until ? new Date(row.banned_until).toISOString() : null,
        bannedReason: row.banned_reason ?? null,
    };
};

const hasPrivilegedSubscriptionRole = (rowOrUser) => {
    const roles = Array.isArray(rowOrUser?.roles) ? rowOrUser.roles : [];
    const norm = roles.map((r) => String(r || '').toLowerCase().trim());
    return norm.includes('admin') || norm.includes('creator');
};

const isSubscriber = (row) => {
    if (hasPrivilegedSubscriptionRole(row)) return true;
    if (!row?.subscription_end) return false;
    const endMs = new Date(row.subscription_end).getTime();
    if (!Number.isFinite(endMs)) return false;
    return endMs >= Date.now();
};

const readAuthToken = (req) => {
    const cookies = parseCookies(req.headers?.cookie || '');
    return cookies[AUTH_COOKIE_NAME] || null;
};

const signJwt = (payload) => {
    if (!JWT_SECRET) throw new Error('AUTH_JWT_SECRET is not configured');
    return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
};

const verifyJwt = (token) => {
    if (!JWT_SECRET) throw new Error('AUTH_JWT_SECRET is not configured');
    return jwt.verify(token, JWT_SECRET);
};

const setAuthCookie = (res, token) => {
    const secure = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    res.cookie(AUTH_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure,
        maxAge: 1000 * 60 * 60 * 24 * 30,
        path: '/',
    });
};

const clearAuthCookie = (res) => {
    const secure = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    res.clearCookie(AUTH_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        secure,
        path: '/',
    });
};

/**
 * Look up an active Tenant_Site role for `tgUserId` within `tenantId`.
 *
 * Returns the role string ('realtor_owner' | 'realtor_agent') when the
 * user has an active (`revoked_at IS NULL`) membership with one of the
 * Tenant_Site roles, otherwise `null`. A `null` return means the caller
 * MUST surface the neutral "no access to this agency" response required
 * by Req 4.4 — no branching on whether the tenant exists, whether the
 * user exists, or why access is denied.
 *
 * _Requirements: 4.3_
 *
 * @param {number|string} tenantId
 * @param {number|string} tgUserId
 * @returns {Promise<'realtor_owner'|'realtor_agent'|null>}
 */
const findActiveTenantSiteRole = async (tenantId, tgUserId) => {
    const r = await query(
        `SELECT role
           FROM tenant_memberships
          WHERE tenant_id = $1
            AND tg_user_id = $2
            AND revoked_at IS NULL
            AND role IN ('realtor_owner','realtor_agent')
          LIMIT 1`,
        [tenantId, tgUserId]
    );
    return r.rows.length > 0 ? String(r.rows[0].role) : null;
};

const TELEGRAM_ALLOWED_FIELDS = new Set([
    'id',
    'first_name',
    'last_name',
    'username',
    'photo_url',
    'auth_date',
    'hash',
]);

const normalizeTelegramPayload = (payload) => {
    if (!payload || typeof payload !== 'object') return {};
    const out = {};
    for (const [key, value] of Object.entries(payload)) {
        if (!TELEGRAM_ALLOWED_FIELDS.has(key)) continue;
        if (value === undefined || value === null) continue;
        out[key] = value;
    }
    return out;
};

const validateTelegramHash = (payload, botToken) => {
    if (!payload || !botToken) return false;
    const data = normalizeTelegramPayload(payload);
    const hash = data.hash;
    if (!hash) return false;
    delete data.hash;
    const keys = Object.keys(data)
        .filter((k) => data[k] !== undefined && data[k] !== null)
        .sort();
    const dataCheckString = keys.map((k) => `${k}=${data[k]}`).join('\n');
    const secretKey = crypto.createHash('sha256').update(botToken).digest();
    const calcHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    return String(calcHash) === String(hash);
};

const safeEqualHex = (left, right) => {
    const a = String(left || '').trim().toLowerCase();
    const b = String(right || '').trim().toLowerCase();
    if (!a || !b) return false;
    if (a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
    } catch {
        return false;
    }
};

const parseTelegramInitData = (initDataRaw) => {
    const raw = String(initDataRaw || '').trim();
    if (!raw) return {};
    const params = new URLSearchParams(raw);
    const out = {};
    for (const [key, value] of params.entries()) {
        if (!key) continue;
        out[key] = value;
    }
    return out;
};

const validateTelegramInitData = (initDataRaw, botToken) => {
    if (!initDataRaw || !botToken) return { ok: false, error: 'Missing initData or bot token' };
    const payload = parseTelegramInitData(initDataRaw);
    const recvHash = String(payload.hash || '').trim();
    if (!recvHash) return { ok: false, error: 'Missing Telegram initData hash' };

    const dataPairs = Object.entries(payload)
        .filter(([k, v]) => k !== 'hash' && v !== undefined && v !== null)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`);
    const dataCheckString = dataPairs.join('\n');

    const secretKey = crypto
        .createHmac('sha256', 'WebAppData')
        .update(botToken)
        .digest();
    const calcHash = crypto
        .createHmac('sha256', secretKey)
        .update(dataCheckString)
        .digest('hex');

    if (!safeEqualHex(calcHash, recvHash)) {
        return { ok: false, error: 'Invalid Telegram initData signature' };
    }

    const authDateSec = Number.parseInt(String(payload.auth_date || ''), 10);
    if (!Number.isFinite(authDateSec) || authDateSec <= 0) {
        return { ok: false, error: 'Invalid Telegram initData auth_date' };
    }
    const ageSec = Math.floor(Date.now() / 1000) - authDateSec;
    if (ageSec < -60 || ageSec > TELEGRAM_WEBAPP_MAX_AGE_SEC) {
        return { ok: false, error: 'Telegram initData is expired' };
    }

    let user = null;
    try {
        user = payload.user ? JSON.parse(String(payload.user)) : null;
    } catch {
        return { ok: false, error: 'Invalid Telegram initData user payload' };
    }
    if (!user?.id) return { ok: false, error: 'Missing Telegram user id in initData' };

    return { ok: true, user, authDateSec };
};

const normalizeRedirectUrl = (value) => {
    const redirect = String(value || '').trim();
    if (!redirect) return '';
    if (redirect.startsWith('/')) return redirect;
    try {
        const parsed = new URL(redirect);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    } catch {
        return '';
    }
    return '';
};

export const handleTelegramAuth = async (req, res) => {
    try {
        let tgId = null;
        let username = null;
        let firstName = null;
        let lastName = null;
        const bodyPayload = req.body || {};
        const queryPayload = req.query || {};
        const payload = (bodyPayload && (bodyPayload.hash || bodyPayload.id || bodyPayload.initData)) ? bodyPayload : queryPayload;
        const initDataRaw = String(payload?.initData || payload?.tgWebAppData || '').trim();
        const host = String(req.headers?.host || '').trim();
        let resolvedTenant = null;
        try {
            resolvedTenant = await resolveTenantFromHost(host);
        } catch (err) {
            return res.status(500).json({ ok: false, error: err?.message || 'tenant_resolve_failed' });
        }

        let authBotToken = TELEGRAM_LOGIN_BOT_TOKEN;
        if (resolvedTenant) {
            try {
                const bot = await getTenantBotAuthInfo(resolvedTenant.tenant_id);
                authBotToken = String(bot?.bot_token || '').trim();
            } catch (err) {
                return res.status(500).json({ ok: false, error: err?.message || 'tenant_bot_auth_unavailable' });
            }
            if (!authBotToken) {
                return res.status(400).json({ ok: false, error: 'tenant_bot_not_configured' });
            }
        }

        if (!resolvedTenant && !authBotToken && isTelegramTestMode()) {
            tgId = 999999999;
            username = 'test_user';
            firstName = 'Test';
            lastName = null;
        } else if (initDataRaw) {
            const verified = validateTelegramInitData(initDataRaw, authBotToken);
            if (!verified.ok) {
                return res.status(400).json({ ok: false, error: verified.error || 'Invalid Telegram initData' });
            }
            tgId = verified.user.id;
            username = verified.user.username || null;
            firstName = verified.user.first_name || null;
            lastName = verified.user.last_name || null;
        } else {
            const normalized = normalizeTelegramPayload(payload);
            if (!normalized.hash) {
                return res.status(400).json({
                    ok: false,
                    error: 'Missing Telegram hash',
                    debug: process.env.DEBUG_TELEGRAM_AUTH ? { keys: Object.keys(payload || {}) } : undefined
                });
            }
            if (!validateTelegramHash(payload, authBotToken)) {
                if (process.env.DEBUG_TELEGRAM_AUTH) {
                    const data = { ...normalized };
                    delete data.hash;
                    const keys = Object.keys(data).sort();
                    const dataCheckString = keys.map((k) => `${k}=${data[k]}`).join('\n');
                    const secretKey = crypto.createHash('sha256').update(authBotToken).digest();
                    const calcHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
                    return res.status(400).json({
                        ok: false,
                        error: 'Invalid Telegram signature',
                        debug: {
                            keys,
                            dataCheckString,
                            calcHash,
                            recvHash: normalized.hash,
                            tokenLen: authBotToken.length
                        }
                    });
                }
                return res.status(400).json({ ok: false, error: 'Invalid Telegram signature' });
            }
            tgId = payload.id;
            username = payload.username || null;
            firstName = payload.first_name || null;
            lastName = payload.last_name || null;
        }

        if (!tgId) {
            return res.status(400).json({ ok: false, error: 'Missing Telegram user id' });
        }

        const row = await upsertAuthUser({ tgId, username, firstName, lastName });
        if (!row) {
            return res.status(500).json({ ok: false, error: 'Failed to create user' });
        }

        // Host-aware session issuance (task 3.2 / Req 4.2, 4.3, 4.4).
        //
        // `handleTelegramAuth` is mounted on a single path
        // (`/api/auth/telegram`), but the request can arrive at either
        // the platform host (`mapest.app`) or a Tenant_Site host
        // (`{slug}.mapest.app` / verified custom domain). The login must
        // be routed to the correct session model *before* any cookie is
        // set — a platform `session` cookie on a Tenant_Site would leak
        // access beyond Req 4.1's "no shared cookie" contract.
        //
        //   1. `resolveTenantFromHost` returns `null` for the platform
        //      host → preserve the existing behaviour: sign the global
        //      `session` JWT and call `setAuthCookie`.
        //   2. A tenant is resolved → Req 4.3 requires an active
        //      `realtor_owner` or `realtor_agent` membership in *this*
        //      tenant. We call `issueTenantSession` (scoped
        //      `tenant_session` cookie bound to the current host) and
        //      DO NOT touch the platform `session` cookie — logout on
        //      the tenant site must not affect `mapest.app` (Req 4.8).
        //   3. Tenant resolved but no active membership → Req 4.4
        //      mandates a uniform "no access to this agency" response
        //      that does not reveal whether the tenant exists. Since
        //      `resolveTenantFromHost` returns `null` for both unknown
        //      hosts *and* archived tenants (which are handled upstream
        //      with HTTP 404 by `resolveTenantMiddleware`), the only
        //      branch that reaches here is "tenant exists and user has
        //      no role". We respond HTTP 403 `no_tenant_access` with a
        //      body that does not name the tenant or disclose why.
        //
        // _Requirements: 4.2, 4.3, 4.4_
        if (resolvedTenant) {
            const role = await findActiveTenantSiteRole(resolvedTenant.tenant_id, row.chat_id);
            if (!role) {
                // Req 4.4: uniform response for "no access", without
                // revealing whether the tenant exists or why access is
                // denied. The message is deliberately tenant-agnostic.
                return res.status(403).json({
                    ok: false,
                    error: 'no_tenant_access',
                    message: 'Немає доступу до цього агентства',
                });
            }

            issueTenantSession(res, row.chat_id, resolvedTenant.tenant_id, host);

            return res.json({
                ok: true,
                user: mapUserRow(row),
                isSubscriber: isSubscriber(row),
                recurringPrepared: Boolean(row.auto_renew_card_token),
                tenant: {
                    tenantId: resolvedTenant.tenant_id,
                    slug: resolvedTenant.slug,
                    role,
                },
            });
        }

        // Platform host — preserve existing SSO behaviour for mapest.app.
        const token = signJwt({ tgId: row.chat_id });
        setAuthCookie(res, token);

        return res.json({
            ok: true,
            user: mapUserRow(row),
            isSubscriber: isSubscriber(row),
            recurringPrepared: Boolean(row.auto_renew_card_token),
        });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
};

export const handleTelegramMiniAppHandoff = async (req, res) => {
    try {
        let row = null;
        if (isTelegramTestMode()) {
            row = await upsertAuthUser({
                tgId: 999999999,
                username: 'test_user',
                firstName: 'Test',
                lastName: null,
            });
        } else {
            const initDataRaw = String(req.body?.initData || req.query?.initData || req.body?.tgWebAppData || '').trim();
            if (!initDataRaw) {
                return res.status(400).json({ ok: false, error: 'Missing Telegram initData' });
            }

            const verified = validateTelegramInitData(initDataRaw, TELEGRAM_LOGIN_BOT_TOKEN);
            if (!verified.ok) {
                return res.status(400).json({ ok: false, error: verified.error || 'Invalid Telegram initData' });
            }

            row = await upsertAuthUser({
                tgId: verified.user.id,
                username: verified.user.username || null,
                firstName: verified.user.first_name || null,
                lastName: verified.user.last_name || null,
            });
        }

        if (!row?.chat_id) {
            return res.status(500).json({ ok: false, error: 'Failed to resolve Telegram user' });
        }

        const token = await createLinkToken(row.chat_id, TELEGRAM_MINIAPP_HANDOFF_TTL_MINUTES);
        const redirect = normalizeRedirectUrl(req.body?.redirect || req.query?.redirect);
        const consumePath = `/api/auth/telegram/consume?token=${encodeURIComponent(token)}${redirect ? `&redirect=${encodeURIComponent(redirect)}` : ''}`;

        return res.json({
            ok: true,
            token,
            consumePath,
            ttlMinutes: TELEGRAM_MINIAPP_HANDOFF_TTL_MINUTES,
        });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
};

export const handleTelegramBotConsume = async (req, res) => {
    try {
        const token = String(req.query?.token || '').trim();
        const redirect = normalizeRedirectUrl(req.query?.redirect);
        if (!token) {
            return res.status(400).send('Missing token');
        }
        const link = await consumeLinkToken(token);
        if (!link?.chat_id) {
            if (redirect) {
                return res.redirect(redirect);
            }
            return res.status(400).send('Invalid or expired token');
        }
        await markTgUserLinked(link.chat_id);
        const row = await getTgUserById(link.chat_id);
        if (!row) {
            return res.status(404).send('User not found');
        }
        const jwtToken = signJwt({ tgId: row.chat_id });
        setAuthCookie(res, jwtToken);

        if (redirect) {
            return res.redirect(redirect);
        }
        return res.redirect('/');
    } catch (err) {
        return res.status(500).send(err?.message || String(err));
    }
};


export const getMeHandler = async (req, res) => {
    try {
        const token = readAuthToken(req);
        if (!token) {
            return res.json({ ok: true, user: null, isSubscriber: false });
        }
        let decoded = null;
        try {
            decoded = verifyJwt(token);
        } catch {
            return res.json({ ok: true, user: null, isSubscriber: false });
        }

        const tgId = decoded?.tgId;
        if (!tgId) {
            return res.json({ ok: true, user: null, isSubscriber: false });
        }
        const row = await getTgUserById(tgId);
        if (!row) {
            return res.json({ ok: true, user: null, isSubscriber: false });
        }
        if (row.is_banned || (row.banned_until && new Date(row.banned_until).getTime() > Date.now())) {
            return res.json({ ok: true, user: mapUserRow(row), isSubscriber: false, isBanned: true });
        }
        return res.json({
            ok: true,
            user: mapUserRow(row),
            isSubscriber: isSubscriber(row),
            recurringPrepared: Boolean(row.auto_renew_card_token),
        });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
};

export const requireAuth = async (req, res, next) => {
    try {
        const token = readAuthToken(req);
        if (!token) return res.status(401).json({ ok: false, error: 'Unauthorized' });
        let decoded = null;
        try {
            decoded = verifyJwt(token);
        } catch {
            return res.status(401).json({ ok: false, error: 'Unauthorized' });
        }
        const tgId = decoded?.tgId;
        if (!tgId) return res.status(401).json({ ok: false, error: 'Unauthorized' });
        const row = await getTgUserById(tgId);
        if (!row) return res.status(401).json({ ok: false, error: 'Unauthorized' });
        if (row.is_banned || (row.banned_until && new Date(row.banned_until).getTime() > Date.now())) {
            return res.status(403).json({ ok: false, error: 'Banned' });
        }
        req.user = mapUserRow(row);
        req.user._subscriptionEndRaw = row.subscription_end || null;
        req.user._isSubscriber = isSubscriber(row);
        return next();
    } catch (err) {
        return res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
};

export const requireSubscriber = async (req, res, next) => {
    return requireAuth(req, res, () => {
        if (req.user?._isSubscriber === true || hasPrivilegedSubscriptionRole(req.user)) {
            return next();
        }
        const end = req.user?._subscriptionEndRaw ? new Date(req.user._subscriptionEndRaw).getTime() : NaN;
        if (!Number.isFinite(end) || end < Date.now()) {
            return res.status(403).json({ ok: false, error: 'Subscription required' });
        }
        return next();
    });
};

export const handleLogout = async (_req, res) => {
    try {
        clearAuthCookie(res);
        return res.json({ ok: true });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
};

/**
 * Build the Realtor White-Label extensions for `GET /api/me/capabilities`.
 *
 * Task 6.3. Populates three groups of new fields required by
 * Requirements 1.3, 1.4, 13.1:
 *
 *   1. `access.whiteLabel` — master "owner dashboard is gated on" flag.
 *      Per Req 1.3/1.4 this is the conjunction of
 *        (a) user currently holds the `realtor_owner` role, AND
 *        (b) user's platform subscription plan is `realtor` with
 *            `subscription_end > NOW()` (or the user has a privileged
 *            platform role like `admin`/`creator` — handled by
 *            `isSubscriber`), AND
 *        (c) the user's tenant sits in `billing_state = 'active'`.
 *      Revoke ANY of these and the flag flips to `false`.
 *
 *   2. `access.tenantOwnerDashboard` / `access.tenantAgentDashboard` —
 *      derived gates for the UI. Owner dashboard mirrors `whiteLabel`
 *      (owner role + active billing). Agent dashboard is broader: an
 *      agent cannot hold a Realtor_Plan themselves, so it's gated
 *      purely on the tenant membership being active.
 *
 *   3. `tenant.*` — the "you are currently on a tenant host AND
 *      authenticated as a member" payload that the Tenant_Site SPA reads
 *      after `GET /api/me/capabilities`. Populated ONLY when:
 *        - `resolveTenantMiddleware` attached `req.tenant` (valid host
 *          resolution, tenant not archived), AND
 *        - the caller sent a valid `tenant_session` cookie whose payload
 *          matches `req.tenant.tenant_id`, AND
 *        - there is an active (`revoked_at IS NULL`) membership row for
 *          the authenticated user in that tenant.
 *      Any failure → `tenant: null`. The cookie verification is
 *      deliberately defensive (try/catch + optional-chaining) — a
 *      malformed cookie or a DB hiccup MUST NOT break the base
 *      capabilities response which platform users rely on.
 *
 *   4. `sections.tenantPricing` — creator-only admin section that edits
 *      the global tenant pricing catalog (task 27.x). Returned as a
 *      boolean so the existing sections object can be spread with it.
 *
 * The function does NOT rewrite existing `access.*` / `sections.*`
 * values; the caller merges the returned object on top of the base
 * capabilities payload, so this change is strictly additive.
 *
 * _Requirements: 1.3, 1.4, 13.1_
 *
 * @param {import('express').Request} req
 * @param {ReturnType<typeof mapUserRow>|null} user  Authenticated user
 *   (`req.user`) or `null` if the request is unauthenticated.
 * @returns {Promise<{
 *   access: { whiteLabel: boolean, tenantOwnerDashboard: boolean, tenantAgentDashboard: boolean },
 *   sections: { tenantPricing: boolean },
 *   tenant: null | {
 *     tenantId: number,
 *     slug: string,
 *     displayName: string,
 *     billingState: string,
 *     balanceUah: number,
 *     role: 'realtor_owner' | 'realtor_agent',
 *   },
 * }>}
 */
/**
 * Pure capability-gating decision. Розв'язує флаги
 * `whiteLabel`, `tenantOwnerDashboard`, `sections.tenantPricing` за
 * нормалізованими ролями + станом плану + станом тенанта. Виокремлено
 * як testable core, щоб task 6.4 (Property 3) міг проганяти його
 * незалежно від req/db.
 *
 * @param {{
 *   normRoles: string[],
 *   subscriptionPlanCode: string|null,
 *   subscriptionEndMs: number|null,  // як Date.now()
 *   tenantBillingActive: boolean,
 * }} input
 * @returns {{
 *   whiteLabel: boolean,
 *   tenantOwnerDashboard: boolean,
 *   tenantAgentDashboard: boolean,
 *   tenantPricing: boolean,
 * }}
 */
export const computeRealtorCapabilityFlags = ({
    normRoles,
    subscriptionPlanCode,
    subscriptionEndMs,
    tenantBillingActive,
    tenantMembershipRole,
}) => {
    const roles = Array.isArray(normRoles) ? normRoles : [];
    const hasRealtorOwnerRole = roles.includes('realtor_owner');
    const hasRealtorAgentRole = roles.includes('realtor_agent');
    const isCreator = roles.includes('creator');
    const isAdmin = roles.includes('admin');
    // hasActivePlan: Req 1.4 — `realtor` plan AND non-expired,
    // OR privileged platform role (admin/creator).
    const planCode = String(subscriptionPlanCode || '').toLowerCase().trim();
    const endMs = Number(subscriptionEndMs);
    const planActive = planCode === 'realtor'
        && Number.isFinite(endMs)
        && endMs >= Date.now();
    const hasActivePlan = planActive || isAdmin || isCreator;

    // whiteLabel = owner-role + active plan + tenant active.
    const whiteLabel = hasRealtorOwnerRole && hasActivePlan && Boolean(tenantBillingActive);

    return {
        whiteLabel,
        tenantOwnerDashboard:
            (hasRealtorOwnerRole || tenantMembershipRole === 'realtor_owner')
            && Boolean(tenantBillingActive),
        tenantAgentDashboard:
            (hasRealtorAgentRole || tenantMembershipRole === 'realtor_agent')
            && Boolean(tenantBillingActive),
        tenantPricing: isCreator,
    };
};

export const buildRealtorCapabilities = async (req, user) => {
    const roles = Array.isArray(user?.roles) ? user.roles : [];
    const normRoles = roles.map((r) => String(r || '').toLowerCase().trim());
    const hasRealtorOwnerRole = normRoles.includes('realtor_owner');
    const isCreator = normRoles.includes('creator');    // `hasActivePlan` — Req 1.4 requires BOTH an active platform role AND
    // an active `realtor` plan. `isSubscriber` accepts `admin`/`creator`
    // as privileged impersonation, plus a live `subscription_end`. We
    // tighten that down to specifically the `realtor` plan code, so a
    // user on `basic`/`pro` who happens to hold `realtor_owner` (e.g.
    // legacy grant) doesn't unlock White_Label access.
    let hasActivePlan = false;
    if (user) {
        const planCode = String(user.subscriptionPlanCode || '').toLowerCase().trim();
        const endMs = user.subscriptionEnd ? new Date(user.subscriptionEnd).getTime() : NaN;
        const planActive = planCode === 'realtor' && Number.isFinite(endMs) && endMs >= Date.now();
        // Privileged platform roles (admin/creator) bypass subscription
        // checks elsewhere in the app (see `isSubscriber`) — mirror that
        // here so support operators can still access white-label tooling
        // without owning a paid realtor seat.
        hasActivePlan = planActive || hasPrivilegedSubscriptionRole({ roles: normRoles });
    }

    // Step 1: attempt to read the tenant_session cookie and verify that
    //         it matches `req.tenant.tenant_id`. Failure at any point is
    //         treated as "no tenant context" without surfacing an error
    //         — the capabilities endpoint is a best-effort snapshot.
    let tenantContext = null;
    let tenantRow = null;
    let membershipRole = null;
    try {
        const reqTenant = req?.tenant || null;
        if (reqTenant && reqTenant.tenant_id && user?.tgId) {
            const cookies = parseCookies(req.headers?.cookie || '');
            const token = cookies[TENANT_COOKIE_NAME];
            if (token && TENANT_JWT_SECRET) {
                let payload = null;
                try {
                    payload = jwt.verify(token, TENANT_JWT_SECRET);
                } catch {
                    payload = null;
                }
                const payloadTenantId = Number(payload?.tenantId);
                const payloadTgId = Number(payload?.tgId);
                if (
                    Number.isInteger(payloadTenantId)
                    && payloadTenantId === Number(reqTenant.tenant_id)
                    && Number.isInteger(payloadTgId)
                    && payloadTgId === Number(user.tgId)
                    && reqTenant.billing_state !== 'archived'
                ) {
                    // Fetch tenant row (for display_name + balance) and the
                    // active membership row in a single round-trip each.
                    // Both queries are tenant-scoped and cheap.
                    const [tenantRes, membershipRes] = await Promise.all([
                        query(
                            `SELECT id, slug, display_name, billing_state, tenant_balance_uah
                               FROM tenants
                              WHERE id = $1
                              LIMIT 1`,
                            [payloadTenantId]
                        ),
                        query(
                            `SELECT role
                               FROM tenant_memberships
                              WHERE tenant_id = $1
                                AND tg_user_id = $2
                                AND revoked_at IS NULL
                                AND role IN ('realtor_owner','realtor_agent')
                              LIMIT 1`,
                            [payloadTenantId, payloadTgId]
                        ),
                    ]);
                    if (tenantRes.rows.length > 0 && membershipRes.rows.length > 0) {
                        tenantRow = tenantRes.rows[0];
                        membershipRole = String(membershipRes.rows[0].role || '').toLowerCase();
                        const balanceUah = Number(tenantRow.tenant_balance_uah);
                        tenantContext = {
                            tenantId: Number(tenantRow.id),
                            slug: String(tenantRow.slug || ''),
                            displayName: String(tenantRow.display_name || ''),
                            billingState: String(tenantRow.billing_state || ''),
                            balanceUah: Number.isFinite(balanceUah) ? balanceUah : 0,
                            role: membershipRole,
                        };
                    }
                }
            }
        }
    } catch (err) {
        // Deliberately swallow — a broken tenant lookup must not break
        // the platform capabilities response.
        console.error('[CAPABILITIES] tenant context lookup failed:', err?.message || err);
        tenantContext = null;
    }

    // Step 2: derive the gating booleans.
    //
    // `tenantBillingActive` — the tenant the user would land on. Two
    // sources, in priority order:
    //   (a) `req.tenant` — the user is currently browsing a resolved
    //       tenant subdomain / custom domain. This is the
    //       authoritative source because the user is literally asking
    //       about the dashboard of THIS tenant.
    //   (b) For platform-host calls (`req.tenant == null`), we look
    //       up the tenant this `realtor_owner` owns so the platform
    //       navigation can expose the dashboard link even when the
    //       owner is on `mapest.app`. Archived tenants are skipped
    //       (data_retention period only, no live access — Req 4.7).
    let tenantBillingActive = false;
    if (req?.tenant && req.tenant.billing_state === 'active') {
        tenantBillingActive = true;
    } else if (!req?.tenant && hasRealtorOwnerRole && user?.tgId) {
        try {
            const ownerRes = await query(
                `SELECT billing_state
                   FROM tenants
                  WHERE owner_tg_user_id = $1
                    AND billing_state = 'active'
                  LIMIT 1`,
                [user.tgId]
            );
            tenantBillingActive = ownerRes.rows.length > 0;
        } catch (err) {
            console.error('[CAPABILITIES] owner tenant lookup failed:', err?.message || err);
            tenantBillingActive = false;
        }
    }

    // `access.whiteLabel` — the exact conjunction from Req 1.3/1.4.
    const whiteLabel = Boolean(hasRealtorOwnerRole && hasActivePlan && tenantBillingActive);

    // Owner dashboard == whiteLabel by construction (same preconditions).
    const tenantOwnerDashboard = whiteLabel;

    // Agent dashboard — active `realtor_agent` membership in the tenant,
    // with tenant billing state anything except `archived`. Agents keep
    // read-only access during `grace` (Req 9.4) so the gate is wider
    // than `whiteLabel` / `tenantOwnerDashboard` which demand `active`.
    // When the user is on a tenant host we already have the membership
    // resolved above; otherwise we leave this `false` (agents use the
    // subdomain UI, not platform navigation).
    const tenantAgentDashboard = Boolean(
        tenantContext
        && tenantContext.role === 'realtor_agent'
        && tenantContext.billingState !== 'archived'
    );

    return {
        access: {
            whiteLabel,
            tenantOwnerDashboard,
            tenantAgentDashboard,
        },
        sections: {
            tenantPricing: isCreator,
            tenants: isCreator,
        },
        tenant: tenantContext,
    };
};

export { AUTH_COOKIE_NAME, isTelegramTestMode };
