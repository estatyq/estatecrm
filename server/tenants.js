import { query, pool } from './db.js';

/**
 * Tenant registry (White-Label realtor subsystem, Phase 1).
 *
 * Этот модуль є ядром `White_Label_System`: зберігає тенант-записи, історію
 * зміни slug-ів і відповідає за резолюцію `{slug}.mapest.app` → `tenant_id`.
 *
 * Файл наповнюється задачами 1.1 → 2.x → 4.x послідовно; поточна ітерація
 * (задача 1.1) покриває виключно idempotent bootstrap схеми БД. Функції
 * `resolveTenantFromHost`, `createTenant`, `updateTenantSlug`, `setBillingState`,
 * `listTenantsForAdmin`, `runBillingStateTransitions` додаються у наступних
 * задачах — секції для них нижче залишені як навігаційні якорі.
 *
 * Relevant requirements:
 *  - 3.6 — кожен Tenant має не більше одного активного Tenant_Slug одночасно;
 *          slug ніколи не прив'язаний до двох тенантів одночасно.
 *  - 3.8 — Subdomain_Registry зберігає історію змін Tenant_Slug з міткою часу
 *          та `tenant_id`.
 *  - 9.1 — Billing_State ∈ {active, grace, expired, archived}.
 *
 * See `.kiro/specs/realtor-white-label-crm/design.md` → "Data Models" для DDL.
 */

let tablesReady = false;

// ---- schema bootstrap ----------------------------------------------------

export const ensureTenantsTables = async () => {
    if (tablesReady) return;

    // Main tenant record. `billing_state` and `plan` мають CHECK-constraint'и,
    // які серіалізують усі дозволені стани підсистеми (Requirement 9.1, 21.2).
    await query(`
        CREATE TABLE IF NOT EXISTS tenants (
            id BIGSERIAL PRIMARY KEY,
            owner_tg_user_id BIGINT NOT NULL,
            slug TEXT NOT NULL,
            display_name TEXT NOT NULL,
            billing_state TEXT NOT NULL DEFAULT 'active'
                CHECK (billing_state IN ('active','grace','expired','archived')),
            billing_state_entered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            plan TEXT NOT NULL DEFAULT 'custom'
                CHECK (plan IN ('custom','pro','ultra')),
            max_agents INTEGER NOT NULL DEFAULT 5,
            max_crm_properties INTEGER NOT NULL DEFAULT 1000,
            max_published_properties INTEGER NOT NULL DEFAULT 200,
            max_logo_size_bytes INTEGER NOT NULL DEFAULT 2097152,
            max_banner_size_bytes INTEGER NOT NULL DEFAULT 4194304,
            tier_surcharge_active BOOLEAN NOT NULL DEFAULT FALSE,
            tier_days_below_threshold INTEGER NOT NULL DEFAULT 0,
            tier_warning_sent_at TIMESTAMPTZ,
            tenant_balance_uah NUMERIC(12,2) NOT NULL DEFAULT 0,
            subscription_end TIMESTAMPTZ,
            contact_email TEXT,
            archived_at TIMESTAMPTZ,
            data_retention_until TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);

    // Part-unique index on slug: захищає інваріант "slug унікальний серед
    // живих тенантів" (Requirement 3.6), але дозволяє повторне використання
    // slug після архівації (після закінчення cooldown з Requirement 3.7).
    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS tenants_slug_active_uidx
            ON tenants(slug)
            WHERE billing_state IN ('active','grace','expired');
    `);
    await query(`CREATE INDEX IF NOT EXISTS tenants_owner_idx ON tenants(owner_tg_user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS tenants_state_idx ON tenants(billing_state);`);

    // Tier-escalation state (Requirement 18, design §Tier-escalation). Ці
    // колонки вже є у `CREATE TABLE` вище — але на існуючих інсталяціях,
    // де таблиця створювалась до задачі 11, їх бракує. `ADD COLUMN IF NOT
    // EXISTS` робить bootstrap ідемпотентним для обох випадків: свіжа БД
    // просто no-op'иться, стара БД довчитує колонки з тими ж дефолтами.
    // Pair зберігає hysteresis-стан, керований `evaluateTierState`
    // (див. нижче).
    await query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS tier_surcharge_active BOOLEAN NOT NULL DEFAULT FALSE;`);
    await query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS tier_days_below_threshold INTEGER NOT NULL DEFAULT 0;`);
    await query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS tier_warning_sent_at TIMESTAMPTZ;`);

    // Slug history — append-only журнал для аудиту змін slug (Requirement 3.8)
    // та перевірки 30-денного cooldown (Requirement 3.7).
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_slug_history (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            slug TEXT NOT NULL,
            assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            released_at TIMESTAMPTZ,
            actor_tg_user_id BIGINT,
            reason TEXT
        );
    `);
    await query(`CREATE INDEX IF NOT EXISTS tenant_slug_history_slug_idx ON tenant_slug_history(slug);`);
    await query(`CREATE INDEX IF NOT EXISTS tenant_slug_history_released_idx ON tenant_slug_history(released_at);`);

    tablesReady = true;
};

// ---- host → tenant resolution --------------------------------------------

/**
 * Platform host (the "apex" that owns the wildcard `*.mapest.app` DNS entry).
 * Overridable via `PLATFORM_HOST` env for dev / staging (`mapest.test`,
 * `lvh.me`, тощо) та для тестів, які інжектять кастомний host у
 * `resolveTenantFromHost`.
 */
export const PLATFORM_HOST = (process.env.PLATFORM_HOST || 'mapest.app').toLowerCase();
const IS_PRODUCTION = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
const PLATFORM_HOST_ALIASES = new Set([
    PLATFORM_HOST,
    ...(IS_PRODUCTION ? [] : ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']),
    ...String(process.env.PLATFORM_HOST_ALIASES || '')
        .split(',')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean),
]);

const normalizeHostHeader = (host) => {
    if (!host || typeof host !== 'string') return '';
    const normalized = host.trim().toLowerCase();
    if (!normalized) return '';
    if (normalized.startsWith('[')) {
        const end = normalized.indexOf(']');
        return end === -1 ? normalized : normalized.slice(0, end + 1);
    }
    return normalized.split(':')[0];
};

const isPlatformHost = (host) => PLATFORM_HOST_ALIASES.has(host);

// `mapest.app` → literal escape для RegExp (крапки, дефіси тощо).
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Matches `{slug}.{PLATFORM_HOST}`. Slug: 1–N symbols, `[a-z0-9]` зі звичайним
// LDH-дефісом всередині, без `--`; капслок нас не цікавить, бо host уже
// у lower-case на момент матчу. Ширша валідація формату (довжина 3–32,
// reserved-список) — у задачі 4.1 (`updateTenantSlug`), тут потрібен лише
// розпізнавач.
const subdomainRegex = new RegExp(`^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\\.${escapeRegex(PLATFORM_HOST)}$`);

