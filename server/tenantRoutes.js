import { Router } from 'express';
import multer from 'multer';
import xlsx from 'xlsx';
import {
    updateTenantSlug,
    getTenantById,
    listTenantsForAdmin,
    setBillingState,
} from './tenants.js';
import {
    listClients as listClientsDefault,
    listProperties as listPropertiesDefault,
    listDeals as listDealsDefault,
    listNotes as listNotesDefault,
} from './crm.js';
import {
    getTenantOptionsState as getTenantOptionsStateDefault,
    setTenantPlan as setTenantPlanDefault,
    toggleTenantOption as toggleTenantOptionDefault,
} from './tenantOptions.js';
import {
    getBranding,
    updateBranding,
    uploadLogo,
    deleteLogo,
    uploadBanner,
    deleteBanner,
} from './tenantBranding.js';
import {
    setBot,
    clearBot,
    getPublicBotInfo,
} from './tenantBot.js';
import { getMetrics } from './tenantAnalytics.js';
import {
    getBalance,
    listLedger,
    previewDailyCost,
} from './tenantBalance.js';
import {
    invite as inviteAgent,
    acceptInvite,
    removeAgent,
    listAgents,
} from './tenantAgents.js';
import {
    listShared,
    importOne,
    syncFromSource,
    OptionNotActiveError,
} from './externalSources.js';
import {
    requestDomain,
    removeDomain,
} from './tenantCustomDomain.js';
import { requireTenantAuth } from './tenantAuth.js';
import { requireAuth } from './auth.js';
import { query } from './db.js';

/**
 * HTTP-ендпоінти для керування тенантами (White_Label_System, Phase 1).
 *
 * Цей файл експортує ДВА окремих Express-роутери, які wiring-шар
 * (`server/index.js`, задача 28.1/28.2) монтує під власними префіксами:
 *
 *   - `tenantRouter`       → `/api/tenant`        — сесія `tenant_session`.
 *   - `adminTenantsRouter` → `/api/admin/tenants` — платформна session +
 *                                                   роль `creator`/`admin`.
 *
 * Сам файл НЕ виконує монтування — це свідомо, щоб усю композицію
 * застосунку тримати у `server/index.js` і не створювати циркулярні
 * залежності з глобальним auth-middleware.
 *
 * Кожен роут повертає JSON у форматі `{error: 'code', message?: 'human'}`
 * для помилок та доменну payload для успіхів (`{tenant: ...}`,
 * `{tenants, total, limit, offset}`). HTTP-коди мапляться з доменних
 * помилок `server/tenants.js` (task 4.1) за наступною таблицею:
 *
 *   invalid_slug, invalid_display_name, invalid_billing_state,
 *   invalid_limit_value          → 400
 *   reserved_slug                → 400 (клієнт має обрати інший — не конфлікт)
 *   slug_unchanged               → 400 (нічого міняти)
 *   slug_cooldown                → 409 (cooldown = тимчасовий конфлікт)
 *   slug_taken                   → 409 (конфлікт з іншим тенантом)
 *   tenant_not_found             → 404
 *
 * Assumes `express.json()` is mounted upstream (parent app — `server/index.js`).
 *
 * _Requirements: 3.5, 12.4, 13.4_
 */

export const tenantRouter = Router();
export const adminTenantsRouter = Router();
export const tenantInvitesRouter = Router();

const ALLOWED_BILLING_STATES = ['active', 'grace', 'expired', 'archived'];
const LIMIT_FIELDS = [
    'max_agents',
    'max_crm_properties',
    'max_published_properties',
    'max_logo_size_bytes',
    'max_banner_size_bytes',
];

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: Math.max(1, Number(process.env.TENANT_UPLOAD_MAX_BYTES) || 10 * 1024 * 1024) },
});

const uploadSingleFile = (fieldName) => (req, res, next) => {
    upload.single(fieldName)(req, res, (err) => {
        if (!err) return next();
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ error: 'file_too_large' });
        }
        return next(err);
    });
};

// ---- helpers -------------------------------------------------------------

/**
 * Express middleware, що допускає лише платформних `creator`/`admin`.
 *
 * Бекенд `server/auth.js` не експортує централізованого `requireAdminAccess`
 * (він живе як локальна функція в `server/index.js`), тому тут ми
 * складаємо той самий контракт зі `requireAuth` + перевіркою ролей.
 * Wiring-шар (task 28.1) додатково обертає цей роутер у
 * `requireAdminAccess(['creator'])` як defence-in-depth, проте ця внутрішня
 * перевірка страхує від випадкового монтування без зовнішнього guard.
 *
 * Req 13.4 прямо вимагає, щоб зміна лімітів і Billing_State була
 * доступна лише `creator` — відповідно, перевіряємо саме його
 * (`admin` допускається, бо це супер-роль у платформі).
 *
 * _Requirements: 12.4, 13.4_
 */
const requireCreator = (req, res, next) => {
    const actorRoles = Array.isArray(req._adminActor?.roles) ? req._adminActor.roles : [];
    const actorNorm = actorRoles.map((r) => String(r || '').toLowerCase().trim());
    if (actorNorm.includes('creator') || actorNorm.includes('admin')) {
        return next();
    }
    return requireAuth(req, res, () => {
        const roles = Array.isArray(req.user?.roles) ? req.user.roles : [];
        const norm = roles.map((r) => String(r || '').toLowerCase().trim());
        if (norm.includes('creator') || norm.includes('admin')) {
            return next();
        }
        return res.status(403).json({ error: 'forbidden' });
    });
};

/**
 * Маппінг доменних помилок із `server/tenants.js` на HTTP відповіді.
 * Вкладено у helper, бо однаковий набір помилок виникає у двох місцях
 * (owner slug-change і creator billing-state).
 */
const sendDomainError = (res, err) => {
    const code = err && typeof err.message === 'string' ? err.message : 'internal_error';
    switch (code) {
        case 'invalid_slug':
        case 'reserved_slug':
        case 'invalid_display_name':
        case 'invalid_billing_state':
        case 'invalid_limit_value':
        case 'slug_unchanged':
            return res.status(400).json({ error: code });
        case 'slug_cooldown':
        case 'slug_taken':
            return res.status(409).json({ error: code });
        case 'tenant_not_found':
            return res.status(404).json({ error: code });
        default:
            // Необроблена помилка — прокидаємо далі, щоб глобальний
            // error handler відловив й повернув 5xx.
            return res.status(500).json({ error: 'internal_error', message: code });
    }
};

/**
 * Серіалізує рядок тенанта у форму, безпечну для віддачі клієнту-owner-у.
 *
 * Повертається підмножина полів, яку UI тенанта (task 25.x) очікує
 * бачити у `GET /api/tenant`: id, slug, displayName, billingState, plan,
 * limits. Не включає поля, які стосуються лише внутрішньої
 * бухгалтерії (`billing_state_entered_at`, `tier_days_below_threshold`,
 * `tenant_balance_uah` тощо) — ті експонуються окремими ендпоінтами
 * (`/api/tenant/balance` — task 9.4, tier-статус через capabilities).
 */
const toTenantPayload = (row) => ({
    id: Number(row.id),
    slug: row.slug,
    displayName: row.display_name,
    billingState: row.billing_state,
    plan: row.plan,
    limits: {
        max_agents: Number(row.max_agents),
        max_crm_properties: Number(row.max_crm_properties),
        max_published_properties: Number(row.max_published_properties),
        max_logo_size_bytes: Number(row.max_logo_size_bytes),
        max_banner_size_bytes: Number(row.max_banner_size_bytes),
    },
});

/**
 * Best-effort admin audit. Імпортується ліниво, щоб модуль не залежав
 * від `adminAudit.js` під час юніт-тестування чистих helper-ів.
 */
const auditSafe = async (entry) => {
    try {
        const { addAdminAudit } = await import('./adminAudit.js');
        await addAdminAudit(entry);
    } catch (err) {
        console.error('[TENANT_ROUTES] admin audit failed:', err?.message || err);
    }
};

