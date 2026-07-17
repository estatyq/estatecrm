import { query, pool } from './db.js';
import { evaluateTierState } from './tenants.js';
import { notifyTenantOwner } from './tenantNotifications.js';

/**
 * Tenant balance module — Phase 1 White-Label.
 *
 * Owns the money ledger `tenant_balance_ledger` — append-only record of every
 * balance-moving event for a tenant (top-ups, daily deductions, yearly prepay
 * credits, refunds, manual adjustments). The cached balance lives on
 * `tenants.tenant_balance_uah` and is updated in the same transaction as a
 * ledger insert (task 9.1). That invariant gives us Req 17.1's traceability
 * without sacrificing read-time speed.
 *
 * Scope of this file:
 *   - Task 1.3: schema bootstrap (`ensureBalanceTables`).
 *   - Task 9.1: `getBalance`, `topup`, `applyYearlyPrepay`, `listLedger` plus
 *     the helper `computeTenantMonthlyPriceUah` (shared with task 9.2).
 *   - Task 9.2 will add `previewDailyCost` / `runDailyDeduction`.
 *   - Task 10.2 will extend `topup` with automatic `grace → active` /
 *     `expired → active` transitions once `new_balance ≥ total_daily_cost`.
 *
 * See /.kiro/specs/realtor-white-label-crm/design.md → "Баланс-леджер" for DDL
 * and §221 for the public surface signatures.
 *
 * _Requirements: 17.1, 17.3, 17.6, 17.9, 17.10_
 */

let tablesReady = false;

// Canonical ledger reason codes, mirroring the CHECK constraint below.
// Exported so task 9.x services (and tests) reference a single source of
// truth instead of sprinkling string literals across the codebase.
//
// Note: `tier_surcharge` is *not* a standalone reason — it is a modifier
// folded into `daily_deduction*` rows via `details.tier_surcharge` JSONB.
// The design explicitly keeps the ledger reason axis orthogonal to the
// cost-composition axis so tier hysteresis logic (task 11) can be audited
// without bloating the CHECK list.
export const LEDGER_REASONS = Object.freeze([
    'topup',
    'topup_yearly',
    'daily_deduction',
    'daily_deduction_plan_pro',
    'daily_deduction_plan_ultra',
    'unpaid_remainder',
    'refund',
    'manual_adjustment',
]);

// ---- schema bootstrap ----------------------------------------------------

export const ensureBalanceTables = async () => {
    if (tablesReady) return;

    // ON DELETE RESTRICT (не CASCADE) — ledger зберігається навіть якщо у
    // майбутньому з'явиться hard-delete тенанта: фінансова історія
    // потрібна для бухгалтерії та розслідування спорів. Для штатної
    // архівації використовується `billing_state = 'archived'`, без видалення.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_balance_ledger (
            id BIGSERIAL PRIMARY KEY,
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
            reason TEXT NOT NULL
                CHECK (reason IN (
                    'topup',
                    'topup_yearly',
                    'daily_deduction',
                    'daily_deduction_plan_pro',
                    'daily_deduction_plan_ultra',
                    'unpaid_remainder',
                    'refund',
                    'manual_adjustment'
                )),
            amount_uah NUMERIC(12,2) NOT NULL,
            balance_after NUMERIC(12,2) NOT NULL,
            details JSONB NOT NULL DEFAULT '{}'::jsonb,
            actor_tg_user_id BIGINT,
            reference TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);

    // Регулярний індекс для сторінки ledger у кабінеті тенанта
    // (`GET /api/tenant/balance/ledger`, task 9.4) — сортування DESC за
    // `created_at` збігається з порядком, у якому UI віддає записи.
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_balance_ledger_tenant_created_idx
            ON tenant_balance_ledger(tenant_id, created_at DESC);
    `);

    // Фільтрація за причиною (адмін-аудит, звіти) — окрема B-Tree.
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_balance_ledger_reason_idx
            ON tenant_balance_ledger(reason);
    `);

    // Ідемпотентність щоденного списання (Requirement 17.6):
    // cron у task 9.2 використовує `reference = 'YYYY-MM-DD'` як ключ доби.
    // Частковий UNIQUE лише для reason'ів сім'ї `daily_deduction*`
    // (`daily_deduction`, `daily_deduction_plan_pro`,
    // `daily_deduction_plan_ultra`) дозволяє `topup`-ам ділити той самий
    // `reference` (наприклад invoice_id) без колізій, водночас гарантуючи,
    // що подвійний запуск cron-а одного дня не продублює списання —
    // INSERT ... ON CONFLICT DO NOTHING дасть noop.
    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS tenant_balance_ledger_daily_uidx
            ON tenant_balance_ledger(tenant_id, reference)
            WHERE reason LIKE 'daily_deduction%';
    `);
    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS tenant_balance_ledger_topup_uidx
            ON tenant_balance_ledger(tenant_id, reason, reference)
            WHERE reason IN ('topup','topup_yearly') AND reference IS NOT NULL;
    `);

    tablesReady = true;
};

// ---- service surface -----------------------------------------------------
// Task 9.2 додає `previewDailyCost` (UI-превʼю) і `runDailyDeduction`
// (ідемпотентне щоденне списання з `reference = YYYY-MM-DD` і перехід у
// `grace`, коли балансу не вистачає).
//
// Task 10.2 інтегрує у `topup` автоматичний `grace → active` /
// `expired → active` після того, як `new_balance ≥ total_daily_cost`.