/**
 * Розв'язує HTTP Host-заголовок у запис тенанта.
 *
 * Алгоритм (див. design.md → "Шар резолюції тенанта"):
 *   1. `host === PLATFORM_HOST` → платформенний запит, повертає `null`.
 *   2. `{slug}.{PLATFORM_HOST}` → шукає тенанта за slug у `tenants` зі
 *      станом, відмінним від `archived`. `archived` тенант еквівалентний
 *      відсутньому (Req 4.7) — повертаємо `null`, і transport-шар
 *      зобов'язаний віддати HTTP 404, щоб не розкривати існування.
 *   3. Інакше — кастомний домен: JOIN `tenant_custom_domains` зі
 *      `status='verified'` і `tenants.billing_state != 'archived'`.
 *   4. Не знайшлось — `null`.
 *
 * Host нормалізується: lowercase + відсічення порту (`:8080`). `null`/
 * undefined/порожній host трактуються як "нема host" і повертають `null`;
 * transport-шар потім вирішує, чи це помилка.
 *
 * @param {string|null|undefined} host — значення `Host`-заголовка запиту.
 * @returns {Promise<{tenant_id: number, slug: string, billing_state: string, effective_domain: 'subdomain'|'custom_domain'} | null>}
 *   Запис тенанта або `null`, якщо host — платформенний, неіснуючий,
 *   архівований, або кастомний домен не `verified`.
 *
 * _Requirements: 3.5, 4.6, 4.7_
 */