const sendServiceError = (res, err) => {
    const code = err && typeof err.message === 'string' ? err.message : 'internal_error';
    if ([
        'invalid_display_name',
        'invalid_accent_color',
        'invalid_theme',
        'invalid_filters_visible',
        'invalid_palette_preset',
        'no_fields_provided',
        'file_required',
        'invalid_mime',
        'invalid_bot_token',
        'invalid_telegram_username',
        'invalid_invite_token',
        'invalid_tg_user_id',
        'invalid_tenant_id',
        'invalid_date',
        'invalid_date_range',
        'invalid_limit',
        'invalid_offset',
    ].includes(code)) {
        const body = { error: code };
        if (Array.isArray(err?.errors)) body.errors = err.errors;
        return res.status(400).json(body);
    }
    if (code === 'range_too_large') {
        return res.status(422).json({ error: code });
    }
    if (['agent_limit_reached', 'invite_not_pending', 'invite_expired'].includes(code)) {
        return res.status(409).json({ error: code });
    }
    if (['tenant_not_found', 'agent_not_found', 'invite_not_found'].includes(code)) {
        return res.status(404).json({ error: code });
    }
    if (code === 'file_too_large') {
        return res.status(413).json({ error: code });
    }
    return res.status(500).json({ error: 'internal_error', message: code });
};

const toBrandingPayload = (row) => ({
    displayName: row.display_name,
    logoUrl: row.logo_url ?? null,
    accentColor: row.accent_color ?? null,
    themeCode: row.theme_code || 'mapest_classic',
    palettePreset: row.palette_preset ?? null,
    bannerUrl: row.banner_url ?? null,
    filtersVisible: row.filters_visible ?? null,
    adsConsentText: row.ads_consent_text ?? null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
});

const toBotPayload = (row) => ({
    bot_username: row.bot_username || null,
    configured: row.configured === true,
});

const addDaysUtc = (date, days) => {
    const d = new Date(date.getTime());
    d.setUTCDate(d.getUTCDate() + days);
    return d;
};

const defaultLedgerFromDate = () => addDaysUtc(new Date(), -90).toISOString();

const estimateBalanceCoverage = (balanceUah, dailyUah) => {
    const balance = Number(balanceUah);
    const daily = Number(dailyUah);
    if (!Number.isFinite(balance) || !Number.isFinite(daily) || daily <= 0) {
        return { days_remaining: null, enough_until: null };
    }
    const daysRemaining = Math.floor(Math.max(0, balance) / daily);
    return {
        days_remaining: daysRemaining,
        enough_until: addDaysUtc(new Date(), daysRemaining).toISOString().slice(0, 10),
    };
};
// ---- tenantRouter --------------------------------------------------------

/**
 * `GET /api/tenant` — контекст поточного тенанта для UI.
 *
 * Доступно і owner-у, і agent-у (їхній UI потребує `slug`, `displayName`,
 * `billingState` для банера про стан підписки). Ролевий розподіл між
 * owner-ом і agent-ом для специфічних дій реалізований на рівні інших
 * роутів (`POST /slug` — owner-only).
 *
 * `req.tenantAuth` уже гарантований `requireTenantAuth`: якщо він
 * проставлений, то `tenantId` у cookie збігається з `req.tenant.tenant_id`
 * (task 3.1). Проте ми повторно вичитуємо рядок тенанта з БД, щоб
 * віддати актуальні ліміти й displayName — саме такий підхід описує
 * design.md для `GET /api/tenant`.
 *
 * Якщо рядок тенанта раптово не знайдений (race: владелець саме зараз
 * архівовано або видалено креатором), відповідаємо 404 — Req 4.7 велить
 * не розкривати існування й у цьому випадку. Auth-middleware уже
 * пропустив би такий кейс через `billing_state='archived'` → 401, проте
 * тримаємо захист defensive.
 *
 * _Requirements: 4.3, 13.4_
 */
tenantRouter.get(
    '/',
    requireTenantAuth(['realtor_owner', 'realtor_agent']),
    async (req, res, next) => {
        try {
            const row = await getTenantById(req.tenantAuth.tenantId);
            if (!row) {
                return res.status(404).json({ error: 'tenant_not_found' });
            }
            return res.json({
                tenant: toTenantPayload(row),
                role: req.tenantAuth.role,
            });
        } catch (err) {
            return next(err);
        }
    },
);

// ---- tenant options -----------------------------------------------------

/**
 * Serialise a row from `getTenantOptionsState` to the JSON shape the UI
 * consumes. `depends_on` is a Postgres TEXT[] — normalise to a plain
 * array (the `pg` driver yields `null` for a NULL column which would
 * never happen here due to the NOT NULL DEFAULT '{}', but guard anyway).
 * Numeric price columns come back as strings from `pg` (`numeric` type);
 * coerce to `Number` so the UI can arithmetic them directly.
 */
const toOptionPayload = (row) => ({
    code: row.code,
    title: row.title,
    monthly_price_uah: Number(row.monthly_price_uah),
    daily_price_uah: Number(row.daily_price_uah),
    depends_on: Array.isArray(row.depends_on) ? row.depends_on : [],
    sort_order: Number(row.sort_order),
    enabled: row.enabled === true,
    enabled_at: row.enabled_at ? new Date(row.enabled_at).toISOString() : null,
    disabled_at: row.disabled_at ? new Date(row.disabled_at).toISOString() : null,
});

/**
 * Compute, for a given option `code`, the list of currently-enabled
 * direct dependents — i.e. which other options prevent disabling this
 * one. Used to build the HTTP 409 body when the toggle service refuses
 * the operation.
 *
 * `state` is the full array returned by `getTenantOptionsState` (catalog
 * joined with per-tenant enabled flag). We walk it once, collect any
 * enabled option whose `depends_on` contains `code`, and return just
 * their codes. Consistent with `toggleTenantOption`'s own check
 * (`WHERE $1 = ANY(depends_on)` filtered to enabled rows).
 *
 * Transitive dependents are NOT listed: the module invariant
 * "enabled ⇒ all depends_on enabled" means disabling a direct dependent
 * would in turn free this option, so the user only needs to see the
 * immediate blockers.
 */
const collectActiveDirectDependents = (state, code) => {
    const dependents = [];
    for (const row of state) {
        if (!row.enabled) continue;
        const deps = Array.isArray(row.depends_on) ? row.depends_on : [];
        if (deps.includes(code)) {
            dependents.push(row.code);
        }
    }
    return dependents;
};

/**
 * Factory for the `GET /api/tenant/options` handler — reads the catalog
 * joined with the caller's tenant state. Kept as a factory (like
 * `makeTenantExportHandler`) so unit tests can inject a stub for
 * `getTenantOptionsState` without monkey-patching ESM bindings.
 *
 * Access model: **both** `realtor_owner` and `realtor_agent` may read
 * the list. The design explicitly grants agents read access to the
 * option catalog (design.md → "Ендпоінти опцій у `server/tenantRoutes.js`:
 * guard `requireTenantAuth(['realtor_owner'])` for toggle,
 * `['realtor_owner','realtor_agent']` for read"). This is consistent with
 * Req 17.12 which forbids agents only from *balance*, *deductions* and
 * *option activity changes* — plain read of the option list is allowed
 * so agents can see what modules are active for their tenant.
 *
 * Response shape: `{options: TenantOptionPayload[]}`.
 *
 * _Requirements: 17.4, 17.12_
 */
export const makeListTenantOptionsHandler = ({
    getTenantOptionsState = getTenantOptionsStateDefault,
} = {}) => async (req, res, next) => {
    try {
        const state = await getTenantOptionsState(req.tenantAuth.tenantId);
        return res.json({ options: state.map(toOptionPayload) });
    } catch (err) {
        return next(err);
    }
};

