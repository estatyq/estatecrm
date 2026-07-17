import { query, pool } from './db.js';

export const PACKAGE_OPTIONS = Object.freeze({
    pro: ['core_crm_base', 'tenant_site', 'tenant_bot', 'client_crm', 'external_sources', 'external_export'],
    ultra: ['core_crm_base', 'tenant_site', 'tenant_bot', 'client_crm', 'external_sources', 'external_export', 'ai_analytics'],
});

/**
 * Tenant options module (White-Label Phase 1).
 *
 * Owns the catalog of paid add-on options and each tenant's opt-in state.
 * See /.kiro/specs/realtor-white-label-crm/design.md for the full design
 * and the `tenant_options_catalog` / `tenant_options_state` schemas.
 *
 * Public surface:
 *   - `ensureTenantOptionsTables()` — idempotent schema bootstrap with seed.
 *   - `listOptionsCatalog()` — read-only catalog listing for UI and admin.
 *   - `getTenantOptionsState(tenantId)` — catalog joined with per-tenant state.
 *   - `toggleTenantOption(tenantId, code, enabled)` — owner-initiated toggle
 *     with transitive `depends_on` auto-enable and active-dependent guard.
 *
 * Plan-preset logic (`setTenantPlan`) and creator price editor lives in
 * later tasks (task 8.x, task 12.x) — kept out to keep this module small.
 *
 * Pricing note: `daily_price_uah = ROUND(monthly_price_uah / 30, 2)`
 * per Requirement 17.3. We seed the derived value explicitly so the
 * daily billing cron (task 9.2) does not need to re-derive it.
 */

let tablesReady = false;

// Seed catalog — the 8 base options agreed in the design document
// (design.md → "Каталог опцій та стан тенанта" → seed table).
// `sort_order` chosen to render options in UI grouped by dependency
// layer: core first, then site-tied, then CRM extensions, then analytics.
const DEFAULT_OPTIONS = [
    { code: 'core_crm_base',    title: 'Базова CRM',              monthly_price_uah: 500, depends_on: [],                sort_order: 10 },
    { code: 'tenant_site',      title: 'Публічний сайт тенанта',  monthly_price_uah: 100, depends_on: ['core_crm_base'], sort_order: 20 },
    { code: 'tenant_bot',       title: 'Власний Telegram-бот',    monthly_price_uah: 100, depends_on: ['tenant_site'],   sort_order: 30 },
    { code: 'client_crm',       title: 'Клієнтський CRM',         monthly_price_uah: 100, depends_on: ['core_crm_base'], sort_order: 40 },
    { code: 'external_sources', title: 'Зовнішні джерела',        monthly_price_uah: 100, depends_on: ['core_crm_base'], sort_order: 50 },
    { code: 'external_export',  title: 'Експорт на зовнішні майданчики', monthly_price_uah: 100, depends_on: ['core_crm_base'], sort_order: 60 },
    { code: 'ai_analytics',     title: 'AI-аналітика',            monthly_price_uah: 300, depends_on: ['core_crm_base'], sort_order: 70 },
    { code: 'custom_domain',    title: 'Кастомний домен',         monthly_price_uah: 200, depends_on: ['tenant_site'],   sort_order: 80 },
];

const dailyFromMonthly = (monthly) => Math.round((Number(monthly) / 30) * 100) / 100;

export const ensureTenantOptionsTables = async () => {
    if (tablesReady) return;

    await query(`
        CREATE TABLE IF NOT EXISTS tenant_options_catalog (
            code TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT,
            monthly_price_uah NUMERIC(10,2) NOT NULL DEFAULT 0,
            daily_price_uah NUMERIC(10,2) NOT NULL DEFAULT 0,
            is_active_default BOOLEAN NOT NULL DEFAULT FALSE,
            depends_on TEXT[] NOT NULL DEFAULT '{}',
            sort_order INTEGER NOT NULL DEFAULT 100,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tenant_options_state (
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            option_code TEXT NOT NULL REFERENCES tenant_options_catalog(code) ON DELETE RESTRICT,
            enabled BOOLEAN NOT NULL DEFAULT FALSE,
            enabled_at TIMESTAMPTZ,
            disabled_at TIMESTAMPTZ,
            PRIMARY KEY (tenant_id, option_code)
        );
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_options_state_enabled_idx
            ON tenant_options_state(tenant_id) WHERE enabled;
    `);

    // Idempotent seed. ON CONFLICT DO NOTHING so any creator-edited price
    // (task 8.x, ендпоінт PUT /api/admin/tenant-options/:code) survives
    // restarts — we never clobber updated prices, only insert missing codes.
    for (const opt of DEFAULT_OPTIONS) {
        await query(
            `INSERT INTO tenant_options_catalog
                 (code, title, monthly_price_uah, daily_price_uah, depends_on, sort_order)
             VALUES ($1, $2, $3, $4, $5::text[], $6)
             ON CONFLICT (code) DO NOTHING`,
            [
                opt.code,
                opt.title,
                opt.monthly_price_uah,
                dailyFromMonthly(opt.monthly_price_uah),
                opt.depends_on,
                opt.sort_order,
            ],
        );
    }

    tablesReady = true;
};