export const resolveTenantFromHost = async (host) => {
    if (!host || typeof host !== 'string') return null;

    // Lowercase + strip port. Also trim оточуючі пробіли на випадок
    // дивних reverse-proxy конфігурацій.
    const normalized = normalizeHostHeader(host);
    if (!normalized) return null;

    // 1. Платформений host.
    if (isPlatformHost(normalized)) return null;

    // 2. Піддомен виду `{slug}.{PLATFORM_HOST}`.
    const sub = subdomainRegex.exec(normalized);
    if (sub) {
        const slug = sub[1];
        // Виключаємо `archived` — відповідно до Req 4.7 архівований тенант
        // прикидається неіснуючим. Стани `active`/`grace`/`expired`
        // збігаються з часткою партіального унікального індексу
        // `tenants_slug_active_uidx`, що гарантує не більше одного
        // матчу (Req 3.6).
        const res = await query(
            `SELECT id, slug, billing_state
               FROM tenants
              WHERE slug = $1
                AND billing_state IN ('active','grace','expired')
              LIMIT 1`,
            [slug]
        );
        if (res.rows.length === 0) return null;
        const row = res.rows[0];
        return {
            tenant_id: Number(row.id),
            slug: row.slug,
            billing_state: row.billing_state,
            effective_domain: 'subdomain',
        };
    }

    // 3. Кастомний домен — тільки `verified` статус і тенант не `archived`.
    //    Рядки з `cutover_at IS NOT NULL` (Task 21.3 — Req 20.7, grace-
    //    cutover) пропускаються: нехай host-резолюція провалиться у
    //    `null`, тоді upstream middleware або окремий cutover-хук у
    //    `server/index.js` віддадуть HTTP 301 на `{slug}.mapest.app`.
    //    Видаляти саму DNS/certbot-конфігурацію заборонено (Req 20.7
    //    "не видаляти негайно"), тому рядок лишається на місці, тільки
    //    перестає бути маршрутабельним.
    const res = await query(
        `SELECT t.id, t.slug, t.billing_state
           FROM tenant_custom_domains d
           JOIN tenants t ON t.id = d.tenant_id
          WHERE d.domain = $1
            AND d.status = 'verified'
            AND d.cutover_at IS NULL
            AND t.billing_state <> 'archived'
          LIMIT 1`,
        [normalized]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return {
        tenant_id: Number(row.id),
        slug: row.slug,
        billing_state: row.billing_state,
        effective_domain: 'custom_domain',
    };
};

// ---- middleware (task 2.2) -----------------------------------------------

/**
 * Express middleware, який встановлює `req.tenant` для всього подальшого
 * конвеєра (auth, rate-limit, роути). Має стояти **перед** авторизаційними
 * middleware — саме таке розміщення фіксує design.md → "Шар резолюції
 * тенанта" (див. task 28.1, де middleware підключається у `server/index.js`).
 *
 * Контракт `req.tenant`:
 *   - `null` — платформенний запит (host === PLATFORM_HOST або host відсутній);
 *     auth-шар далі може ввімкнути `X-Tenant-Id` override для ролей
 *     `admin`/`creator`, роль-перевірка свідомо **не** виконується тут,
 *     щоб залишатись чистим host → tenant резолвером.
 *   - `{ tenant_id, slug, billing_state, effective_domain }` — запит до
 *     конкретного тенанта; `effective_domain` одне з `'subdomain'`,
 *     `'custom_domain'` або `'header_override'`.
 *
 * HTTP 404 (без тіла, що натякає на існування) повертається у випадку,
 * коли host явно не платформенний, але резолвер не знайшов тенанта —
 * тобто піддомен `{slug}.mapest.app` без запису у `tenants` або у стані
 * `archived` (Req 4.7), а також кастомний домен без `verified`-запису.
 * Це захищає від енумерації існуючих тенантів (Req 4.4) і саме така
 * поведінка вимагається Req 4.6 (розв'язка per-request).
 *
 * `X-Tenant-Id` header — опціональний перелом, який адмін-UI на
 * `mapest.app` використовує, щоб виконувати операції у контексті
 * конкретного тенанта (див. Req 13.4: допустимий спосіб вибору
 * активного `tenant_id` для користувача, що є Realtor_Owner одночасно
 * кількох Tenant). Роль-enforcement (`admin`/`creator` only) — на
 * auth-шарі пізніше; тут ми лише підвантажуємо запис, якщо host-резолюція
 * не дала контексту. `archived` тенанти через header також недоступні —
 * `getTenantById` не фільтрує `billing_state` (задача 4.1), тому ми
 * перевіряємо стан явно, щоб Req 4.7 виконувався незалежно від каналу
 * (host чи header).
 *
 * Помилки БД не ламають запит на 404 — вони мають сигналізуватись як
 * 5xx через `next(err)`, бо це інфраструктурна проблема, а не відсутній
 * тенант.
 *
 * _Requirements: 4.6, 4.7, 13.4_
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export const resolveTenantMiddleware = async (req, res, next) => {
    try {
        const rawHost = req.headers && req.headers.host;
        const host = typeof rawHost === 'string' ? rawHost : '';
        const normalized = normalizeHostHeader(host);

        // 1. Host-резолюція — основний канал (Req 4.6).
        const resolved = await resolveTenantFromHost(host);
        if (resolved) {
            req.tenant = resolved;
            return next();
        }

        // 2. Host виглядає як піддомен чи кастомний домен, але резолвер
        //    нічого не повернув → невідомий або архівований тенант.
        //    Req 4.7 вимагає HTTP 404 без розкриття існування.
        if (normalized && !isPlatformHost(normalized)) {
            return res.status(404).json({ error: 'not_found' });
        }

        // 3. Платформенний host (або host відсутній). Підтримка
        //    `X-Tenant-Id` як явного перелому для admin/creator — за
        //    Req 13.4 це допустимий спосіб активувати tenant-контекст
        //    на головному домені. Роль-перевірка — у наступному middleware.
        const headerTenantIdRaw = req.headers && req.headers['x-tenant-id'];
        const headerTenantId = Array.isArray(headerTenantIdRaw)
            ? headerTenantIdRaw[0]
            : headerTenantIdRaw;
        if (headerTenantId != null && headerTenantId !== '') {
            const parsed = Number(headerTenantId);
            if (Number.isInteger(parsed) && parsed > 0) {
                const row = await getTenantById(parsed);
                // `archived` прикидається відсутнім і через header-канал
                // (Req 4.7) — інакше creator зміг би оперувати тенантом,
                // дані якого вже в режимі retention-очікування.
                if (row && row.billing_state !== 'archived') {
                    req.tenant = {
                        tenant_id: Number(row.id),
                        slug: row.slug,
                        billing_state: row.billing_state,
                        effective_domain: 'header_override',
                    };
                    return next();
                }
            }
        }

        // 4. Платформенний запит без override — контексту тенанта немає.
        req.tenant = null;
        return next();
    } catch (err) {
        console.error('[TENANT_RESOLVE] middleware error:', err?.message || err);
        return next(err);
    }
};

// ---- CRUD ----------------------------------------------------------------
// Задача 4.1 (Requirements 3.1–3.8): чистий валідатор формату slug
// (`isValidSlug`), перевірки Reserved_Slugs та 30-денного cooldown
// (`isReservedSlug`, `isSlugInCooldown`), а також базовий CRUD тенантів.
// `updateTenantSlug` виконується в одній транзакції з `tenant_slug_history`,
// щоб Req 3.6 (slug ніколи не прив'язаний до двох тенантів одночасно)
// зберігався навіть при гонках.

const SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
const SLUG_MIN_LEN = 3;
const SLUG_MAX_LEN = 32;
const SLUG_COOLDOWN_DAYS = 30;
const ALLOWED_BILLING_STATES = ['active', 'grace', 'expired', 'archived'];

/**
 * Pure validator для формату Tenant_Slug.
 *
 * Slug валідний, якщо одночасно:
 *   1. це рядок;
 *   2. довжина 3–32 символи;
 *   3. відповідає регексу `^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$`
 *      (перший і останній символи — буква/цифра, допустимі лише
 *      `[a-z0-9-]` всередині);
 *   4. не містить `--` (дві дефіси підряд заборонені, Req 3.1).
 *
 * Експортується як чиста функція, без I/O, щоб property-тест задачі 4.3
 * міг прогнати її на генерованих значеннях (див. Property 4).
 *
 * _Requirements: 3.1, 3.2_
 *
 * @param {unknown} slug
 * @returns {boolean}
 */
export const isValidSlug = (slug) => {
    if (typeof slug !== 'string') return false;
    if (slug.length < SLUG_MIN_LEN || slug.length > SLUG_MAX_LEN) return false;
    if (slug.includes('--')) return false;
    return SLUG_REGEX.test(slug);
};

/**
 * Перевіряє, чи потрапляє `slug` до списку `Reserved_Slugs`, що
 * зберігається у `tenant_platform_settings` (ключ `reserved_slugs`,
 * JSONB масив рядків).
 *
 * Помилка/відсутність запису трактуються як "список ще не заведено" →
 * `false`, щоб відсутність міграції не блокувала створення тенанта у
 * dev-середовищі. Продакшн-сід завжди наповнює цей ключ
 * (`server/tenantPlatformSettings.js`).
 *
 * _Requirements: 3.3_
 *
 * @param {string} slug
 * @returns {Promise<boolean>}
 */
export const isReservedSlug = async (slug) => {
    if (typeof slug !== 'string' || !slug) return false;
    const res = await query(
        `SELECT value FROM tenant_platform_settings WHERE key = 'reserved_slugs' LIMIT 1`
    );
    if (res.rows.length === 0) return false;
    const list = res.rows[0].value;
    if (!Array.isArray(list)) return false;
    const normalized = slug.toLowerCase();
    return list.some((entry) => typeof entry === 'string' && entry.toLowerCase() === normalized);
};

/**
 * Перевіряє 30-денний cooldown: slug не може бути виданий іншому
 * тенанту, якщо у `tenant_slug_history` є запис із `released_at` у
 * межах останніх 30 днів (Req 3.7).
 *
 * Історія тенанта ведеться як append-only журнал (Req 3.8), тож
 * повторне використання slug тим самим тенантом теж проходить через
 * цей чек — це свідомо, щоб гарантувати однакові гарантії незалежно
 * від ініціатора.
 *
 * _Requirements: 3.7_
 *
 * @param {string} slug
 * @returns {Promise<boolean>}
 */
export const isSlugInCooldown = async (slug) => {
    if (typeof slug !== 'string' || !slug) return false;
    const res = await query(
        `SELECT 1
           FROM tenant_slug_history
          WHERE slug = $1
            AND released_at IS NOT NULL
            AND released_at > NOW() - ($2 || ' days')::interval
          LIMIT 1`,
        [slug, String(SLUG_COOLDOWN_DAYS)]
    );
    return res.rows.length > 0;
};

/**
 * Виконує весь ланцюжок валідації slug до звернення до БД на вставку:
 * формат → reserved-список → cooldown. Бросає `Error('invalid_slug')`,
 * `Error('reserved_slug')` або `Error('slug_cooldown')` — transport-шар
 * мапить їх на HTTP 400/409 згідно з Req 3.2/3.3/3.7.
 *
 * Вунесено в helper, бо ідентична послідовність використовується і у
 * `createTenant`, і у `updateTenantSlug`.
 *
 * @param {string} slug
 * @returns {Promise<void>}
 */
const assertSlugUsable = async (slug) => {
    if (!isValidSlug(slug)) throw new Error('invalid_slug');
    if (await isReservedSlug(slug)) throw new Error('reserved_slug');
    if (await isSlugInCooldown(slug)) throw new Error('slug_cooldown');
};

// 23505 = unique_violation у pg. Використовується для мапування гонок
// на `tenants_slug_active_uidx` у стабільну помилку `slug_taken`.
const isUniqueViolation = (err) => err && err.code === '23505';

/**
 * Створює нового тенанта з перевіркою slug і атомарним записом у
 * `tenant_slug_history`.
 *
 * Потік:
 *   1. Валідація формату/reserved/cooldown (Req 3.1–3.3, 3.7).
 *   2. Транзакція: `INSERT tenants` (унікальність enforced частковим
 *      індексом `tenants_slug_active_uidx`; 23505 → `slug_taken`) +
 *      `INSERT tenant_slug_history`.
 *   3. Повертає повний рядок тенанта.
 *
 * `ownerTgId` зберігається як `BIGINT` — приводимо через `Number()` на
 * виході для зручності споживача; параметр приймаємо як `number|string`.
 *
 * _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.8_
 *
 * @param {{ ownerTgId: number|string, slug: string, displayName: string }} input
 * @returns {Promise<object>} Запис тенанта.
 */
export const createTenant = async ({ ownerTgId, slug, displayName }) => {
    await assertSlugUsable(slug);

    const displayNameStr = typeof displayName === 'string' ? displayName.trim() : '';
    if (!displayNameStr) throw new Error('invalid_display_name');

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        let row;
        try {
            const res = await client.query(
                `INSERT INTO tenants (owner_tg_user_id, slug, display_name)
                 VALUES ($1, $2, $3)
                 RETURNING *`,
                [ownerTgId, slug, displayNameStr]
            );
            row = res.rows[0];
        } catch (err) {
            if (isUniqueViolation(err)) {
                await client.query('ROLLBACK');
                throw new Error('slug_taken');
            }
            throw err;
        }

        await client.query(
            `INSERT INTO tenant_slug_history (tenant_id, slug, actor_tg_user_id, reason)
             VALUES ($1, $2, $3, 'tenant_created')`,
            [row.id, slug, ownerTgId]
        );

        await client.query('COMMIT');
        return row;
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { }
        throw err;
    } finally {
        client.release();
    }
};

