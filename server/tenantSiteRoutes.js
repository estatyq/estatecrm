import { Router } from 'express';
import { query } from './db.js';
import { getTenantOptionsState } from './tenantOptions.js';
import { ensureCrmTables } from './crm.js';
import { getPublicBotInfo, routeLead } from './tenantBot.js';
import { trackEvent } from './tenantAnalytics.js';

/**
 * Public Tenant_Site HTTP routes (White_Label_System, Phase 1).
 *
 * This file exports a single Express router intended to be mounted by
 * the wiring layer (`server/index.js`, task 28.2) at `/site/api`.
 *
 *     app.use('/site/api', tenantSiteRouter);
 *
 * Mounting is intentionally NOT performed here to keep composition in
 * `server/index.js` and avoid circular imports with the platform auth
 * middleware.
 *
 * The router serves public, unauthenticated endpoints that the tenant's
 * public SPA consumes over the `{slug}.mapest.app` subdomain. Every
 * route relies on `req.tenant` being set by `resolveTenantMiddleware`
 * (`server/tenants.js`) upstream — a `null` `req.tenant` means the
 * request arrived on the platform host (no tenant context) and is
 * treated as a hard 404 here because the Tenant_Site API makes no
 * sense outside the tenant subdomain (see Req 4.6, 4.7).
 *
 * Task 14.1 lands `GET /bootstrap` only; `/catalog`, `/catalog/:id`,
 * `/lead` and the analytics beacon follow in tasks 14.2–14.5.
 *
 * _Requirements: 6.2, 9.4, 9.6, 17.13_
 */

export const tenantSiteRouter = Router();

let contactRequestsReady = false;

export const ensureCrmContactRequestsTable = async () => {
    if (contactRequestsReady) return;
    await ensureCrmTables();
    await query(`
        CREATE TABLE IF NOT EXISTS crm_contact_requests (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            property_id BIGINT REFERENCES crm_properties(id) ON DELETE SET NULL,
            name TEXT,
            phone TEXT,
            telegram TEXT,
            message TEXT,
            source TEXT NOT NULL DEFAULT 'tenant_site',
            status TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','routed','failed','closed')),
            routing JSONB NOT NULL DEFAULT '{}'::jsonb,
            meta JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    await query(`CREATE INDEX IF NOT EXISTS crm_contact_requests_tenant_created_idx ON crm_contact_requests(tenant_id, created_at DESC);`);
    await query(`CREATE INDEX IF NOT EXISTS crm_contact_requests_property_idx ON crm_contact_requests(property_id);`);
    contactRequestsReady = true;
};

// ---- helpers -------------------------------------------------------------

/**
 * Read Tenant_Branding for `tenantId` directly from the table.
 *
 * This is a deliberate minimal reader: `getBranding` / `updateBranding`
 * as first-class service functions land in task 16.1 with their own
 * validation and audit surface. Until then the bootstrap endpoint only
 * needs a pure read, so we keep the SQL local to this route file
 * instead of pre-committing a public API that 16.1 will have to
 * rewrite. When 16.1 lands, this helper collapses into a thin
 * `getBranding()` call.
 *
 * A missing branding row is valid — it just means the owner has not
 * opened the branding UI yet. The caller falls back to the tenant's
 * own `display_name` and the default theme.
 *
 * @param {number} tenantId
 * @returns {Promise<{
 *   display_name: string,
 *   logo_url: string | null,
 *   accent_color: string | null,
 *   theme_code: string,
 *   banner_url: string | null,
 *   filters_visible: unknown
 * } | null>}
 */
export const readBrandingRow = async (tenantId) => {
    const res = await query(
        `SELECT display_name, logo_url, accent_color, theme_code,
                banner_url, filters_visible
           FROM tenant_branding
          WHERE tenant_id = $1
          LIMIT 1`,
        [tenantId],
    );
    return res.rows[0] || null;
};

/**
 * Fetch the tenant's `display_name` from `tenants` — used as a fallback
 * when a branding row has not been created yet.
 */
export const readTenantDisplayName = async (tenantId) => {
    const res = await query(
        `SELECT display_name FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId],
    );
    return res.rows[0]?.display_name || null;
};