/**
 * Factory for the `POST /api/tenant/options/:code/toggle` handler — the
 * owner-only endpoint that flips an option on or off.
 *
 * Request body: `{enabled: true | false}`.
 *
 * Response on success:
 *   `{option: {code, enabled}, enabled_extra: string[], options: [...]}`.
 *   - `enabled_extra` lists dependencies auto-enabled by the toggle
 *     service (Req 17.5) so the UI can surface "also turned on: X, Y"
 *     and the new aggregate cost. Always `[]` on a disable.
 *   - `options` — full refreshed state joined with catalog, so the UI
 *     does not need a second round-trip to re-render the toggles page.
 *
 * Error mapping:
 *   - `enabled` not boolean                     → 400 `invalid_enabled`.
 *   - `:code` unknown in catalog                → 404 `option_not_found`.
 *   - Disable blocked by active dependents      → 409 `dependent_options_active`
 *                                                 with `dependents: [...]`.
 *
 * Req 17.4 reserves the toggle action for `realtor_owner` — the router
 * wires this handler behind `requireTenantAuth(['realtor_owner'])`.
 * Agent attempts therefore yield 403 at the middleware layer (Req 17.12),
 * never reach this handler.
 *
 * Implementation notes:
 *   - The boolean validation is done here (not inside `toggleTenantOption`)
 *     because service-layer TypeError would otherwise surface as a 500;
 *     we want an explicit 400 with a stable error code for the UI.
 *   - When `toggleTenantOption` throws `dependent_options_active`, we
 *     re-query the state to pull the exact list of enabled direct
 *     dependents. That's one extra query on the error path, but keeps
 *     the service-layer API clean (it only needs to signal the error
 *     kind, not the dependent codes). Both state reads happen before
 *     any mutation, so a race is possible but would only affect the
 *     informational `dependents` array — correctness of the refusal
 *     itself is guaranteed by the service check.
 *   - On success we read the state a second time to return the full
 *     refreshed view. This is intentional: the alternative would be
 *     to mutate a local copy of the first read, but that risks drift
 *     from the authoritative DB state (e.g. if a concurrent request
 *     adjusted another option). For 8 catalog rows the extra SELECT
 *     is negligible.
 *
 * _Requirements: 17.4, 17.12_
 */
export const makeToggleTenantOptionHandler = ({
    toggleTenantOption = toggleTenantOptionDefault,
    getTenantOptionsState = getTenantOptionsStateDefault,
} = {}) => async (req, res, next) => {
    try {
        const body = req.body || {};
        if (typeof body.enabled !== 'boolean') {
            return res.status(400).json({ error: 'invalid_enabled' });
        }

        const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
        if (!code) {
            return res.status(404).json({ error: 'option_not_found' });
        }

        let result;
        try {
            result = await toggleTenantOption(
                req.tenantAuth.tenantId,
                code,
                body.enabled,
            );
        } catch (err) {
            const msg = err && typeof err.message === 'string' ? err.message : '';
            if (msg === 'option_not_found') {
                return res.status(404).json({ error: 'option_not_found' });
            }
            if (msg === 'dependent_options_active') {
                // Re-read state to surface which options are blocking.
                // Any failure of this lookup is non-fatal to the refusal
                // itself — we still return 409 with an empty list rather
                // than masking the original conflict as a 500.
                let dependents = [];
                try {
                    const state = await getTenantOptionsState(req.tenantAuth.tenantId);
                    dependents = collectActiveDirectDependents(state, code);
                } catch (lookupErr) {
                    console.error(
                        '[TENANT_OPTIONS] failed to list dependents on 409:',
                        lookupErr?.message || lookupErr,
                    );
                }
                return res.status(409).json({
                    error: 'dependent_options_active',
                    dependents,
                });
            }
            if (msg === 'plan_package_active') {
                return res.status(409).json({ error: 'plan_package_active' });
            }
            if (msg === 'tenant_not_found') {
                return res.status(404).json({ error: 'tenant_not_found' });
            }
            // Unexpected — bubble to global error handler.
            return next(err);
        }

        const refreshed = await getTenantOptionsState(req.tenantAuth.tenantId);

        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_option_toggled',
            entityType: 'tenant_option',
            entityId: `${req.tenantAuth.tenantId}:${code}`,
            meta: {
                code,
                enabled: result.enabled,
                enabled_extra: result.enabled_extra || [],
            },
        });

        return res.json({
            option: { code, enabled: result.enabled },
            enabled_extra: Array.isArray(result.enabled_extra) ? result.enabled_extra : [],
            options: refreshed.map(toOptionPayload),
        });
    } catch (err) {
        return next(err);
    }
};

export const makeSetTenantPlanHandler = ({
    setTenantPlan = setTenantPlanDefault,
    getTenantOptionsState = getTenantOptionsStateDefault,
} = {}) => async (req, res, next) => {
    try {
        const body = req.body || {};
        const plan = typeof body.plan === 'string' ? body.plan.trim().toLowerCase() : '';
        if (!['custom', 'pro', 'ultra'].includes(plan)) {
            return res.status(400).json({ error: 'invalid_plan' });
        }

        let tenant;
        try {
            tenant = await setTenantPlan(req.tenantAuth.tenantId, plan, {
                actorTgId: req.tenantAuth.tgUserId,
                actorRole: 'realtor_owner',
            });
        } catch (err) {
            const msg = err && typeof err.message === 'string' ? err.message : '';
            if (msg === 'invalid_plan') {
                return res.status(400).json({ error: 'invalid_plan' });
            }
            if (msg === 'tenant_not_found') {
                return res.status(404).json({ error: 'tenant_not_found' });
            }
            return next(err);
        }

        const options = await getTenantOptionsState(req.tenantAuth.tenantId);
        return res.json({
            tenant,
            plan,
            options: options.map(toOptionPayload),
        });
    } catch (err) {
        return next(err);
    }
};

/**
 * `GET /api/tenant/options` — owner and agent read the option catalog
 * joined with the tenant's enabled/disabled state.
 *
 * _Requirements: 17.4, 17.12_
 */
tenantRouter.get(
    '/options',
    requireTenantAuth(['realtor_owner', 'realtor_agent']),
    makeListTenantOptionsHandler(),
);

/**
 * `POST /api/tenant/options/:code/toggle` — owner-only toggle.
 *
 * Guarded by `requireTenantAuth(['realtor_owner'])` to enforce Req 17.12
 * (agents have no access to option-activity changes).
 *
 * _Requirements: 17.4, 17.12_
 */
tenantRouter.post(
    '/options/:code/toggle',
    requireTenantAuth(['realtor_owner']),
    makeToggleTenantOptionHandler(),
);

tenantRouter.post(
    '/plan',
    requireTenantAuth(['realtor_owner']),
    makeSetTenantPlanHandler(),
);

// ---- external sources (task 20.4) ---------------------------------------

/**
 * Shared helper: translate a domain error from `server/externalSources.js`
 * into an HTTP response.
 *
 * Req 7.5 mandates HTTP 402 `option_not_active` for any external-sources
 * operation attempted by a tenant without the option turned on — all
 * three handlers below rely on this helper so the mapping lives in one
 * place. Other known codes each get the HTTP status documented in the
 * module-level JSDoc of `externalSources.js`:
 *   - `invalid_source`, `invalid_external_id`, `invalid_crm_property_id`
 *     → 400 (malformed client input).
 *   - `source_not_found`, `not_found` → 404 (not found OR cross-tenant;
 *     never distinguished to avoid existence leak — Req 4.4).
 *   - `not_importable`                → 409 (request is well-formed but
 *     the target row was not produced by `importOne` so there's nothing
 *     to sync against).
 *   - `source_no_longer_available`    → 410 (source row was removed from
 *     Shared_Catalog since import — semantically "Gone").
 *
 * Returns `true` when a response was sent, `false` otherwise (so the
 * caller can fall through to `next(err)` for truly unexpected errors).
 *
 * _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.8_
 */
const sendExternalSourcesError = (res, err) => {
    if (err instanceof OptionNotActiveError) {
        res.status(402).json({ error: 'option_not_active' });
        return true;
    }
    const code = err && typeof err.code === 'string' ? err.code : null;
    switch (code) {
        case 'invalid_source':
        case 'invalid_external_id':
        case 'invalid_crm_property_id':
            res.status(400).json({ error: code });
            return true;
        case 'source_not_found':
        case 'not_found':
            res.status(404).json({ error: code });
            return true;
        case 'not_importable':
            res.status(409).json({ error: code });
            return true;
        case 'source_no_longer_available':
            res.status(410).json({ error: code });
            return true;
        default:
            return false;
    }
};

/**
 * `GET /api/tenant/external/catalog` — paginated read-only view of the
 * Shared_Catalog (XML / OLX / DomRia) inside the tenant CRM module
 * "External sources" (Req 7.1, 7.2).
 *
 * Access: both `realtor_owner` and `realtor_agent` — the owner turns
 * the option on/off (`POST /api/tenant/options/external_sources/toggle`)
 * but once it's on, the agent needs the same browsing power as the
 * owner (Req 7.2 — "Realtor_Owner та Realtor_Agent можуть переглядати,
 * фільтрувати та сортувати").
 *
 * Query parameters (all optional, forwarded verbatim to `listShared`
 * which handles its own sanitising):
 *   - `source`       : `'xml' | 'olx' | 'dimria'`
 *   - `transaction`  : `'rent' | 'sale'` (case-insensitive)
 *   - `type`         : `'apartment' | 'room' | …`
 *   - `rooms`        : integer; 5+ behaviour is applied inside `listShared`
 *   - `price_min`, `price_max` : numbers
 *   - `city`, `district`       : strings, matched case-insensitively
 *   - `limit`, `offset`        : integers; capped inside `listShared`
 *
 * Response: `{items, total, limit, offset}`. We pass `limit`/`offset`
 * back through so the UI doesn't have to reconstruct the canonical
 * values after `listShared` clamped them.
 *
 * Option-gate: `listShared` calls `ensureExternalSourcesOptionActive`
 * before touching the DB and throws `OptionNotActiveError` if the option
 * is not on — translated here to HTTP 402 `option_not_active` (Req 7.5).
 *
 * _Requirements: 7.1, 7.2, 7.5_
 */