/**
 * Повертає тенанта за внутрішнім `id`. Використовується в авторизаційному
 * шарі й API-хендлерах, які вже отримали `tenant_id` з cookie/query.
 *
 * Не фільтрує за `billing_state` — виклик-сторона вирішує, чи показувати
 * `archived` тенанта (наприклад, адмін-ендпоінт — так, публічний — ні).
 *
 * @param {number|string} tenantId
 * @returns {Promise<object|null>}
 */
export const getTenantById = async (tenantId) => {
    const res = await query(
        `SELECT * FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId]
    );
    return res.rows[0] || null;
};

/**
 * Повертає живого тенанта за slug.
 *
 * "Живий" означає `billing_state IN ('active','grace','expired')` —
 * `archived` прикидається відсутнім (Req 4.7). Збігається з часткою
 * унікального індексу `tenants_slug_active_uidx`, тож матч завжди
 * одиничний.
 *
 * @param {string} slug
 * @returns {Promise<object|null>}
 */
export const getTenantBySlug = async (slug) => {
    if (typeof slug !== 'string' || !slug) return null;
    const res = await query(
        `SELECT *
           FROM tenants
          WHERE slug = $1
            AND billing_state IN ('active','grace','expired')
          LIMIT 1`,
        [slug]
    );
    return res.rows[0] || null;
};

/**
 * Атомарно змінює slug тенанта.
 *
 * Потік усередині однієї транзакції:
 *   1. `SELECT ... FOR UPDATE` поточного тенанта — блокує рядок, щоб
 *      паралельний виклик побачив уже новий slug.
 *   2. Відмова, якщо новий slug дорівнює поточному (`slug_unchanged`) —
 *      інакше історія наповнилась би шумом.
 *   3. `UPDATE tenants SET slug = ...` — унікальність забезпечує
 *      `tenants_slug_active_uidx`; 23505 → `slug_taken`.
 *   4. `UPDATE tenant_slug_history SET released_at = NOW()` для
 *      попереднього активного рядка.
 *   5. `INSERT tenant_slug_history` для нового slug з `reason='slug_changed'`.
 *
 * Усі кроки в одній транзакції закривають Req 3.6: не існує моменту,
 * коли два тенанти мали б одночасно той самий slug.
 *
 * _Requirements: 3.1, 3.2, 3.3, 3.4, 3.6, 3.7, 3.8_
 *
 * @param {number|string} tenantId
 * @param {string} newSlug
 * @param {number|string} actorTgId
 * @returns {Promise<object>} Оновлений рядок тенанта.
 */
export const updateTenantSlug = async (tenantId, newSlug, actorTgId) => {
    await assertSlugUsable(newSlug);

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const current = await client.query(
            `SELECT id, slug FROM tenants WHERE id = $1 FOR UPDATE`,
            [tenantId]
        );
        if (current.rows.length === 0) {
            await client.query('ROLLBACK');
            throw new Error('tenant_not_found');
        }
        const currentSlug = current.rows[0].slug;
        if (currentSlug === newSlug) {
            await client.query('ROLLBACK');
            throw new Error('slug_unchanged');
        }

        let updatedRow;
        try {
            const res = await client.query(
                `UPDATE tenants
                    SET slug = $2, updated_at = NOW()
                  WHERE id = $1
              RETURNING *`,
                [tenantId, newSlug]
            );
            updatedRow = res.rows[0];
        } catch (err) {
            if (isUniqueViolation(err)) {
                await client.query('ROLLBACK');
                throw new Error('slug_taken');
            }
            throw err;
        }

        // Release попередньої історії slug — у тенанта може бути кілька
        // рядків історії, але тільки один має бути активним (released_at
        // IS NULL) у момент переходу. Оновлюємо всі, щоб ідемпотентність
        // зберігалась у випадку попередніх збоїв.
        await client.query(
            `UPDATE tenant_slug_history
                SET released_at = NOW()
              WHERE tenant_id = $1
                AND slug = $2
                AND released_at IS NULL`,
            [tenantId, currentSlug]
        );

        await client.query(
            `INSERT INTO tenant_slug_history (tenant_id, slug, actor_tg_user_id, reason)
             VALUES ($1, $2, $3, 'slug_changed')`,
            [tenantId, newSlug, actorTgId]
        );

        await client.query('COMMIT');
        return updatedRow;
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { }
        throw err;
    } finally {
        client.release();
    }
};

/**
 * Повертає сторінку тенантів для creator-адмінки з фільтрами та
 * пошуком. `search` зіставляється ILIKE-ом одночасно з `slug` та
 * `display_name` — це досить для adhoc-підтримки і не вимагає окремого
 * повнотекстового індексу.
 *
 * Повертає `{ rows, total, limit, offset }`, де `total` — повна кількість
 * рядків під тим самим фільтром (для пагінації у UI).
 *
 * @param {{ state?: string, search?: string, limit?: number, offset?: number }} input
 * @returns {Promise<{ rows: object[], total: number, limit: number, offset: number }>}
 */
export const listTenantsForAdmin = async ({ state, search, limit = 50, offset = 0 } = {}) => {
    const where = [];
    const values = [];
    let idx = 1;

    if (state) {
        if (!ALLOWED_BILLING_STATES.includes(state)) {
            // Некоректний фільтр → порожній резалт без запиту до БД.
            return { rows: [], total: 0, limit, offset };
        }
        where.push(`billing_state = $${idx++}`);
        values.push(state);
    }
    if (search && typeof search === 'string' && search.trim()) {
        const pattern = `%${search.trim()}%`;
        where.push(`(slug ILIKE $${idx} OR display_name ILIKE $${idx})`);
        values.push(pattern);
        idx++;
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const totalRes = await query(
        `SELECT COUNT(*)::bigint AS total FROM tenants ${whereSql}`,
        values
    );
    const total = Number(totalRes.rows[0]?.total || 0);

    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
    const safeOffset = Math.max(0, Number(offset) || 0);

    const rowsRes = await query(
        `SELECT *
           FROM tenants
           ${whereSql}
          ORDER BY created_at DESC, id DESC
          LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, safeLimit, safeOffset]
    );

    return { rows: rowsRes.rows, total, limit: safeLimit, offset: safeOffset };
};