// Кеш наявності колонки `tenants.tier_surcharge_active`. `null` — ще не
// перевіряли; `true`/`false` — відомий стан. Дозволяє `previewDailyCost`
// працювати на старих dev-БД, де `tenants` таблиця ще не отримала
// tier-колонок (вони додаються лише у `ensureTenantsTables` для нових
// інсталяцій; Phase 1 запускався без них). Перша зустріч з SQL error
// `42703` (column does not exist) переводить кеш у `false`, подальші
// виклики пропускають tier-колонку без спроби.
let tierSurchargeColumnAvailable = null;

// Injectable `query` шлюз — у продакшні `runQuery === query` з `./db.js`,
// у тестах юніт-тест може підставити детермінований стаб через
// `__setQueryForTests`, оминаючи необхідність monkey-patching ESM
// namespace-об'єкта (яка не підтримується у Node ≥ 20 — namespace
// expors read-only). Це єдиний Test hook у цьому модулі.
let runQuery = query;

/**
 * Test-only hook: підміняє реалізацію `query`, яку використовує
 * `previewDailyCost` для читання з БД. Передача `null` повертає
 * оригінальну `query` з `./db.js`. У продакшн-коді викликатися не має.
 *
 * @param {((text: string, params?: any[]) => Promise<{rows: any[]}>) | null} fn
 * @returns {void}
 */
export const __setQueryForTests = (fn) => {
    runQuery = (typeof fn === 'function') ? fn : query;
};

/**
 * Test-only hook: скидає кеш `tierSurchargeColumnAvailable` між тестами,
 * щоб перевіряти і "колонка існує", і "колонки немає" гілки у межах
 * одного процесу. У продакшн-коді викликатися не має.
 *
 * @returns {void}
 */
export const __resetTierColumnCacheForTests = () => {
    tierSurchargeColumnAvailable = null;
};

// Зчитує plan і tier_surcharge_active одним запитом; якщо колонки
// `tier_surcharge_active` у БД немає (42703), повторює запит без неї і
// трактує значення як `false`. Повертає `null`, якщо рядок тенанта не
// знайдено.
const fetchTenantPlanAndTier = async (tenantId) => {
    if (tierSurchargeColumnAvailable === false) {
        const res = await runQuery(
            `SELECT plan FROM tenants WHERE id = $1 LIMIT 1`,
            [tenantId]
        );
        if (res.rows.length === 0) return null;
        return { plan: res.rows[0].plan, tier_surcharge_active: false };
    }
    try {
        const res = await runQuery(
            `SELECT plan, tier_surcharge_active
               FROM tenants
              WHERE id = $1
              LIMIT 1`,
            [tenantId]
        );
        tierSurchargeColumnAvailable = true;
        if (res.rows.length === 0) return null;
        return res.rows[0];
    } catch (err) {
        if (err && err.code === '42703') {
            tierSurchargeColumnAvailable = false;
            const res = await runQuery(
                `SELECT plan FROM tenants WHERE id = $1 LIMIT 1`,
                [tenantId]
            );
            if (res.rows.length === 0) return null;
            return { plan: res.rows[0].plan, tier_surcharge_active: false };
        }
        throw err;
    }
};

// Читає числове значення з `tenant_platform_settings.value` (JSONB).
// Якщо ключа немає або значення невалідне — повертає `fallback`
// (у випадку `null` fallback — кидає помилку з полем `.key` для
// прозорої діагностики).
const readPlatformSettingNumber = async (key, fallback = null) => {
    const res = await runQuery(
        `SELECT value FROM tenant_platform_settings WHERE key = $1 LIMIT 1`,
        [key]
    );
    if (res.rows.length === 0) {
        if (fallback !== null) return fallback;
        const err = new Error('platform_setting_missing');
        err.key = key;
        throw err;
    }
    const n = Number(res.rows[0].value);
    if (!Number.isFinite(n) || n < 0) {
        if (fallback !== null) return fallback;
        const err = new Error('platform_setting_invalid');
        err.key = key;
        throw err;
    }
    return n;
};

/**
 * Повертає прогноз щоденної вартості тенанта для UI-превʼю (Req 17.11):
 * скільки грн буде списано у наступному денному циклі при поточному
 * наборі увімкнених опцій / пакетному плані / tier-стані.
 *
 * Логіка узгоджена з `runDailyDeduction` (task 9.3) так, щоб превʼю
 * ніколи не розходилось з фактичним списанням:
 *
 *   - `plan = 'pro' | 'ultra'` → базова вартість = `ROUND(plan_monthly / 30, 2)`
 *     з `tenant_platform_settings` (`plan_pro_monthly_uah` /
 *     `plan_ultra_monthly_uah`); пакет уважається таким, що увімкнув
 *     `core_crm_base` (Req 21.1).
 *   - `plan = 'custom'` → сума **pre-rounded** `daily_price_uah` по
 *     увімкнених опціях тенанта (Req 17.2, Property 15). Це важливо:
 *     `Σ round(m/30)` не дорівнює `round(Σ m / 30)` у загальному
 *     випадку, тому превʼю використовує саме per-option суму, якою
 *     оперує cron денного списання.
 *
 * Tier-надбавка (Req 18.2) додається окремо:
 *   - `tier_surcharge_active = TRUE` → монтуємо
 *     `tier_escalation_monthly_surcharge_uah / 30` до `daily`;
 *   - Req 18.6 — якщо `core_crm_base` вимкнена, надбавка **не**
 *     нараховується, але прапорець `tier.active` у відповіді лишається
 *     `true` (щоб UI показав користувачу, що поріг обсягу перетнуто),
 *     а `tier.applied = false` окремо сигналізує, що поточне списання
 *     надбавки не включає.
 *
 * Захист від застарілої БД: якщо колонки `tenants.tier_surcharge_active`
 * ще немає (стара dev-інсталяція без `ALTER TABLE`), функція ловить
 * `42703` і вважає `tier_surcharge_active = false`, щоб превʼю
 * лишалось робочим. `ensureTenantsTables` для нових БД створює колонку
 * з дефолтом `FALSE`, тож на проді ця гілка не спрацьовує.
 *
 * Значення у відповіді — `Number` у гривнях з точністю до копійки.
 * Превʼю **не пише** у ledger і не торкається балансу — чистий read.
 *
 * @param {number|string} tenantId
 * @returns {Promise<{
 *   daily: number,
 *   components: {
 *     options: { monthly_uah: number, daily_uah: number, enabled: string[] },
 *     tier:    { active: boolean, applied: boolean, monthly_uah: number, daily_uah: number },
 *     plan:    { code: 'custom'|'pro'|'ultra' }
 *   }
 * }>}
 * @throws {Error} 'tenant_not_found' — тенанта за `id` не існує.
 * @throws {Error} 'plan_price_not_configured' / 'plan_price_invalid' — для
 *         `plan ∈ {pro, ultra}`, якщо відповідне налаштування відсутнє
 *         або невалідне (дзеркалить контракт `computeTenantMonthlyPriceUah`).
 *
 * _Requirements: 17.6, 17.11_
 */