tenantRouter.get(
    '/external/catalog',
    requireTenantAuth(['realtor_owner', 'realtor_agent']),
    async (req, res, next) => {
        try {
            const q = req.query || {};
            const filters = {
                source: q.source,
                transaction: q.transaction,
                type: q.type,
                rooms: q.rooms,
                price_min: q.price_min,
                price_max: q.price_max,
                city: q.city,
                district: q.district,
            };

            const limit = q.limit;
            const offset = q.offset;

            const result = await listShared({
                tenantId: req.tenantAuth.tenantId,
                filters,
                limit,
                offset,
            });

            return res.json({
                items: result.items,
                total: result.total,
                limit: limit !== undefined ? Number(limit) : undefined,
                offset: offset !== undefined ? Number(offset) : undefined,
            });
        } catch (err) {
            if (sendExternalSourcesError(res, err)) return undefined;
            return next(err);
        }
    },
);

/**
 * `POST /api/tenant/external/import` — copy one Shared_Catalog row into
 * the tenant CRM as a draft record (Req 7.3, 7.4, 7.7).
 *
 * Access: both `realtor_owner` and `realtor_agent` — the import action
 * is part of day-to-day CRM work (Req 7.3 mentions `Realtor_Agent`
 * explicitly).
 *
 * Body: `{source: 'xml'|'olx'|'dimria', externalId: string}`. Both
 * fields are mandatory; `importOne` validates and throws the typed
 * errors that `sendExternalSourcesError` maps to HTTP codes:
 *   - `invalid_source`         → 400 (missing / unknown source)
 *   - `invalid_external_id`    → 400 (empty externalId)
 *   - `source_not_found`       → 404 (no matching row in `properties`)
 *   - `OptionNotActiveError`   → 402 (option off)
 *
 * On success: `{property, imported: true}` for a fresh copy, or
 * `{already_imported: true, existing_crm_property_id}` when a row for
 * the same `(tenant, source, externalId)` already exists — Req 7.7
 * requires the server to surface the existing record instead of
 * silently creating a duplicate. Status remains 200/201 respectively.
 *
 * Actor: only `tgUserId` is passed to `importOne`; the service uses it
 * to seed `crm_properties.created_by` as `tg:{tgUserId}`, matching the
 * convention of `createCrmProperty` elsewhere in the CRM module.
 *
 * _Requirements: 7.3, 7.4, 7.5, 7.7_
 */
tenantRouter.post(
    '/external/import',
    requireTenantAuth(['realtor_owner', 'realtor_agent']),
    async (req, res, next) => {
        try {
            const body = req.body || {};
            const source = body.source;
            const externalId = body.externalId ?? body.external_id;

            const result = await importOne(
                req.tenantAuth.tenantId,
                { source, externalId },
                { tgUserId: req.tenantAuth.tgUserId },
            );

            if (result && result.already_imported) {
                return res.status(200).json(result);
            }
            return res.status(201).json(result);
        } catch (err) {
            if (sendExternalSourcesError(res, err)) return undefined;
            return next(err);
        }
    },
);

/**
 * `POST /api/tenant/crm/properties/:id/sync` — refresh a previously
 * imported `crm_properties` row with current values from its
 * Shared_Catalog source (price / currency / description / images),
 * preserving all local edits (status, notes, assigned agent, publish
 * flags) per Req 7.8.
 *
 * Access: both `realtor_owner` and `realtor_agent` — same rationale as
 * import (part of day-to-day CRM workflow).
 *
 * URL param:
 *   - `id` — integer CRM property id. `syncFromSource` normalises and
 *     validates; non-positive/non-integer values throw
 *     `invalid_crm_property_id` → HTTP 400.
 *
 * Domain errors → HTTP codes:
 *   - `invalid_crm_property_id`      → 400
 *   - `not_found`                    → 404 (wrong id OR cross-tenant — the
 *     404 collapse is intentional, Req 4.4)
 *   - `not_importable`               → 409 (row was not produced by
 *     `importOne` — nothing to sync against)
 *   - `source_no_longer_available`   → 410 (the original Shared_Catalog
 *     row was deleted / hidden since the import)
 *   - `OptionNotActiveError`         → 402 `option_not_active`
 *
 * Success payload: `{property, synced: true, changed_fields: string[]}`.
 * `changed_fields` may be empty when Shared_Catalog still matches the
 * CRM copy — the UI uses it to render "все актуально" vs a diff badge.
 *
 * _Requirements: 7.5, 7.8_
 */
tenantRouter.post(
    '/crm/properties/:id/sync',
    requireTenantAuth(['realtor_owner', 'realtor_agent']),
    async (req, res, next) => {
        try {
            const result = await syncFromSource(
                req.tenantAuth.tenantId,
                req.params.id,
            );
            return res.json(result);
        } catch (err) {
            if (sendExternalSourcesError(res, err)) return undefined;
            return next(err);
        }
    },
);

/**
 * Build the `GET /api/tenant/export` handler.
 *
 * Accepts an optional dependency container so unit tests can inject
 * stubbed list functions without monkey-patching the ESM bindings of
 * `server/crm.js`. In production the defaults (real DB-backed list
 * functions) are used.
 *
 * _Requirements: 9.10_
 */
export const makeTenantExportHandler = ({
    listClients = listClientsDefault,
    listProperties = listPropertiesDefault,
    listDeals = listDealsDefault,
    listNotes = listNotesDefault,
} = {}) => async (req, res, next) => {
    try {
        const tenantId = req.tenantAuth.tenantId;
        const formatRaw = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'json';
        const format = formatRaw || 'json';
        if (format !== 'json' && format !== 'xlsx') {
            return res.status(400).json({
                error: 'invalid_format',
                message: 'format must be json or xlsx',
            });
        }

        // Pull all CRM data via pagination, respecting the internal
        // caps enforced by server/crm.js list functions. These caps
        // exist for security/UI safety on normal list endpoints; for
        // a full owner-initiated export we must still return every
        // row, so we iterate through pages until exhausted.
        //
        // Hard safety ceiling: stop after 1e6 rows per collection to
        // prevent a pathological runaway loop if the DB returned a
        // short page repeatedly due to e.g. a flapping replica. That
        // is ~1000x the configured `max_crm_properties`, so in
        // practice never reached under the realtor plan.
        const HARD_CAP = 1_000_000;

        const collectPaged = async (fetchPage, pageSize) => {
            const all = [];
            let offset = 0;
            for (;;) {
                const page = await fetchPage({ limit: pageSize, offset });
                const items = Array.isArray(page?.items) ? page.items : [];
                for (const row of items) all.push(row);
                if (items.length < pageSize) break;
                // `items.length === pageSize` — advance.
                offset += pageSize;
                if (all.length >= HARD_CAP) break;
                // If the function exposed a `total`, we can stop
                // early once we've collected everything even if the
                // last page happened to come out full.
                if (typeof page?.total === 'number' && all.length >= page.total) break;
            }
            return all;
        };

        const collectArray = async (fetchPage, pageSize) => {
            // listDeals/listNotes return a plain array (no {items,total}).
            // The current signatures do NOT accept `offset`, so we use a
            // single large fetch. 500 is enough for typical tenants under
            // the realtor plan (max_crm_properties = 1000 → ≤500 deals
            // per property in realistic scenarios).
            const arr = await fetchPage({ limit: pageSize });
            return Array.isArray(arr) ? arr : [];
        };

        const [clients, properties, deals, notes] = await Promise.all([
            collectPaged(
                (opts) => listClients(opts, tenantId),
                200, // listClients cap
            ),
            collectPaged(
                (opts) => listProperties(opts, tenantId),
                200, // listProperties cap
            ),
            collectArray(
                (opts) => listDeals(opts, tenantId),
                500, // listDeals cap — >= Realtor max_crm_properties in practice
            ),
            collectArray(
                (opts) => listNotes(opts, tenantId),
                500, // listNotes cap
            ),
        ]);

        const payload = {
            exported_at: new Date().toISOString(),
            tenant_id: tenantId,
            clients,
            properties,
            deals,
            notes,
        };

        if (format === 'json') {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="tenant-${tenantId}-export.json"`,
            );
            return res.send(JSON.stringify(payload, null, 2));
        }

        // format === 'xlsx' — один workbook із чотирма аркушами.
        // `json_to_sheet` за порожнього масиву створює аркуш без колонок,
        // що Excel відкриває коректно; далі ми завжди книгу зберігаємо
        // у buffer і віддаємо як application/vnd.openxmlformats-....
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet(payload.clients), 'Clients');
        xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet(payload.properties), 'Properties');
        xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet(payload.deals), 'Deals');
        xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet(payload.notes), 'Notes');
        const buf = xlsx.write(wb, { bookType: 'xlsx', type: 'buffer' });

        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="tenant-${tenantId}-export.xlsx"`,
        );
        return res.send(buf);
    } catch (err) {
        return next(err);
    }
};