/**
 * Read `platform_ads_enabled`, `platform_ads_provider` and `ads_consent_text` in a single
 * round-trip. Both keys are seeded by `ensurePlatformSettingsTable`
 * (`server/tenantPlatformSettings.js`) — if a row is missing for any
 * reason (e.g., test harness without the seed), we default to
 * `{enabled: false, provider: 'adsense'}` which matches the seed and
 * keeps the SPA in a "no ads" state (safer default).
 *
 * JSONB column values come back already parsed by node-pg, so
 * `row.value` is already a boolean / string rather than a JSON string.
 */
export const readPlatformAdsSettings = async () => {
    const res = await query(
        `SELECT key, value
           FROM tenant_platform_settings
          WHERE key IN ('platform_ads_enabled','platform_ads_provider','ads_consent_text')`,
    );
    let enabled = false;
    let provider = 'adsense';
    let consentText = null;
    for (const row of res.rows) {
        if (row.key === 'platform_ads_enabled') {
            enabled = row.value === true;
        } else if (row.key === 'platform_ads_provider'
            && typeof row.value === 'string'
            && row.value.length > 0) {
            provider = row.value;
        } else if (row.key === 'ads_consent_text'
            && typeof row.value === 'string'
            && row.value.length > 0) {
            consentText = row.value;
        }
    }
    return { enabled, provider, consentText };
};

/**
 * Read whether the `tenant_site` option is enabled for this tenant.
 *
 * Reuses `getTenantOptionsState` — it already returns a LEFT JOIN of
 * the catalog with the per-tenant state, so a tenant that has never
 * touched any option still gets a row with `enabled=false`.
 */
export const isTenantSiteOptionEnabled = async (tenantId) => {
    const rows = await getTenantOptionsState(tenantId);
    const row = rows.find((r) => r.code === 'tenant_site');
    return row ? row.enabled === true : false;
};

const publicPropertySelect = `
    id, title, transaction, type, price, currency, rooms, area, floor,
    floors_total, city, district, microdistrict, address, lat, lng,
    description, images, status, tags, updated_at
`;

const visibleFilterForParam = (param) => ({
    transaction: 'transaction',
    type: 'type',
    rooms: 'rooms',
    price_min: 'price',
    price_max: 'price',
    area_min: 'area',
    area_max: 'area',
    city: 'city',
    district: 'district',
    microdistrict: 'microdistrict',
}[param] || null);

const toInt = (value, fallback, min, max) => {
    const n = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
};

const toNumberOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

const toPublicProperty = (row) => ({
    ...row,
    id: Number(row.id),
    price: row.price === null ? null : Number(row.price),
    rooms: row.rooms === null ? null : Number(row.rooms),
    area: row.area === null ? null : Number(row.area),
    floor: row.floor === null ? null : Number(row.floor),
    floors_total: row.floors_total === null ? null : Number(row.floors_total),
    lat: row.lat === null ? null : Number(row.lat),
    lng: row.lng === null ? null : Number(row.lng),
    images: Array.isArray(row.images) ? row.images : [],
    tags: Array.isArray(row.tags) ? row.tags : [],
});

const readVisibleFilters = async (tenantId) => {
    const branding = await readBrandingRow(tenantId);
    return Array.isArray(branding?.filters_visible) ? branding.filters_visible : null;
};

const ensurePublicTenantSiteAccess = async (req, res) => {
    const tenant = req.tenant;
    if (!tenant) {
        res.status(404).json({ error: 'not_found' });
        return null;
    }
    if (tenant.billing_state === 'expired') {
        res.status(410).json({ error: 'subscription_expired' });
        return null;
    }
    if (tenant.billing_state === 'archived') {
        res.status(410).json({ error: 'tenant_archived' });
        return null;
    }
    if (tenant.billing_state !== 'active' && tenant.billing_state !== 'grace') {
        res.status(410).json({ error: 'tenant_unavailable' });
        return null;
    }
    const enabled = await isTenantSiteOptionEnabled(tenant.tenant_id);
    if (!enabled) {
        res.status(410).json({ error: 'tenant_site_disabled' });
        return null;
    }
    return tenant;
};