export const previewDailyCost = async (tenantId) => {
    const tenantRow = await fetchTenantPlanAndTier(tenantId);
    if (!tenantRow) throw new Error('tenant_not_found');
    const { plan } = tenantRow;
    const tierActive = tenantRow.tier_surcharge_active === true;

    let optionsMonthlyUah = 0;
    let optionsDailyUah = 0;
    const enabledCodes = [];
    let coreEnabled = false;

    if (plan === 'pro' || plan === 'ultra') {
        // Пакетний тариф — одне фіксоване списання замість per-option
        // суми. Тут же для UI лишаємо `enabled = []`, щоб фронт не плутав
        // пакет з кастомним набором (плани представлені `plan.code`).
        const key = plan === 'pro' ? 'plan_pro_monthly_uah' : 'plan_ultra_monthly_uah';
        const settingRes = await runQuery(
            `SELECT value FROM tenant_platform_settings WHERE key = $1 LIMIT 1`,
            [key]
        );
        if (settingRes.rows.length === 0) {
            const err = new Error('plan_price_not_configured');
            err.key = key;
            throw err;
        }
        const monthly = Number(settingRes.rows[0].value);
        if (!Number.isFinite(monthly) || monthly < 0) {
            throw new Error('plan_price_invalid');
        }
        optionsMonthlyUah = roundCents(monthly);
        optionsDailyUah = roundCents(monthly / 30);
        // Req 21.1 — Pro/Ultra автоматично вмикають усі базові опції,
        // включно з `core_crm_base`; отже, tier-надбавка (якщо активна)
        // нараховується незалежно від стану `tenant_options_state`.
        coreEnabled = true;
    } else {
        // Custom — сума daily по увімкнених опціях, узгоджена з
        // per-option dailyми в каталозі (Property 15).
        const sumRes = await runQuery(
            `SELECT c.code,
                    c.monthly_price_uah,
                    c.daily_price_uah
               FROM tenant_options_state s
               JOIN tenant_options_catalog c ON c.code = s.option_code
              WHERE s.tenant_id = $1 AND s.enabled = TRUE
              ORDER BY c.sort_order ASC, c.code ASC`,
            [tenantId]
        );
        let sumMonthly = 0;
        let sumDaily = 0;
        for (const row of sumRes.rows) {
            sumMonthly += Number(row.monthly_price_uah);
            sumDaily += Number(row.daily_price_uah);
            enabledCodes.push(row.code);
            if (row.code === 'core_crm_base') coreEnabled = true;
        }
        optionsMonthlyUah = roundCents(sumMonthly);
        optionsDailyUah = roundCents(sumDaily);
    }

    // Tier-надбавка — читається з платформенного налаштування із
    // дефолтом 300 грн/міс (Req 18.1). `applied = false` при вимкненій
    // `core_crm_base` (Req 18.6) — UI отримує явний сигнал.
    let tierMonthlyUah = 0;
    let tierDailyUah = 0;
    let tierApplied = false;
    if (tierActive) {
        const monthly = await readPlatformSettingNumber(
            'tier_escalation_monthly_surcharge_uah',
            300
        );
        tierMonthlyUah = roundCents(monthly);
        tierApplied = coreEnabled;
        tierDailyUah = tierApplied ? roundCents(monthly / 30) : 0;
    }

    const daily = roundCents(optionsDailyUah + tierDailyUah);

    return {
        daily,
        components: {
            options: {
                monthly_uah: optionsMonthlyUah,
                daily_uah: optionsDailyUah,
                enabled: enabledCodes,
            },
            tier: {
                active: tierActive,
                applied: tierApplied,
                monthly_uah: tierMonthlyUah,
                daily_uah: tierDailyUah,
            },
            plan: {
                code: plan,
            },
        },
    };
};