// ---------------------------------------------------------------------------
// Public API: catalog listing, per-tenant state, owner toggle
// ---------------------------------------------------------------------------

/**
 * Walk the direct `depends_on` array of `code` through `catalogByCode` and
 * return the transitive closure in topological (deps-before-dependent) order,
 * deduplicated. Cycles are broken by `seen` — never re-visits a code.
 *
 * Pure helper, exported for unit tests only implicitly — kept module-private
 * because callers of `toggleTenantOption` should never need it directly.
 */
export const collectTransitiveDeps = (code, catalogByCode, seen = new Set()) => {
    if (seen.has(code)) return [];
    seen.add(code);
    const entry = catalogByCode[code];
    if (!entry) return [];
    const deps = Array.isArray(entry.depends_on) ? entry.depends_on : [];
    const result = [];
    for (const d of deps) {
        for (const nested of collectTransitiveDeps(d, catalogByCode, seen)) {
            if (!result.includes(nested)) result.push(nested);
        }
        if (!result.includes(d)) result.push(d);
    }
    return result;
};

/**
 * Повертає каталог опцій (всі рядки з `tenant_options_catalog`) у детермінованому
 * порядку `sort_order ASC, code ASC`. Це публічна вітрина для UI тенанта
 * (бачить владнок) і для creator-редактора цін.
 *
 * Не тенант-орієнтоване — ціни і залежності глобальні.
 *
 * Validates: Requirement 17.2 (структура каталогу), 17.4 (UI-read-only для read).
 */
export const listOptionsCatalog = async () => {
    const { rows } = await query(
        `SELECT code,
                title,
                description,
                monthly_price_uah,
                daily_price_uah,
                is_active_default,
                depends_on,
                sort_order
           FROM tenant_options_catalog
          ORDER BY sort_order ASC, code ASC`,
    );
    return rows;
};

/**
 * Повертає стан опцій конкретного тенанта: кожна опція з каталогу з приєднаним
 * рядком з `tenant_options_state`. Якщо тенант ніколи не торкався опції —
 * `enabled = false` (COALESCE), `enabled_at` та `disabled_at` — `null`.
 *
 * Використовується і для UI (повний перелік з тумблерами), і як підготовча
 * структура для `toggleTenantOption` (щоб обчислити транзитивне замикання
 * за один запит замість N-рекурсивних).
 *
 * Validates: Requirement 17.4 (перелік опцій доступний власнику), 17.11 (UI).
 */
export const getTenantOptionsState = async (tenantId) => {
    const { rows } = await query(
        `WITH tenant_plan AS (
             SELECT COALESCE((SELECT plan FROM tenants WHERE id = $1 LIMIT 1), 'custom') AS plan
         )
         SELECT c.code,
                c.title,
                c.monthly_price_uah,
                c.daily_price_uah,
                c.depends_on,
                c.sort_order,
                COALESCE(s.enabled, FALSE) AS stored_enabled,
                CASE
                    WHEN tp.plan = 'pro' AND c.code = ANY($2::text[]) THEN TRUE
                    WHEN tp.plan = 'ultra' AND c.code = ANY($3::text[]) THEN TRUE
                    ELSE COALESCE(s.enabled, FALSE)
                END AS enabled,
                CASE
                    WHEN tp.plan = 'pro' AND c.code = ANY($2::text[]) THEN TRUE
                    WHEN tp.plan = 'ultra' AND c.code = ANY($3::text[]) THEN TRUE
                    ELSE FALSE
                END AS enabled_by_plan,
                s.enabled_at,
                s.disabled_at
           FROM tenant_options_catalog c
           CROSS JOIN tenant_plan tp
           LEFT JOIN tenant_options_state s
                  ON s.option_code = c.code
                 AND s.tenant_id = $1
          ORDER BY c.sort_order ASC, c.code ASC`,
        [tenantId, PACKAGE_OPTIONS.pro, PACKAGE_OPTIONS.ultra],
    );
    return rows;
};