const buildCatalogWhere = (tenantId, queryParams, visibleFilters = null) => {
    const where = [
        'tenant_id = $1',
        'publish_to_tenant_site = TRUE',
        "status IN ('active','reserved')",
    ];
    const params = [tenantId];
    const allowed = Array.isArray(visibleFilters) ? new Set(visibleFilters) : null;

    for (const key of Object.keys(queryParams || {})) {
        const filter = visibleFilterForParam(key);
        if (filter && allowed && !allowed.has(filter)) {
            const err = new Error('filter_not_visible');
            err.filter = filter;
            throw err;
        }
    }

    const addText = (field, value) => {
        const v = typeof value === 'string' ? value.trim() : '';
        if (!v) return;
        params.push(v.toLowerCase());
        where.push(`LOWER(COALESCE(${field}, '')) = $${params.length}`);
    };
    addText('transaction', queryParams.transaction);
    addText('type', queryParams.type);
    addText('city', queryParams.city);
    addText('district', queryParams.district);
    addText('microdistrict', queryParams.microdistrict);

    const rooms = toNumberOrNull(queryParams.rooms);
    if (rooms !== null) {
        params.push(rooms);
        where.push(rooms >= 5 ? `rooms >= $${params.length}` : `rooms = $${params.length}`);
    }
    const priceMin = toNumberOrNull(queryParams.price_min);
    if (priceMin !== null) {
        params.push(priceMin);
        where.push(`price >= $${params.length}`);
    }
    const priceMax = toNumberOrNull(queryParams.price_max);
    if (priceMax !== null) {
        params.push(priceMax);
        where.push(`price <= $${params.length}`);
    }
    const areaMin = toNumberOrNull(queryParams.area_min);
    if (areaMin !== null) {
        params.push(areaMin);
        where.push(`area >= $${params.length}`);
    }
    const areaMax = toNumberOrNull(queryParams.area_max);
    if (areaMax !== null) {
        params.push(areaMax);
        where.push(`area <= $${params.length}`);
    }

    const search = typeof queryParams.search === 'string' ? queryParams.search.trim().toLowerCase() : '';
    if (search) {
        params.push(`%${search}%`);
        where.push(`(
            LOWER(title) LIKE $${params.length}
            OR LOWER(COALESCE(description, '')) LIKE $${params.length}
            OR LOWER(COALESCE(address, '')) LIKE $${params.length}
        )`);
    }

    return { where, params };
};

// ---- handler factory -----------------------------------------------------

/**
 * Build the `GET /site/api/bootstrap` handler.
 *
 * Exposed as a factory so unit tests can inject stubbed readers without
 * monkey-patching the underlying modules — this mirrors the
 * `makeTenantExportHandler` pattern in `server/tenantRoutes.js`.
 *
 * Gate order (matches task 14.1 and Req 6.2 / 9.4 / 9.6 / 17.13):
 *
 *   1. `req.tenant == null` → HTTP 404. The middleware already 404s for
 *      an unknown subdomain (Req 4.7); reaching the bootstrap handler
 *      with no tenant context means the request came from the platform
 *      host, which has no public Tenant_Site to bootstrap.
 *   2. `billing_state = 'expired'` → HTTP 410 `subscription_expired`
 *      (Req 9.6: "Tenant_Site SHALL повертати HTTP 410 з повідомленням
 *      про закінчення підписки").
 *   3. `billing_state = 'archived'` → HTTP 410 `tenant_archived`. In
 *      practice `resolveTenantFromHost` already filters archived
 *      tenants to `null` (Req 4.7 → 404), but we keep this branch as
 *      defence-in-depth in case a future code path ever hands an
 *      archived tenant to this handler (e.g. `X-Tenant-Id` override
 *      from a future admin preview tool).
 *   4. `option('tenant_site').enabled = false` → HTTP 410
 *      `tenant_site_disabled` (Req 17.13: "Сайт тимчасово відключений
 *      власником").
 *
 * When all gates pass, return the brand/theme payload the SPA expects.
 * `displayName` falls back to `tenants.display_name` if the branding
 * row is missing; `themeCode` defaults to `'mapest_classic'`;
 * `filtersVisible` defaults to `null` meaning "show the default set".
 *
 * _Requirements: 6.2, 9.4, 9.6, 17.13_
 */