/**
 * Повертає поточну сукупну місячну вартість тенанта у гривнях.
 *
 * Логіка дзеркалить розділ «Billing cycle» дизайну (design.md §114):
 *   - `plan = 'pro'`   → `plan_pro_monthly_uah` з `tenant_platform_settings`
 *   - `plan = 'ultra'` → `plan_ultra_monthly_uah`
 *   - `plan = 'custom'` → сума `monthly_price_uah` по увімкнених опціях
 *     тенанта (`tenant_options_state.enabled = TRUE`).
 *
 * tier-надбавка сюди **не** входить — у денному циклі вона додається
 * окремо (task 9.2 / 11), бо річна знижка задизайнена проти «чистого»
 * тарифу, а не проти динамічної ескалації обсягу об'єктів.
 *
 * Експортовано, щоб task 9.2 (`previewDailyCost`) і task 12.1
 * (`setTenantPlan`) могли переконфігурувати ту саму основу без дублювання
 * SQL. Повертає `0` для тенантів без жодної увімкненої опції у custom-плані —
 * інтерпретацію (кидати помилку чи повертати 0 на рівні біллінгу) ми
 * лишаємо викличному коду.
 *
 * @param {number|string} tenantId
 * @returns {Promise<number>} місячна вартість у гривнях, round до копійки
 * @throws {Error} 'tenant_not_found' якщо рядка `tenants` немає.
 */
export const computeTenantMonthlyPriceUah = async (tenantId) => {
    const tenantRes = await query(
        `SELECT plan FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId]
    );
    if (tenantRes.rows.length === 0) throw new Error('tenant_not_found');
    const plan = tenantRes.rows[0].plan;

    if (plan === 'pro' || plan === 'ultra') {
        const key = plan === 'pro' ? 'plan_pro_monthly_uah' : 'plan_ultra_monthly_uah';
        const settingRes = await query(
            `SELECT value FROM tenant_platform_settings WHERE key = $1 LIMIT 1`,
            [key]
        );
        if (settingRes.rows.length === 0) {
            const err = new Error('plan_price_not_configured');
            err.key = key;
            throw err;
        }
        const value = Number(settingRes.rows[0].value);
        if (!Number.isFinite(value) || value < 0) {
            throw new Error('plan_price_invalid');
        }
        return roundCents(value);
    }

    // custom: сума monthly_price_uah по увімкнених опціях
    const sumRes = await query(
        `SELECT COALESCE(SUM(c.monthly_price_uah), 0)::numeric AS total
           FROM tenant_options_state s
           JOIN tenant_options_catalog c ON c.code = s.option_code
          WHERE s.tenant_id = $1 AND s.enabled = TRUE`,
        [tenantId]
    );
    return roundCents(Number(sumRes.rows[0].total));
};

// Інтегровано внутрішнє читання налаштування yearly_prepay_discount_percent —
// це дозволяє `applyYearlyPrepay` мати сигнатуру з дизайну `(tenantId, paidAmount)`,
// замість того, щоб вимагати від Monobank-callback обчислювати знижку самостійно.
const getYearlyPrepayDiscountPercent = async () => {
    const res = await query(
        `SELECT value FROM tenant_platform_settings WHERE key = 'yearly_prepay_discount_percent' LIMIT 1`
    );
    if (res.rows.length === 0) return 0;
    const n = Number(res.rows[0].value);
    if (!Number.isFinite(n) || n < 0 || n >= 100) return 0;
    return n;
};

const isUniqueViolation = (err) => err && err.code === '23505';

// `details` у ledger-і — це JSONB; зберігаємо рядок (серіалізація тут) для
// простоти прив'язки до `$N::jsonb` у `INSERT`. Null/undefined → пустий обʼєкт.
const serializeDetails = (details) => {
    if (details === null || details === undefined) return '{}';
    if (typeof details === 'string') return details;
    return JSON.stringify(details);
};

// Валідуємо що значення є додатним скінченним числом з точністю до 2 знаків.
// Для вхідних сум у гривнях — решта обмежень (мінімальне поповнення,
// перевірка ліміту Monobank тощо) — справа вищих шарів (`payments.js`).
const assertPositiveAmount = (amount, fieldName) => {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) {
        const err = new Error('invalid_amount');
        err.field = fieldName;
        throw err;
    }
    return n;
};

const roundCents = (n) => Math.round(Number(n) * 100) / 100;

/**
 * Pure yearly-prepay calculator (Task 9.9 / Property 16).
 *
 * Розрахунок threshold/credited залежить лише від `(monthly, discount, paid)`,
 * не від I/O. Виокремлено з `applyYearlyPrepay` як testable core, щоб
 * property-test міг проганяти його без mock'ів Postgres.
 *
 * Інваріанти (Req 17.10):
 *   • `qualifies = paid >= monthly * 12 * (1 - discount/100) AND monthly > 0 AND discount > 0`
 *   • `qualifies` → `credited = paid / (1 - discount/100)` (відкриває знижку як додатковий баланс)
 *   • `!qualifies` → `credited = paid` (звичайний topup)
 *   • `qualifies` → `reason = 'topup_yearly'`, інакше `'topup'`
 *   • Усі грошові значення округлені до копійок.
 *
 * @param {{ monthly: number, discount: number, paid: number }} input
 * @returns {{ qualifies: boolean, credited: number, threshold: number, reason: 'topup'|'topup_yearly' }}
 */
export const computeYearlyPrepay = ({ monthly, discount, paid }) => {
    const m = Math.max(0, Number(monthly) || 0);
    const d = Math.max(0, Math.min(100, Number(discount) || 0));
    const p = Math.max(0, Number(paid) || 0);
    const discountMultiplier = 1 - d / 100;
    const threshold = roundCents(m * 12 * discountMultiplier);
    const qualifies = p >= threshold && m > 0 && d > 0;
    const credited = qualifies
        ? roundCents(p / discountMultiplier)
        : roundCents(p);
    return {
        qualifies,
        credited,
        threshold,
        reason: qualifies ? 'topup_yearly' : 'topup',
    };
};

// Постгрес віддає NUMERIC як рядок (зберігає точність), тож нормалізуємо у
// Number для зовнішнього API — це безпечно для сум у межах NUMERIC(12,2):
// 9_999_999_999.99 < Number.MAX_SAFE_INTEGER/100.
const numericToNumber = (v) => (v === null || v === undefined ? null : Number(v));

const dailyReasonForPlan = (plan) => {
    if (plan === 'pro') return 'daily_deduction_plan_pro';
    if (plan === 'ultra') return 'daily_deduction_plan_ultra';
    return 'daily_deduction';
};

const normalizeReferenceDate = (value = new Date()) => {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) throw new Error('invalid_reference_date');
    return d.toISOString().slice(0, 10);
};

/**
 * Повертає поточний кешований баланс тенанта.
 *
 * Читає `tenants.tenant_balance_uah` — інваріант Property 14 гарантує, що
 * це значення дорівнює сумі `amount_uah` по всіх рядках
 * `tenant_balance_ledger` цього тенанта (поза межами активної транзакції).
 *
 * Не робить join з ledger-ом навмисне: для UI-віджету балансу (Req 17.11)
 * важлива швидкість, а для аудиту завжди є `listLedger`.
 *
 * @param {number|string} tenantId
 * @returns {Promise<{ balance_uah: number } | null>} `null` якщо тенант відсутній.
 *
 * _Requirements: 17.1_
 */
export const getBalance = async (tenantId) => {
    const res = await query(
        `SELECT tenant_balance_uah FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId]
    );
    if (res.rows.length === 0) return null;
    return { balance_uah: numericToNumber(res.rows[0].tenant_balance_uah) };
};