/**
 * Ставить тенанта у заданий Billing_State із записом у `admin_audit_log`.
 *
 * Нюанси:
 *   - `billing_state_entered_at` оновлюється разом зі станом — це якір
 *     для станової машини (Req 9.3, 9.5: 7 днів у grace, 365 у expired).
 *   - Перехід у `archived` додатково встановлює `archived_at = NOW()` та
 *     `data_retention_until = NOW() + INTERVAL '365 days'` (Req 9.7,
 *     13.3). Якщо `archived_at` вже був заповнений попередньою архівацією
 *     (наприклад, при повторному виклику), лишаємо його незмінним.
 *   - Перехід у не-archived стан (`active`|`grace`|`expired`) скидає
 *     `archived_at` і `data_retention_until` у `NULL`, щоб повернення з
 *     архіву не тягло за собою залишкове TTL.
 *   - Audit-запис — best-effort (`addAdminAudit` ловить свої помилки
 *     всередині), тож біллінг-перехід не ламається через логер.
 *
 * _Requirements: 9.7, 13.3, 13.6_
 *
 * @param {number|string} tenantId
 * @param {'active'|'grace'|'expired'|'archived'} state
 * @param {string|null} [reason]
 * @param {number|string|null} [actorTgId]
 * @returns {Promise<object>} Оновлений рядок тенанта.
 */
export const setBillingState = async (tenantId, state, reason = null, actorTgId = null) => {
    if (!ALLOWED_BILLING_STATES.includes(state)) {
        throw new Error('invalid_billing_state');
    }

    const client = await pool.connect();
    let row;
    let previousState = null;
    try {
        await client.query('BEGIN');
        const lockRes = await client.query(
            `SELECT id, slug, billing_state FROM tenants WHERE id = $1 FOR UPDATE`,
            [tenantId]
        );
        if (lockRes.rows.length === 0) {
            await client.query('ROLLBACK');
            throw new Error('tenant_not_found');
        }
        previousState = lockRes.rows[0].billing_state;
        const updateRes = await client.query(
            `UPDATE tenants
                SET billing_state = $2,
                    billing_state_entered_at = NOW(),
                    updated_at = NOW(),
                    archived_at = CASE
                        WHEN $2 = 'archived' AND archived_at IS NULL THEN NOW()
                        WHEN $2 <> 'archived' THEN NULL
                        ELSE archived_at
                    END,
                    data_retention_until = CASE
                        WHEN $2 = 'archived' AND data_retention_until IS NULL THEN NOW() + INTERVAL '365 days'
                        WHEN $2 <> 'archived' THEN NULL
                        ELSE data_retention_until
                    END
              WHERE id = $1
          RETURNING *`,
            [tenantId, state]
        );
        row = updateRes.rows[0];
        if (state === 'archived') {
            await client.query(
                `UPDATE tenant_slug_history
                    SET released_at = COALESCE(released_at, NOW()),
                        reason = COALESCE(reason, 'tenant_archived')
                  WHERE tenant_id = $1
                    AND slug = $2
                    AND released_at IS NULL`,
                [tenantId, row.slug]
            );
        } else if (previousState === 'archived') {
            await client.query(
                `INSERT INTO tenant_slug_history (tenant_id, slug, actor_tg_user_id, reason)
                 SELECT $1, $2, $3, 'billing_state_restored'
                 WHERE NOT EXISTS (
                    SELECT 1 FROM tenant_slug_history
                     WHERE tenant_id = $1 AND slug = $2 AND released_at IS NULL
                 )`,
                [tenantId, row.slug, actorTgId]
            );
        }
        await client.query('COMMIT');
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { }
        throw err;
    } finally {
        client.release();
    }

    // Best-effort admin audit. Імпорт «ліниво», щоб модуль tenants.js
    // міг бути використаний у контекстах без ensureAdminAuditTable
    // (наприклад, у unit-тестах для чистих валідаторів).
    try {
        const { addAdminAudit } = await import('./adminAudit.js');
        await addAdminAudit({
            actorId: actorTgId != null ? String(actorTgId) : null,
            actorRole: actorTgId != null ? 'creator' : 'system',
            action: 'tenant_billing_state_changed',
            entityType: 'tenant',
            entityId: String(row.id),
            meta: { state, reason: reason || null, slug: row.slug },
        });
    } catch (err) {
        // Audit-логер не має валити біллінг.
        console.error('[TENANTS] admin audit failed for billing state change:', err?.message || err);
    }

    return row;
};

// ---- billing state transitions -------------------------------------------
//
// Cron-керовані переходи Billing_State (task 10.x).
// Поточна ітерація (task 10.1) реалізує тільки `grace → expired` за
// елапс 7 днів без поповнення. Переходи `expired → archived` (task 10.2)
// та auto-release slug (task 10.3) додаються у наступних задачах, тож
// structure функції одразу передбачає розширюваність (масив transitions
// у результаті), але гілку expired→archived ми свідомо НЕ реалізуємо тут.
//
// Контракт функції:
//   - Викликається нічним cron `30 3 * * *` (design §Шар біллінгу).
//   - Обробляє всіх тенантів у `billing_state='grace'` з
//     `billing_state_entered_at <= NOW() - INTERVAL '7 days'`.
//   - Кожен перехід — окрема SQL-транзакція: UPDATE `tenants` +
//     INSERT `admin_audit_log` у тому самому `BEGIN ... COMMIT`,
//     що ЗАКРИВАЄ Property 30 (audit-ряд живе або вмирає разом зі
//     зміною).
//   - Ідемпотентність: повторний запуск того ж дня не робить повторних
//     переходів, бо після першого циклу тенант уже у `expired` і
//     `WHERE billing_state = 'grace'` більше не матчить. Повторний
//     виклик — no-op (design §Відновлення після збоїв cron §п.2).
//   - Per-tenant isolation: збій на одному тенанті не блокує решту —
//     ROLLBACK і запис у `errors`, cron продовжує далі.
//
// Requirements: 9.2, 9.3, 9.5 (Grace_Period 7 днів, перехід expired).
// Properties: 13 (станова машина), 30 (audit у тій самій транзакції).

const GRACE_PERIOD_DAYS = 7;
const EXPIRED_ARCHIVE_DAYS = 365;
const DATA_RETENTION_DAYS = 365;

/**
 * Pure decision function for the Billing_State machine.
 *
 * Maps `(state, daysInState, paid)` → next state without any I/O, so
 * property-based tests (Task 10.5) can drive the full transition
 * lattice without a database.
 *
 * States & invariants (Req 9.1–9.8):
 *   - `active` (`paid=true`): нормальний стан; «негативний баланс» веде у
 *     `grace` — сам цей перехід виконується у `runDailyDeduction` (task
 *     9.3), тому тут ми моделюємо лише `active → active` пряму гілку.
 *   - `grace`: якщо tenant поповнився (paid=true) — повертається в
 *     `active`. Інакше через `GRACE_PERIOD_DAYS` днів → `expired`.
 *   - `expired`: поповнення повертає в `active` (Req 9.8); інакше через
 *     `EXPIRED_ARCHIVE_DAYS` днів → `archived`.
 *   - `archived`: термінальний стан; жодне поповнення не повертає.
 *
 * Exported for consumption by `tests/.../p13-billing-state-machine.test.js`.
 */