export const makeBootstrapHandler = ({
    readBranding = readBrandingRow,
    readDisplayName = readTenantDisplayName,
    readAdsSettings = readPlatformAdsSettings,
    readTenantSiteOption = isTenantSiteOptionEnabled,
    readTenantBotInfo = getPublicBotInfo,
} = {}) => async (req, res, next) => {
    try {
        // Gate 1 — tenant context required.
        const tenant = req.tenant;
        if (!tenant) {
            return res.status(404).json({ error: 'not_found' });
        }

        // Gate 2 — expired subscription.
        if (tenant.billing_state === 'expired') {
            return res.status(410).json({
                error: 'subscription_expired',
                message: 'Підписка закінчилась. Поповніть баланс, щоб відновити сайт.',
            });
        }

        // Gate 3 — archived tenant (defensive; middleware usually 404s).
        if (tenant.billing_state === 'archived') {
            return res.status(410).json({
                error: 'tenant_archived',
                message: 'Сайт агентства закрито.',
            });
        }

        // Gate 4 — owner has disabled the `tenant_site` option.
        const tenantSiteEnabled = await readTenantSiteOption(tenant.tenant_id);
        if (!tenantSiteEnabled) {
            return res.status(410).json({
                error: 'tenant_site_disabled',
                message: 'Сайт тимчасово відключений власником.',
            });
        }

        // Happy path — assemble bootstrap payload.
        const [branding, ads, bot] = await Promise.all([
            readBranding(tenant.tenant_id),
            readAdsSettings(),
            readTenantBotInfo(tenant.tenant_id),
        ]);

        // `display_name` lives both in `tenants` and (optionally) in
        // `tenant_branding`. Branding wins when present; otherwise fall
        // back to the tenant's canonical display name.
        let displayName = branding?.display_name || null;
        if (!displayName) {
            displayName = await readDisplayName(tenant.tenant_id);
        }

        // ---- Identity provider (Telegram login) -----------------------
        //
        // SSO is handled by the PLATFORM Telegram bot regardless of
        // whether the tenant has bought the `tenant_bot` option. The
        // tenant_bot option controls *business* functions — lead
        // routing, branded customer notifications, custom display name
        // in client-facing chats — NOT identity.
        //
        // Reasoning: a Telegram user has exactly one `tg_id`. Whatever
        // bot we use as the auth widget, the post-back returns the
        // same `tg_id`. We then look up that `tg_id` in
        // `tenant_memberships` to decide whether the caller has
        // realtor_owner / realtor_agent role on this specific tenant
        // domain. The auth bot is, in effect, an identity provider —
        // the tenant's own bot is not in that path.
        //
        // Coupling these two would mean an agency that paid for
        // `core_crm_base` (and therefore expects to log into their CRM
        // on `{slug}.mapest.app`) can't actually log in until they
        // also buy `tenant_bot`, which contradicts the option model
        // (each option is independently billable).
        //
        // The tenant's bot username is still surfaced separately in
        // `tenantBotUsername` so the SPA can render lead-routing UI
        // (e.g. "Leads will be sent to @YourAgencyBot"), but it
        // does NOT drive the login widget.
        //
        // Read at request time, not at import time: in this server
        // entry-point `dotenv.config()` runs in the module body, which
        // executes AFTER ESM imports are evaluated. If we imported
        // a `TG_BOT_USERNAME` constant from `telegramConfig.js` it
        // would snapshot an empty `process.env` and never recover.
        // `process.env.TG_BOT_USERNAME` accessed inside the handler
        // sidesteps that ordering hazard — the same trick is used in
        // `telegramBot.js` for the very same reason.
        const platformLoginBot = String(process.env.TG_BOT_USERNAME || '')
            .replace(/^@/, '')
            .trim() || null;

        return res.json({
            slug: tenant.slug,
            displayName: displayName || tenant.slug,
            logoUrl: branding?.logo_url ?? null,
            themeCode: branding?.theme_code || 'mapest_classic',
            filtersVisible: branding?.filters_visible ?? null,
            accentColor: branding?.accent_color ?? null,
            bannerUrl: branding?.banner_url ?? null,
            platformAdsEnabled: ads.enabled === true,
            adsProvider: ads.provider || 'adsense',
            adsConsentText: ads.consentText || null,
            // SSO bot — always the platform bot. See block comment above.
            telegramLoginBotUsername: platformLoginBot,
            // Business bot of this tenant (lead routing). Null when the
            // tenant hasn't configured `tenant_bot` yet.
            tenantBotUsername: bot?.bot_username || null,
        });
    } catch (err) {
        return next(err);
    }
};