/**
 * Атомарно поповнює (або коригує) баланс тенанта.
 *
 * Пише рядок у `tenant_balance_ledger` і оновлює `tenants.tenant_balance_uah`
 * у межах однієї транзакції — це реалізація інваріанту Property 14
 * (ledger-сума ≡ cached balance).
 *
 * Ідемпотентність: для `reason ∈ {daily_deduction*}` та заданого
 * `reference` (дата у форматі `YYYY-MM-DD`) унікальний частковий індекс
 * `tenant_balance_ledger_daily_uidx` гарантує, що повторний виклик
 * у ту саму добу — noop, і ми повертаємо вже наявний рядок (Property 14.4).
 * Для `topup` / `topup_yearly` / `refund` / `manual_adjustment` `reference`
 * не є ключем ідемпотентності на рівні БД — дублікати не блокуються.
 *
 * Автоматичний `grace → active` перехід реалізується у task 10.2 і сюди
 * лише додається — поточна імплементація лишає `billing_state` незмінним.
 *
 * @param {number|string} tenantId
 * @param {number} amountUah Додатна сума у гривнях (для списань використовуйте від'ємні
 *   значення через окремий шлях у task 9.2; ця функція — лише для кредитів).
 * @param {string} [reason='topup'] Один з `LEDGER_REASONS`.
 * @param {string|null} [reference=null] Ідемпотентний ключ (Monobank `invoice_id`
 *   для поповнень, `YYYY-MM-DD` для denne списань).
 * @param {object} [details={}] Додаткова JSONB-інформація (плани, знижки, tier).
 * @returns {Promise<{ balance_uah: number, ledger_id: number, idempotent: boolean }>}
 *   `idempotent = true` якщо це повторний щоденний виклик і рядок уже існував.
 *
 * _Requirements: 17.1, 17.9_
 */