export const TENANT_STATE_CONSTANTS = Object.freeze({
    GRACE_PERIOD_DAYS,
    EXPIRED_ARCHIVE_DAYS,
    DATA_RETENTION_DAYS,
});

export const decideBillingTransition = (state, daysInState, paid) => {
    if (!ALLOWED_BILLING_STATES.includes(state)) {
        return { next: state, reason: 'invalid_state' };
    }
    const d = Number.isFinite(daysInState) ? Math.max(0, Math.floor(daysInState)) : 0;
    const wasPaid = Boolean(paid);
    if (state === 'archived') return { next: 'archived', reason: 'terminal' };
    if (state === 'active') return { next: 'active', reason: 'stay' };
    if (state === 'grace') {
        if (wasPaid) return { next: 'active', reason: 'recovered_via_topup' };
        if (d >= GRACE_PERIOD_DAYS) return { next: 'expired', reason: 'grace_elapsed' };
        return { next: 'grace', reason: 'stay' };
    }
    if (state === 'expired') {
        if (wasPaid) return { next: 'active', reason: 'recovered_via_topup' };
        if (d >= EXPIRED_ARCHIVE_DAYS) return { next: 'archived', reason: 'archive_elapsed' };
        return { next: 'expired', reason: 'stay' };
    }
    return { next: state, reason: 'unknown' };
};

/**
 * Виконує батчеву обробку `grace → expired` для всіх тенантів, які
 * просиділи у `grace` не менше `GRACE_PERIOD_DAYS` (Req 9.3, 9.5).
 *
 * Алгоритм:
 *   1. `SELECT id FROM tenants WHERE billing_state='grace' AND
 *      billing_state_entered_at <= NOW() - INTERVAL '7 days'` —
 *      дешева фільтрація кандидатів поза транзакцією.
 *   2. Для кожного кандидата відкриваємо окрему транзакцію:
 *      a. `SELECT ... FOR UPDATE` з повторною перевіркою умови —
 *         захищає від гонки з паралельним `topup`, який міг
 *         повернути тенанта в `active` між п.1 і п.2;
 *      b. `UPDATE tenants SET billing_state='expired', ...`;
 *      c. `INSERT INTO admin_audit_log (...)` у тій самій транзакції —
 *         Property 30 вимагає атомарності (якщо audit падає, перехід
 *         теж відкочується).
 *      d. `COMMIT`.
 *   3. Помилки на одному тенанті не зупиняють батч — пишемо у `errors`.
 *
 * `billing_state_entered_at` скидається на `NOW()` при переході —
 * це опорна точка для task 10.2 (`expired → archived` через 365 днів).
 *
 * Audit-запис робиться прямим INSERT, а не через `addAdminAudit`, бо
 * той виконує auto-commit через модульний `query`: його INSERT жив би
 * *поза* нашою транзакцією, що зруйнувало б Property 30 (відкат
 * переходу залишив би audit-рядок-сироту).
 *
 * Дати у `meta` зберігаються як ISO-рядки: `JSON.stringify` не вміє
 * TIMESTAMPTZ, тож ми явно приводимо `billing_state_entered_at` до
 * ISO, щоб не втратити точність у audit-логі.
 *
 * @returns {Promise<{
 *   processed: number,
 *   transitions: Array<{tenant_id:number, slug:string, from:string, to:string}>,
 *   errors: Array<{tenant_id:number, error:string}>
 * }>}
 *
 * _Requirements: 9.2, 9.3, 9.5_
 */