/**
 * Перемикає опцію `code` для тенанта `tenantId` у стан `enabled`.
 *
 * Вмикання (enabled=true):
 *   - Обчислюємо транзитивне замикання `depends_on` і збираємо ті коди,
 *     що зараз вимкнені для цього тенанта.
 *   - У транзакції UPSERT-имо `enabled=TRUE` для всіх зібраних залежностей
 *     плюс самої опції. Повертаємо `enabled_extra` — перелік авто-вмкнених
 *     залежностей (без самої `code`), щоб UI міг показати користувачу,
 *     які опції було включено «паровозом» та яка нова сукупна вартість.
 *
 * Вимикання (enabled=false):
 *   - Перевіряємо прямі залежні опції: `WHERE $1 = ANY(depends_on)`.
 *     Оскільки при вмиканні ми завжди авто-вмикаємо всю транзитивну
 *     послідовність, інваріант «якщо X увімкнено, то всі його depends_on
 *     теж увімкнені» тримається, тому перевірки прямих залежних достатньо.
 *   - Якщо хоча б один прямий залежний зараз `enabled=true` — кидаємо
 *     `Error('dependent_options_active')`. Роут-шар перетворює на HTTP 409.
 *   - Інакше UPSERT `enabled=FALSE` одним рядком.
 *
 * Validates: Requirement 17.4 (перемикання на запит owner),
 *            Requirement 17.5 (авто-вмикання залежностей + повідомлення
 *            у відповіді; блокування вимикання при активних залежних).
 *
 * @param {number|string} tenantId
 * @param {string} code
 * @param {boolean} enabled
 * @returns {Promise<{enabled: boolean, enabled_extra: string[]}>}
 * @throws {Error} 'option_not_found' — коду немає у каталозі.
 * @throws {Error} 'dependent_options_active' — спроба вимкнути опцію, від якої
 *         залежать активні опції тенанта.
 * @throws {TypeError} 'enabled must be boolean' — контракт на тип аргументу.
 */