export const topup = async (tenantId, amountUah, reason = 'topup', reference = null, details = {}) => {
    const amount = assertPositiveAmount(amountUah, 'amountUah');
    if (!LEDGER_REASONS.includes(reason)) {
        throw new Error('invalid_reason');
    }
    const isDailyReason = reason.startsWith('daily_deduction');
    const isIdempotentTopup = (reason === 'topup' || reason === 'topup_yearly') && reference;
    const detailsJson = serializeDetails(details);
    let recoveryDailyCost = null;
    if (!isDailyReason) {
        try {
            const preview = await previewDailyCost(tenantId);
            recoveryDailyCost = Number(preview.daily);
        } catch {
            recoveryDailyCost = null;
        }
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Row-level lock + update у одному виразі. `RETURNING` дає нам новий
        // баланс без окремого `SELECT ... FOR UPDATE`.
        const updRes = await client.query(
            `UPDATE tenants
                SET tenant_balance_uah = tenant_balance_uah + $1,
                    updated_at = NOW()
              WHERE id = $2
              RETURNING tenant_balance_uah, billing_state, slug`,
            [amount, tenantId]
        );
        if (updRes.rows.length === 0) {
            await client.query('ROLLBACK');
            throw new Error('tenant_not_found');
        }
        const newBalance = numericToNumber(updRes.rows[0].tenant_balance_uah);
        const previousBillingState = updRes.rows[0].billing_state;
        const recovered = (
            (previousBillingState === 'grace' || previousBillingState === 'expired')
            && recoveryDailyCost !== null
            && Number.isFinite(recoveryDailyCost)
            && newBalance >= recoveryDailyCost
        );

        // Для `daily_deduction*` використовуємо `ON CONFLICT DO NOTHING` на
        // унікальному частковому індексі — повторний запуск cron у ту саму
        // добу поверне порожній набір, і ми витягнемо наявний рядок. Для
        // інших reason-ів індекс не активний, тож шлях — звичайний INSERT.
        let ledgerRow;
        let idempotent = false;
        if ((isDailyReason && reference) || isIdempotentTopup) {
            const insRes = await client.query(
                `INSERT INTO tenant_balance_ledger
                     (tenant_id, reason, amount_uah, balance_after, details, reference)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6)
                 ON CONFLICT DO NOTHING
                 RETURNING *`,
                [tenantId, reason, amount, newBalance, detailsJson, reference]
            );
            if (insRes.rows.length === 0) {
                // Конфлікт — рядок уже існує, відкочуємо поповнення балансу
                // (ми його додали оптимістично вище) і повертаємо існуючий.
                await client.query('ROLLBACK');
                const existingWhere = isIdempotentTopup
                    ? `tenant_id = $1 AND reference = $2 AND reason = $3`
                    : `tenant_id = $1 AND reference = $2 AND reason LIKE 'daily_deduction%'`;
                const existingParams = isIdempotentTopup
                    ? [tenantId, reference, reason]
                    : [tenantId, reference];
                const existing = await query(
                    `SELECT * FROM tenant_balance_ledger
                      WHERE ${existingWhere}
                      LIMIT 1`,
                    existingParams
                );
                if (existing.rows.length === 0) {
                    // Неможлива гілка: індекс сказав конфлікт, але рядка немає.
                    throw new Error('ledger_conflict_not_found');
                }
                return {
                    balance_uah: numericToNumber(existing.rows[0].balance_after),
                    ledger_id: Number(existing.rows[0].id),
                    idempotent: true,
                };
            }
            ledgerRow = insRes.rows[0];
            idempotent = false;
        } else {
            try {
                const insRes = await client.query(
                    `INSERT INTO tenant_balance_ledger
                         (tenant_id, reason, amount_uah, balance_after, details, reference)
                     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
                     RETURNING *`,
                    [tenantId, reason, amount, newBalance, detailsJson, reference]
                );
                ledgerRow = insRes.rows[0];
            } catch (err) {
                // `topup`/`topup_yearly` не повинні зачіпати частковий
                // UNIQUE-індекс (WHERE reason LIKE 'daily_deduction%'), але
                // на випадок майбутніх змін схеми — відкочуємо з прозорою
                // помилкою замість оголеного 23505.
                if (isUniqueViolation(err)) {
                    await client.query('ROLLBACK');
                    throw new Error('ledger_unique_violation');
                }
                throw err;
            }
        }

        if (recovered) {
            await client.query(
                `UPDATE tenants
                    SET billing_state = 'active',
                        billing_state_entered_at = NOW(),
                        updated_at = NOW()
                  WHERE id = $1`,
                [tenantId]
            );
        }

        await client.query('COMMIT');
        return {
            balance_uah: newBalance,
            ledger_id: Number(ledgerRow.id),
            idempotent,
            recovered,
        };
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { }
        throw err;
    } finally {
        client.release();
    }
};