export const runBillingStateTransitions = async () => {
    // Шаг 1. Дешева фільтрація кандидатів. Індекс `tenants_state_idx`
    // по `billing_state` робить цей SELECT O(|grace|), що невеликий
    // на будь-якому реальному обсязі.
    const candidatesRes = await query(
        `SELECT id, billing_state
           FROM tenants
          WHERE (
                    billing_state = 'grace'
                AND billing_state_entered_at <= NOW() - ($1 || ' days')::interval
                )
             OR (
                    billing_state = 'expired'
                AND billing_state_entered_at <= NOW() - ($2 || ' days')::interval
                )
          ORDER BY id ASC`,
        [String(GRACE_PERIOD_DAYS), String(EXPIRED_ARCHIVE_DAYS)]
    );

    const transitions = [];
    const errors = [];

    for (const candidate of candidatesRes.rows) {
        const tenantId = Number(candidate.id);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            if (candidate.billing_state === 'expired') {
                const lockRes = await client.query(
                    `SELECT id, slug, billing_state, billing_state_entered_at
                       FROM tenants
                      WHERE id = $1
                        AND billing_state = 'expired'
                        AND billing_state_entered_at <= NOW() - ($2 || ' days')::interval
                      FOR UPDATE`,
                    [tenantId, String(EXPIRED_ARCHIVE_DAYS)]
                );
                if (lockRes.rows.length === 0) {
                    await client.query('ROLLBACK');
                    continue;
                }
                const tenantRow = lockRes.rows[0];
                const expiredEnteredAt = tenantRow.billing_state_entered_at;

                await client.query(
                    `UPDATE tenants
                        SET billing_state = 'archived',
                            billing_state_entered_at = NOW(),
                            archived_at = COALESCE(archived_at, NOW()),
                            data_retention_until = COALESCE(data_retention_until, NOW() + ($2 || ' days')::interval),
                            updated_at = NOW()
                      WHERE id = $1`,
                    [tenantId, String(DATA_RETENTION_DAYS)]
                );

                await client.query(
                    `UPDATE tenant_slug_history
                        SET released_at = COALESCE(released_at, NOW())
                      WHERE tenant_id = $1
                        AND slug = $2
                        AND released_at IS NULL`,
                    [tenantId, tenantRow.slug]
                );

                await client.query(
                    `INSERT INTO admin_audit_log
                        (actor_id, actor_role, action, entity_type, entity_id, meta)
                     VALUES (NULL, 'system', 'tenant_billing_state_changed',
                             'tenant', $1, $2::jsonb)`,
                    [
                        String(tenantId),
                        JSON.stringify({
                            from: 'expired',
                            to: 'archived',
                            reason: 'expired_period_elapsed',
                            trigger: 'cron_run_billing_state_transitions',
                            slug: tenantRow.slug,
                            expired_archive_days: EXPIRED_ARCHIVE_DAYS,
                            data_retention_days: DATA_RETENTION_DAYS,
                            expired_entered_at: expiredEnteredAt
                                ? new Date(expiredEnteredAt).toISOString()
                                : null,
                        }),
                    ]
                );

                await client.query('COMMIT');
                transitions.push({
                    tenant_id: tenantId,
                    slug: tenantRow.slug,
                    from: 'expired',
                    to: 'archived',
                });
                continue;
            }

            // Крок 2a. Повторна перевірка всередині транзакції з FOR UPDATE.
            // Між SELECT'ом кандидатів і цим моментом тенант міг:
            //   - отримати `topup` і повернутися у `active` (Req 9.8);
            //   - бути вручну переведеним creator'ом через
            //     `setBillingState` (Req 13.6);
            //   - бути архівованим через інший код-шлях.
            // FOR UPDATE серіалізує цю гонку і гарантує, що ми діємо
            // на консистентному рядку.
            const lockRes = await client.query(
                `SELECT id, slug, billing_state, billing_state_entered_at
                   FROM tenants
                  WHERE id = $1
                    AND billing_state = 'grace'
                    AND billing_state_entered_at <= NOW() - ($2 || ' days')::interval
                  FOR UPDATE`,
                [tenantId, String(GRACE_PERIOD_DAYS)]
            );
            if (lockRes.rows.length === 0) {
                // Стан змінився між п.1 і п.2 — скіп, це норма.
                await client.query('ROLLBACK');
                continue;
            }
            const tenantRow = lockRes.rows[0];
            const graceEnteredAt = tenantRow.billing_state_entered_at;

            // Крок 2b. Сам перехід. `billing_state_entered_at = NOW()`
            // ставить якір для наступного переходу (task 10.2).
            await client.query(
                `UPDATE tenants
                    SET billing_state = 'expired',
                        billing_state_entered_at = NOW(),
                        updated_at = NOW()
                  WHERE id = $1`,
                [tenantId]
            );

            // Крок 2c. Audit-запис у тій самій транзакції (Property 30).
            // `actor_role = 'system'`, `actor_id = NULL` — cron не має
            // людського ініціатора. `action` збігається з маркером,
            // який пише `setBillingState` (ручні зміни creator'а),
            // щоб вибірка `WHERE action = 'tenant_billing_state_changed'`
            // у AdminAuditLog показувала всі зміни стану одноманітно;
            // ідентифікація джерела — через `meta.trigger` та
            // `actor_role`.
            await client.query(
                `INSERT INTO admin_audit_log
                    (actor_id, actor_role, action, entity_type, entity_id, meta)
                 VALUES (NULL, 'system', 'tenant_billing_state_changed',
                         'tenant', $1, $2::jsonb)`,
                [
                    String(tenantId),
                    JSON.stringify({
                        from: 'grace',
                        to: 'expired',
                        reason: 'grace_period_elapsed',
                        trigger: 'cron_run_billing_state_transitions',
                        slug: tenantRow.slug,
                        grace_period_days: GRACE_PERIOD_DAYS,
                        grace_entered_at: graceEnteredAt
                            ? new Date(graceEnteredAt).toISOString()
                            : null,
                    }),
                ]
            );

            await client.query('COMMIT');
            transitions.push({
                tenant_id: tenantId,
                slug: tenantRow.slug,
                from: 'grace',
                to: 'expired',
            });
        } catch (err) {
            try { await client.query('ROLLBACK'); } catch { /* ignore secondary error */ }
            console.error(
                `[TENANTS] runBillingStateTransitions: tenant ${tenantId} transition failed:`,
                err?.message || err
            );
            errors.push({
                tenant_id: tenantId,
                error: err?.message || String(err),
            });
        } finally {
            client.release();
        }
    }

    return {
        processed: candidatesRes.rows.length,
        transitions,
        errors,
    };
};

// ---- tier escalation (task 11.1) -----------------------------------------
//
// Requirement 18: автоматична надбавка до денного списання, коли тенант
// тримає > `tier_escalation_threshold` об'єктів у «живих» статусах.
// Застосовується з **hysteresis**, щоб тимчасове падіння обсягу (наприклад,
// масова зміна статусів на `draft` і назад) не знімало надбавку миттєво.
//
// Протокол зберігається у двох полях `tenants`:
//   - `tier_surcharge_active BOOLEAN` — чи додавати надбавку у наступному
//     денному циклі;
//   - `tier_days_below_threshold INTEGER` — лічильник послідовних днів
//     під порогом, поки надбавка ще активна.
//
// На кожен виклик (задумано як частина daily cron — див. task 11.2):
//   1. Підрахунок поточного count'а `crm_properties` у статусах
//      `{draft, active, reserved}` саме цього тенанта (Req 18.2).
//   2. Читання платформенного налаштування `tier_escalation_threshold`
//      (Req 18.1; за замовчуванням 10 000 — seed у
//      `tenantPlatformSettings.js`).
//   3. Рішення (див. design.md §"Шар біллінгу" / Property 19, 20):
//        - count > threshold
//              → `tier_surcharge_active := true`
//              → `tier_days_below_threshold := 0`
//        - count <= threshold, `tier_surcharge_active = false`
//              → лічильник лишається 0 (немає чого рахувати) —
//                Req 18 стосується лише зняття вже активної надбавки.
//        - count <= threshold, `tier_surcharge_active = true`
//              → `tier_days_below_threshold += 1`;
//                якщо `>= 7` → `tier_surcharge_active := false`,
//                `tier_days_below_threshold := 0` (Req 18.4).
//
// Якщо стан змінився (toggle `tier_surcharge_active`) — робимо
// best-effort запис у `admin_audit_log` з `actor_role='system'`, щоб
// creator міг аудитувати автоматичні ескалації (Req 13.6, 18.3, 18.4).
//
// **Nota bene** — ця функція **не** дивиться на стан опції
// `core_crm_base`: Req 18.6 каже, що навіть при вимкненому `core_crm_base`
// «лічильник зберігається». Рішення «чи додавати надбавку до списання»
// приймається у шарі біллінгу (task 11.2 → інтеграція у `runDailyDeduction`).
// Тут ми працюємо виключно зі станом hysteresis.
//
// Функція **не** виконується у транзакції: оновлення одного рядка
// `tenants` атомарне, а audit-запис — best-effort і не повинен
// впливати на кінцевий стан біллінгу.
//
// _Requirements: 18.2, 18.3, 18.4, 18.6_
//
// @param {number|string} tenantId
// @returns {Promise<{
//     tenant_id: number,
//     property_count: number,
//     threshold: number,
//     tier_surcharge_active: boolean,
//     tier_days_below_threshold: number,
//     previous: {
//         tier_surcharge_active: boolean,
//         tier_days_below_threshold: number
//     },
//     changed: boolean
// }>}
//
// Повертає новий стан hysteresis (а також попередній + прапорець `changed`),
// щоб виклик-сторона у `runDailyDeduction` (task 11.2) могла ухвалити
// рішення: додавати надбавку у цьому циклі чи ні.
//
// Кидає `Error('tenant_not_found')` якщо рядка `tenants` немає.

const TIER_HYSTERESIS_DAYS = 7;
const DEFAULT_TIER_THRESHOLD = 10000;

export const TIER_CONSTANTS = Object.freeze({
    TIER_HYSTERESIS_DAYS,
    DEFAULT_TIER_THRESHOLD,
});