export const toggleTenantOption = async (tenantId, code, enabled) => {
    if (typeof enabled !== 'boolean') {
        throw new TypeError('enabled must be boolean');
    }

    const tenantPlanRes = await query(
        `SELECT plan FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId],
    );
    if (tenantPlanRes.rows.length === 0) {
        throw new Error('tenant_not_found');
    }
    const tenantPlan = String(tenantPlanRes.rows[0].plan || 'custom');
    if (tenantPlan === 'pro' || tenantPlan === 'ultra') {
        throw new Error('plan_package_active');
    }

    // Перевірка існування опції у каталозі — окремий запит, щоб явно
    // відрізнити 'option_not_found' від валідних "опція є, але вимкнена".
    const catalogCheck = await query(
        `SELECT code, depends_on FROM tenant_options_catalog WHERE code = $1`,
        [code],
    );
    if (catalogCheck.rows.length === 0) {
        throw new Error('option_not_found');
    }

    // Повний знімок стану — і для обчислення транзитивних залежностей,
    // і для перевірки активних залежних (щоб не робити ще один запит).
    const state = await getTenantOptionsState(tenantId);
    const catalogByCode = Object.create(null);
    const enabledByCode = Object.create(null);
    for (const row of state) {
        catalogByCode[row.code] = row;
        enabledByCode[row.code] = row.enabled === true;
    }

    if (enabled === true) {
        // Транзитивне замикання, відфільтроване до реально-вимкнених.
        const allDeps = collectTransitiveDeps(code, catalogByCode);
        const toEnable = allDeps.filter((d) => !enabledByCode[d]);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            // Порядок: залежності спочатку, сама опція — наприкінці.
            // У межах однієї транзакції порядок upsert не впливає на
            // коректність (PK (tenant_id, option_code) не конфліктує),
            // але збережемо стабільний deps-first порядок для трасабельності.
            for (const depCode of [...toEnable, code]) {
                await client.query(
                    `INSERT INTO tenant_options_state
                         (tenant_id, option_code, enabled, enabled_at, disabled_at)
                     VALUES ($1, $2, TRUE, NOW(), NULL)
                     ON CONFLICT (tenant_id, option_code) DO UPDATE
                       SET enabled = TRUE,
                           enabled_at = NOW(),
                           disabled_at = NULL`,
                    [tenantId, depCode],
                );
            }
            await client.query('COMMIT');
        } catch (err) {
            try { await client.query('ROLLBACK'); } catch { /* ignore rollback error */ }
            throw err;
        } finally {
            client.release();
        }

        return { enabled: true, enabled_extra: toEnable };
    }

    // enabled === false — перевірити, чи не тримає хтось цю опцію.
    // `$1 = ANY(depends_on)` — прямі залежні; транзитивних перевіряти не треба
    // через інваріант «увімкнений імплікує увімкнені депенденси».
    const { rows: directDependents } = await query(
        `SELECT code FROM tenant_options_catalog WHERE $1 = ANY(depends_on)`,
        [code],
    );
    for (const dep of directDependents) {
        if (enabledByCode[dep.code]) {
            throw new Error('dependent_options_active');
        }
    }

    await query(
        `INSERT INTO tenant_options_state
             (tenant_id, option_code, enabled, disabled_at, enabled_at)
         VALUES ($1, $2, FALSE, NOW(), NULL)
         ON CONFLICT (tenant_id, option_code) DO UPDATE
           SET enabled = FALSE,
               disabled_at = NOW()`,
        [tenantId, code],
    );

    return { enabled: false, enabled_extra: [] };
};

/**
 * Повертає один рядок каталогу опцій за кодом. Якщо коду немає —
 * повертає `null`. Використовується admin-ендпоінтом
 * `GET /api/admin/tenant-options/:code` (task 23.1) для показу поточного
 * стану опції перед редагуванням ціни.
 *
 * Validates: Requirement 19.1 (адмін може бачити поточний опис опції).
 *
 * @param {string} code
 * @returns {Promise<object|null>}
 */
export const getOption = async (code) => {
    const { rows } = await query(
        `SELECT code,
                title,
                description,
                monthly_price_uah,
                daily_price_uah,
                is_active_default,
                depends_on,
                sort_order,
                created_at,
                updated_at
           FROM tenant_options_catalog
          WHERE code = $1
          LIMIT 1`,
        [code],
    );
    return rows[0] || null;
};

/**
 * Оновлює `monthly_price_uah` опції та перераховує `daily_price_uah`.
 * Операція виконується атомарно разом із записом у `admin_audit_log`
 * в одній транзакції — цим забезпечуємо Property 30 (логування
 * критичних змін у межах тієї ж БД-транзакції, що й сама зміна).
 *
 * Валідація:
 *   - `monthlyPriceUah` повинна бути кінцевим числом >= 0, інакше
 *     викидається `Error('invalid_price')` (Req 19.3).
 *   - Якщо опція `code` не існує — `Error('option_not_found')`.
 *
 * Нова ціна застосовується до наступного циклу щоденного списання
 * (`runDailyDeduction`), оскільки воно читає актуальні значення з
 * таблиці на кожному циклі (Req 19.2).
 *
 * Validates: Requirements 17.3, 19.2, 19.3, 21.6.
 *
 * @param {string} code — код опції у `tenant_options_catalog`.
 * @param {number} monthlyPriceUah — нова ціна у грн/міс, >= 0.
 * @param {{actorTgId?: (number|string|null), actorRole?: string}} [actor]
 * @returns {Promise<{code: string, monthly_price_uah: number, daily_price_uah: number,
 *   previous_monthly_price_uah: number, previous_daily_price_uah: number}>}
 * @throws {Error} 'invalid_price' — ціна не число, NaN, Infinity або від'ємна.
 * @throws {Error} 'option_not_found' — коду немає у каталозі.
 */
export const updateOptionPrice = async (code, monthlyPriceUah, actor = {}) => {
    // Валідація: відхиляємо не-число, NaN, Infinity, від'ємне (Req 19.3).
    // `typeof` + `Number.isFinite` покриває всі випадки; окремо перевіряти
    // `null`/`undefined` не треба — вони дають `typeof 'object'`/`'undefined'`.
    if (typeof monthlyPriceUah !== 'number'
        || !Number.isFinite(monthlyPriceUah)
        || monthlyPriceUah < 0) {
        throw new Error('invalid_price');
    }

    // Round to 2 decimal places for monetary precision consistency with
    // the `NUMERIC(10,2)` column.
    const nextMonthly = Math.round(monthlyPriceUah * 100) / 100;
    const nextDaily = dailyFromMonthly(nextMonthly);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Lock the catalog row for update so concurrent writes serialise.
        // This also lets us read the pre-change value for audit without
        // a separate transaction.
        const existing = await client.query(
            `SELECT monthly_price_uah, daily_price_uah
               FROM tenant_options_catalog
              WHERE code = $1
              FOR UPDATE`,
            [code],
        );
        if (existing.rows.length === 0) {
            await client.query('ROLLBACK');
            throw new Error('option_not_found');
        }
        const prevMonthly = Number(existing.rows[0].monthly_price_uah);
        const prevDaily = Number(existing.rows[0].daily_price_uah);

        const updated = await client.query(
            `UPDATE tenant_options_catalog
                SET monthly_price_uah = $2,
                    daily_price_uah = $3,
                    updated_at = NOW()
              WHERE code = $1
          RETURNING code, monthly_price_uah, daily_price_uah`,
            [code, nextMonthly, nextDaily],
        );

        await client.query(
            `INSERT INTO admin_audit_log
                (actor_id, actor_role, action, entity_type, entity_id, meta)
             VALUES ($1, $2, 'tenant_option_price_changed', 'tenant_option', $3, $4::jsonb)`,
            [
                actor.actorTgId != null ? String(actor.actorTgId) : null,
                actor.actorRole || 'creator',
                code,
                JSON.stringify({
                    code,
                    previous: { monthly_price_uah: prevMonthly, daily_price_uah: prevDaily },
                    next: { monthly_price_uah: nextMonthly, daily_price_uah: nextDaily },
                }),
            ],
        );

        await client.query('COMMIT');

        const row = updated.rows[0];
        return {
            code: row.code,
            monthly_price_uah: Number(row.monthly_price_uah),
            daily_price_uah: Number(row.daily_price_uah),
            previous_monthly_price_uah: prevMonthly,
            previous_daily_price_uah: prevDaily,
        };
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        throw err;
    } finally {
        client.release();
    }
};

export const setTenantPlan = async (tenantId, plan, opts = {}) => {
    const nextPlan = String(plan || '').trim().toLowerCase();
    if (!['custom', 'pro', 'ultra'].includes(nextPlan)) {
        throw new Error('invalid_plan');
    }

    const client = await pool.connect();
    let row;
    try {
        await client.query('BEGIN');

        const tenantRes = await client.query(
            `SELECT id, plan, slug FROM tenants WHERE id = $1 FOR UPDATE`,
            [tenantId],
        );
        if (tenantRes.rows.length === 0) {
            await client.query('ROLLBACK');
            throw new Error('tenant_not_found');
        }
        const tenantRow = tenantRes.rows[0];
        const previousPlan = String(tenantRow.plan || 'custom');

        const updateRes = await client.query(
            `UPDATE tenants
                SET plan = $2,
                    updated_at = NOW()
              WHERE id = $1
          RETURNING *`,
            [tenantId, nextPlan],
        );
        row = updateRes.rows[0];

        await client.query(
            `INSERT INTO admin_audit_log
                (actor_id, actor_role, action, entity_type, entity_id, meta)
             VALUES ($1, $2, 'tenant_plan_changed', 'tenant', $3, $4::jsonb)`,
            [
                opts.actorTgId != null ? String(opts.actorTgId) : null,
                opts.actorRole || (opts.actorTgId != null ? 'realtor_owner' : 'system'),
                String(tenantId),
                JSON.stringify({
                    previous_plan: previousPlan,
                    next_plan: nextPlan,
                    slug: tenantRow.slug,
                    package_options: PACKAGE_OPTIONS[nextPlan] || [],
                }),
            ],
        );

        await client.query('COMMIT');
        return row;
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* ignore rollback error */ }
        throw err;
    } finally {
        client.release();
    }
};