export const runDailyDeduction = async (options = {}) => {
    const reference = normalizeReferenceDate(options.referenceDate || new Date());
    const tenantIds = Array.isArray(options.tenantIds)
        ? options.tenantIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
        : null;
    const params = [];
    let tenantFilter = `billing_state IN ('active','grace')`;
    if (tenantIds && tenantIds.length > 0) {
        params.push(tenantIds);
        tenantFilter += ` AND id = ANY($${params.length}::bigint[])`;
    }

    const candidatesRes = await query(
        `SELECT id FROM tenants WHERE ${tenantFilter} ORDER BY id ASC`,
        params,
    );
    const deductions = [];
    const skipped = [];
    const errors = [];

    for (const candidate of candidatesRes.rows) {
        const tenantId = Number(candidate.id);
        let tierState = null;
        let preview;
        try {
            tierState = await evaluateTierState(tenantId);
            preview = await previewDailyCost(tenantId);
        } catch (err) {
            errors.push({ tenant_id: tenantId, error: err?.message || String(err) });
            continue;
        }

        const daily = roundCents(Number(preview.daily || 0));
        if (!Number.isFinite(daily) || daily <= 0) {
            skipped.push({ tenant_id: tenantId, reason: 'zero_daily_cost' });
            continue;
        }

        const client = await pool.connect();
        let shouldNotifyGrace = false;
        let transition = null;
        try {
            await client.query('BEGIN');
            const lockRes = await client.query(
                `SELECT id, slug, billing_state, plan, tenant_balance_uah
                   FROM tenants
                  WHERE id = $1
                    AND billing_state IN ('active','grace')
                  FOR UPDATE`,
                [tenantId],
            );
            if (lockRes.rows.length === 0) {
                await client.query('ROLLBACK');
                skipped.push({ tenant_id: tenantId, reason: 'not_active_or_grace' });
                continue;
            }

            const tenantRow = lockRes.rows[0];
            const existingDaily = await client.query(
                `SELECT id
                   FROM tenant_balance_ledger
                  WHERE tenant_id = $1
                    AND reference = $2
                    AND reason LIKE 'daily_deduction%'
                  LIMIT 1`,
                [tenantId, reference],
            );
            if (existingDaily.rows.length > 0) {
                await client.query('ROLLBACK');
                skipped.push({ tenant_id: tenantId, reason: 'already_deducted', reference });
                continue;
            }

            const balance = Math.max(0, roundCents(Number(tenantRow.tenant_balance_uah || 0)));
            if (tenantRow.billing_state === 'grace' && balance < daily) {
                await client.query('ROLLBACK');
                skipped.push({ tenant_id: tenantId, reason: 'grace_suspended', reference });
                continue;
            }

            const actualDeducted = roundCents(Math.min(balance, daily));
            const nextBalance = roundCents(balance - actualDeducted);
            const unpaid = roundCents(daily - actualDeducted);
            const insufficient = unpaid > 0;
            const reason = dailyReasonForPlan(tenantRow.plan);
            const details = {
                reference,
                total_daily_cost_uah: daily,
                actual_deducted_uah: actualDeducted,
                components: preview.components,
                tier_state: tierState,
            };

            await client.query(
                `UPDATE tenants
                    SET tenant_balance_uah = $2,
                        billing_state = CASE WHEN $3::boolean THEN 'grace' ELSE billing_state END,
                        billing_state_entered_at = CASE
                            WHEN $3::boolean AND billing_state <> 'grace' THEN NOW()
                            ELSE billing_state_entered_at
                        END,
                        updated_at = NOW()
                  WHERE id = $1`,
                [tenantId, nextBalance, insufficient],
            );

            const dailyLedgerRes = await client.query(
                `INSERT INTO tenant_balance_ledger
                     (tenant_id, reason, amount_uah, balance_after, details, reference)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6)
                 ON CONFLICT DO NOTHING
                 RETURNING id`,
                [tenantId, reason, -actualDeducted, nextBalance, JSON.stringify(details), reference],
            );
            if (dailyLedgerRes.rows.length === 0) {
                await client.query('ROLLBACK');
                skipped.push({ tenant_id: tenantId, reason: 'already_deducted', reference });
                continue;
            }

            if (insufficient) {
                await client.query(
                    `INSERT INTO tenant_balance_ledger
                         (tenant_id, reason, amount_uah, balance_after, details, reference)
                     VALUES ($1, 'unpaid_remainder', 0, $2, $3::jsonb, $4)`,
                    [
                        tenantId,
                        nextBalance,
                        JSON.stringify({
                            ...details,
                            unpaid_uah: unpaid,
                            daily_ledger_id: Number(dailyLedgerRes.rows[0].id),
                        }),
                        `${reference}:unpaid`,
                    ],
                );
                if (tenantRow.billing_state !== 'grace') {
                    await client.query(
                        `INSERT INTO admin_audit_log
                            (actor_id, actor_role, action, entity_type, entity_id, meta)
                         VALUES (NULL, 'system', 'tenant_billing_state_changed',
                                 'tenant', $1, $2::jsonb)`,
                        [
                            String(tenantId),
                            JSON.stringify({
                                from: tenantRow.billing_state,
                                to: 'grace',
                                reason: 'insufficient_balance',
                                trigger: 'cron_run_daily_deduction',
                                slug: tenantRow.slug,
                                reference,
                                total_daily_cost_uah: daily,
                                actual_deducted_uah: actualDeducted,
                                unpaid_uah: unpaid,
                            }),
                        ],
                    );
                    shouldNotifyGrace = true;
                }
            }

            await client.query('COMMIT');
            transition = {
                tenant_id: tenantId,
                slug: tenantRow.slug,
                reason,
                reference,
                daily_cost_uah: daily,
                deducted_uah: actualDeducted,
                unpaid_uah: unpaid,
                balance_after: nextBalance,
                billing_state: insufficient ? 'grace' : tenantRow.billing_state,
            };
            deductions.push(transition);
        } catch (err) {
            try { await client.query('ROLLBACK'); } catch { }
            errors.push({ tenant_id: tenantId, error: err?.message || String(err) });
        } finally {
            client.release();
        }

        if (shouldNotifyGrace && transition) {
            try {
                await notifyTenantOwner(tenantId, 'grace_entered', {
                    reference,
                    totalDailyCostUah: transition.daily_cost_uah,
                    unpaidUah: transition.unpaid_uah,
                });
            } catch (err) {
                errors.push({ tenant_id: tenantId, error: `notify_grace_failed:${err?.message || String(err)}` });
            }
        }
    }

    return {
        reference,
        processed: candidatesRes.rows.length,
        deductions,
        skipped,
        errors,
    };
};

/**
 * Застосовує знижку за річну передоплату згідно Req 17.10 / Property 16.
 *
 * Якщо `paidAmount ≥ monthlyPriceUah * 12 * (1 - discount/100)`, зараховуємо
 * на баланс `credited = paidAmount / (1 - discount/100)` — знижка відкривається
 * як додатковий баланс (тобто тенант отримує більше, ніж заплатив банку).
 * Інакше — звичайний `topup` без множника.
 *
 * Платіж завжди проходить через `topup` (не пишемо у ledger напряму), щоб
 * лишити інваріант Property 14 (ledger ≡ cached balance) без винятків.
 * Reason = `'topup_yearly'` для `applied_yearly_discount = true`, щоб
 * звіти легко вирізняли річні поповнення; у протилежному випадку — звичайний
 * `'topup'`, оскільки знижка не застосувалась і дія неметодологічно
 * ідентична одноразовому поповненню.
 *
 * Числові ефекти округлюються до копійок (`ROUND(..., 2)`) у тому ж місці,
 * де рахується сума — далі `topup` не знає про знижку, і звітність дивиться
 * у `details.credited` / `details.paid` для реконструкції.
 *
 * Сигнатура `(tenantId, paidAmount)` взята з design.md §221. Monthly-price
 * і discount читаються з БД (`tenant_platform_settings` + план/опції тенанта)
 * усередині, щоб Monobank-callback не мусив знати структуру тарифу.
 *
 * @param {number|string} tenantId
 * @param {number} paidAmount Сума, що фактично надійшла від Monobank.
 * @returns {Promise<{ balance_uah: number, ledger_id: number, idempotent: boolean, applied_yearly_discount: boolean, credited_uah: number, paid_uah: number, monthly_price_uah: number, discount_percent: number, threshold_uah: number }>}
 *
 * _Requirements: 17.10_
 */