// ---- routes --------------------------------------------------------------

/**
 * `GET /site/api/bootstrap` — public Tenant_Site bootstrap payload.
 *
 * The SPA reads this immediately after mount to learn brand identity,
 * theme, visible filters and platform ads configuration. No auth is
 * required — Tenant_Site is public by design (Req 6 landing page is
 * anonymous).
 *
 * _Requirements: 6.2, 9.4, 9.6, 17.13_
 */
tenantSiteRouter.get('/bootstrap', makeBootstrapHandler());

tenantSiteRouter.get('/catalog', async (req, res, next) => {
    try {
        const tenant = await ensurePublicTenantSiteAccess(req, res);
        if (!tenant) return;

        let visibleFilters;
        let built;
        try {
            visibleFilters = await readVisibleFilters(tenant.tenant_id);
            built = buildCatalogWhere(tenant.tenant_id, req.query, visibleFilters);
        } catch (err) {
            if (err?.message === 'filter_not_visible') {
                return res.status(400).json({ error: 'filter_not_visible', filter: err.filter });
            }
            throw err;
        }

        const limit = toInt(req.query.limit, 24, 1, 100);
        const offset = toInt(req.query.offset, 0, 0, 100000);
        const rowsParams = [...built.params, limit, offset];
        const rows = await query(
            `SELECT ${publicPropertySelect}
               FROM crm_properties
              WHERE ${built.where.join(' AND ')}
              ORDER BY updated_at DESC, id DESC
              LIMIT $${rowsParams.length - 1}
             OFFSET $${rowsParams.length}`,
            rowsParams,
        );
        const count = await query(
            `SELECT COUNT(*)::int AS total
               FROM crm_properties
              WHERE ${built.where.join(' AND ')}`,
            built.params,
        );

        return res.json({
            items: rows.rows.map(toPublicProperty),
            total: Number(count.rows[0]?.total || 0),
            limit,
            offset,
        });
    } catch (err) {
        return next(err);
    }
});

tenantSiteRouter.get('/catalog/:id', async (req, res, next) => {
    try {
        const tenant = await ensurePublicTenantSiteAccess(req, res);
        if (!tenant) return;
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(404).json({ error: 'not_found' });
        }
        const result = await query(
            `SELECT ${publicPropertySelect}
               FROM crm_properties
              WHERE id = $1
                AND tenant_id = $2
                AND publish_to_tenant_site = TRUE
                AND status IN ('active','reserved')
              LIMIT 1`,
            [id, tenant.tenant_id],
        );
        const row = result.rows[0];
        if (!row) {
            return res.status(404).json({ error: 'not_found' });
        }
        return res.json({ property: toPublicProperty(row) });
    } catch (err) {
        return next(err);
    }
});