/**
 * Pure hysteresis step — виокремлений із `evaluateTierState` для
 * безпечного property/unit-тестування без БД. Приймає поточний стан
 * (`prevActive`, `prevDays`) і свіжий `{count, threshold}`, повертає
 * новий стан. Три гілки повторюють коментар нижче у
 * `evaluateTierState` — тут вони ізольовані, щоб task 11.4 (property
 * test на Property 19) міг прогнати її на генерованих послідовностях
 * без mock'ів Postgres.
 *
 * _Requirements: 18.2, 18.4_
 *
 * @param {{ count: number, threshold: number, prevActive: boolean, prevDays: number }} input
 * @returns {{ active: boolean, days: number }}
 */
export const computeNextTierState = ({ count, threshold, prevActive, prevDays }) => {
    if (count > threshold) {
        return { active: true, days: 0 };
    }
    if (prevActive) {
        const nextDays = prevDays + 1;
        if (nextDays >= TIER_HYSTERESIS_DAYS) {
            return { active: false, days: 0 };
        }
        return { active: true, days: nextDays };
    }
    // Під порогом і надбавка не активна — інваріант `days=0`. Значення
    // нормалізуємо до 0 на випадок, якщо попередній цикл завершився
    // аварійно і залишив `days>0` при `active=false`.
    return { active: false, days: 0 };
};

/**
 * Читає `tier_escalation_threshold` з `tenant_platform_settings`; повертає
 * `DEFAULT_TIER_THRESHOLD` якщо значення відсутнє або неконсистентне,
 * щоб tier-логіка не ламалася на dev-інсталяціях без seed'у.
 *
 * Intentionally стискаємо помилку на рівні DB — відсутність ключа не є
 * бізнес-помилкою тенанта; seed у `tenantPlatformSettings.js` це ключове
 * джерело істини у продакшені.
 */
const readTierThreshold = async () => {
    const res = await query(
        `SELECT value FROM tenant_platform_settings WHERE key = 'tier_escalation_threshold' LIMIT 1`
    );
    if (res.rows.length === 0) return DEFAULT_TIER_THRESHOLD;
    const n = Number(res.rows[0].value);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_TIER_THRESHOLD;
    // Приводимо до цілого — Req 18.1 і seed оперують цілими значеннями.
    return Math.floor(n);
};

export const evaluateTierState = async (tenantId) => {
    const tenantRes = await query(
        `SELECT id,
                slug,
                tier_surcharge_active,
                tier_days_below_threshold,
                tier_warning_sent_at,
                (tier_warning_sent_at <= NOW() - INTERVAL '24 hours') AS tier_warning_elapsed
           FROM tenants
          WHERE id = $1
          LIMIT 1`,
        [tenantId]
    );
    if (tenantRes.rows.length === 0) throw new Error('tenant_not_found');
    const tenantRow = tenantRes.rows[0];
    const previous = {
        tier_surcharge_active: Boolean(tenantRow.tier_surcharge_active),
        tier_days_below_threshold: Number(tenantRow.tier_days_below_threshold) || 0,
    };

    // Підрахунок "живих" об'єктів. Req 18.2 явно перераховує статуси
    // `{draft, active, reserved}` — інші (`sold`, `archived`) з підрахунку
    // виключаються. Використовуємо `COUNT(*)::bigint`, щоб pg повернув
    // рядок, який ми явно приводимо до Number — оберіг від мовчазного
    // переповнення JS Number на екзотично великих каталогах.
    const countRes = await query(
        `SELECT COUNT(*)::bigint AS c
           FROM crm_properties
          WHERE tenant_id = $1
            AND status IN ('draft','active','reserved')`,
        [tenantId]
    );
    const count = Number(countRes.rows[0]?.c || 0);

    const threshold = await readTierThreshold();

    // Делегуємо обчислення у pure-функцію, щоб і логіка, і її тести
    // були ізольовані від БД. Три гілки (Req 18.2/18.4, Property 19):
    //   (a) count > threshold → надбавка вмикається, лічильник = 0;
    //   (b) count <= threshold, надбавка активна → інкремент,
    //       при `>= 7` знімаємо;
    //   (c) count <= threshold, надбавка неактивна → no-op (лічильник 0).
    const next = computeNextTierState({
        count,
        threshold,
        prevActive: previous.tier_surcharge_active,
        prevDays: previous.tier_days_below_threshold,
    });
    let nextActive = next.active;
    let nextDays = next.days;
    let shouldNotifyTierWarning = false;

    if (count > threshold && !previous.tier_surcharge_active) {
        if (!tenantRow.tier_warning_sent_at) {
            nextActive = false;
            nextDays = 0;
            shouldNotifyTierWarning = true;
        } else if (tenantRow.tier_warning_elapsed !== true) {
            nextActive = false;
            nextDays = 0;
        }
    }

    const changed = nextActive !== previous.tier_surcharge_active
        || nextDays !== previous.tier_days_below_threshold;

    if (changed || shouldNotifyTierWarning) {
        await query(
            `UPDATE tenants
                SET tier_surcharge_active = $2,
                    tier_days_below_threshold = $3,
                    tier_warning_sent_at = CASE
                        WHEN $4::boolean THEN NOW()
                        ELSE tier_warning_sent_at
                    END,
                    updated_at = NOW()
              WHERE id = $1`,
            [tenantId, nextActive, nextDays, shouldNotifyTierWarning]
        );
    }

    if (shouldNotifyTierWarning) {
        try {
            const { notifyTenantOwner } = await import('./tenantNotifications.js');
            await notifyTenantOwner(tenantId, 'tier_warning', {
                propertyCount: count,
                threshold,
            });
        } catch (err) {
            console.error('[TENANTS] tenant tier warning notification failed:', err?.message || err);
        }
    }

    // Audit-запис — best-effort, виключно на зміну прапорця
    // `tier_surcharge_active` (включення/виключення надбавки). Щоденні
    // інкременти лічильника не пишемо у audit, щоб не замулювати журнал.
    if (nextActive !== previous.tier_surcharge_active) {
        try {
            const { addAdminAudit } = await import('./adminAudit.js');
            await addAdminAudit({
                actorId: null,
                actorRole: 'system',
                action: nextActive ? 'tenant_tier_surcharge_activated' : 'tenant_tier_surcharge_deactivated',
                entityType: 'tenant',
                entityId: String(tenantRow.id),
                meta: {
                    slug: tenantRow.slug,
                    property_count: count,
                    threshold,
                    previous_days_below_threshold: previous.tier_days_below_threshold,
                },
            });
        } catch (err) {
            console.error('[TENANTS] admin audit failed for tier state change:', err?.message || err);
        }
    }

    return {
        tenant_id: Number(tenantRow.id),
        property_count: count,
        threshold,
        tier_surcharge_active: nextActive,
        tier_days_below_threshold: nextDays,
        tier_warning_sent_at: shouldNotifyTierWarning
            ? new Date().toISOString()
            : (tenantRow.tier_warning_sent_at ? new Date(tenantRow.tier_warning_sent_at).toISOString() : null),
        tier_warning_sent: shouldNotifyTierWarning,
        previous,
        changed: changed || shouldNotifyTierWarning,
    };
};