/**
 * `GET /api/tenant/export` — повний експорт CRM-даних тенанта у JSON або XLSX.
 *
 * Realtor_Owner у будь-який момент (включно зі станами `grace` та `expired`,
 * до архівації) мусить мати змогу забрати усі свої дані CRM (Req 9.10).
 * Доступ після переходу в `archived` уже заблоковано
 * `requireTenantAuth` (там `billing_state='archived'` → 401), тому окремо
 * у цьому роуті повторну перевірку стану не робимо. У станах `active`,
 * `grace` і `expired` cookie `tenant_session` лишається валідною, тож
 * owner може експортувати навіть під час «заморозки» підписки.
 *
 * Query:
 *   - `format` : `'json' | 'xlsx'` (default `'json'`).
 *
 * Payload включає чотири секції:
 *   - `clients`    — усі записи `crm_clients` тенанта,
 *   - `properties` — усі записи `crm_properties` тенанта,
 *   - `deals`      — усі записи `crm_deals` тенанта (з join-іменами),
 *   - `notes`      — усі записи `crm_notes` тенанта.
 *
 * Реалізовано як сторінкове вичитування через `listClients`/`listProperties`
 * /`listDeals`/`listNotes` (page size = cap кожної функції). Використовуємо
 * існуючий tenant-isolation шар `server/crm.js` (фільтр
 * `tenant_id IS NOT DISTINCT FROM $N`) замість дублікації SQL. Ліміт плану
 * `realtor` — 1000 об'єктів, тобто експорт потребує до п'яти сторінок по
 * 200 рядків; це ≈ кілька HTTP round-trip-ів у БД, що цілком прийнятно
 * для одноразової операції завантаження. Для суттєво більших тенантів у
 * майбутньому можна перейти на streaming або експорт у фоні.
 *
 * Agent отримує 403 через white-list ролей у `requireTenantAuth`
 * (власник має доступ до експорту ексклюзивно — Req 9.10).
 *
 * _Requirements: 9.10_
 */
tenantRouter.get(
    '/export',
    requireTenantAuth(['realtor_owner']),
    makeTenantExportHandler(),
);

tenantRouter.get('/balance', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const [balance, dailyCost] = await Promise.all([
            getBalance(req.tenantAuth.tenantId),
            previewDailyCost(req.tenantAuth.tenantId),
        ]);
        if (!balance) {
            return res.status(404).json({ error: 'tenant_not_found' });
        }
        return res.json({
            balance,
            dailyCost,
            forecast: estimateBalanceCoverage(balance.balance_uah, dailyCost.daily),
        });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.get('/balance/ledger', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const ledger = await listLedger(req.tenantAuth.tenantId, {
            from: req.query.from || defaultLedgerFromDate(),
            to: req.query.to,
            limit: req.query.limit,
            offset: req.query.offset,
        });
        return res.json({ ledger });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.get('/analytics', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const metrics = await getMetrics(req.tenantAuth.tenantId, req.query.from, req.query.to);
        return res.json({ metrics });
    } catch (err) {
        return sendServiceError(res, err);
    }
});