tenantSiteRouter.post('/track', async (req, res, next) => {
    try {
        const tenant = await ensurePublicTenantSiteAccess(req, res);
        if (!tenant) return;
        const body = req.body || {};
        const eventType = typeof body.eventType === 'string'
            ? body.eventType
            : (typeof body.event_type === 'string' ? body.event_type : '');
        try {
            const event = await trackEvent(tenant.tenant_id, eventType, {
                sessionId: body.sessionId || body.session_id || req.headers['x-session-id'] || null,
                propertyId: body.propertyId || body.property_id || null,
                meta: {
                    source: 'tenant_site',
                    path: typeof body.path === 'string' ? body.path.slice(0, 512) : null,
                    referrer: typeof body.referrer === 'string' ? body.referrer.slice(0, 512) : null,
                },
            });
            return res.status(202).json({ ok: true, event_id: event.id });
        } catch (err) {
            if (err?.message === 'invalid_event_type') {
                return res.status(400).json({ error: 'invalid_event_type' });
            }
            if (err?.message === 'invalid_propertyId') {
                return res.status(400).json({ error: 'invalid_property_id' });
            }
            throw err;
        }
    } catch (err) {
        return next(err);
    }
});

tenantSiteRouter.post('/lead', async (req, res, next) => {
    try {
        const tenant = await ensurePublicTenantSiteAccess(req, res);
        if (!tenant) return;
        const body = req.body || {};
        const propertyId = body.propertyId || body.property_id || null;
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 160) : null;
        const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 80) : null;
        const telegram = typeof body.telegram === 'string' ? body.telegram.trim().slice(0, 120) : null;
        const message = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : null;

        if (!name && !phone && !telegram && !message) {
            return res.status(400).json({ error: 'invalid_lead' });
        }

        let property = null;
        let propertyIdValue = null;
        if (propertyId !== null && propertyId !== undefined && propertyId !== '') {
            const n = Number(propertyId);
            if (!Number.isInteger(n) || n <= 0) {
                return res.status(400).json({ error: 'invalid_property_id' });
            }
            propertyIdValue = n;
            const propertyRes = await query(
                `SELECT id, title
                   FROM crm_properties
                  WHERE id = $1
                    AND tenant_id = $2
                    AND publish_to_tenant_site = TRUE
                    AND status IN ('active','reserved')
                  LIMIT 1`,
                [propertyIdValue, tenant.tenant_id],
            );
            property = propertyRes.rows[0] || null;
            if (!property) {
                return res.status(404).json({ error: 'property_not_found' });
            }
        }

        await ensureCrmContactRequestsTable();
        const lead = {
            propertyId: propertyIdValue,
            propertyTitle: property?.title || null,
            name,
            phone,
            telegram,
            message,
            url: typeof body.url === 'string' ? body.url.slice(0, 1024) : null,
        };
        const routing = await routeLead(tenant, lead);
        const inserted = await query(
            `INSERT INTO crm_contact_requests
                 (tenant_id, property_id, name, phone, telegram, message, source, status, routing, meta)
             VALUES ($1, $2, $3, $4, $5, $6, 'tenant_site', $7, $8::jsonb, $9::jsonb)
             RETURNING id, status, created_at`,
            [
                tenant.tenant_id,
                propertyIdValue,
                name,
                phone,
                telegram,
                message,
                routing.sent ? 'routed' : 'failed',
                JSON.stringify(routing),
                JSON.stringify({
                    property_title: property?.title || null,
                    user_agent: typeof req.headers['user-agent'] === 'string'
                        ? req.headers['user-agent'].slice(0, 512)
                        : null,
                }),
            ],
        );
        try {
            await trackEvent(tenant.tenant_id, 'lead_created', {
                propertyId: propertyIdValue,
                sessionId: body.sessionId || body.session_id || req.headers['x-session-id'] || null,
                meta: { contact_request_id: Number(inserted.rows[0].id) },
            });
        } catch (err) {
            console.error('[TENANT_SITE] failed to track lead_created:', err?.message || err);
        }

        return res.status(201).json({
            id: Number(inserted.rows[0].id),
            status: inserted.rows[0].status,
            routing,
            created_at: inserted.rows[0].created_at,
        });
    } catch (err) {
        return next(err);
    }
});