export const applyYearlyPrepay = async (tenantId, paidAmount) => {
    const paid = assertPositiveAmount(paidAmount, 'paidAmount');
    const monthly = await computeTenantMonthlyPriceUah(tenantId);
    const discount = await getYearlyPrepayDiscountPercent();

    const discountMultiplier = 1 - discount / 100;
    // Threshold — мінімальний платіж, що кваліфікується як «повна» річна
    // передоплата: 12 місячних вартостей за вирахуванням знижки.
    const threshold = roundCents(monthly * 12 * discountMultiplier);
    const qualifies = paid >= threshold && monthly > 0 && discount > 0;

    const credited = qualifies
        ? roundCents(paid / discountMultiplier)
        : roundCents(paid);
    const reason = qualifies ? 'topup_yearly' : 'topup';

    const res = await topup(tenantId, credited, reason, null, {
        paid,
        monthly,
        discount,
        credited,
        threshold,
        applied_yearly_discount: qualifies,
    });

    return {
        ...res,
        applied_yearly_discount: qualifies,
        credited_uah: credited,
        paid_uah: paid,
        monthly_price_uah: monthly,
        discount_percent: discount,
        threshold_uah: threshold,
    };
};

// ISO-8601 date або date-time. Приймаємо як короткі дати `YYYY-MM-DD`,
// так і повні таймстемпи — `Date` валідуватиме обидва варіанти, а нижче
// додатковий regex-чек відхиляє рядки, які `Date` трактує занадто ліберально
// (наприклад, `"2024-13-45"` → Invalid Date, але `"abc"` теж → NaN).
const ISO_DATE_LOOSE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const parseIsoDate = (val, field) => {
    if (val === undefined || val === null || val === '') return null;
    if (typeof val !== 'string' || !ISO_DATE_LOOSE_RE.test(val)) {
        const err = new Error('invalid_date');
        err.field = field;
        throw err;
    }
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) {
        const err = new Error('invalid_date');
        err.field = field;
        throw err;
    }
    return d.toISOString();
};

/**
 * Повертає сторінку історії ledger-а тенанта плюс загальну кількість.
 *
 * Використовується кабінетом тенанта (`GET /api/tenant/balance/ledger`, task
 * 9.4) і адмін-ендпоінтом аудиту. Сортування DESC за `created_at` збігається
 * з часткою індексу `tenant_balance_ledger_tenant_created_idx`, тож сторінки
 * повертаються без sequential scan.
 *
 * Req 17.11 передбачає показ 90 днів, але ми лишаємо фільтр відкритим —
 * клієнт передає `from`/`to` за потребою; default 50 рядків на сторінку.
 *
 * @param {number|string} tenantId
 * @param {object} [options]
 * @param {string} [options.from] ISO-8601 дата/таймстемп (>=).
 * @param {string} [options.to]   ISO-8601 дата/таймстемп (<=).
 * @param {number} [options.limit=50]
 * @param {number} [options.offset=0]
 * @returns {Promise<{ rows: object[], total: number, limit: number, offset: number }>}
 *
 * _Requirements: 17.1_
 */
export const listLedger = async (tenantId, options = {}) => {
    const { from, to } = options;
    const rawLimit = options.limit;
    const rawOffset = options.offset;

    const fromIso = parseIsoDate(from, 'from');
    const toIso = parseIsoDate(to, 'to');

    const limit = (() => {
        if (rawLimit === undefined) return 50;
        const n = Number(rawLimit);
        if (!Number.isFinite(n) || n < 1) throw new Error('invalid_limit');
        return Math.min(Math.floor(n), 500);
    })();
    const offset = (() => {
        if (rawOffset === undefined) return 0;
        const n = Number(rawOffset);
        if (!Number.isFinite(n) || n < 0) throw new Error('invalid_offset');
        return Math.floor(n);
    })();

    // Будуємо WHERE інкрементально — параметризуємо все, щоб не лишити
    // лазівок під SQL-ін'єкцію через дати/ліміти.
    const where = ['tenant_id = $1'];
    const params = [tenantId];
    if (fromIso) {
        params.push(fromIso);
        where.push(`created_at >= $${params.length}`);
    }
    if (toIso) {
        params.push(toIso);
        where.push(`created_at <= $${params.length}`);
    }
    const whereSql = where.join(' AND ');

    // Rows + total отримуємо двома запитами. Варіант з `COUNT(*) OVER()` у
    // SELECT коштує стільки ж на сторінках по 50 і плутає типи ресурсів;
    // два маленькі запити простіші й ідентичні за продуктивністю на індексі.
    const rowsRes = await query(
        `SELECT id, tenant_id, reason, amount_uah, balance_after, details,
                actor_tg_user_id, reference, created_at
           FROM tenant_balance_ledger
          WHERE ${whereSql}
          ORDER BY created_at DESC, id DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
    );
    const countRes = await query(
        `SELECT COUNT(*)::bigint AS total FROM tenant_balance_ledger WHERE ${whereSql}`,
        params
    );

    const rows = rowsRes.rows.map((r) => ({
        ...r,
        id: Number(r.id),
        tenant_id: Number(r.tenant_id),
        amount_uah: numericToNumber(r.amount_uah),
        balance_after: numericToNumber(r.balance_after),
    }));
    const total = Number(countRes.rows[0].total);

    return { rows, total, limit, offset };
};