tenantRouter.get('/branding', requireTenantAuth(['realtor_owner']), async (req, res, next) => {
    try {
        const row = await getBranding(req.tenantAuth.tenantId);
        return res.json({ branding: toBrandingPayload(row) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.patch('/branding', requireTenantAuth(['realtor_owner']), async (req, res, next) => {
    try {
        const body = req.body || {};
        const input = {
            displayName: body.displayName ?? body.display_name,
            accentColor: body.accentColor ?? body.accent_color,
            themeCode: body.themeCode ?? body.theme_code,
            paletteCode: body.paletteCode ?? body.palettePreset ?? body.palette_preset,
            filtersVisible: body.filtersVisible ?? body.filters_visible,
        };
        const row = await updateBranding(req.tenantAuth.tenantId, input, {
            actorTgId: req.tenantAuth.tgUserId,
            actorRole: 'realtor_owner',
        });
        return res.json({ branding: toBrandingPayload(row) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.post('/branding/logo', requireTenantAuth(['realtor_owner']), uploadSingleFile('file'), async (req, res) => {
    try {
        const row = await uploadLogo(req.tenantAuth.tenantId, req.file);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_branding_logo_uploaded',
            entityType: 'tenant',
            entityId: String(req.tenantAuth.tenantId),
            meta: { logo_url: row.logo_url },
        });
        return res.json({ branding: toBrandingPayload(row) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.delete('/branding/logo', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const row = await deleteLogo(req.tenantAuth.tenantId);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_branding_logo_deleted',
            entityType: 'tenant',
            entityId: String(req.tenantAuth.tenantId),
            meta: {},
        });
        return res.json({ branding: toBrandingPayload(row) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.post('/branding/banner', requireTenantAuth(['realtor_owner']), uploadSingleFile('file'), async (req, res) => {
    try {
        const row = await uploadBanner(req.tenantAuth.tenantId, req.file);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_branding_banner_uploaded',
            entityType: 'tenant',
            entityId: String(req.tenantAuth.tenantId),
            meta: { banner_url: row.banner_url },
        });
        return res.json({ branding: toBrandingPayload(row) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.delete('/branding/banner', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const row = await deleteBanner(req.tenantAuth.tenantId);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_branding_banner_deleted',
            entityType: 'tenant',
            entityId: String(req.tenantAuth.tenantId),
            meta: {},
        });
        return res.json({ branding: toBrandingPayload(row) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.get('/bot', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const bot = await getPublicBotInfo(req.tenantAuth.tenantId);
        return res.json({ bot: toBotPayload(bot) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.post('/bot', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const body = req.body || {};
        const botToken = body.botToken ?? body.bot_token;
        const leadChatId = body.leadChatId ?? body.lead_chat_id ?? null;
        const saved = await setBot(req.tenantAuth.tenantId, { botToken, leadChatId });
        const bot = await getPublicBotInfo(req.tenantAuth.tenantId);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_bot_set',
            entityType: 'tenant_bot',
            entityId: String(req.tenantAuth.tenantId),
            meta: { bot_username: saved.bot_username },
        });
        return res.json({ bot: toBotPayload(bot) });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.delete('/bot', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const result = await clearBot(req.tenantAuth.tenantId);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_bot_cleared',
            entityType: 'tenant_bot',
            entityId: String(req.tenantAuth.tenantId),
            meta: result,
        });
        return res.json({ bot: { bot_username: null, configured: false }, cleared: result.cleared });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.get('/agents', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const agents = await listAgents(req.tenantAuth.tenantId);
        return res.json({ agents });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.post('/agents/invite', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const body = req.body || {};
        const username = body.telegramUsername ?? body.telegram_username ?? body.username;
        // `invite()` now performs the Telegram DM delivery itself
        // (task 17.3) and attaches `telegram_notified` + `share_url` to
        // the returned invite row. The owner-facing UI uses these to
        // decide whether to show "invite sent" vs. "forward this link".
        const inv = await inviteAgent(req.tenantAuth.tenantId, username, req.tenantAuth.tgUserId);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_agent_invited',
            entityType: 'tenant_invite',
            entityId: String(inv.id),
            meta: {
                telegram_username: inv.telegram_username,
                telegram_notified: inv.telegram_notified,
            },
        });
        return res.status(201).json({
            invite: inv,
            telegram_notified: inv.telegram_notified === true,
            share_url: inv.share_url || null,
            // Legacy field retained for existing frontend code that reads
            // `delivery.sent`; can be removed once the UI migrates.
            delivery: {
                sent: inv.telegram_notified === true,
                deep_link: inv.share_url || null,
            },
        });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantRouter.delete('/agents/:tgUserId', requireTenantAuth(['realtor_owner']), async (req, res) => {
    try {
        const result = await removeAgent(req.tenantAuth.tenantId, req.params.tgUserId, req.tenantAuth.tgUserId);
        await auditSafe({
            actorId: String(req.tenantAuth.tgUserId),
            actorRole: 'realtor_owner',
            action: 'tenant_agent_removed',
            entityType: 'tenant_membership',
            entityId: String(result.tg_user_id),
            meta: { tenant_id: req.tenantAuth.tenantId },
        });
        return res.json(result);
    } catch (err) {
        return sendServiceError(res, err);
    }
});

tenantInvitesRouter.post('/:token/accept', requireAuth, async (req, res) => {
    try {
        const inv = await acceptInvite(req.params.token, req.user?.tgId);
        return res.json({ invite: inv });
    } catch (err) {
        return sendServiceError(res, err);
    }
});

// ---- custom domain (task 21.4) ------------------------------------------

/**
 * Map a domain-layer error from `server/tenantCustomDomain.js` to an
 * HTTP response. Mirrors `sendExternalSourcesError` in style — a single
 * helper keeps the HTTP-code table collocated with the endpoint block
 * that uses it. Returns `true` when a response was sent so the caller
 * can fall through to `next(err)` for unexpected errors.
 *
 * Mapping (task 21.4):
 *   - `invalid_domain`                  → 400 (malformed hostname per Req 20.8)
 *   - `blocked_domain`                  → 400 (reserved / PaaS apex per Req 20.8)
 *   - `domain_taken`                    → 409 (another tenant already holds it)
 *   - `tenant_already_has_active_domain`→ 409 (Req 20.5 — max 1 per tenant)
 *   - `domain_not_found`                → 404 (no row to remove)
 */
const sendCustomDomainError = (res, err) => {
    const code = err && typeof err.code === 'string'
        ? err.code
        : (err && typeof err.message === 'string' ? err.message : null);
    switch (code) {
        case 'invalid_domain':
        case 'blocked_domain':
            res.status(400).json({ error: code });
            return true;
        case 'domain_taken':
        case 'tenant_already_has_active_domain':
            res.status(409).json({ error: code });
            return true;
        case 'domain_not_found':
            res.status(404).json({ error: code });
            return true;
        default:
            return false;
    }
};

/**
 * Serialise a `tenant_custom_domains` row for the UI. Matches the
 * field set the owner dashboard needs to render status + DNS hints:
 * `status` drives the stage indicator, `expected_cname` feeds the
 * "set this record" instructions, `verified_at` / `last_check_at` /
 * `failed_at` feed the timeline badges. `dns_failure_reason` is
 * exposed so the UI can surface an "DNS lookup error: NXDOMAIN"
 * hint without another round-trip.
 */
const toCustomDomainPayload = (row) => {
    if (!row) return null;
    return {
        id: Number(row.id),
        domain: row.domain,
        status: row.status,
        expected_cname: row.expected_cname ?? null,
        last_check_at: row.last_check_at ? new Date(row.last_check_at).toISOString() : null,
        verified_at: row.verified_at ? new Date(row.verified_at).toISOString() : null,
        failed_at: row.failed_at ? new Date(row.failed_at).toISOString() : null,
        dns_failure_reason: row.dns_failure_reason ?? null,
        created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    };
};

/**
 * Check whether the `custom_domain` option is currently enabled for the
 * tenant. The option-gate prevents tenants from starting / continuing
 * to register a domain without paying for the module (Req 20.1,
 * `depends_on: ['tenant_site']`).
 *
 * Reuses `getTenantOptionsStateDefault` — same pattern as
 * `isTenantSiteOptionEnabled` in `server/tenantSiteRoutes.js`: the
 * state query already LEFT-JOINs the catalog with the per-tenant
 * state, so a tenant who has never touched the option gets a row with
 * `enabled=false` rather than an empty result.
 *
 * Returns `true` when the option row exists AND `enabled === true`.
 */
const isCustomDomainOptionEnabled = async (tenantId) => {
    const rows = await getTenantOptionsStateDefault(tenantId);
    if (!Array.isArray(rows)) return false;
    const row = rows.find((r) => r.code === 'custom_domain');
    return row ? row.enabled === true : false;
};

/**
 * `GET /api/tenant/custom-domain` — fetch the current active custom
 * domain row for the owner's tenant, or `null` if none.
 *
 * Owner-only per Req 20.2/20.6 (custom domain is a brand-level
 * configuration, agents don't manage it). The query filters on the
 * same statuses (`pending`, `verified`, `dns_failed`) that the
 * partial unique indexes consider "active" in
 * `server/tenantCustomDomain.js` — plus `dns_failed` which is an
 * active-but-unhealthy state the owner still needs to see to fix.
 *
 * No option-gate on READ: even when the owner turns `custom_domain`
 * off, they still need to see the pre-existing row during the 7-day
 * grace window (Req 20.7). Gating would hide the row at the exact
 * moment the UI needs to render a "will revert to subdomain in N
 * days" banner.
 *
 * ORDER BY created_at DESC + LIMIT 1 returns the most-recent row;
 * under normal operation the partial unique index guarantees at most
 * one "active" row per tenant, so the ORDER BY is defence-in-depth
 * against a race.
 *
 * Response: `{domain: {...} | null}`.
 *
 * _Requirements: 20.2, 20.6_
 */
tenantRouter.get(
    '/custom-domain',
    requireTenantAuth(['realtor_owner']),
    async (req, res, next) => {
        try {
            const { rows } = await query(
                `SELECT id, tenant_id, domain, status, expected_cname,
                        last_check_at, verified_at, failed_at,
                        dns_failure_reason, created_at
                   FROM tenant_custom_domains
                  WHERE tenant_id = $1
                    AND status IN ('pending','verified','dns_failed')
                  ORDER BY created_at DESC
                  LIMIT 1`,
                [req.tenantAuth.tenantId],
            );
            return res.json({ domain: rows[0] ? toCustomDomainPayload(rows[0]) : null });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 * `POST /api/tenant/custom-domain` — owner submits a hostname to claim.
 *
 * Body: `{domain: string}` — raw user input; `requestDomain` validates
 * and normalises (trim + lowercase) itself. An empty / missing `domain`
 * field short-circuits to HTTP 400 `invalid_domain` here so the
 * service layer receives only truthy values.
 *
 * Option-gate (Req 20.1): must have `custom_domain` enabled. If not,
 * respond with HTTP 402 `option_not_active` — same error code as the
 * `external_sources` endpoints use, so the client can share a single
 * "pay for the option" UX handler across both modules.
 *
 * Service errors mapped via `sendCustomDomainError`:
 *   - `invalid_domain`                   → 400
 *   - `blocked_domain`                   → 400
 *   - `domain_taken`                     → 409
 *   - `tenant_already_has_active_domain` → 409
 *
 * On success the row is returned in the same serialised shape as GET
 * so the UI can reuse its renderer. The actor tgUserId is forwarded
 * to `requestDomain` for forward-compat with its future audit hook
 * (currently unused by the service, see its docstring).
 *
 * Audit: `tenant_custom_domain_requested` with `{domain}` so operators
 * can trace claims through `admin_audit_log`. Req 13.6 requires audit
 * for branding-adjacent changes — a custom domain is effectively the
 * owner's public brand identifier, so we log it.
 *
 * _Requirements: 20.1, 20.2, 20.5, 20.8_
 */
tenantRouter.post(
    '/custom-domain',
    requireTenantAuth(['realtor_owner']),
    async (req, res, next) => {
        try {
            const body = req.body || {};
            const domain = typeof body.domain === 'string' ? body.domain : '';

            if (!(await isCustomDomainOptionEnabled(req.tenantAuth.tenantId))) {
                return res.status(402).json({ error: 'option_not_active' });
            }

            let row;
            try {
                row = await requestDomain(
                    req.tenantAuth.tenantId,
                    domain,
                    req.tenantAuth.tgUserId,
                );
            } catch (err) {
                if (sendCustomDomainError(res, err)) return undefined;
                return next(err);
            }

            await auditSafe({
                actorId: String(req.tenantAuth.tgUserId),
                actorRole: 'realtor_owner',
                action: 'tenant_custom_domain_requested',
                entityType: 'tenant_custom_domain',
                entityId: String(row.id),
                meta: { domain: row.domain, status: row.status },
            });

            return res.status(201).json({ domain: toCustomDomainPayload(row) });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 * `DELETE /api/tenant/custom-domain` — owner removes their custom
 * domain claim. The hostname is read from body or query-string so the
 * UI can send it via either transport (some browsers strip bodies from
 * DELETE requests depending on the fetch polyfill).
 *
 * No option-gate on DELETE: even after the `custom_domain` option is
 * turned off, the owner must still be able to free the claim (they
 * might want to hand the hostname to another tenant, or simply clean
 * up; Req 20.6 "у будь-який момент повернутися на піддомен" —
 * revoking the row is part of that flow). Gating DELETE would
 * strand orphan rows after deactivation.
 *
 * `removeDomain` throws `domain_not_found` when no matching row
 * exists (either no such domain, or it belongs to another tenant —
 * both collapse to 404 to match Req 4.4's no-existence-leak posture).
 *
 * Audit: `tenant_custom_domain_removed` with `{domain}`.
 *
 * _Requirements: 20.2, 20.5, 20.6_
 */
tenantRouter.delete(
    '/custom-domain',
    requireTenantAuth(['realtor_owner']),
    async (req, res, next) => {
        try {
            const body = req.body || {};
            const domain = typeof body.domain === 'string'
                ? body.domain
                : (typeof req.query.domain === 'string' ? req.query.domain : '');

            if (!domain || !domain.trim()) {
                return res.status(404).json({ error: 'domain_not_found' });
            }

            let result;
            try {
                result = await removeDomain(req.tenantAuth.tenantId, domain);
            } catch (err) {
                if (sendCustomDomainError(res, err)) return undefined;
                return next(err);
            }

            await auditSafe({
                actorId: String(req.tenantAuth.tgUserId),
                actorRole: 'realtor_owner',
                action: 'tenant_custom_domain_removed',
                entityType: 'tenant_custom_domain',
                entityId: String(req.tenantAuth.tenantId),
                meta: { domain: result.domain },
            });

            return res.json({ ok: true, domain: result.domain });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 * `POST /api/tenant/slug` — owner змінює slug власного тенанта.
 *
 * Валідація формату, reserved-списку та 30-денного cooldown виконується
 * у `updateTenantSlug` (task 4.1). Тут — лише перевірка тіла запиту і
 * маппінг доменних помилок на HTTP-коди згідно з Req 3.2/3.3/3.7/3.6.
 *
 * Audit пише у `admin_audit_log` з `actorRole='realtor_owner'`, щоб
 * зміни бренд-ідентифікатора залишали слід (Req 13.6).
 *
 * _Requirements: 3.5, 3.6, 3.7, 3.8, 13.6_
 */
tenantRouter.post(
    '/slug',
    requireTenantAuth(['realtor_owner']),
    async (req, res, next) => {
        try {
            const body = req.body || {};
            const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
            if (!slug) {
                return res.status(400).json({ error: 'invalid_slug' });
            }

            let updated;
            try {
                updated = await updateTenantSlug(
                    req.tenantAuth.tenantId,
                    slug,
                    req.tenantAuth.tgUserId,
                );
            } catch (err) {
                return sendDomainError(res, err);
            }

            await auditSafe({
                actorId: String(req.tenantAuth.tgUserId),
                actorRole: 'realtor_owner',
                action: 'tenant_slug_changed',
                entityType: 'tenant',
                entityId: String(updated.id),
                meta: { new_slug: updated.slug },
            });

            return res.json({ tenant: toTenantPayload(updated) });
        } catch (err) {
            return next(err);
        }
    },
);

// ---- adminTenantsRouter --------------------------------------------------

/**
 * `POST /api/admin/tenants` — ручне створення тенанта креатором без
 * Monobank-оплати (admin seed / безкоштовний партнер / ручний онбординг).
 *
 * Body:
 *   - `ownerTgId` (required): chat_id існуючого юзера, який стане
 *     `realtor_owner` нового тенанта.
 *   - `slug` (required): унікальний slug піддомена (`{slug}.mapest.app`),
 *     валідовується `isValidSlug` + `isReservedSlug` + `isSlugInCooldown`.
 *   - `displayName` (required): brand name, 2–64 символи (валідується у
 *     `createTenant`).
 *
 * Ідентичні side-effects до `handleRealtorPlanPurchased` (steps 3–6),
 * відмінності:
 *   - НЕ робить топап балансу (баланс=0 на старті, оператор може
 *     поповнити вручну через `tenant_balance_ledger` або клієнт через
 *     SubscriptionModal згодом).
 *   - НЕ використовує deterministic `agency-{tgId}` slug — креатор
 *     обирає slug сам.
 *   - Audit-row має `actor_role='creator'` і `action='tenant_created_manually'`.
 *
 * Якщо у власника вже є активний тенант — повертаємо HTTP 409
 * `owner_already_has_tenant` з `tenantId` існуючого, щоб UI міг
 * запропонувати «Відкрити існуючий».
 *
 * _Requirements: 13.4 (creator-only admin operations)_
 */
adminTenantsRouter.post(
    '/',
    requireCreator,
    async (req, res, next) => {
        try {
            const body = req.body || {};
            const ownerTgIdRaw = body.ownerTgId ?? body.owner_tg_id;
            const slugRaw = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
            const displayNameRaw = typeof body.displayName === 'string'
                ? body.displayName.trim()
                : (typeof body.display_name === 'string' ? body.display_name.trim() : '');

            const ownerTgId = ownerTgIdRaw != null ? String(ownerTgIdRaw).trim() : '';
            if (!ownerTgId) {
                return res.status(400).json({ error: 'missing_owner_tg_id' });
            }
            if (!slugRaw) {
                return res.status(400).json({ error: 'invalid_slug' });
            }
            if (!displayNameRaw) {
                return res.status(400).json({ error: 'invalid_display_name' });
            }

            // Sanity: make sure the owner exists in tg_users — otherwise
            // we'd create a tenant pointing at a phantom user.
            const ownerCheck = await query(
                `SELECT chat_id FROM tg_users WHERE chat_id = $1 LIMIT 1`,
                [ownerTgId],
            );
            if (!ownerCheck.rows[0]) {
                return res.status(404).json({ error: 'owner_not_found' });
            }

            const actorTgId = req.user?.tgId != null ? req.user.tgId : null;

            // Lazy import to avoid a load-order cycle: payments.js depends
            // on plansDb which depends on db.js, the same chain we're in.
            const { provisionTenantManually } = await import('./payments.js');

            let result;
            try {
                result = await provisionTenantManually({
                    ownerTgId,
                    slug: slugRaw,
                    displayName: displayNameRaw,
                    actorTgId,
                });
            } catch (err) {
                if (err && err.message === 'owner_already_has_tenant') {
                    return res.status(409).json({
                        error: 'owner_already_has_tenant',
                        tenantId: err.tenantId,
                        slug: err.slug,
                    });
                }
                return sendDomainError(res, err);
            }

            const refreshed = await getTenantById(result.tenantId);
            return res.status(201).json({
                tenant: refreshed ? toTenantPayload(refreshed) : {
                    id: result.tenantId,
                    slug: result.slug,
                    displayName: result.displayName,
                    billingState: 'active',
                    plan: 'custom',
                    limits: null,
                },
                wasNew: result.wasNew,
            });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 * `POST /api/admin/tenants/:id/options/:code/toggle` — creator-only manual
 * toggle of a single option for a specific tenant. Mirrors the owner-side
 * `POST /api/tenant/options/:code/toggle` but takes the tenant id from the
 * URL instead of the session, so support / creator can flip an option
 * without impersonating the tenant.
 *
 * Body: `{ enabled: boolean }`. Audit: `tenant_option_toggled_by_creator`.
 *
 * _Requirements: 13.4 (creator manual control over tenant config)_
 */
adminTenantsRouter.post(
    '/:id/options/:code/toggle',
    requireCreator,
    async (req, res, next) => {
        try {
            const id = Number(req.params.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({ error: 'invalid_tenant_id' });
            }
            const code = String(req.params.code || '').trim();
            if (!code) {
                return res.status(400).json({ error: 'invalid_option_code' });
            }
            const enabled = req.body?.enabled;
            if (typeof enabled !== 'boolean') {
                return res.status(400).json({ error: 'invalid_enabled' });
            }

            const current = await getTenantById(id);
            if (!current) {
                return res.status(404).json({ error: 'tenant_not_found' });
            }

            let result;
            try {
                result = await toggleTenantOptionDefault(id, code, enabled);
            } catch (err) {
                return sendServiceError(res, err);
            }

            await auditSafe({
                actorId: req.user?.tgId != null ? String(req.user.tgId) : null,
                actorRole: 'creator',
                action: 'tenant_option_toggled_by_creator',
                entityType: 'tenant',
                entityId: String(id),
                meta: {
                    option_code: code,
                    enabled,
                    enabled_extra: Array.isArray(result?.enabled_extra)
                        ? result.enabled_extra
                        : [],
                },
            });

            return res.json({
                ok: true,
                option_code: code,
                enabled,
                enabled_extra: Array.isArray(result?.enabled_extra)
                    ? result.enabled_extra
                    : [],
            });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 * `GET /api/admin/tenants/:id/options` — list current option states for a
 * single tenant (creator-only). Used by AdminTenantsPage to render the
 * inline "Опції" panel without leaving the platform admin.
 *
 * _Requirements: 13.4_
 */
adminTenantsRouter.get(
    '/:id/options',
    requireCreator,
    async (req, res, next) => {
        try {
            const id = Number(req.params.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({ error: 'invalid_tenant_id' });
            }
            const tenant = await getTenantById(id);
            if (!tenant) {
                return res.status(404).json({ error: 'tenant_not_found' });
            }
            const rows = await getTenantOptionsStateDefault(id);
            return res.json({ options: rows });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 *
 * Query параметри:
 *   - `state`  : `'active'|'grace'|'expired'|'archived'` — фільтр за Billing_State.
 *   - `search` : ILIKE-матч за `slug` / `display_name`.
 *   - `limit`  : 1–500, default 50.
 *   - `offset` : ≥0, default 0.
 *
 * Повертає `{tenants, total, limit, offset}`. `total` — повна кількість
 * під тим самим фільтром, без урахування `limit/offset`, потрібне UI
 * для пагінації. Сам `listTenantsForAdmin` санітарно обрізає `limit`
 * (див. task 4.1), тому тут ми просто пробрасуємо значення.
 *
 * _Requirements: 13.4_
 */
adminTenantsRouter.get(
    '/',
    requireCreator,
    async (req, res, next) => {
        try {
            const state = typeof req.query.state === 'string' ? req.query.state.trim() : undefined;
            const search = typeof req.query.search === 'string' ? req.query.search.trim() : undefined;
            const limitRaw = Number(req.query.limit);
            const offsetRaw = Number(req.query.offset);
            const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50;
            const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

            const { rows, total, limit: safeLimit, offset: safeOffset } = await listTenantsForAdmin({
                state: state || undefined,
                search: search || undefined,
                limit,
                offset,
            });

            return res.json({
                tenants: rows.map(toTenantPayload),
                total,
                limit: safeLimit,
                offset: safeOffset,
            });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 * `PATCH /api/admin/tenants/:id/billing-state` — ручна зміна стану
 * підписки креатором/службою підтримки.
 *
 * Body: `{state: 'active'|'grace'|'expired'|'archived', reason?: string}`.
 *
 * Автоматичні переходи (grace→expired→archived) виконує cron з task 10.1;
 * цей ендпоінт — "аварійна кнопка" для операторів, тому мусить писати
 * в audit-лог з поміткою `reason` (Req 13.6).
 *
 * Валідація `state` виконується у `setBillingState` (task 4.1, кидає
 * `invalid_billing_state`) — тут лише попередня перевірка, щоб UX у UI
 * був зрозумілим.
 *
 * _Requirements: 13.4, 13.6_
 */
adminTenantsRouter.patch(
    '/:id/billing-state',
    requireCreator,
    async (req, res, next) => {
        try {
            const id = Number(req.params.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({ error: 'invalid_tenant_id' });
            }
            const body = req.body || {};
            const state = typeof body.state === 'string' ? body.state.trim() : '';
            if (!ALLOWED_BILLING_STATES.includes(state)) {
                return res.status(400).json({ error: 'invalid_billing_state' });
            }
            const reason = typeof body.reason === 'string' && body.reason.trim()
                ? body.reason.trim()
                : null;

            const actorTgId = req.user?.tgId != null ? req.user.tgId : null;

            let updated;
            try {
                updated = await setBillingState(id, state, reason, actorTgId);
            } catch (err) {
                return sendDomainError(res, err);
            }

            // setBillingState сам пише admin-audit для tenant_billing_state_changed,
            // тож тут не дублюємо.

            return res.json({ tenant: toTenantPayload(updated) });
        } catch (err) {
            return next(err);
        }
    },
);

/**
 * `PATCH /api/admin/tenants/:id/limits` — ручна зміна лімітів тенанта
 * креатором (Req 12.4).
 *
 * Body (усі поля необов'язкові, приймаються тільки ті, що передані):
 *   `{max_agents?, max_crm_properties?, max_published_properties?,
 *     max_logo_size_bytes?, max_banner_size_bytes?}`
 *
 * Кожне поле має бути додатним цілим числом (`>0`) — інакше повертаємо
 * 400 `invalid_limit_value`. Виключення значення з body = залишити
 * поточне у БД (через `COALESCE($n, max_xxx)`).
 *
 * Req 12.5 прямо дозволяє зменшувати ліміт нижче поточного використання
 * (нові записи блокуються, наявні лишаються), тому ми НЕ перевіряємо
 * `currentUsage <= newLimit`. Це робиться у місцях створення (task 5.x).
 *
 * Audit пишемо best-effort з `meta` = diff (лише змінені поля) —
 * оператору легко зʼясувати, що саме змінилось.
 *
 * _Requirements: 12.4_
 */
adminTenantsRouter.patch(
    '/:id/limits',
    requireCreator,
    async (req, res, next) => {
        try {
            const id = Number(req.params.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({ error: 'invalid_tenant_id' });
            }

            const body = req.body || {};
            const diff = {};
            for (const field of LIMIT_FIELDS) {
                if (body[field] === undefined) continue;
                const value = Number(body[field]);
                if (!Number.isInteger(value) || value <= 0) {
                    return res.status(400).json({ error: 'invalid_limit_value', field });
                }
                diff[field] = value;
            }

            if (Object.keys(diff).length === 0) {
                // Нічого не передано — не робимо UPDATE, просто повертаємо
                // поточний стан, якщо тенант існує.
                const current = await getTenantById(id);
                if (!current) {
                    return res.status(404).json({ error: 'tenant_not_found' });
                }
                return res.json({ tenant: toTenantPayload(current) });
            }

            // `COALESCE` пропускає NULL і залишає поточне значення — ми
            // передаємо NULL для полів, яких немає у body, і число — для
            // тих, що є. Порядок параметрів зафіксований `LIMIT_FIELDS`.
            const params = [id];
            for (const field of LIMIT_FIELDS) {
                params.push(Object.prototype.hasOwnProperty.call(diff, field) ? diff[field] : null);
            }

            const result = await query(
                `UPDATE tenants
                    SET max_agents              = COALESCE($2, max_agents),
                        max_crm_properties      = COALESCE($3, max_crm_properties),
                        max_published_properties= COALESCE($4, max_published_properties),
                        max_logo_size_bytes     = COALESCE($5, max_logo_size_bytes),
                        max_banner_size_bytes   = COALESCE($6, max_banner_size_bytes),
                        updated_at              = NOW()
                  WHERE id = $1
              RETURNING *`,
                params,
            );
            const row = result.rows[0];
            if (!row) {
                return res.status(404).json({ error: 'tenant_not_found' });
            }

            await auditSafe({
                actorId: req.user?.tgId != null ? String(req.user.tgId) : null,
                actorRole: 'creator',
                action: 'tenant_limits_changed',
                entityType: 'tenant',
                entityId: String(row.id),
                meta: { diff, slug: row.slug },
            });

            return res.json({ tenant: toTenantPayload(row) });
        } catch (err) {
            return next(err);
        }
    },
);
